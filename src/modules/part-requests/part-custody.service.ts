import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException, Optional, ServiceUnavailableException } from '@nestjs/common';
import { WarehouseFulfillmentService } from './warehouse-fulfillment.service';
import { Warehouse } from '../warehouses/entities';
import { createHash, randomUUID } from 'crypto';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { DataSource, EntityManager, In } from 'typeorm';
import { AuditLog } from '../audit-log/entities/audit-log.entity';
import { AccountStatus, PartRequestStatus, PartRequestType, PartSource, PartUsageStatus, Role, ServiceOrderStatus } from '../../shared/enums';
import { MAX_PAGE_SIZE } from '../../shared/constants';
import { Notification } from '../notifications/entities/notification.entity';
import { Invoice } from '../service-orders/entities/invoice.entity';
import { ServiceOrder } from '../service-orders/entities/service-order.entity';
import { Booking } from '../bookings/entities/booking.entity';
import { verifiedOnsiteInterruption } from '../service-orders/onsite-interruption';
import { TechnicianAssignment } from '../service-orders/entities/technician-assignment.entity';
import { User } from '../users/entities/user.entity';
import { PartCustody, PartCustodyEntry } from './entities/part-custody.entity';
import { PartReturnViolation } from './entities/part-return-violation.entity';
import { BusinessConfigService } from '../system-config/business-config.service';
import { PartRequest } from './entities/part-request.entity';
import { PartRequestItem } from './entities/part-request-item.entity';
import { applyCustodyCommand, createPartCustodySnapshot, PartCustodyRuleError } from './part-custody.rules';
import { LegacyManualReviewEvent, LegacyManualReviewRecord, PartCustodyActor, PartCustodyCommand } from './part-custody.types';
import { LegacyManualReviewDto } from './dto/legacy-manual-review.dto';
import { custodyActivation, custodyTrackingEnabled, lockCustodyTechnician, partReturnsTrackingEnabled } from './part-custody.policy';
import { PartReturnDiscrepancyDto, PartReturnDto } from './dto/part-return.dto';
import { MY_RETURN_GROUPS, MyReturnGroupFilter, RETURN_GROUP_SQL } from './part-return-groups';

type Usage = { usedQty?: number; expectedVersion?: number; idempotencyKey?: string; usageStatus?: PartUsageStatus };

type LegacyManualReviewQueryRow = {
  partRequestItemId: string;
  partRequestId: string;
  partCatalogId: string | null;
  partNameSnapshot: string;
  issuedQty: number | string;
  orderId: string;
  technicianId: string;
  requestType: PartRequestType;
  requestStatus: PartRequestStatus;
  handedOverAt: Date | string;
};

@Injectable()
export class PartCustodyService {
  constructor(
    private readonly dataSource: DataSource,
    @Optional() private readonly warehouseFulfillment?: WarehouseFulfillmentService,
    @Optional() private readonly configService?: BusinessConfigService,
  ) {}

  /** Legacy QR receive or W2 physical SM issue; caller supplies its physical timestamp in the same transaction. */
  async enrollHandover(manager: EntityManager, request: PartRequest, order: ServiceOrder): Promise<void> {
    const activation = await custodyActivation(manager);
    if (!activation || !request.receivedAt || request.receivedAt <= activation.activatedAt! ||
        [ServiceOrderStatus.COMPLETED, ServiceOrderStatus.CANCELLED].includes(order.status) ||
        order.completionRequestedAt || await manager.findOne(Invoice, { where: { serviceOrderId: order.id } })) return;
    // Existing work stays legacy, even if its first physical handover happens after cutover.
    const trackingOnly = partReturnsTrackingEnabled();
    if (trackingOnly && (!(order.createdAt instanceof Date) || !Number.isFinite(order.createdAt.getTime()) || order.createdAt <= activation.activatedAt!)) return;
    await lockCustodyTechnician(manager, request.technicianId);
    for (const item of request.items) {
      if (item.partSource !== PartSource.FIXHOME) continue;
      const row = manager.create(PartCustody, {
        trackingOnly,
        serviceOrderId: order.id, partRequestId: request.id, partRequestItemId: item.id,
        technicianId: request.technicianId, partNameSnapshot: item.partNameSnapshot,
        cohortActivatedAt: activation.activatedAt!, handedOverAt: request.receivedAt,
        state: createPartCustodySnapshot({
          serviceOrderId: order.id, partRequestId: request.id, partRequestItemId: item.id,
          requestType: request.requestType, additionalCostId: request.additionalCostId ?? null,
          ...(request.quotationId ? { quotationId: request.quotationId } : {}),
          partCatalogId: item.partCatalogId ?? null, source: item.partSource,
          originalCustodianTechnicianId: request.technicianId, issuedQty: item.quantity,
          usedQty: 0, serviceOrderStatus: order.status, invoiceFrozen: false,
        }),
      });
      await manager.save(PartCustody, row);
    }
  }

  private async requireActive(manager: EntityManager): Promise<void> {
    // The DB switch stops NEW handovers, never reads/receipts of persisted debt.
    if (partReturnsTrackingEnabled()) return;
    if (!await custodyActivation(manager)) throw new ServiceUnavailableException('Chức năng trả linh kiện chưa được mở.');
  }

  /** Quantity of each custody line still waiting in a PENDING return request (not in the ledger until the manager reviews it). */
  private async pendingRequestQtyMap(manager: EntityManager, rows: PartCustody[]): Promise<Map<string, number>> {
    if (!rows.length) return new Map();
    const found = await manager.query(
      `SELECT custody_id AS "id", SUM(declared_qty)::int AS qty FROM part_return_requests
        WHERE status = 'PENDING' AND custody_id = ANY($1::uuid[]) GROUP BY custody_id`,
      [rows.map(row => row.id)],
    ) as Array<{ id: string; qty: number | string }>;
    return new Map(found.map(row => [row.id, Number(row.qty)]));
  }

  public view(row: PartCustody, pendingRequestQty = 0): Record<string, unknown> {
    const s = row.state;
    const declaredQty = s.declarations.reduce((sum, d) => sum + d.quantity, 0);
    const discrepancies = s.events.filter(event => event.type === 'DISCREPANCY');
    const returnedGoodQty = s.returnedGoodQty ?? s.managerAcceptedQty;
    const returnedDamagedQty = s.returnedDamagedQty ?? 0;
    const compensatedQty = s.compensatedQty ?? 0;
    const returnDueAt = row.returnDueAt ? new Date(row.returnDueAt).toISOString() : null;
    const isOverdue = Boolean(
      row.trackingOnly &&
      s.outstandingQty > 0 &&
      row.returnDueAt &&
      new Date(row.returnDueAt).getTime() <= Date.now(),
    );
    return {
      id: row.id, orderId: row.serviceOrderId, partRequestId: row.partRequestId,
      partRequestItemId: row.partRequestItemId, technicianId: row.technicianId, partNameSnapshot: row.partNameSnapshot,
      issuedQty: s.issuedQty, usedQty: s.usedQty, returnDueQty: s.returnDueQty,
      declaredQty, pendingRequestQty, managerAcceptedQty: s.managerAcceptedQty,
      returnedGoodQty, returnedDamagedQty, compensatedQty,
      outstandingQty: s.outstandingQty, version: s.version,
      trackingOnly: row.trackingOnly, blocksNewWork: row.trackingOnly && s.outstandingQty > 0,
      returnDueAt,
      reminderSentAt: row.reminderSentAt ? new Date(row.reminderSentAt).toISOString() : null,
      isOverdue,
      usageRecorded: s.events.some(event => event.type === 'USAGE_RECORDED'),
      discrepancies: discrepancies.map(event => ({ declaredQty: event.declaredQty, observedQty: event.observedQty, occurredAt: event.occurredAt })),
      returnStatus: s.returnDueQty === 0 ? 'not_required' : s.outstandingQty === 0 ? 'received' : discrepancies.length ? 'exception' : s.managerAcceptedQty > 0 || compensatedQty > 0 ? 'partially_received'
        : declaredQty > 0 || pendingRequestQty > 0 ? 'declared' : 'outstanding',
      cohortActivatedAt: new Date(row.cohortActivatedAt).toISOString(), handedOverAt: new Date(row.handedOverAt).toISOString(),
      receipts: s.receipts.map(r => ({
        quantity: r.quantity,
        condition: r.condition ?? 'GOOD',
        evidenceUrls: r.evidenceUrls ?? [],
        actorUserId: r.actorUserId,
        acceptedAt: r.acceptedAt,
      })),
      compensations: (s.compensations ?? []).map(c => ({
        quantity: c.quantity,
        resolutionType: c.resolutionType,
        actorUserId: c.actorUserId,
        compensatedAt: c.compensatedAt,
        reason: c.reason ?? null,
        evidenceUrls: c.evidenceUrls ?? [],
      })),
    };
  }

  async byOrder(orderId: string, actor: PartCustodyActor): Promise<Record<string, unknown>[]> {
    if (![Role.TECHNICIAN, Role.SERVICE_MANAGER, Role.ADMIN].includes(actor.role as Role)) throw new ForbiddenException();
    const manager = this.dataSource.manager;
    await this.requireActive(manager);
    const rows = await manager.find(PartCustody, { where: { serviceOrderId: orderId }, order: { handedOverAt: 'ASC', id: 'ASC' } });
    const pendingQty = await this.pendingRequestQtyMap(manager, rows);
    if ([Role.SERVICE_MANAGER, Role.ADMIN].includes(actor.role as Role)) return rows.map(row => this.view(row, pendingQty.get(row.id)));
    const owned = rows.filter(row => row.technicianId === actor.id);
    if (rows.length && !owned.length) throw new ForbiddenException('Bạn không có quyền xem nội dung này.');
    if (!rows.length && !await manager.findOne(TechnicianAssignment, { where: { serviceOrderId: orderId, technicianId: actor.id, isActive: true } })) {
      const order = await manager.findOneBy(ServiceOrder, { id: orderId });
      const booking = order && await manager.findOneBy(Booking, { id: order.bookingId });
      const proof = order && booking && await verifiedOnsiteInterruption(manager, order, booking);
      if (!proof?.workStopped || proof.assignment.technicianId !== actor.id) throw new ForbiddenException();
      // Absence of custody is not proof of warehouse return (including legacy handovers).
      // This grants no mutation authority and exposes no other technician's records.
      return [{ orderId, receiptState: 'UNKNOWN', returnStatus: 'unknown' }];
    }
    return owned.map(row => this.view(row, pendingQty.get(row.id)));
  }

  /** Service Manager / Admin: byOrder for several orders in one read; every asked order is a key, empty when it has none. */
  async byOrders(orderIds: string[], actor: PartCustodyActor): Promise<Record<string, Record<string, unknown>[]>> {
    if (![Role.SERVICE_MANAGER, Role.ADMIN].includes(actor.role as Role)) throw new ForbiddenException();
    const manager = this.dataSource.manager;
    await this.requireActive(manager);
    const rows = orderIds.length
      ? await manager.find(PartCustody, { where: { serviceOrderId: In(orderIds) }, order: { handedOverAt: 'ASC', id: 'ASC' } })
      : [];
    const out: Record<string, Record<string, unknown>[]> = Object.fromEntries(orderIds.map(id => [id, []]));
    const pendingQty = await this.pendingRequestQtyMap(manager, rows);
    for (const row of rows) out[row.serviceOrderId]?.push(this.view(row, pendingQty.get(row.id)));
    return out;
  }

  async pending(actor: PartCustodyActor): Promise<Record<string, unknown>[]> {
    if (![Role.SERVICE_MANAGER, Role.TECHNICIAN, Role.ADMIN].includes(actor.role as Role)) throw new ForbiddenException();
    await this.requireActive(this.dataSource.manager);
    const query = this.dataSource.manager.createQueryBuilder(PartCustody, 'c')
      .where("(c.state->>'outstandingQty')::int > 0");
    if (actor.role === Role.TECHNICIAN) query.andWhere('c.technicianId = :technicianId', { technicianId: actor.id });
    // BUG DETECTOR 81: a W2 return goes back to the warehouse it came from; only that
    // warehouse's manager sees it (receiving it is already refused to anyone else).
    // Returns with no W2 allocation stay every manager's work.
    if (actor.role === Role.SERVICE_MANAGER) query.andWhere(`NOT EXISTS (
      SELECT 1 FROM part_request_items ri
      JOIN part_request_warehouse_allocations wa ON wa.part_request_id = ri.part_request_id
      JOIN warehouses w ON w.id = wa.warehouse_id
      WHERE ri.id = c.part_request_item_id AND w.responsible_user_id <> :managerId)`, { managerId: actor.id });
    // Returns declared and not yet received come first (BUG DETECTOR 10), so the cap never hides
    // what the manager has to receive behind parts still held and not declared.
    const rows = await query
      .orderBy("((SELECT COALESCE(SUM((d->>'quantity')::int), 0) FROM jsonb_array_elements(COALESCE(c.state->'declarations', '[]'::jsonb)) d) > (c.state->>'managerAcceptedQty')::int OR EXISTS (SELECT 1 FROM part_return_requests r WHERE r.custody_id = c.id AND r.status = 'PENDING'))", 'DESC')
      .addOrderBy('c.handedOverAt', 'ASC').addOrderBy('c.id', 'ASC').take(100).getMany();
    // Whether a return goes back into a warehouse's stock (W2) is read for the whole page in one
    // query, so the manager's queue does not ask the allocation endpoint once per request.
    const requestIds = [...new Set(rows.map(row => row.partRequestId))];
    const allocRows = requestIds.length
      ? await this.dataSource.manager.query(
        `SELECT wa.part_request_id AS "partRequestId", wa.warehouse_id AS "warehouseId", w.name AS "warehouseName"
         FROM part_request_warehouse_allocations wa
         LEFT JOIN warehouses w ON w.id = wa.warehouse_id
         WHERE wa.part_request_id = ANY($1::uuid[])`,
        [requestIds],
      ) as Array<{ partRequestId: string; warehouseId?: string | null; warehouseName?: string | null }>
      : [];
    const allocByReq = new Map(allocRows.map(row => [row.partRequestId, row]));
    const pendingQty = await this.pendingRequestQtyMap(this.dataSource.manager, rows);
    return rows.map(row => {
      const alloc = allocByReq.get(row.partRequestId);
      return {
        ...this.view(row, pendingQty.get(row.id)),
        warehouseAllocated: Boolean(alloc),
        ...(alloc?.warehouseId ? { warehouseId: alloc.warehouseId } : {}),
        ...(alloc?.warehouseName ? { warehouseName: alloc.warehouseName } : {}),
      };
    });
  }

  /**
   * Parts the technician has fully settled (nothing left to return), for the "Đã hoàn tất"
   * counter. One aggregate query; the pending list only carries open custody rows.
   */
  async completedQty(actor: PartCustodyActor): Promise<number> {
    if (actor.role !== Role.TECHNICIAN) throw new ForbiddenException();
    const rows = await this.dataSource.manager.query(
      `SELECT COALESCE(SUM((state->>'issuedQty')::int), 0)::int AS total FROM part_custodies
        WHERE technician_id = $1 AND (state->>'outstandingQty')::int = 0`,
      [actor.id],
    ) as Array<{ total: number | string }>;
    const total = Number(rows?.[0]?.total ?? 0);
    return Number.isSafeInteger(total) && total > 0 ? total : 0;
  }

  /**
   * Technician's "Linh kiện cần trả" page, one group at a time (BUG DETECTOR 302): the rows of
   * `status`, paged, plus the counters of every group from ONE aggregate query. Quantities are part
   * units: completed counts the units issued (as completedQty always did), the open groups the
   * units still held (outstandingQty); `rows` is custody lines, `orders` the jobs touched.
   */
  async mineByGroup(actor: PartCustodyActor, status: MyReturnGroupFilter, page: number, pageSize: number) {
    if (actor.role !== Role.TECHNICIAN) throw new ForbiddenException();
    const manager = this.dataSource.manager;
    await this.requireActive(manager);
    const counted = await manager.query(
      `SELECT COALESCE(x.g, 'all') AS g, COALESCE(SUM(x.qty), 0)::int AS qty, COUNT(*)::int AS rows,
          COUNT(DISTINCT x.order_id)::int AS orders
        FROM (SELECT ${RETURN_GROUP_SQL} AS g, (CASE WHEN ${RETURN_GROUP_SQL} = 'completed' THEN (c.state->>'issuedQty')::int ELSE (c.state->>'outstandingQty')::int END) AS qty, c.service_order_id AS order_id
          FROM part_custodies c WHERE c.technician_id = $1) x
        GROUP BY GROUPING SETS ((x.g), ())`,
      [actor.id],
    ) as Array<{ g: string; qty: number | string; rows: number | string; orders: number | string }>;
    const groups = Object.fromEntries([...MY_RETURN_GROUPS, 'exception', 'all'].map(g => {
      const row = counted.find(r => r.g === g);
      return [g, { qty: Number(row?.qty ?? 0), rows: Number(row?.rows ?? 0), orders: Number(row?.orders ?? 0) }];
    })) as Record<MyReturnGroupFilter | 'exception', { qty: number; rows: number; orders: number }>;
    const total = groups[status].rows;
    const query = manager.createQueryBuilder(PartCustody, 'c').where('c.technicianId = :technicianId', { technicianId: actor.id });
    if (status !== 'all') query.andWhere(`${RETURN_GROUP_SQL} = :group`, { group: status });
    const rows = total > (page - 1) * pageSize
      ? await query
        .orderBy(`CASE ${RETURN_GROUP_SQL} WHEN 'exception' THEN 0 WHEN 'need_declare' THEN 1 WHEN 'awaiting_manager' THEN 2 ELSE 3 END`, 'ASC')
        .addOrderBy('c.handedOverAt', 'DESC').addOrderBy('c.id', 'ASC')
        .skip((page - 1) * pageSize).take(pageSize).getMany()
      : [];
    const pendingQty = await this.pendingRequestQtyMap(manager, rows);
    return {
      data: rows.map(row => this.view(row, pendingQty.get(row.id))),
      meta: {
        status, page, pageSize, total,
        needDeclareQty: groups.need_declare.qty, awaitingManagerQty: groups.awaiting_manager.qty,
        completedQty: groups.completed.qty, exceptionQty: groups.exception.qty,
        groups,
      },
    };
  }

  /**
   * SM-only, read-only review of FixHome parts received before custody
   * enrollment. The item join is exact and the anti-join is the same primary
   * key used by the custody ledger. Legacy records have no physical return
   * ledger, so quantities stay unknown instead of being guessed from usage,
   * request status or an empty custody queue. No order, request or ledger row
   * is written.
   */
  async legacyManualReview(
    actor: PartCustodyActor,
    page = 1,
    pageSize = 20,
  ): Promise<{ data: LegacyManualReviewRecord[]; total: number; page: number; pageSize: number }> {
    if (actor.role !== Role.SERVICE_MANAGER) throw new ForbiddenException();
    const manager = this.dataSource.manager;
    // The custody schema is only guaranteed when the feature is active.
    await this.requireActive(manager);
    const safePage = Number.isSafeInteger(Number(page)) && Number(page) > 0 ? Number(page) : 1;
    const safePageSize = Number.isSafeInteger(Number(pageSize)) && Number(pageSize) > 0
      ? Math.min(MAX_PAGE_SIZE, Number(pageSize))
      : 20;
    const qb = manager.createQueryBuilder(PartRequestItem, 'i')
      .innerJoin(PartRequest, 'r', 'r.id = i.part_request_id')
      .where('NOT EXISTS (SELECT 1 FROM part_custodies c WHERE c.part_request_item_id = i.id)')
      .andWhere('i.part_source = :partSource', { partSource: PartSource.FIXHOME })
      .andWhere('r.received_at IS NOT NULL')
      // RECEIVED carries the handover; COMPLETED and CANCELLED only qualify
      // when a durable received_at remains, never as proof of warehouse return.
      .andWhere('r.status IN (:...statuses)', {
        statuses: [PartRequestStatus.RECEIVED, PartRequestStatus.COMPLETED, PartRequestStatus.CANCELLED],
      });
    const total = await qb.getCount();
    const rows = await qb
      .select([
        'i.id AS "partRequestItemId"',
        'i.part_request_id AS "partRequestId"',
        'i.part_catalog_id AS "partCatalogId"',
        'i.part_name_snapshot AS "partNameSnapshot"',
        'i.quantity AS "issuedQty"',
        'r.service_order_id AS "orderId"',
        'r.technician_id AS "technicianId"',
        'r.request_type AS "requestType"',
        'r.status AS "requestStatus"',
        'r.received_at AS "handedOverAt"',
      ])
      .orderBy('r.received_at', 'ASC')
      .addOrderBy('i.id', 'ASC')
      .offset((safePage - 1) * safePageSize)
      .limit(safePageSize)
      .getRawMany<LegacyManualReviewQueryRow>();
    const audits = rows.length ? await manager.find(AuditLog, { where: {
      action: 'SM_LEGACY_PARTS_MANUAL_REVIEW', resourceType: 'part_request_item',
      resourceId: In(rows.map(row => row.partRequestItemId)),
    } }) : [];
    return {
      data: rows.map(row => ({
        kind: 'legacy_manual_review' as const,
        receiptState: 'UNKNOWN' as const,
        orderId: row.orderId,
        partRequestId: row.partRequestId,
        partRequestItemId: row.partRequestItemId,
        technicianId: row.technicianId,
        requestType: row.requestType,
        requestStatus: row.requestStatus,
        handedOverAt: new Date(row.handedOverAt).toISOString(),
        partCatalogId: row.partCatalogId ?? null,
        partNameSnapshot: row.partNameSnapshot,
        issuedQty: Number(row.issuedQty),
        ...this.legacyReviewView(this.legacyReviewEvents(audits.filter(audit => audit.resourceId === row.partRequestItemId), row).at(-1) ?? null),
      })),
      total,
      page: safePage,
      pageSize: safePageSize,
    };
  }

  private legacyReviewView(event: LegacyManualReviewEvent | null) {
    return { receiptState: 'UNKNOWN' as const, manualReviewState: event?.status ?? 'UNKNOWN' as const, lastManualReview: event };
  }

  private validateLegacyReview(body: LegacyManualReviewDto): LegacyManualReviewDto {
    const dto = plainToInstance(LegacyManualReviewDto, body);
    if (validateSync(dto, { whitelist: true, forbidNonWhitelisted: true }).length ||
        (dto.status === 'PHYSICALLY_VERIFIED' && !dto.evidenceReferenceId) ||
        (dto.observedQty !== undefined && (!dto.evidenceReferenceId || dto.status === 'INVESTIGATING')) ||
        Boolean(dto.correctsEventId) !== Boolean(dto.correctionReason)) {
      throw new BadRequestException('Nội dung xác minh chưa hợp lệ. Số lượng quan sát cần tham chiếu bằng chứng vật lý.');
    }
    return dto;
  }

  private legacyReviewEvents(audits: AuditLog[], source: Pick<LegacyManualReviewQueryRow, 'partRequestItemId' | 'partRequestId' | 'orderId' | 'technicianId'>): LegacyManualReviewEvent[] {
    const events = audits.map(audit => {
      const event = audit.after?.event as LegacyManualReviewEvent;
      if (audit.action !== 'SM_LEGACY_PARTS_MANUAL_REVIEW' || audit.resourceType !== 'part_request_item' ||
          audit.resourceId !== source.partRequestItemId || audit.actorRole !== Role.SERVICE_MANAGER ||
          !audit.actorUserId || !event || event.id !== audit.id || event.actorUserId !== audit.actorUserId ||
          event.actorRole !== Role.SERVICE_MANAGER || audit.after?.schemaVersion !== 1 ||
          !/^[a-f0-9]{64}$/.test(String(audit.after?.requestFingerprint)) ||
          !Number.isFinite(new Date(event.occurredAt).getTime()) ||
          !Number.isSafeInteger(event.version) ||
          ['partRequestItemId', 'partRequestId', 'orderId', 'technicianId'].some(key => event[key] !== source[key])) {
        throw new ConflictException('Lịch sử xác minh không khớp nguồn linh kiện.');
      }
      // Read back an explicit allowlist; never return arbitrary audit JSON.
      const { id, version, actorUserId, actorRole, occurredAt, orderId, technicianId, partRequestId, partRequestItemId,
        commandId, expectedVersion, status, reason, evidenceReferenceId, observedQty, correctsEventId, correctionReason } = event;
      const command = this.validateLegacyReview({ commandId, expectedVersion, status, reason,
        ...(evidenceReferenceId !== undefined ? { evidenceReferenceId } : {}),
        ...(observedQty !== undefined ? { observedQty } : {}),
        ...(correctsEventId !== undefined ? { correctsEventId, correctionReason } : {}) });
      return { ...command, id, version, actorUserId, actorRole, occurredAt, orderId, technicianId, partRequestId, partRequestItemId };
    }).sort((a, b) => a.version - b.version);
    const commands = new Set<string>();
    for (let i = 0; i < events.length; i++) {
      const event = events[i];
      const previous = events[i - 1];
      if (event.version !== i + 1 || event.expectedVersion !== i || commands.has(event.commandId) ||
          (previous && previous.status !== 'INVESTIGATING' && event.correctsEventId !== previous.id) ||
          (event.correctsEventId && event.correctsEventId !== previous?.id)) {
        throw new ConflictException('Lịch sử xác minh bị xung đột.');
      }
      commands.add(event.commandId);
    }
    return events;
  }

  /** Observation only. Request lock also serializes QR enrollment; no legacy backfill. */
  async reviewLegacyItem(itemId: string, body: LegacyManualReviewDto, actor: PartCustodyActor) {
    if (actor.role !== Role.SERVICE_MANAGER) throw new ForbiddenException();
    const dto = this.validateLegacyReview(body);
    itemId = itemId.toLowerCase();
    return this.dataSource.transaction(async manager => {
      await this.requireActive(manager);
      const reference = await manager.findOne(PartRequestItem, { where: { id: itemId } });
      if (!reference) throw new NotFoundException('Không tìm thấy linh kiện cần xác minh.');
      // Match existing request -> item lock order. No order mutation/assignment requirement.
      const request = await manager.findOne(PartRequest, { where: { id: reference.partRequestId }, lock: { mode: 'pessimistic_write' } });
      const item = await manager.findOne(PartRequestItem, { where: { id: itemId }, lock: { mode: 'pessimistic_write' } });
      if (!request || !item || item.partRequestId !== request.id || item.partSource !== PartSource.FIXHOME ||
          !(request.receivedAt instanceof Date) || !Number.isFinite(request.receivedAt.getTime()) ||
          ![PartRequestStatus.RECEIVED, PartRequestStatus.COMPLETED, PartRequestStatus.CANCELLED].includes(request.status) ||
          !await manager.findOne(ServiceOrder, { where: { id: request.serviceOrderId } }) ||
          await manager.findOne(PartCustody, { where: { partRequestItemId: itemId } })) {
        throw new ConflictException('Linh kiện không có đủ bằng chứng bàn giao legacy hoặc đã được theo dõi hoàn trả.');
      }
      const source = { partRequestItemId: item.id, partRequestId: request.id, orderId: request.serviceOrderId, technicianId: request.technicianId };
      // AuditLog is append-only. The locked original request/item serialize its
      // first insert and every subsequent read/insert, including an empty history.
      const audits = await manager.find(AuditLog, { where: { action: 'SM_LEGACY_PARTS_MANUAL_REVIEW',
        resourceType: 'part_request_item', resourceId: item.id } });
      const events = this.legacyReviewEvents(audits, source);
      // Fixed field order, normalized UUIDs; actor and exact original item are bound to replay.
      const fingerprint = createHash('sha256').update(JSON.stringify({ ...source, actorId: actor.id,
        commandId: dto.commandId, expectedVersion: dto.expectedVersion, status: dto.status, reason: dto.reason,
        evidenceReferenceId: dto.evidenceReferenceId, observedQty: dto.observedQty,
        correctsEventId: dto.correctsEventId, correctionReason: dto.correctionReason })).digest('hex');
      const prior = events.find(event => event.commandId === dto.commandId);
      if (prior) {
        if (audits.find(audit => audit.id === prior.id)?.after?.requestFingerprint !== fingerprint) {
          throw new ConflictException('Mã lệnh đã được dùng cho nội dung hoặc người xác minh khác.');
        }
        return this.legacyReviewView(prior);
      }
      const last = events.at(-1);
      if (dto.expectedVersion !== events.length ||
          (last && last.status !== 'INVESTIGATING' && dto.correctsEventId !== last.id) ||
          (dto.correctsEventId && dto.correctsEventId !== last?.id)) {
        throw new ConflictException('Xác minh đã thay đổi. Kết luận đã ghi cần đính chính có lý do và tham chiếu bản trước.');
      }
      const now = new Date();
      const event: LegacyManualReviewEvent = { ...dto, ...source, id: randomUUID(), version: events.length + 1,
        actorUserId: actor.id, actorRole: Role.SERVICE_MANAGER, occurredAt: now.toISOString() };
      // Insert directly: a failed durable audit MUST abort this command.
      await manager.insert(AuditLog, { id: event.id, actorUserId: actor.id, actorRole: actor.role,
        action: 'SM_LEGACY_PARTS_MANUAL_REVIEW', resourceType: 'part_request_item', resourceId: item.id,
        before: null, after: { schemaVersion: 1, requestFingerprint: fingerprint, event },
        createdAt: now, ip: null, userAgent: null });
      return this.legacyReviewView(event);
    });
  }

  async command(requestId: string, itemId: string, kind: 'declare_return' | 'accept_return' | 'report_discrepancy', body: PartReturnDto | PartReturnDiscrepancyDto, actor: PartCustodyActor): Promise<Record<string, unknown>> {
    if (actor.role !== (kind === 'declare_return' ? Role.TECHNICIAN : Role.SERVICE_MANAGER)) throw new ForbiddenException();
    return this.dataSource.transaction(async manager => {
      await this.requireActive(manager);
      const reference = await manager.findOne(PartCustody, { where: { partRequestItemId: itemId, partRequestId: requestId } });
      if (!reference || reference.partRequestId !== requestId) throw new NotFoundException('Không tìm thấy linh kiện cần trả.');
      if (kind === 'declare_return' && reference.technicianId !== actor.id) throw new ForbiddenException();
      const order = await manager.findOne(ServiceOrder, { where: { id: reference.serviceOrderId }, lock: { mode: 'pessimistic_write' } });
      if (!order) throw new NotFoundException();
      await lockCustodyTechnician(manager, reference.technicianId);
      // Same Order -> Technician -> Request -> Allocation order as W2 issue/receive/cancel.
      if (this.warehouseFulfillment) await manager.findOne(PartRequest, { where: { id: requestId }, lock: { mode: 'pessimistic_write' } });
      const allocation = await this.warehouseFulfillment?.allocation(manager, requestId);
      if (allocation && kind !== 'declare_return') await this.warehouseFulfillment!.requireManager(manager, allocation, actor, false);
      const ids = { partRequestId: requestId, partRequestItemId: itemId };
      const command: PartCustodyCommand = kind === 'report_discrepancy'
        ? { ...body as PartReturnDiscrepancyDto, ...ids, kind }
        : { ...body as PartReturnDto, ...ids, kind };
      const result = await this.execute(manager, itemId, command, actor, order);
      if (command.kind === 'accept_return' && !result.replayed && allocation) {
        const item = await manager.findOne(PartRequestItem, { where: { id: itemId, partRequestId: requestId } });
        if (!item) throw new NotFoundException();
        await this.warehouseFulfillment!.restockReturn(manager, requestId, item, command, actor);
      }
      if (command.kind === 'declare_return' && !result.replayed) {
        const assignedWarehouse = allocation?.warehouseId ? await manager.findOne(Warehouse, { where: { id: allocation.warehouseId } }) : null;
        if (allocation?.warehouseId && !assignedWarehouse) throw new NotFoundException('Không tìm thấy kho đã cấp linh kiện.');
        // Legacy recipients remain global; W2 declarations target only the current warehouse SM.
        const recipients = await manager.find(User, {
          where: { role: Role.SERVICE_MANAGER, isActive: true, status: AccountStatus.ACTIVE,
            ...(assignedWarehouse ? { id: assignedWarehouse.responsibleUserId } : {}) },
          select: { id: true },
        });
        // Commit notices with the ledger/idempotency entry. The existing DB trigger publishes
        // notification:new only after commit; an insert failure must roll back the declaration.
        if (recipients.length) await manager.insert(Notification, recipients.map(recipient => ({
          userId: recipient.id,
          title: 'Linh kiện chờ nhận hoàn trả',
          message: `Kỹ thuật viên đã khai trả ${command.quantity} linh kiện của yêu cầu ${requestId}. Vui lòng kiểm tra và xác nhận số lượng thực nhận.`,
          type: 'PART_RETURN_DECLARED',
          referenceId: requestId,
          referenceType: 'PART_REQUEST',
          isRead: false,
        })));
      }
      return result.response;
    });
  }

  /** Existing usage route, with explicit quantities ONLY for enrolled items. Caller holds Order lock. */
  async recordUsage(manager: EntityManager, request: PartRequest, item: PartRequestItem, order: ServiceOrder, body: Usage, actor: PartCustodyActor): Promise<boolean | 'replayed'> {
    if (!custodyTrackingEnabled()) return false;
    const row = await manager.findOne(PartCustody, { where: { partRequestItemId: item.id } });
    if (!row) return false;
    if (actor.role !== Role.TECHNICIAN || row.technicianId !== actor.id || row.partRequestId !== request.id) throw new ForbiddenException();
    if (row.trackingOnly && [body.usedQty, body.expectedVersion, body.idempotencyKey].every(value => value === undefined)
        && [PartUsageStatus.USED, PartUsageStatus.RETURNED].includes(body.usageStatus)) {
      // Existing clients send a whole-line status. Derive the ledger decision
      // server-side under the caller's Order lock; never enable partial billing.
      const usedQty = body.usageStatus === PartUsageStatus.USED ? item.quantity : 0;
      // A stale client must not replace a partially recorded decision with
      // USED-for-all (which would otherwise bill additional approved pieces).
      if (row.state.events.some(event => event.type === 'USAGE_RECORDED') &&
          row.state.usedQty > 0 && row.state.usedQty < item.quantity) {
        throw new ConflictException('Linh kiện đã ghi số lượng thực dùng. Vui lòng tải lại và kiểm tra trước khi cập nhật.');
      }
      if (row.state.usedQty === usedQty && row.state.events.some(event => event.type === 'USAGE_RECORDED')) return 'replayed';
      body = { usedQty, expectedVersion: row.state.version, idempotencyKey: `tracking-usage:${item.id}:${body.usageStatus}` };
    }
    if (body.usedQty === undefined || body.expectedVersion === undefined || !body.idempotencyKey) throw new BadRequestException('Vui lòng gửi số lượng đã dùng, phiên bản và mã chống gửi trùng.');
    // Enrolled tracking-only rows may record partial usage. Only NEW invoices
    // consume ledger quantities; older non-enrolled parts remain whole-line.
    await lockCustodyTechnician(manager, row.technicianId);
    const result = await this.execute(manager, item.id, { kind: 'record_usage', partRequestId: request.id, partRequestItemId: item.id,
      usedQty: body.usedQty, expectedVersion: body.expectedVersion, idempotencyKey: body.idempotencyKey }, actor, order);
    // A replay must not reapply an old usage decision to the current item or its billing.
    if (result.replayed) return 'replayed';
    item.usageStatus = body.usedQty > 0 ? PartUsageStatus.USED : PartUsageStatus.RETURNED;
    return true;
  }

  async executeWithManager(
    manager: EntityManager,
    itemId: string,
    command: PartCustodyCommand,
    actor: PartCustodyActor,
    order: ServiceOrder,
  ): Promise<{ row: PartCustody; response: Record<string, unknown>; replayed: boolean }> {
    const result = await this.execute(manager, itemId, command, actor, order);
    return result;
  }

  async resolveOpenViolationIfSettled(
    manager: EntityManager,
    custody: PartCustody,
    actor: PartCustodyActor,
    resolutionType: 'RETURNED' | 'COMPENSATED_EXTERNAL' | 'WRITTEN_OFF',
    reason: string | null,
    evidenceUrls: string[],
  ): Promise<void> {
    if (custody.state.outstandingQty !== 0) return;
    const open = await manager.findOne(PartReturnViolation, {
      where: { custodyId: custody.id, status: 'OPEN' },
      lock: { mode: 'pessimistic_write' },
    });
    if (!open) return;
    open.status = 'RESOLVED';
    open.resolutionType = resolutionType;
    open.resolvedAt = new Date();
    open.resolvedByUserId = actor.id;
    open.resolutionReason = reason;
    open.evidenceUrls = evidenceUrls;
    await manager.save(PartReturnViolation, open);
  }

  private async execute(manager: EntityManager, itemId: string, command: PartCustodyCommand, actor: PartCustodyActor, order: ServiceOrder): Promise<{ row: PartCustody; response: Record<string, unknown>; replayed: boolean }> {
    const row = await manager.findOne(PartCustody, { where: { partRequestItemId: itemId }, lock: { mode: 'pessimistic_write' } });
    if (!row || row.partRequestId !== command.partRequestId) throw new NotFoundException();
    if ((command.kind === 'declare_return' || command.kind === 'record_usage') && row.technicianId !== actor.id) throw new ForbiddenException();
    const fingerprint = createHash('sha256').update(JSON.stringify({
      kind: command.kind, partRequestId: command.partRequestId, partRequestItemId: command.partRequestItemId,
      expectedVersion: command.expectedVersion, idempotencyKey: command.idempotencyKey,
      quantity: 'quantity' in command ? command.quantity : undefined,
      condition: command.kind === 'accept_return' ? command.condition : undefined,
      resolutionType: command.kind === 'compensate_external' ? command.resolutionType : undefined,
      evidenceUrls: 'evidenceUrls' in command ? command.evidenceUrls : undefined,
      usedQty: command.kind === 'record_usage' ? command.usedQty : undefined,
      declaredQty: command.kind === 'report_discrepancy' ? command.declaredQty : undefined,
      observedQty: command.kind === 'report_discrepancy' ? command.observedQty : undefined,
      reason: command.reason,
      actorId: actor.id, role: actor.role,
    })).digest('hex');
    const prior = await manager.findOne(PartCustodyEntry, { where: { custodyId: row.id, idempotencyKey: command.idempotencyKey } });
    if (prior) {
      if (prior.requestFingerprint !== fingerprint) throw new ConflictException('Mã chống gửi trùng đã được dùng cho nội dung khác.');
      return { row, response: prior.response, replayed: true };
    }
    const frozen = Boolean(order.completionRequestedAt || await manager.findOne(Invoice, { where: { serviceOrderId: order.id } }));
    const now = new Date();
    try {
      const result = applyCustodyCommand({ ...row.state, serviceOrderStatus: order.status, invoiceFrozen: frozen }, command, actor, now);
      row.state = result.next;
    } catch (error) {
      if (!(error instanceof PartCustodyRuleError)) throw error;
      if (error.code === 'FORBIDDEN') throw new ForbiddenException('Bạn không có quyền thực hiện thao tác này.');
      if (['INVALID_QUANTITY', 'INVALID_COMMAND'].includes(error.code)) throw new BadRequestException('Số lượng hoặc nội dung trả linh kiện không hợp lệ.');
      throw new ConflictException('Dữ liệu đã thay đổi hoặc số lượng vượt quá nghĩa vụ trả. Vui lòng tải lại.');
    }
    await manager.save(PartCustody, row);
    const response = this.view(row);
    await manager.insert(PartCustodyEntry, {
      custodyId: row.id, kind: command.kind as PartCustodyEntry['kind'], idempotencyKey: command.idempotencyKey,
      requestFingerprint: fingerprint, actorUserId: actor.id, actorRole: actor.role, occurredAt: now,
      quantity: command.kind === 'record_usage' ? command.usedQty : 'quantity' in command ? command.quantity : command.declaredQty,
      version: row.state.version,
      evidenceUrls: 'evidenceUrls' in command && command.evidenceUrls ? [...command.evidenceUrls] : null,
      condition: command.kind === 'accept_return' ? (command.condition ?? 'GOOD') : null,
      metadata: command.kind === 'compensate_external'
        ? { resolutionType: command.resolutionType, reason: command.reason ?? null }
        : null,
      response,
    });
    if (command.kind === 'accept_return' && row.state.outstandingQty === 0) {
      await this.resolveOpenViolationIfSettled(manager, row, actor, 'RETURNED', command.reason ?? 'Đã hoàn trả đủ linh kiện tại kho', command.evidenceUrls ? [...command.evidenceUrls] : []);
    } else if (command.kind === 'compensate_external' && row.state.outstandingQty === 0) {
      await this.resolveOpenViolationIfSettled(manager, row, actor, command.resolutionType, command.reason ?? null, command.evidenceUrls ? [...command.evidenceUrls] : []);
    }
    return { row, response, replayed: false };
  }
}
