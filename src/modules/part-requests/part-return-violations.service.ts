import {
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { DataSource } from 'typeorm';
import { startBackgroundJob } from '../../common/background-job';
import { Role, ServiceOrderStatus } from '../../shared/enums';
import { AuditLogService } from '../audit-log/audit-log.service';
import { Notification } from '../notifications/entities/notification.entity';
import { ServiceOrder } from '../service-orders/entities/service-order.entity';
import { BusinessConfigService } from '../system-config/business-config.service';
import { CompensateCustodyDto, ListPartReturnViolationsQueryDto, ResolvePartReturnViolationDto } from './dto/part-return.dto';
import { PartCustody } from './entities/part-custody.entity';
import { PartRequest } from './entities/part-request.entity';
import { PartReturnViolation } from './entities/part-return-violation.entity';
import { hasPartReturnRestriction, lockCustodyTechnician, PART_RETURN_OVERDUE_SQL, partReturnsTrackingEnabled } from './part-custody.policy';
import { PartCustodyService } from './part-custody.service';
import { PartCustodyActor } from './part-custody.types';
import { Warehouse } from '../warehouses/entities';
import { WarehouseFulfillmentService } from './warehouse-fulfillment.service';

@Injectable()
export class PartReturnViolationsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PartReturnViolationsService.name);
  private sweepTimer?: ReturnType<typeof setInterval>;

  constructor(
    private readonly dataSource: DataSource,
    private readonly custody: PartCustodyService,
    @Optional() private readonly warehouseFulfillment?: WarehouseFulfillmentService,
    @Optional() private readonly configService?: BusinessConfigService,
    @Optional() private readonly auditLog?: AuditLogService,
  ) {}

  onModuleInit(): void {
    this.sweepTimer = startBackgroundJob('part return overdue sweep', this.logger, async () => { await this.sweep(); });
  }

  onModuleDestroy(): void {
    if (this.sweepTimer) clearInterval(this.sweepTimer);
  }

  async deadlineHours(): Promise<number> {
    const raw = this.configService ? await this.configService.getInt('part_return.deadline_hours', 48) : 48;
    return Math.max(1, Math.min(720, raw));
  }

  async reminderHours(): Promise<number> {
    const raw = this.configService ? await this.configService.getInt('part_return.reminder_hours', 6) : 6;
    return Math.max(1, Math.min(168, raw));
  }

  async sweep(): Promise<{ stamped: number; reminded: number; created: number }> {
    if (!partReturnsTrackingEnabled()) return { stamped: 0, reminded: 0, created: 0 };
    const manager = this.dataSource.manager;
    const deadlineH = await this.deadlineHours();
    const reminderH = await this.reminderHours();

    // 1. Stamp fixed return_due_at on closed orders that do not have it yet.
    const stampedRows = await manager.query(
      `UPDATE part_custodies c
       SET return_due_at = COALESCE(so.completed_at, so.cancelled_at, so.updated_at) + make_interval(hours => $1),
           updated_at = now()
       FROM service_orders so
       WHERE so.id = c.service_order_id
         AND c.tracking_only = true
         AND c.return_due_at IS NULL
         AND (c.state->>'outstandingQty')::int > 0
         AND so.status IN ($2, $3)
       RETURNING c.id`,
      [deadlineH, ServiceOrderStatus.COMPLETED, ServiceOrderStatus.CANCELLED],
    ) as Array<{ id: string }>;

    // 3. Send pre-deadline reminder notifications once per custody item.
    const remindedRows = await manager.query(
      `UPDATE part_custodies c
       SET reminder_sent_at = now(), updated_at = now()
       WHERE c.tracking_only = true
         AND c.reminder_sent_at IS NULL
         AND c.return_due_at IS NOT NULL
         AND c.return_due_at > now()
         AND c.return_due_at <= now() + make_interval(hours => $1)
         AND (c.state->>'outstandingQty')::int > 0
       RETURNING c.id, c.technician_id AS "technicianId", c.part_name_snapshot AS "partName",
                 c.part_request_id AS "partRequestId", c.return_due_at AS "returnDueAt",
                 (c.state->>'outstandingQty')::int AS "outstandingQty"`,
      [reminderH],
    ) as Array<{
      id: string;
      technicianId: string;
      partName: string;
      partRequestId: string;
      returnDueAt: Date;
      outstandingQty: number;
    }>;

    if (remindedRows.length) {
      await manager.insert(
        Notification,
        remindedRows.map(row => ({
          userId: row.technicianId,
          title: 'Sắp hết hạn hoàn trả linh kiện FixHome',
          message: `Bạn còn ${row.outstandingQty} "${row.partName}" (phiếu PR-${row.partRequestId.slice(0, 8).toUpperCase()}) cần hoàn trả trước ${new Date(row.returnDueAt).toLocaleString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' })}.`,
          type: 'PART_RETURN_REMINDER',
          referenceId: row.partRequestId,
          referenceType: 'PART_REQUEST',
          isRead: false,
        })),
      );
    }

    // 4. Auto-create permanent OPEN violation records when overdue and outstandingQty > 0.
    const overdueRows = await manager.query(
      `SELECT c.id AS "custodyId", c.service_order_id AS "serviceOrderId", c.part_request_id AS "partRequestId",
              wa.warehouse_id AS "warehouseId", c.technician_id AS "technicianId",
              c.part_name_snapshot AS "partNameSnapshot",
              (c.state->>'outstandingQty')::int AS "outstandingQty",
              COALESCE(c.return_due_at, COALESCE(so.completed_at, so.cancelled_at, so.updated_at) + make_interval(hours => $1)) AS "dueAt"
       FROM part_custodies c
       JOIN service_orders so ON so.id = c.service_order_id
       LEFT JOIN part_request_warehouse_allocations wa ON wa.part_request_id = c.part_request_id
       WHERE c.tracking_only = true
         AND (c.state->>'outstandingQty')::int > 0
         AND COALESCE(c.return_due_at, COALESCE(so.completed_at, so.cancelled_at, so.updated_at) + make_interval(hours => $1)) <= now()
         AND NOT EXISTS (
           SELECT 1 FROM part_return_violations v WHERE v.custody_id = c.id AND v.status = 'OPEN'
         )`,
      [deadlineH],
    ) as Array<{
      custodyId: string;
      serviceOrderId: string;
      partRequestId: string;
      warehouseId: string | null;
      technicianId: string;
      partNameSnapshot: string;
      outstandingQty: number;
      dueAt: Date;
    }>;

    let created = 0;
    for (const row of overdueRows) {
      const inserted = await manager.query(
        `INSERT INTO part_return_violations (
           custody_id, service_order_id, part_request_id, warehouse_id, technician_id,
           part_name_snapshot, outstanding_qty_snapshot, due_at, status
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'OPEN')
         ON CONFLICT (custody_id) WHERE status = 'OPEN' DO NOTHING
         RETURNING id`,
        [
          row.custodyId,
          row.serviceOrderId,
          row.partRequestId,
          row.warehouseId,
          row.technicianId,
          row.partNameSnapshot,
          row.outstandingQty,
          row.dueAt,
        ],
      ) as Array<{ id: string }>;
      if (!inserted.length) continue;
      created++;
      const violationId = inserted[0].id;
      await manager.insert(Notification, {
        userId: row.technicianId,
        title: 'Vi phạm quá hạn hoàn trả linh kiện',
        message: `Bạn đã quá hạn hoàn trả ${row.outstandingQty} "${row.partNameSnapshot}". Tài khoản tạm thời bị hạn chế nhận đơn mới và rút tiền cho đến khi giải quyết vi phạm.`,
        type: 'PART_RETURN_OVERDUE_VIOLATION',
        referenceId: violationId,
        referenceType: 'PART_RETURN_VIOLATION',
        isRead: false,
      });
      if (this.auditLog) {
        await this.auditLog.logWithManager(manager, {
          actorUserId: null,
          actorRole: 'system',
          action: 'PART_RETURN_VIOLATION_CREATED',
          resourceType: 'part_return_violation',
          resourceId: violationId,
          after: {
            custodyId: row.custodyId,
            technicianId: row.technicianId,
            outstandingQty: row.outstandingQty,
            dueAt: new Date(row.dueAt).toISOString(),
          },
        });
      }
    }

    return { stamped: stampedRows.length, reminded: remindedRows.length, created };
  }

  async myRestrictionStatus(actor: PartCustodyActor) {
    if (actor.role !== Role.TECHNICIAN) throw new ForbiddenException();
    const manager = this.dataSource.manager;
    const restricted = await hasPartReturnRestriction(manager, actor.id);
    const openViolations = await manager.query(
      `SELECT v.id, v.custody_id AS "custodyId", v.part_request_id AS "partRequestId",
              v.part_name_snapshot AS "partNameSnapshot",
              v.outstanding_qty_snapshot AS "outstandingQtySnapshot",
              COALESCE((c.state->>'outstandingQty')::int, v.outstanding_qty_snapshot) AS "currentOutstandingQty",
              v.due_at AS "dueAt", v.created_at AS "createdAt"
       FROM part_return_violations v
       JOIN part_custodies c ON c.id = v.custody_id
       WHERE v.technician_id = $1 AND v.status = 'OPEN'
       ORDER BY v.due_at ASC`,
      [actor.id],
    ) as Array<{
      id: string;
      custodyId: string;
      partRequestId: string;
      partNameSnapshot: string;
      outstandingQtySnapshot: number;
      currentOutstandingQty: number;
      dueAt: Date;
      createdAt: Date;
    }>;

    const overdueCustodies = partReturnsTrackingEnabled()
      ? await manager.query(
        `SELECT c.id, c.part_request_id AS "partRequestId", c.part_name_snapshot AS "partNameSnapshot",
                (c.state->>'outstandingQty')::int AS "outstandingQty", c.return_due_at AS "returnDueAt"
         FROM part_custodies c
         WHERE c.technician_id = $1 AND ${PART_RETURN_OVERDUE_SQL}`,
        [actor.id],
      ) as Array<{ id: string; partRequestId: string; partNameSnapshot: string; outstandingQty: number; returnDueAt: Date | null }>
      : [];

    const openStats = await manager.query(
      `SELECT COALESCE(SUM((c.state->>'outstandingQty')::int), 0)::int AS "totalOutstanding",
              MIN(c.return_due_at) FILTER (WHERE (c.state->>'outstandingQty')::int > 0 AND c.return_due_at IS NOT NULL) AS "nextDueAt"
       FROM part_custodies c WHERE c.technician_id = $1 AND (c.state->>'outstandingQty')::int > 0`,
      [actor.id],
    ) as Array<{ totalOutstanding: number; nextDueAt: Date | null }>;

    const blockReasons: string[] = [];
    if (openViolations.length > 0) {
      blockReasons.push(`Bạn đang có ${openViolations.length} vi phạm hoàn trả linh kiện quá hạn chưa giải quyết.`);
    } else if (overdueCustodies.length > 0 || restricted) {
      blockReasons.push('Bạn đang có linh kiện FixHome quá hạn chưa hoàn trả và được quản lý xác nhận.');
    }

    return {
      restricted,
      canAcceptNewJobs: !restricted,
      canWithdraw: !restricted,
      activeOrdersAffected: false,
      walletAutoDeducted: false,
      blockReasons,
      openViolationsCount: openViolations.length,
      overdueCustodyCount: overdueCustodies.length,
      totalOutstandingQty: Number(openStats[0]?.totalOutstanding ?? 0),
      nextDueAt: openStats[0]?.nextDueAt ? new Date(openStats[0].nextDueAt).toISOString() : null,
      openViolations: openViolations.map(v => ({
        ...v,
        dueAt: new Date(v.dueAt).toISOString(),
        createdAt: new Date(v.createdAt).toISOString(),
      })),
    };
  }

  async listViolations(query: ListPartReturnViolationsQueryDto, actor: PartCustodyActor) {
    if (![Role.ADMIN, Role.SERVICE_MANAGER, Role.TECHNICIAN].includes(actor.role as Role)) {
      throw new ForbiddenException();
    }
    const manager = this.dataSource.manager;
    const page = query.page ?? 1;
    const pageSize = query.pageSize ?? 20;
    const params: unknown[] = [];
    const conditions: string[] = ['1=1'];

    if (actor.role === Role.TECHNICIAN) {
      params.push(actor.id);
      conditions.push(`v.technician_id = $${params.length}`);
    } else if (actor.role === Role.SERVICE_MANAGER) {
      params.push(actor.id);
      conditions.push(`w.responsible_user_id = $${params.length}`);
    }

    if (query.status && query.status !== 'ALL') {
      params.push(query.status);
      conditions.push(`v.status = $${params.length}`);
    }
    if (query.technicianId && actor.role !== Role.TECHNICIAN) {
      params.push(query.technicianId);
      conditions.push(`v.technician_id = $${params.length}`);
    }
    if (query.search?.trim()) {
      params.push(`%${query.search.trim().toLowerCase()}%`);
      conditions.push(
        `(LOWER(v.part_name_snapshot) LIKE $${params.length} OR LOWER(COALESCE(tech.full_name, '')) LIKE $${params.length} OR LOWER(COALESCE(tech.phone_number, '')) LIKE $${params.length} OR LOWER(v.part_request_id::text) LIKE $${params.length})`,
      );
    }

    const baseWhere = conditions.join(' AND ');
    const baseFrom = `
      FROM part_return_violations v
      JOIN part_custodies c ON c.id = v.custody_id
      LEFT JOIN users tech ON tech.id = v.technician_id
      LEFT JOIN users resolver ON resolver.id = v.resolved_by_user_id
      LEFT JOIN part_request_warehouse_allocations wa ON wa.part_request_id = v.part_request_id
      LEFT JOIN warehouses w ON w.id = COALESCE(v.warehouse_id, wa.warehouse_id)`;

    const summaryParams = params.slice(0, actor.role === Role.TECHNICIAN || actor.role === Role.SERVICE_MANAGER ? 1 : 0);
    const scopeClause = actor.role === Role.TECHNICIAN
      ? 'v.technician_id = $1'
      : actor.role === Role.SERVICE_MANAGER
        ? 'w.responsible_user_id = $1'
        : '1=1';

    const limitParamIndex = params.length + 1;
    const offsetParamIndex = params.length + 2;

    const [rows, countRows, summaryRows] = await Promise.all([
      manager.query(
        `SELECT v.id, v.custody_id AS "custodyId", v.service_order_id AS "serviceOrderId",
                v.part_request_id AS "partRequestId", v.warehouse_id AS "warehouseId",
                v.technician_id AS "technicianId", v.part_name_snapshot AS "partNameSnapshot",
                v.outstanding_qty_snapshot AS "outstandingQtySnapshot",
                (c.state->>'outstandingQty')::int AS "currentOutstandingQty",
                (c.state->>'issuedQty')::int AS "issuedQty",
                (c.state->>'usedQty')::int AS "usedQty",
                (c.state->>'managerAcceptedQty')::int AS "managerAcceptedQty",
                COALESCE((c.state->>'compensatedQty')::int, 0) AS "compensatedQty",
                (c.state->>'version')::int AS "custodyVersion",
                c.part_request_item_id AS "partRequestItemId",
                v.due_at AS "dueAt", v.status, v.resolution_type AS "resolutionType",
                v.resolved_at AS "resolvedAt", v.resolved_by_user_id AS "resolvedByUserId",
                v.resolution_reason AS "resolutionReason", v.evidence_urls AS "evidenceUrls",
                v.created_at AS "createdAt",
                tech.full_name AS "technicianName", tech.phone_number AS "technicianPhone",
                resolver.full_name AS "resolvedByName", w.name AS "warehouseName"
         ${baseFrom}
         WHERE ${baseWhere}
         ORDER BY CASE v.status WHEN 'OPEN' THEN 0 WHEN 'RESOLVED' THEN 1 ELSE 2 END ASC, v.created_at DESC
         LIMIT $${limitParamIndex} OFFSET $${offsetParamIndex}`,
        [...params, pageSize, (page - 1) * pageSize],
      ),
      manager.query(`SELECT COUNT(*)::int AS total ${baseFrom} WHERE ${baseWhere}`, params),
      manager.query(
        `SELECT
           COUNT(*) FILTER (WHERE v.status = 'OPEN')::int AS "openCount",
           COUNT(*) FILTER (WHERE v.status = 'RESOLVED')::int AS "resolvedCount",
           COUNT(*) FILTER (WHERE v.status = 'WAIVED')::int AS "waivedCount"
         FROM part_return_violations v
         LEFT JOIN part_request_warehouse_allocations wa ON wa.part_request_id = v.part_request_id
         LEFT JOIN warehouses w ON w.id = COALESCE(v.warehouse_id, wa.warehouse_id)
         WHERE ${scopeClause}`,
        summaryParams,
      ),
    ]);

    return {
      data: (rows as Array<Record<string, any>>).map(row => ({
        ...row,
        partRequestCode: `PR-${String(row.partRequestId).slice(0, 8).toUpperCase()}`,
        dueAt: new Date(row.dueAt).toISOString(),
        resolvedAt: row.resolvedAt ? new Date(row.resolvedAt).toISOString() : null,
        createdAt: new Date(row.createdAt).toISOString(),
        evidenceUrls: Array.isArray(row.evidenceUrls) ? row.evidenceUrls : [],
      })),
      meta: {
        total: Number(countRows[0]?.total ?? 0),
        page,
        pageSize,
        summary: {
          openCount: Number(summaryRows[0]?.openCount ?? 0),
          resolvedCount: Number(summaryRows[0]?.resolvedCount ?? 0),
          waivedCount: Number(summaryRows[0]?.waivedCount ?? 0),
        },
      },
    };
  }

  async compensateCustody(requestId: string, itemId: string, dto: CompensateCustodyDto, actor: PartCustodyActor) {
    if (![Role.SERVICE_MANAGER, Role.ADMIN].includes(actor.role as Role)) {
      throw new ForbiddenException();
    }
    return this.dataSource.transaction(async (manager) => {
      const custody = await manager.findOne(PartCustody, { where: { partRequestId: requestId, partRequestItemId: itemId } });
      if (!custody) throw new NotFoundException('Không tìm thấy nghĩa vụ linh kiện.');
      const order = await manager.findOne(ServiceOrder, { where: { id: custody.serviceOrderId }, lock: { mode: 'pessimistic_write' } });
      if (!order) throw new NotFoundException('Không tìm thấy đơn sửa chữa.');
      await lockCustodyTechnician(manager, custody.technicianId);
      await manager.findOne(PartRequest, { where: { id: requestId }, lock: { mode: 'pessimistic_write' } });

      const allocation = await this.warehouseFulfillment?.allocation(manager, requestId);
      if (actor.role === Role.SERVICE_MANAGER) {
        if (!allocation) throw new ForbiddenException('Không xác định được kho phụ trách.');
        await this.warehouseFulfillment!.requireManager(manager, allocation, actor, false);
      }

      const result = await this.custody.executeWithManager(
        manager,
        itemId,
        {
          kind: 'compensate_external',
          partRequestId: requestId,
          partRequestItemId: itemId,
          quantity: dto.quantity,
          resolutionType: dto.resolutionType,
          reason: dto.reason.trim(),
          evidenceUrls: dto.evidenceUrls?.map(u => u.trim()).filter(Boolean),
          expectedVersion: dto.expectedVersion,
          idempotencyKey: dto.idempotencyKey,
        },
        actor,
        order,
      );

      if (!result.replayed) {
        if (this.auditLog) {
          await this.auditLog.logWithManagerStrict(manager, {
            actorUserId: actor.id,
            actorRole: actor.role,
            action: 'PART_RETURN_EXTERNAL_COMPENSATION',
            resourceType: 'part_custody',
            resourceId: custody.id,
            after: {
              partRequestId: requestId,
              partRequestItemId: itemId,
              technicianId: custody.technicianId,
              quantity: dto.quantity,
              resolutionType: dto.resolutionType,
              reason: dto.reason.trim(),
              evidenceUrls: dto.evidenceUrls ?? [],
              outstandingAfter: result.row.state.outstandingQty,
            },
          });
        }
        await manager.insert(Notification, {
          userId: custody.technicianId,
          title: 'Đã cập nhật bồi hoàn linh kiện',
          message: `Quản lý đã ghi nhận xử lý ngoài hệ thống (${dto.quantity} "${custody.partNameSnapshot}"). Lý do: ${dto.reason.trim()}.`,
          type: 'PART_RETURN_COMPENSATED',
          referenceId: requestId,
          referenceType: 'PART_REQUEST',
          isRead: false,
        });
      }

      return result.response;
    });
  }

  async resolveViolation(violationId: string, dto: ResolvePartReturnViolationDto, actor: PartCustodyActor) {
    if (![Role.SERVICE_MANAGER, Role.ADMIN].includes(actor.role as Role)) {
      throw new ForbiddenException();
    }
    if (dto.resolutionType === 'WAIVED' && actor.role !== Role.ADMIN) {
      throw new ForbiddenException('Chỉ Quản trị viên (Admin) mới có quyền miễn trừ vi phạm.');
    }

    return this.dataSource.transaction(async (manager) => {
      const violation = await manager.findOne(PartReturnViolation, {
        where: { id: violationId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!violation) throw new NotFoundException('Không tìm thấy bản ghi vi phạm.');
      if (violation.status !== 'OPEN') {
        throw new ConflictException('Vi phạm này đã được giải quyết trước đó.');
      }

      const order = await manager.findOne(ServiceOrder, {
        where: { id: violation.serviceOrderId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!order) throw new NotFoundException('Không tìm thấy đơn sửa chữa.');
      await lockCustodyTechnician(manager, violation.technicianId);
      await manager.findOne(PartRequest, { where: { id: violation.partRequestId }, lock: { mode: 'pessimistic_write' } });

      const allocation = await this.warehouseFulfillment?.allocation(manager, violation.partRequestId);
      if (actor.role === Role.SERVICE_MANAGER) {
        const warehouseId = violation.warehouseId ?? allocation?.warehouseId;
        if (!warehouseId) throw new ForbiddenException('Không xác định được kho phụ trách.');
        const warehouse = await manager.findOne(Warehouse, { where: { id: warehouseId }, lock: { mode: 'pessimistic_read' } });
        if (!warehouse || warehouse.responsibleUserId !== actor.id) throw new ForbiddenException('Bạn không phụ trách kho này.');
      }

      const custody = await manager.findOne(PartCustody, {
        where: { id: violation.custodyId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!custody) throw new NotFoundException('Không tìm thấy dữ liệu linh kiện liên quan.');

      const evidenceUrls = dto.evidenceUrls?.map(u => u.trim()).filter(Boolean) ?? [];
      const ledgerResolutionType = dto.resolutionType === 'WAIVED' ? 'WRITTEN_OFF' : dto.resolutionType;

      if (custody.state.outstandingQty > 0) {
        await this.custody.executeWithManager(
          manager,
          custody.partRequestItemId,
          {
            kind: 'compensate_external',
            partRequestId: custody.partRequestId,
            partRequestItemId: custody.partRequestItemId,
            quantity: custody.state.outstandingQty,
            resolutionType: ledgerResolutionType,
            reason: dto.reason.trim(),
            evidenceUrls,
            expectedVersion: custody.state.version,
            idempotencyKey: dto.idempotencyKey,
          },
          actor,
          order,
        );
      }

      // Reload & enforce final violation status ('WAIVED' if Admin chose WAIVED, else 'RESOLVED')
      const reloaded = await manager.findOneOrFail(PartReturnViolation, { where: { id: violation.id } });
      reloaded.status = dto.resolutionType === 'WAIVED' ? 'WAIVED' : 'RESOLVED';
      reloaded.resolutionType = ledgerResolutionType;
      reloaded.resolvedAt = reloaded.resolvedAt ?? new Date();
      reloaded.resolvedByUserId = actor.id;
      reloaded.resolutionReason = dto.reason.trim();
      reloaded.evidenceUrls = evidenceUrls;
      const saved = await manager.save(PartReturnViolation, reloaded);

      if (this.auditLog) {
        await this.auditLog.logWithManagerStrict(manager, {
          actorUserId: actor.id,
          actorRole: actor.role,
          action: 'PART_RETURN_VIOLATION_RESOLVED',
          resourceType: 'part_return_violation',
          resourceId: saved.id,
          before: { status: 'OPEN' },
          after: {
            status: saved.status,
            resolutionType: saved.resolutionType,
            reason: saved.resolutionReason,
            evidenceUrls,
            technicianId: saved.technicianId,
          },
        });
      }

      await manager.insert(Notification, {
        userId: saved.technicianId,
        title: 'Vi phạm hoàn trả linh kiện đã được xử lý',
        message: `Vi phạm cho linh kiện "${saved.partNameSnapshot}" đã được cập nhật trạng thái (${saved.status}). Kiểm tra danh sách vi phạm còn lại để mở khóa tài khoản.`,
        type: 'PART_RETURN_VIOLATION_RESOLVED',
        referenceId: saved.id,
        referenceType: 'PART_RETURN_VIOLATION',
        isRead: false,
      });

      return {
        ...saved,
        dueAt: new Date(saved.dueAt).toISOString(),
        resolvedAt: saved.resolvedAt ? new Date(saved.resolvedAt).toISOString() : null,
        createdAt: saved.createdAt ? new Date(saved.createdAt).toISOString() : new Date().toISOString(),
      };
    });
  }
}
