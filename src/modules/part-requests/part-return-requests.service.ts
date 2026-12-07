import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import { AccountStatus, PartSource, Role } from '../../shared/enums';
import { AuditLogService } from '../audit-log/audit-log.service';
import { Notification } from '../notifications/entities/notification.entity';
import { ServiceOrder } from '../service-orders/entities/service-order.entity';
import { User } from '../users/entities/user.entity';
import { Warehouse } from '../warehouses/entities';
import {
  ListPartReturnRequestsQueryDto,
  ReviewPartReturnRequestDto,
  SubmitPartReturnRequestDto,
} from './dto/part-return.dto';
import { PartCustody } from './entities/part-custody.entity';
import { PartRequest } from './entities/part-request.entity';
import { PartRequestItem } from './entities/part-request-item.entity';
import { PartReturnRequest, PartReturnRequestStatus } from './entities/part-return-request.entity';
import { WarehouseAllocation } from './entities/warehouse-allocation.entity';
import { lockCustodyTechnician } from './part-custody.policy';
import { PartCustodyService } from './part-custody.service';
import { PartCustodyActor } from './part-custody.types';
import { WarehouseFulfillmentService } from './warehouse-fulfillment.service';

@Injectable()
export class PartReturnRequestsService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly custody: PartCustodyService,
    @Optional() private readonly warehouseFulfillment?: WarehouseFulfillmentService,
    @Optional() private readonly auditLog?: AuditLogService,
  ) {}

  async submitReturnRequest(dto: SubmitPartReturnRequestDto, actor: PartCustodyActor) {
    if (actor.role !== Role.TECHNICIAN) throw new ForbiddenException();

    const evidenceUrls = (dto.evidenceUrls ?? []).map(u => u.trim()).filter(Boolean);

    return this.dataSource.transaction(async (manager) => {
      const existing = await manager.findOne(PartReturnRequest, {
        where: { technicianId: actor.id, idempotencyKey: dto.idempotencyKey },
      });
      if (existing) {
        if (
          existing.partRequestId !== dto.partRequestId ||
          existing.partRequestItemId !== dto.partRequestItemId ||
          existing.declaredQty !== dto.quantity
        ) {
          throw new ConflictException('Mã chống gửi trùng đã được dùng cho khai báo hoàn trả khác.');
        }
        return this.enrichSingle(manager, existing);
      }

      const custodyLookup = await manager.findOne(PartCustody, {
        where: { partRequestId: dto.partRequestId, partRequestItemId: dto.partRequestItemId },
      });
      if (!custodyLookup) {
        throw new NotFoundException('Không tìm thấy linh kiện cần hoàn trả.');
      }

      const order = await manager.findOne(ServiceOrder, {
        where: { id: custodyLookup.serviceOrderId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!order) throw new NotFoundException('Không tìm thấy đơn sửa chữa.');

      await lockCustodyTechnician(manager, custodyLookup.technicianId);
      await manager.findOne(PartRequest, {
        where: { id: dto.partRequestId },
        lock: { mode: 'pessimistic_write' },
      });

      const custody = await manager.findOne(PartCustody, {
        where: { id: custodyLookup.id },
        lock: { mode: 'pessimistic_write' },
      });
      if (!custody) throw new NotFoundException('Không tìm thấy linh kiện cần hoàn trả.');
      if (custody.technicianId !== actor.id) {
        throw new ForbiddenException('Bạn không phải kỹ thuật viên đang giữ linh kiện này.');
      }
      if (custody.state.source !== PartSource.FIXHOME) {
        throw new BadRequestException('Chỉ linh kiện nguồn FixHome mới phải khai báo hoàn trả.');
      }

      const pendingRows = await manager.query(
        `SELECT COALESCE(SUM(declared_qty), 0)::int AS qty
         FROM part_return_requests
         WHERE custody_id = $1 AND status = 'PENDING'`,
        [custody.id],
      ) as Array<{ qty: number | string }>;
      const pendingQty = Number(pendingRows[0]?.qty ?? 0);
      // Declarations written straight into the ledger (before every declaration became a request) still wait for the manager too.
      const ledgerWaiting = Math.max(0, custody.state.declarations.reduce((sum, d) => sum + d.quantity, 0) - custody.state.managerAcceptedQty);
      const available = Math.max(0, custody.state.outstandingQty - pendingQty - ledgerWaiting);
      if (dto.quantity > available) {
        throw new ConflictException(
          `Số lượng khai báo (${dto.quantity}) vượt quá số lượng khả dụng còn lại (${available}).`,
        );
      }

      const allocation = await this.warehouseFulfillment?.allocation(manager, dto.partRequestId);
      const warehouse = allocation?.warehouseId
        ? await manager.findOne(Warehouse, { where: { id: allocation.warehouseId } })
        : null;

      const created = await manager.save(
        PartReturnRequest,
        manager.create(PartReturnRequest, {
          custodyId: custody.id,
          serviceOrderId: custody.serviceOrderId,
          partRequestId: custody.partRequestId,
          partRequestItemId: custody.partRequestItemId,
          warehouseId: warehouse?.id ?? null,
          technicianId: actor.id,
          partNameSnapshot: custody.partNameSnapshot,
          issuedQty: custody.state.issuedQty,
          usedQty: custody.state.usedQty,
          returnDueQty: custody.state.returnDueQty,
          declaredQty: dto.quantity,
          acceptedQty: 0,
          rejectedQty: 0,
          status: 'PENDING',
          condition: dto.condition ?? null,
          rejectionReason: null,
          technicianNote: dto.note?.trim() || null,
          reviewNote: null,
          evidenceUrls,
          reviewedByUserId: null,
          reviewedAt: null,
          idempotencyKey: dto.idempotencyKey,
        }),
      );

      if (this.auditLog) {
        await this.auditLog.logWithManagerStrict(manager, {
          actorUserId: actor.id,
          actorRole: actor.role,
          action: 'PART_RETURN_REQUEST_SUBMITTED',
          resourceType: 'part_return_request',
          resourceId: created.id,
          after: {
            custodyId: custody.id,
            partRequestId: custody.partRequestId,
            warehouseId: created.warehouseId,
            declaredQty: created.declaredQty,
            condition: created.condition,
          },
        });
      }

      const recipients = await manager.find(User, {
        where: {
          role: Role.SERVICE_MANAGER,
          isActive: true,
          status: AccountStatus.ACTIVE,
          ...(warehouse ? { id: warehouse.responsibleUserId } : {}),
        },
        select: { id: true },
      });
      if (recipients.length) {
        await manager.insert(
          Notification,
          recipients.map(recipient => ({
            userId: recipient.id,
            title: 'Yêu cầu hoàn trả linh kiện chờ xác nhận',
            message: `Kỹ thuật viên đã khai báo hoàn trả ${created.declaredQty} "${created.partNameSnapshot}" (PR-${created.partRequestId.slice(0, 8).toUpperCase()}). Vui lòng kiểm tra thực tế và xác nhận.`,
            type: 'PART_RETURN_DECLARED',
            referenceId: created.id,
            referenceType: 'PART_RETURN_REQUEST',
            isRead: false,
          })),
        );
      }

      return this.enrichSingle(manager, created);
    });
  }

  async reviewReturnRequest(requestRowId: string, dto: ReviewPartReturnRequestDto, actor: PartCustodyActor) {
    if (actor.role !== Role.SERVICE_MANAGER) {
      throw new ForbiddenException('Chỉ Quản lý dịch vụ được phân công kho mới được xác nhận hoàn trả.');
    }

    const reviewEvidence = (dto.evidenceUrls ?? []).map(u => u.trim()).filter(Boolean);

    return this.dataSource.transaction(async (manager) => {
      const returnReq = await manager.findOne(PartReturnRequest, {
        where: { id: requestRowId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!returnReq) throw new NotFoundException('Không tìm thấy yêu cầu hoàn trả linh kiện.');
      if (returnReq.status !== 'PENDING') {
        throw new ConflictException('Yêu cầu hoàn trả này đã được xử lý trước đó.');
      }

      if (dto.acceptedQty < 0 || dto.acceptedQty > returnReq.declaredQty) {
        throw new BadRequestException(
          `Số lượng thực nhận (${dto.acceptedQty}) phải từ 0 đến ${returnReq.declaredQty}.`,
        );
      }

      const rejectedQty = returnReq.declaredQty - dto.acceptedQty;
      const reason = dto.rejectionReason?.trim() || null;
      if (rejectedQty > 0 && (!reason || reason.length < 5)) {
        throw new BadRequestException('Vui lòng nhập lý do từ chối hoặc chênh lệch (tối thiểu 5 ký tự).');
      }

      const order = await manager.findOne(ServiceOrder, {
        where: { id: returnReq.serviceOrderId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!order) throw new NotFoundException('Không tìm thấy đơn sửa chữa.');

      await lockCustodyTechnician(manager, returnReq.technicianId);
      await manager.findOne(PartRequest, {
        where: { id: returnReq.partRequestId },
        lock: { mode: 'pessimistic_write' },
      });

      const allocation = await manager.findOne(WarehouseAllocation, {
        where: { partRequestId: returnReq.partRequestId },
        lock: { mode: 'pessimistic_write' },
      });
      const assignedWarehouseId = returnReq.warehouseId ?? allocation?.warehouseId ?? null;
      if (assignedWarehouseId) {
        const warehouse = await manager.findOne(Warehouse, { where: { id: assignedWarehouseId } });
        if (!warehouse || warehouse.responsibleUserId !== actor.id) {
          throw new ForbiddenException('Bạn không quản lý kho của yêu cầu hoàn trả này.');
        }
      }

      const custody = await manager.findOne(PartCustody, {
        where: { id: returnReq.custodyId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!custody) throw new NotFoundException('Không tìm thấy dữ liệu trách nhiệm linh kiện.');

      const mergedEvidence = [...new Set([...(returnReq.evidenceUrls ?? []), ...reviewEvidence])];
      const nextCondition = dto.condition ?? returnReq.condition ?? (dto.acceptedQty > 0 ? 'GOOD' : null);
      const nextStatus: PartReturnRequestStatus =
        dto.acceptedQty === 0
          ? 'REJECTED'
          : dto.acceptedQty === returnReq.declaredQty
            ? 'ACCEPTED'
            : 'PARTIALLY_ACCEPTED';

      // The accepted quantity goes into the custody ledger and, for undamaged parts, back into the warehouse stock.
      // Any rejectedQty remains inside custody.state.outstandingQty as technician responsibility.
      let stockUpdated = false;
      if (dto.acceptedQty > 0) {
        if (dto.acceptedQty > custody.state.outstandingQty) {
          throw new ConflictException(
            `Số lượng nhận (${dto.acceptedQty}) vượt quá số lượng còn phải trả (${custody.state.outstandingQty}).`,
          );
        }
        let version = custody.state.version;
        const pendingLegacyDecl =
          custody.state.declarations.reduce((s, d) => s + d.quantity, 0) -
          custody.state.managerAcceptedQty;
        if (pendingLegacyDecl < dto.acceptedQty) {
          const neededDeclare = dto.acceptedQty - Math.max(0, pendingLegacyDecl);
          const declRes = await this.custody.executeWithManager(
            manager,
            custody.partRequestItemId,
            {
              kind: 'declare_return',
              partRequestId: custody.partRequestId,
              partRequestItemId: custody.partRequestItemId,
              quantity: neededDeclare,
              expectedVersion: version,
              idempotencyKey: `rr-decl:${returnReq.id}`,
              reason: returnReq.technicianNote || 'Khai báo qua yêu cầu hoàn trả',
            },
            { id: returnReq.technicianId, role: Role.TECHNICIAN },
            order,
          );
          version = declRes.row.state.version;
        }

        const ledgerCondition = nextCondition === 'DAMAGED' ? 'DAMAGED' : 'GOOD';
        const accepted = await this.custody.executeWithManager(
          manager,
          custody.partRequestItemId,
          {
            kind: 'accept_return',
            partRequestId: custody.partRequestId,
            partRequestItemId: custody.partRequestItemId,
            quantity: dto.acceptedQty,
            condition: ledgerCondition,
            evidenceUrls: mergedEvidence,
            expectedVersion: version,
            idempotencyKey: `rr-acpt:${returnReq.id}`,
            reason: dto.reviewNote?.trim() || reason || 'SM xác nhận nhận linh kiện hoàn trả',
          },
          actor,
          order,
        );
        // Received parts go back on the warehouse shelf (W2); a damaged unit is not sellable stock.
        if (ledgerCondition !== 'DAMAGED' && !accepted.replayed) {
          const item = await manager.findOne(PartRequestItem, { where: { id: custody.partRequestItemId, partRequestId: custody.partRequestId } });
          if (!item) throw new NotFoundException('Không tìm thấy dòng linh kiện của yêu cầu.');
          await this.warehouseFulfillment?.restockReturn(manager, custody.partRequestId, item, {
            quantity: dto.acceptedQty, expectedVersion: accepted.row.state.version, idempotencyKey: `rr-rstk:${returnReq.id}`,
          }, actor);
          stockUpdated = true;
        }
      }

      const now = new Date();
      returnReq.acceptedQty = dto.acceptedQty;
      returnReq.rejectedQty = rejectedQty;
      returnReq.status = nextStatus;
      returnReq.condition = nextCondition;
      returnReq.rejectionReason = rejectedQty > 0 ? reason : null;
      returnReq.reviewNote = dto.reviewNote?.trim() || null;
      returnReq.evidenceUrls = mergedEvidence;
      returnReq.reviewedByUserId = actor.id;
      returnReq.reviewedAt = now;
      const saved = await manager.save(PartReturnRequest, returnReq);

      if (this.auditLog) {
        await this.auditLog.logWithManagerStrict(manager, {
          actorUserId: actor.id,
          actorRole: actor.role,
          action: 'PART_RETURN_REQUEST_REVIEWED',
          resourceType: 'part_return_request',
          resourceId: saved.id,
          before: { status: 'PENDING' },
          after: {
            status: saved.status,
            declaredQty: saved.declaredQty,
            acceptedQty: saved.acceptedQty,
            rejectedQty: saved.rejectedQty,
            condition: saved.condition,
            rejectionReason: saved.rejectionReason,
            evidenceUrls: saved.evidenceUrls,
            warehouseId: saved.warehouseId,
            stockUpdated,
          },
        });
      }

      const notifMsg =
        nextStatus === 'ACCEPTED'
          ? `Quản lý đã xác nhận nhận đủ ${saved.acceptedQty} "${saved.partNameSnapshot}".`
          : nextStatus === 'PARTIALLY_ACCEPTED'
            ? `Quản lý nhận ${saved.acceptedQty}/${saved.declaredQty} "${saved.partNameSnapshot}", từ chối ${saved.rejectedQty} (Lý do: ${saved.rejectionReason}). Số lượng bị từ chối vẫn thuộc trách nhiệm hoàn trả của bạn.`
            : `Quản lý từ chối nhận ${saved.declaredQty} "${saved.partNameSnapshot}" (Lý do: ${saved.rejectionReason}). Linh kiện này vẫn thuộc trách nhiệm hoàn trả của bạn.`;

      await manager.insert(Notification, {
        userId: saved.technicianId,
        title: nextStatus === 'REJECTED' ? 'Yêu cầu hoàn trả linh kiện bị từ chối' : 'Kết quả xác nhận hoàn trả linh kiện',
        message: notifMsg,
        type: 'PART_RETURN_REVIEWED',
        referenceId: saved.id,
        referenceType: 'PART_RETURN_REQUEST',
        isRead: false,
      });

      return this.enrichSingle(manager, saved);
    });
  }

  async listReturnRequests(query: ListPartReturnRequestsQueryDto, actor: PartCustodyActor) {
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
      conditions.push(`r.technician_id = $${params.length}`);
    } else if (actor.role === Role.SERVICE_MANAGER) {
      params.push(actor.id);
      conditions.push(`(w.responsible_user_id = $${params.length} OR r.warehouse_id IS NULL)`);
    }

    if (query.status && query.status !== 'ALL') {
      params.push(query.status);
      conditions.push(`r.status = $${params.length}`);
    }
    if (query.warehouseId && actor.role === Role.ADMIN) {
      params.push(query.warehouseId);
      conditions.push(`r.warehouse_id = $${params.length}`);
    }
    if (query.orderId) {
      params.push(query.orderId);
      conditions.push(`r.service_order_id = $${params.length}`);
    }
    if (query.technicianId && actor.role !== Role.TECHNICIAN) {
      params.push(query.technicianId);
      conditions.push(`r.technician_id = $${params.length}`);
    }
    if (query.search?.trim()) {
      params.push(`%${query.search.trim().toLowerCase()}%`);
      conditions.push(
        `(LOWER(r.part_name_snapshot) LIKE $${params.length} OR LOWER(COALESCE(tech.full_name, '')) LIKE $${params.length} OR LOWER(COALESCE(tech.phone_number, '')) LIKE $${params.length} OR LOWER(r.part_request_id::text) LIKE $${params.length})`,
      );
    }

    const baseFrom = `
      FROM part_return_requests r
      JOIN part_custodies c ON c.id = r.custody_id
      LEFT JOIN warehouses w ON w.id = r.warehouse_id
      LEFT JOIN users tech ON tech.id = r.technician_id
      LEFT JOIN users rev ON rev.id = r.reviewed_by_user_id`;

    const scopeWhere = actor.role === Role.TECHNICIAN
      ? 'r.technician_id = $1'
      : actor.role === Role.SERVICE_MANAGER
        ? '(w.responsible_user_id = $1 OR r.warehouse_id IS NULL)'
        : '1=1';
    const scopeParams = actor.role === Role.ADMIN ? [] : [actor.id];

    const whereClause = conditions.join(' AND ');
    const limitIdx = params.length + 1;
    const offsetIdx = params.length + 2;

    const [rows, countRows, summaryRows] = await Promise.all([
      manager.query(
        `SELECT r.id, r.custody_id AS "custodyId", r.service_order_id AS "serviceOrderId",
                r.part_request_id AS "partRequestId", r.part_request_item_id AS "partRequestItemId",
                r.warehouse_id AS "warehouseId", r.technician_id AS "technicianId",
                r.part_name_snapshot AS "partNameSnapshot",
                r.issued_qty AS "issuedQty", r.used_qty AS "usedQty", r.return_due_qty AS "returnDueQty",
                r.declared_qty AS "declaredQty", r.accepted_qty AS "acceptedQty", r.rejected_qty AS "rejectedQty",
                r.status, r.condition, r.rejection_reason AS "rejectionReason",
                r.technician_note AS "technicianNote", r.review_note AS "reviewNote",
                r.evidence_urls AS "evidenceUrls",
                r.reviewed_by_user_id AS "reviewedByUserId", r.reviewed_at AS "reviewedAt",
                r.created_at AS "createdAt",
                (c.state->>'outstandingQty')::int AS "custodyOutstandingQty",
                (c.state->>'version')::int AS "custodyVersion",
                c.return_due_at AS "returnDueAt",
                w.name AS "warehouseName",
                tech.full_name AS "technicianName", tech.phone_number AS "technicianPhone",
                rev.full_name AS "reviewedByName"
         ${baseFrom}
         WHERE ${whereClause}
         ORDER BY CASE r.status WHEN 'PENDING' THEN 0 WHEN 'PARTIALLY_ACCEPTED' THEN 1 WHEN 'REJECTED' THEN 2 ELSE 3 END ASC, r.created_at DESC
         LIMIT $${limitIdx} OFFSET $${offsetIdx}`,
        [...params, pageSize, (page - 1) * pageSize],
      ),
      manager.query(`SELECT COUNT(*)::int AS total ${baseFrom} WHERE ${whereClause}`, params),
      manager.query(
        `SELECT
           COUNT(*) FILTER (WHERE r.status = 'PENDING')::int AS "pendingCount",
           COUNT(*) FILTER (WHERE r.status = 'ACCEPTED')::int AS "acceptedCount",
           COUNT(*) FILTER (WHERE r.status = 'PARTIALLY_ACCEPTED')::int AS "partiallyAcceptedCount",
           COUNT(*) FILTER (WHERE r.status = 'REJECTED')::int AS "rejectedCount"
         FROM part_return_requests r
         LEFT JOIN warehouses w ON w.id = r.warehouse_id
         WHERE ${scopeWhere}`,
        scopeParams,
      ),
    ]);

    return {
      data: (rows as Array<Record<string, any>>).map(row => this.serializeRow(row)),
      meta: {
        total: Number(countRows[0]?.total ?? 0),
        page,
        pageSize,
        summary: {
          pendingCount: Number(summaryRows[0]?.pendingCount ?? 0),
          acceptedCount: Number(summaryRows[0]?.acceptedCount ?? 0),
          partiallyAcceptedCount: Number(summaryRows[0]?.partiallyAcceptedCount ?? 0),
          rejectedCount: Number(summaryRows[0]?.rejectedCount ?? 0),
        },
      },
    };
  }

  private async enrichSingle(manager: EntityManager, reqRow: PartReturnRequest) {
    const rows = await manager.query(
      `SELECT r.id, r.custody_id AS "custodyId", r.service_order_id AS "serviceOrderId",
              r.part_request_id AS "partRequestId", r.part_request_item_id AS "partRequestItemId",
              r.warehouse_id AS "warehouseId", r.technician_id AS "technicianId",
              r.part_name_snapshot AS "partNameSnapshot",
              r.issued_qty AS "issuedQty", r.used_qty AS "usedQty", r.return_due_qty AS "returnDueQty",
              r.declared_qty AS "declaredQty", r.accepted_qty AS "acceptedQty", r.rejected_qty AS "rejectedQty",
              r.status, r.condition, r.rejection_reason AS "rejectionReason",
              r.technician_note AS "technicianNote", r.review_note AS "reviewNote",
              r.evidence_urls AS "evidenceUrls",
              r.reviewed_by_user_id AS "reviewedByUserId", r.reviewed_at AS "reviewedAt",
              r.created_at AS "createdAt",
              (c.state->>'outstandingQty')::int AS "custodyOutstandingQty",
              (c.state->>'version')::int AS "custodyVersion",
              c.return_due_at AS "returnDueAt",
              w.name AS "warehouseName",
              tech.full_name AS "technicianName", tech.phone_number AS "technicianPhone",
              rev.full_name AS "reviewedByName"
       FROM part_return_requests r
       JOIN part_custodies c ON c.id = r.custody_id
       LEFT JOIN warehouses w ON w.id = r.warehouse_id
       LEFT JOIN users tech ON tech.id = r.technician_id
       LEFT JOIN users rev ON rev.id = r.reviewed_by_user_id
       WHERE r.id = $1`,
      [reqRow.id],
    ) as Array<Record<string, any>>;
    return this.serializeRow(rows[0] ?? reqRow);
  }

  private serializeRow(row: Record<string, any>): Record<string, any> {
    const returnDueAt = row.returnDueAt ? new Date(row.returnDueAt).toISOString() : null;
    const outstanding = Number(row.custodyOutstandingQty ?? 0);
    return {
      ...row,
      partRequestCode: `PR-${String(row.partRequestId).slice(0, 8).toUpperCase()}`,
      evidenceUrls: Array.isArray(row.evidenceUrls) ? row.evidenceUrls : [],
      returnDueAt,
      isOverdue: Boolean(returnDueAt && outstanding > 0 && new Date(returnDueAt).getTime() <= Date.now()),
      reviewedAt: row.reviewedAt ? new Date(row.reviewedAt).toISOString() : null,
      createdAt: row.createdAt ? new Date(row.createdAt).toISOString() : new Date().toISOString(),
    };
  }
}
