import { createHash, randomBytes } from 'node:crypto';
import { ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { EntityManager, FindOptionsWhere, In } from 'typeorm';
import { CheckInResult, AccountStatus, FulfillmentMethod, PartRequestStatus, PartRequestType, Role, ServiceOrderStatus } from '../../shared/enums';
import { Notification } from '../notifications/entities/notification.entity';
import { User } from '../users/entities/user.entity';
import { Warehouse } from '../warehouses/entities';
import { PartRequest, PartRequestItem } from './entities';
import { WarehouseAllocation } from './entities/warehouse-allocation.entity';
import { canonicalWarehouseQuantities, hasWholeRequestStock, warehouseBalance, WarehouseQuantity } from './warehouse-fulfillment.rules';
import { point, selectOptimalWarehouse, straightLineKm, type WarehouseSelectionMode } from './warehouse-distance.rules';

type Actor = { id: string; role: string };
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const eligibleRequestType = (type: PartRequestType) => [PartRequestType.PRE_REPAIR, PartRequestType.QUOTATION, PartRequestType.ADDITIONAL].includes(type);
const numOrNull = (value: unknown): number | null => {
  if (value === null || value === undefined || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};
const round1 = (value: number): number => Math.round(value * 10) / 10;
const canSeeSmContact = (actor: Actor | undefined, technicianId: string | null | undefined): boolean =>
  !!actor && ([Role.ADMIN, Role.SERVICE_MANAGER].includes(actor.role as Role) || (actor.role === Role.TECHNICIAN && technicianId === actor.id));
const isFreshGps = (at: Date | string | null | undefined, now = Date.now()): boolean => {
  if (!at) return false;
  const ms = new Date(at).getTime();
  return Number.isFinite(ms) && ms > 0 && ms <= now + 60_000 && now - ms <= 30 * 60_000;
};

/** Caller owns Order -> Technician -> PartRequest locks. All writes use that SAME manager. */
@Injectable()
export class WarehouseFulfillmentService {

  async allocation(manager: EntityManager, id: string): Promise<WarehouseAllocation | null> {
    return manager.findOne(WarehouseAllocation, { where: { partRequestId: id }, lock: { mode: 'pessimistic_write' },
      select: ['partRequestId', 'warehouseId', 'responsibleUserId', 'technicianId', 'status', 'tokenHash', 'tokenExpiresAt',
        'tokenVersion', 'receiptHash', 'receiptExpiresAt', 'handedOverAt', 'handedOverBy', 'receivedAt',
        'originToWarehouseKm', 'warehouseToCustomerKm', 'totalEstimatedKm', 'selectionMode', 'createdAt'] });
  }

  private formatAllocationView(row: {
    partRequestId: string;
    warehouseId: string | null;
    technicianId?: string | null;
    status: string;
    warehouseName: string | null;
    warehouseAddress: string | null;
    responsibleUserId: string | null;
    responsibleUserName?: string | null;
    responsibleUserPhone?: string | null;
    warehouseLatitude?: string | number | null;
    warehouseLongitude?: string | number | null;
    bookingLatitude?: string | number | null;
    bookingLongitude?: string | number | null;
    originToWarehouseKm?: string | number | null;
    warehouseToCustomerKm?: string | number | null;
    totalEstimatedKm?: string | number | null;
    selectionMode?: string | null;
    tokenExpiresAt: Date | null;
    tokenVersion: number;
    handedOverAt: Date | null;
    receivedAt: Date | null;
  }, actor?: Actor) {
    let originToWarehouseKm = numOrNull(row.originToWarehouseKm);
    let warehouseToCustomerKm = numOrNull(row.warehouseToCustomerKm);
    let totalEstimatedKm = numOrNull(row.totalEstimatedKm);
    let selectionMode = (row.selectionMode as WarehouseSelectionMode | null | undefined) ?? null;

    if (totalEstimatedKm === null && warehouseToCustomerKm === null && row.warehouseId && point({ latitude: row.warehouseLatitude, longitude: row.warehouseLongitude })) {
      const km = straightLineKm({ latitude: row.bookingLatitude, longitude: row.bookingLongitude },
        { latitude: row.warehouseLatitude, longitude: row.warehouseLongitude });
      if (km !== null) {
        warehouseToCustomerKm = round1(km);
        totalEstimatedKm = round1(km);
        if (!selectionMode) selectionMode = 'customer_only';
      }
    }
    const estimatedStraightLineKm = totalEstimatedKm !== null
      ? round1(totalEstimatedKm)
      : warehouseToCustomerKm !== null
        ? round1(warehouseToCustomerKm)
        : null;
    const allowContact = canSeeSmContact(actor, row.technicianId) && !!row.warehouseId;

    return {
      partRequestId: row.partRequestId,
      mode: 'warehouse' as const,
      status: row.status === 'manual_assistance' ? 'stock_unavailable' : row.status,
      warehouseId: row.warehouseId,
      warehouseName: row.warehouseId ? row.warehouseName : null,
      warehouseAddress: row.warehouseId ? row.warehouseAddress : null,
      responsibleUserId: row.warehouseId ? row.responsibleUserId : null,
      warehouseResponsibleName: allowContact ? (row.responsibleUserName ?? null) : null,
      warehouseResponsiblePhone: allowContact ? (row.responsibleUserPhone ?? null) : null,
      distanceNotVerified: true,
      reviewRequired: row.warehouseId !== null,
      distanceMethod: 'haversine_straight_line' as const,
      originToWarehouseKm,
      warehouseToCustomerKm,
      totalEstimatedKm,
      selectionMode,
      estimatedStraightLineKm,
      distanceReference: estimatedStraightLineKm === null ? null : 'booking_snapshot',
      stockUnavailable: row.status === 'manual_assistance',
      tokenExpiresAt: row.tokenExpiresAt,
      tokenVersion: row.tokenVersion,
      handedOverAt: row.handedOverAt,
      receivedAt: row.receivedAt,
    };
  }

  /**
   * BUG DETECTOR 90: the same answer as view() for a whole page of requests in one
   * query, so the manager's list does not call the allocation endpoint once per row.
   */
  async views(manager: EntityManager, ids: string[], actor?: Actor): Promise<Map<string, Awaited<ReturnType<WarehouseFulfillmentService['view']>>>> {
    const result = new Map<string, Awaited<ReturnType<WarehouseFulfillmentService['view']>>>();
    if (!ids.length) return result;
    const rows: Array<Record<string, any>> = await manager.query(`
      SELECT a.part_request_id AS "partRequestId", a.warehouse_id AS "warehouseId", a.technician_id AS "technicianId", a.status,
             a.origin_to_warehouse_km AS "originToWarehouseKm",
             a.warehouse_to_customer_km AS "warehouseToCustomerKm",
             a.total_estimated_km AS "totalEstimatedKm",
             a.selection_mode AS "selectionMode",
             a.token_expires_at AS "tokenExpiresAt", a.token_version AS "tokenVersion",
             a.handed_over_at AS "handedOverAt", a.received_at AS "receivedAt",
             w.name AS "warehouseName", w.address AS "warehouseAddress", w.responsible_user_id AS "responsibleUserId",
             w.latitude AS "warehouseLatitude", w.longitude AS "warehouseLongitude",
             sm.full_name AS "responsibleUserName", sm.phone_number AS "responsibleUserPhone",
             b.latitude_snapshot AS "bookingLatitude", b.longitude_snapshot AS "bookingLongitude"
        FROM part_request_warehouse_allocations a
        LEFT JOIN warehouses w ON w.id = a.warehouse_id
        LEFT JOIN users sm ON sm.id = w.responsible_user_id
        JOIN part_requests pr ON pr.id = a.part_request_id
        JOIN service_orders o ON o.id = pr.service_order_id
        JOIN bookings b ON b.id = o.booking_id
       WHERE a.part_request_id = ANY($1::uuid[])`, [ids]);
    for (const a of rows) {
      result.set(a.partRequestId, this.formatAllocationView(a as any, actor) as any);
    }
    for (const id of ids) if (!result.has(id)) result.set(id, { partRequestId: id, mode: 'legacy', status: null } as any);
    return result;
  }

  async view(manager: EntityManager, id: string, actor?: Actor) {
    const a = await manager.findOne(WarehouseAllocation, { where: { partRequestId: id } });
    if (!a) return { partRequestId: id, mode: 'legacy' as const, status: null };
    const w = a.warehouseId ? await manager.findOne(Warehouse, { where: { id: a.warehouseId } }) : null;
    const responsibleId = w?.responsibleUserId ?? a.responsibleUserId ?? null;
    const sm = responsibleId && canSeeSmContact(actor, a.technicianId)
      ? await manager.findOne(User, { where: { id: responsibleId } })
      : null;

    let bookingLocation: { latitude: string | null; longitude: string | null } | undefined;
    if (w && point({ latitude: w.latitude, longitude: w.longitude }) &&
        numOrNull(a.totalEstimatedKm) === null && numOrNull(a.warehouseToCustomerKm) === null) {
      [bookingLocation] = await manager.query(
        `SELECT b.latitude_snapshot AS "latitude", b.longitude_snapshot AS "longitude"
         FROM part_requests pr JOIN service_orders o ON o.id=pr.service_order_id
         JOIN bookings b ON b.id=o.booking_id WHERE pr.id=$1`, [id]);
    }
    return this.formatAllocationView({
      partRequestId: id,
      warehouseId: a.warehouseId,
      technicianId: a.technicianId,
      status: a.status,
      warehouseName: w?.name ?? null,
      warehouseAddress: w?.address ?? null,
      responsibleUserId: w?.responsibleUserId ?? null,
      responsibleUserName: sm?.fullName ?? null,
      responsibleUserPhone: sm?.phoneNumber ?? null,
      warehouseLatitude: w?.latitude ?? null,
      warehouseLongitude: w?.longitude ?? null,
      bookingLatitude: bookingLocation?.latitude ?? null,
      bookingLongitude: bookingLocation?.longitude ?? null,
      originToWarehouseKm: a.originToWarehouseKm,
      warehouseToCustomerKm: a.warehouseToCustomerKm,
      totalEstimatedKm: a.totalEstimatedKm,
      selectionMode: a.selectionMode,
      tokenExpiresAt: a.tokenExpiresAt,
      tokenVersion: a.tokenVersion,
      handedOverAt: a.handedOverAt,
      receivedAt: a.receivedAt,
    }, actor);
  }

  async requireManager(manager: EntityManager, a: WarehouseAllocation, actor: Actor, bind = true) {
    if (actor.role !== Role.SERVICE_MANAGER || !a.warehouseId) throw new ForbiddenException('Chỉ quản lý kho được giao mới được xác nhận.');
    const w = await manager.findOne(Warehouse, { where: { id: a.warehouseId }, lock: { mode: 'pessimistic_read' } });
    if (!w || w.responsibleUserId !== actor.id || (bind && a.responsibleUserId !== actor.id)) throw new ForbiddenException('Bạn không phụ trách kho này.');
    if (!await manager.findOne(User, { where: { id: actor.id, role: Role.SERVICE_MANAGER, isActive: true, status: AccountStatus.ACTIVE }, lock: { mode: 'pessimistic_read' } })) {
      throw new ForbiddenException('Quản lý kho không còn hoạt động.');
    }
    return w;
  }

  private async command(manager: EntityManager, requestId: string, key: string, kind: string, actor: Actor, payload: unknown) {
    const fingerprint = digest({ requestId, key, kind, actorId: actor.id, role: actor.role, payload });
    const [prior] = await manager.query('SELECT id, fingerprint FROM warehouse_fulfillment_commands WHERE part_request_id=$1 AND command_key=$2', [requestId, key]);
    if (prior) {
      if (prior.fingerprint !== fingerprint) throw new ConflictException('Mã chống gửi trùng đã dùng cho nội dung khác.');
      return { id: prior.id as string, replayed: true };
    }
    const [saved] = await manager.query(`INSERT INTO warehouse_fulfillment_commands(part_request_id, command_key, kind, actor_user_id, fingerprint)
      VALUES ($1,$2,$3,$4,$5) RETURNING id`, [requestId, key, kind, actor.role === 'system' ? null : actor.id, fingerprint]);
    return { id: saved.id as string, replayed: false };
  }

  /** Creates ONLY new warehouse-routed allocations (PICKUP or DELIVERY). Historical requests never enter this method. */
  async enroll(manager: EntityManager, request: PartRequest, actor: Actor): Promise<{ status: string | null } | null> {
    if (![FulfillmentMethod.PICKUP, FulfillmentMethod.DELIVERY].includes(request.fulfillmentMethod) || !eligibleRequestType(request.requestType)) return null;
    await manager.insert(WarehouseAllocation, { partRequestId: request.id, technicianId: request.technicianId,
      warehouseId: null, responsibleUserId: null, status: 'manual_assistance' });
    return this.reserve(manager, request, actor, `auto:${request.id}`, true);
  }

  async reserve(manager: EntityManager, request: PartRequest, actor: Actor, key: string, automatic = false) {
    if (!eligibleRequestType(request.requestType)) throw new ConflictException('Yêu cầu này tiếp tục dùng luồng cấp linh kiện riêng.');
    if (!automatic && ![Role.SERVICE_MANAGER, Role.ADMIN].includes(actor.role as Role)) throw new ForbiddenException();
    const a = await this.allocation(manager, request.id);
    if (!a || ![FulfillmentMethod.PICKUP, FulfillmentMethod.DELIVERY].includes(request.fulfillmentMethod)) throw new ConflictException('Yêu cầu lịch sử tiếp tục dùng quy trình cũ.');
    // The legacy DB check still names this initial state manual_assistance.
    // Public API exposes stock_unavailable; no SM can reopen the unavailable path.
    if (!automatic && a.status === 'manual_assistance') {
      throw new ConflictException('Không có kho đủ linh kiện. Kỹ thuật viên cần tự chuẩn bị; không chuyển cho SM xử lý.');
    }
    if (a.warehouseId && !automatic && actor.role === Role.SERVICE_MANAGER) await this.requireManager(manager, a, actor, false);
    const command = await this.command(manager, request.id, key, 'reserve', actor, {});
    if (command.replayed) return this.view(manager, request.id);
    if (request.status !== PartRequestStatus.REQUESTED || !['manual_assistance', 'reserved'].includes(a.status)) throw new ConflictException('Không thể giữ kho ở trạng thái này.');
    // SHARE locks stabilize active warehouse/manager selection; stock locks have global warehouse/SKU order.
    // Live GPS only (never technician registered address); if already at customer site, rank C -> W -> C round-trip.
    const [source]: Array<{
      orderStatus?: string | null;
      hasValidArrival?: boolean | null;
      orderLiveLatitude?: string | null;
      orderLiveLongitude?: string | null;
      orderLocationAt?: Date | null;
      profileLiveLatitude?: string | null;
      profileLiveLongitude?: string | null;
      profileLocationAt?: Date | null;
      bookingLatitude?: string | null;
      bookingLongitude?: string | null;
    }> = await manager.query(
      `SELECT o.status AS "orderStatus",
              o.technician_last_lat AS "orderLiveLatitude",
              o.technician_last_lng AS "orderLiveLongitude",
              o.technician_location_updated_at AS "orderLocationAt",
              tp.last_lat AS "profileLiveLatitude",
              tp.last_lng AS "profileLiveLongitude",
              tp.last_location_at AS "profileLocationAt",
              b.latitude_snapshot AS "bookingLatitude",
              b.longitude_snapshot AS "bookingLongitude",
              EXISTS (
                SELECT 1 FROM arrival_check_ins aci
                 WHERE aci.service_order_id = o.id
                   AND aci.technician_id = $1
                   AND aci.result = $3
              ) AS "hasValidArrival"
         FROM service_orders o
         JOIN bookings b ON b.id = o.booking_id
         LEFT JOIN technician_profiles tp ON tp.user_id = $1
        WHERE o.id = $2`,
      [request.technicianId, request.serviceOrderId, CheckInResult.VALID],
    );
    const orderGps = isFreshGps(source?.orderLocationAt)
      ? point({ latitude: source?.orderLiveLatitude, longitude: source?.orderLiveLongitude })
      : null;
    const profileGps = isFreshGps(source?.profileLocationAt)
      ? point({ latitude: source?.profileLiveLatitude, longitude: source?.profileLiveLongitude })
      : null;
    const technicianLocation = orderGps || profileGps;
    const customerLocation = point({ latitude: source?.bookingLatitude, longitude: source?.bookingLongitude });
    const atCustomer = source?.orderStatus === ServiceOrderStatus.UNDER_REPAIR || source?.hasValidArrival === true;

    const candidates: { id: string; responsibleUserId: string; latitude: string | null; longitude: string | null }[] = await manager.query(`SELECT w.id, w.responsible_user_id AS "responsibleUserId", w.latitude, w.longitude
      FROM warehouses w JOIN users u ON u.id=w.responsible_user_id
      WHERE w.status='active' AND u.role='service_manager' AND u.is_active AND u.status='active'
      ORDER BY w.id FOR SHARE OF w,u`);
    const required = canonicalWarehouseQuantities(request.items);
    const stocks: { warehouseId: string; partId: string; onHand: number; reserved: number }[] = candidates.length ? await manager.query(`
      SELECT s.warehouse_id AS "warehouseId", s.part_id AS "partId", s.on_hand AS "onHand", s.reserved
      FROM warehouse_stock s WHERE s.warehouse_id=ANY($1::uuid[]) AND s.part_id=ANY($2::uuid[])
      ORDER BY s.warehouse_id,s.part_id FOR UPDATE`, [candidates.map(w => w.id), required.map(i => i.partId)]) : [];
    // Rank only whole-stock candidates; no partial stock, manual reassignment or QR on shortage.
    const eligible = candidates.filter(w => hasWholeRequestStock(required, stocks.filter(s => s.warehouseId === w.id)));
    if (a.status === 'reserved') return this.view(manager, request.id, actor);
    const chosen = selectOptimalWarehouse(eligible, { atCustomer, technicianLocation, customerLocation });
    if (!chosen) {
      // No whole-stock warehouse is available. The technician must source parts
      // independently; do not send SM assistance tasks, reserve stock or issue QR.
      await manager.insert(Notification, { userId: request.technicianId,
        title: 'Kho FixHome không đủ linh kiện',
        message: 'Hiện không có kho FixHome nào đủ toàn bộ linh kiện yêu cầu. Vui lòng tự chuẩn bị. Hệ thống không tự động tính phí linh kiện tự mua.',
        type: 'PART_REQUEST_STOCK_UNAVAILABLE', referenceId: request.id, referenceType: 'part_request', isRead: false });
      return this.view(manager, request.id, actor);
    }
    a.warehouseId = chosen.warehouse.id;
    a.responsibleUserId = chosen.warehouse.responsibleUserId;
    a.status = 'reserved';
    a.originToWarehouseKm = chosen.originToWarehouseKm;
    a.warehouseToCustomerKm = chosen.warehouseToCustomerKm;
    a.totalEstimatedKm = chosen.totalEstimatedKm;
    a.selectionMode = chosen.selectionMode;
    await this.move(manager, a, required, 'RESERVE', command.id);
    await manager.save(WarehouseAllocation, a);
    const isDelivery = request.fulfillmentMethod === FulfillmentMethod.DELIVERY;
    await manager.insert(Notification, { userId: chosen.warehouse.responsibleUserId,
      title: isDelivery ? 'Yêu cầu giao linh kiện mới' : 'Yêu cầu linh kiện tại kho',
      message: isDelivery
        ? 'Đã giữ đủ linh kiện tại kho phụ trách cho đơn giao hàng (khoảng cách ước tính đường chim bay nếu có tọa độ). Vui lòng kiểm tra phí giao và chuẩn bị đơn.'
        : 'Đã giữ đủ linh kiện tại kho phụ trách (khoảng cách ước tính đường chim bay nếu có tọa độ). Vui lòng kiểm tra thông tin và chuẩn bị linh kiện.',
      type: 'PART_REQUEST_NEW', referenceId: request.id, referenceType: 'part_request', isRead: false });
    return this.view(manager, request.id, actor);
  }

  private token(a: WarehouseAllocation, phase: 'pickup' | 'receipt', raw: string) {
    return digest({ requestId: a.partRequestId, warehouseId: a.warehouseId, sm: a.responsibleUserId, tech: a.technicianId, version: a.tokenVersion, phase, raw });
  }

  async qr(manager: EntityManager, request: PartRequest, actor: Actor, key: string) {
    if (!eligibleRequestType(request.requestType)) throw new ConflictException('Yêu cầu này tiếp tục dùng luồng cấp linh kiện riêng.');
    const a = await this.allocation(manager, request.id);
    if (!a) throw new ConflictException('Yêu cầu không thuộc luồng kho mới.');
    const warehouse = await this.requireManager(manager, a, actor, false);
    if (warehouse.status !== 'active' && a.status !== 'handed_over') throw new ConflictException('Kho không hoạt động.');
    const command = await this.command(manager, request.id, key, 'qr', actor, {});
    if (command.replayed) return { allocation: await this.view(manager, request.id, actor), qrToken: null };
    if (!['reserved','ready','handed_over'].includes(a.status)) throw new ConflictException('Chỉ phát mã khi đã giữ tồn hoặc chờ xác nhận nhận.');
    // A warehouse may get a new primary SM. Only its current manager can rotate;
    // rebind the new version so the outgoing manager's tokens cannot authorize issue.
    a.responsibleUserId = actor.id;
    const raw = randomBytes(32).toString('hex');
    if (a.status === 'handed_over') {
      a.tokenVersion++; a.receiptHash = this.token(a, 'receipt', raw); a.receiptExpiresAt = new Date(Date.now() + 48 * 3600_000);
      await manager.save(WarehouseAllocation, a);
      return { allocation: await this.view(manager, request.id, actor), qrToken: raw };
    }
    a.tokenVersion++; a.tokenHash = this.token(a, 'pickup', raw); a.tokenExpiresAt = new Date(Date.now() + 15 * 60_000); a.status = 'ready';
    request.status = PartRequestStatus.READY; request.qrToken = null; request.qrGeneratedAt = null; request.preparedByUserId = actor.id;
    await manager.save(PartRequest, request); await manager.save(WarehouseAllocation, a);
    return { allocation: await this.view(manager, request.id, actor), qrToken: raw };
  }

  async issue(manager: EntityManager, request: PartRequest, actor: Actor, body: { qrToken: string; idempotencyKey: string }, enrollCustody: (at: Date) => Promise<void>) {
    if (!eligibleRequestType(request.requestType)) throw new ConflictException('Yêu cầu này tiếp tục dùng luồng cấp linh kiện riêng.');
    const a = await this.allocation(manager, request.id);
    if (!a) throw new ConflictException('Yêu cầu không thuộc luồng kho mới.');
    const warehouse = await this.requireManager(manager, a, actor);
    const command = await this.command(manager, request.id, body.idempotencyKey, 'issue', actor, { tokenDigest: digest(body.qrToken) });
    if (command.replayed) return { allocation: await this.view(manager, request.id, actor), qrToken: null };
    if (warehouse.status !== 'active' || a.status !== 'ready' || request.status !== PartRequestStatus.READY ||
        !a.tokenHash || !a.tokenExpiresAt || a.tokenExpiresAt.getTime() <= Date.now() || a.tokenHash !== this.token(a, 'pickup', body.qrToken)) {
      throw new ConflictException('Mã giao linh kiện sai, hết hạn hoặc đã sử dụng.');
    }
    // Persist physical proof first so the custody DB trigger can verify W2 admission.
    // Any enrollment failure rolls back issue, ledger, command and allocation together.
    const now = new Date();
    await this.move(manager, a, canonicalWarehouseQuantities(request.items), 'ISSUE', command.id);
    const raw = randomBytes(32).toString('hex');
    a.status = 'handed_over'; a.handedOverAt = now; a.handedOverBy = actor.id; a.tokenHash = null; a.tokenExpiresAt = null;
    a.receiptHash = this.token(a, 'receipt', raw); a.receiptExpiresAt = new Date(now.getTime() + 48 * 3600_000);
    await manager.save(WarehouseAllocation, a);
    await enrollCustody(now);
    return { allocation: await this.view(manager, request.id, actor), qrToken: raw };
  }

  async acknowledge(manager: EntityManager, request: PartRequest, raw: string): Promise<boolean> {
    if (request.requestType === PartRequestType.WARRANTY) return false;
    const a = await this.allocation(manager, request.id);
    if (!a) return false;
    if (a.status !== 'handed_over' || a.technicianId !== request.technicianId || !a.receiptHash ||
        !a.receiptExpiresAt || a.receiptExpiresAt.getTime() <= Date.now() || a.receiptHash !== this.token(a, 'receipt', raw)) {
      throw new ConflictException('Cần quản lý kho bàn giao vật lý và mã nhận hợp lệ chưa sử dụng.');
    }
    a.status = 'received'; a.receivedAt = new Date(); a.receiptHash = null; a.receiptExpiresAt = null;
    await manager.save(WarehouseAllocation, a);
    return true;
  }

  /** Delivery step: SM prepares the parcel and issues 1 single QR code to stick onto the package. */
  async prepareDeliveryQr(manager: EntityManager, request: PartRequest, actor: Actor, key: string) {
    if (request.fulfillmentMethod !== FulfillmentMethod.DELIVERY || !eligibleRequestType(request.requestType)) {
      throw new ConflictException('Yêu cầu này không thuộc luồng giao linh kiện có QR.');
    }
    const a = await this.allocation(manager, request.id);
    if (!a || !a.warehouseId || a.status === 'manual_assistance') {
      throw new ConflictException('Yêu cầu chưa được phân bổ kho đủ hàng.');
    }
    const warehouse = await this.requireManager(manager, a, actor, false);
    if (warehouse.status !== 'active') throw new ConflictException('Kho không hoạt động.');
    if (['pending_consent', 'rejected'].includes(request.deliveryFeeStatus ?? '')) {
      throw new ConflictException('Cần khách hàng và kỹ thuật viên đồng ý phí giao hàng trước khi chuẩn bị.');
    }
    const command = await this.command(manager, request.id, key, 'delivery_prepare', actor, {});
    if (command.replayed) return { allocation: await this.view(manager, request.id, actor), qrToken: request.qrToken ?? null, replayed: true };
    if (!['reserved', 'ready'].includes(a.status) || ![PartRequestStatus.REQUESTED, PartRequestStatus.READY].includes(request.status)) {
      throw new ConflictException('Chỉ chuẩn bị QR khi đơn đang chờ hoặc đã sẵn sàng.');
    }
    a.responsibleUserId = actor.id;
    a.tokenVersion++;
    a.status = 'ready';
    const raw = `FH-DEL-${request.id.slice(0, 8)}-${randomBytes(16).toString('hex')}`;
    request.status = PartRequestStatus.READY;
    request.qrToken = raw;
    request.qrGeneratedAt = new Date();
    request.preparedByUserId = actor.id;
    await manager.save(PartRequest, request);
    await manager.save(WarehouseAllocation, a);
    return { allocation: await this.view(manager, request.id, actor), qrToken: raw, replayed: false };
  }

  /** Delivery step: SM captures verification photo, deducts stock, and transitions to DELIVERING. */
  async dispatchDelivery(
    manager: EntityManager,
    request: PartRequest,
    actor: Actor,
    input: { idempotencyKey: string; photoRef: string; courierReference?: string | null; note?: string | null },
    enrollCustody?: (at: Date) => Promise<void>,
  ) {
    if (request.fulfillmentMethod !== FulfillmentMethod.DELIVERY || !eligibleRequestType(request.requestType)) {
      throw new ConflictException('Yêu cầu này không thuộc luồng giao linh kiện có QR.');
    }
    const a = await this.allocation(manager, request.id);
    if (!a || !a.warehouseId) throw new ConflictException('Yêu cầu chưa được phân bổ kho.');
    const warehouse = await this.requireManager(manager, a, actor, false);
    const command = await this.command(manager, request.id, input.idempotencyKey, 'delivery_dispatch', actor, {
      photoRef: input.photoRef,
      courierReference: input.courierReference ?? null,
    });
    if (command.replayed) return { allocation: await this.view(manager, request.id, actor), replayed: true };
    if (warehouse.status !== 'active' || a.status !== 'ready' || request.status !== PartRequestStatus.READY || !request.qrToken) {
      throw new ConflictException('Cần chuẩn bị hàng và xuất QR dán đơn trước khi chuyển sang đang giao.');
    }
    const now = new Date();
    a.responsibleUserId = actor.id;
    await this.move(manager, a, canonicalWarehouseQuantities(request.items), 'ISSUE', command.id);
    a.status = 'handed_over';
    a.handedOverAt = now;
    a.handedOverBy = actor.id;
    await manager.save(WarehouseAllocation, a);

    request.status = PartRequestStatus.DELIVERING;
    request.deliveryDispatchPhotoRef = input.photoRef;
    request.deliveryCourierReference = input.courierReference?.trim() || null;
    request.deliveryShippingNote = input.note?.trim() || request.deliveryShippingNote || null;
    request.deliveryDispatchedAt = now;
    request.deliveryDispatchedBy = actor.id;
    await manager.save(PartRequest, request);
    if (enrollCustody) await enrollCustody(now);
    return { allocation: await this.view(manager, request.id, actor), replayed: false };
  }

  /** Delivery step: Technician scans the QR attached to the parcel to confirm DELIVERING -> RECEIVED. */
  async acknowledgeDelivery(manager: EntityManager, request: PartRequest, raw: string): Promise<boolean> {
    if (request.fulfillmentMethod !== FulfillmentMethod.DELIVERY || request.requestType === PartRequestType.WARRANTY) return false;
    const a = await this.allocation(manager, request.id);
    if (!a) return false;
    if (a.status !== 'handed_over' || a.technicianId !== request.technicianId || request.status !== PartRequestStatus.DELIVERING) {
      throw new ConflictException('Đơn giao hàng chưa ở trạng thái đang giao hoặc không thuộc quyền nhận của bạn.');
    }
    if (!request.qrToken || request.qrToken !== raw) {
      throw new ConflictException('Mã QR giao hàng không hợp lệ hoặc đã được sử dụng.');
    }
    const issuedAt = request.deliveryDispatchedAt ?? request.qrGeneratedAt;
    if (!issuedAt || Date.now() - new Date(issuedAt).getTime() > 48 * 3600_000) {
      throw new ConflictException('Mã QR giao hàng đã hết hạn (quá 48 giờ). Vui lòng liên hệ quản lý kho.');
    }
    a.status = 'received';
    a.receivedAt = new Date();
    await manager.save(WarehouseAllocation, a);
    return true;
  }

  async release(manager: EntityManager, request: PartRequest, actor: Actor): Promise<void> {
    if (request.requestType === PartRequestType.WARRANTY) return;
    const a = await this.allocation(manager, request.id);
    if (!a || ['handed_over','received','released'].includes(a.status)) return;
    const command = await this.command(manager, request.id, `release:${request.id}`, 'release', actor, {});
    if (command.replayed) return;
    if (a.warehouseId) {
      request.items = await manager.find(PartRequestItem, { where: { partRequestId: request.id } });
      await this.move(manager, a, canonicalWarehouseQuantities(request.items), 'RELEASE', command.id);
    }
    a.status = 'released'; a.tokenHash = null; a.tokenExpiresAt = null;
    await manager.save(WarehouseAllocation, a);
  }

  /** Called only after custody accepts physical receipt, never on a declaration or usage click. */
  async restockReturn(manager: EntityManager, requestId: string, item: PartRequestItem, body: { quantity: number; expectedVersion: number; idempotencyKey: string }, actor: Actor) {
    const a = await this.allocation(manager, requestId);
    if (!a) return;
    await this.requireManager(manager, a, actor, false);
    if (!['handed_over','received'].includes(a.status) || !item.partCatalogId) throw new ConflictException('Chưa có biên nhận xuất kho.');
    const command = await this.command(manager, requestId, `return:${item.id}:${body.idempotencyKey}`, 'return', actor,
      { itemId: item.id, quantity: body.quantity, expectedVersion: body.expectedVersion });
    if (!command.replayed) await this.move(manager, a, [{ partId: item.partCatalogId, quantity: body.quantity }], 'RETURN', command.id);
  }

  private async move(manager: EntityManager, a: WarehouseAllocation, required: WarehouseQuantity[], kind: 'RESERVE' | 'ISSUE' | 'RELEASE' | 'RETURN', commandId: string) {
    if (!a.warehouseId) throw new ConflictException('Chưa phân kho.');
    // Keep warehouse stable before stock locks, matching W1 stock adjustment.
    await manager.findOne(Warehouse, { where: { id: a.warehouseId }, lock: { mode: 'pessimistic_read' } });
    for (const item of required) {
      const [stock] = await manager.query(`SELECT on_hand AS "onHand", reserved FROM warehouse_stock
        WHERE warehouse_id=$1 AND part_id=$2 FOR UPDATE`, [a.warehouseId, item.partId]);
      if (!stock) throw new NotFoundException('Không tìm thấy tồn kho đã giữ.');
      const delta = kind === 'ISSUE' ? -item.quantity : kind === 'RETURN' ? item.quantity : 0;
      const reservationDelta = kind === 'RESERVE' ? item.quantity : kind === 'RETURN' ? 0 : -item.quantity;
      let balance: { onHand: number; reserved: number };
      try { balance = warehouseBalance(stock.onHand, stock.reserved, delta, reservationDelta); }
      catch { throw new ConflictException('Tồn kho đã thay đổi hoặc không đủ.'); }
      await manager.query(`UPDATE warehouse_stock SET on_hand=$3, reserved=$4, version=version+1, updated_at=now()
        WHERE warehouse_id=$1 AND part_id=$2`, [a.warehouseId, item.partId, balance.onHand, balance.reserved]);
      await manager.query(`INSERT INTO warehouse_fulfillment_movements(command_id,warehouse_id,part_id,kind,delta,reservation_delta,on_hand_after,reserved_after)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`, [commandId, a.warehouseId, item.partId, kind, delta, reservationDelta, balance.onHand, balance.reserved]);
    }
  }
}

/** Bulk lifecycle callers already hold the Order lock. No new transaction or connection.
 * Only W2 rows take the additional locks; historical requests never mutate warehouse stock. */
export async function releaseWarehouseReservations(manager: EntityManager, where: FindOptionsWhere<PartRequest>): Promise<void> {
  const requests = (await manager.find(PartRequest, { where, order: { technicianId: 'ASC', id: 'ASC' } }))
    .filter(request => request.requestType !== PartRequestType.WARRANTY);
  if (!requests.length) return;
  const allocations = await manager.find(WarehouseAllocation, { where: { partRequestId: In(requests.map(r => r.id)), status: In(['manual_assistance','reserved','ready']) } });
  if (!allocations.length) return;
  const pending = requests.filter(r => allocations.some(a => a.partRequestId === r.id));
  const fulfillment = new WarehouseFulfillmentService();
  // All technician locks precede every Request/Allocation/Warehouse/SKU lock.
  for (const id of [...new Set(pending.map(r => r.technicianId))].sort()) {
    if (!await manager.findOne(User, { where: { id }, lock: { mode: 'pessimistic_write' } })) throw new NotFoundException();
  }
  for (const request of pending) {
    await manager.findOne(PartRequest, { where: { id: request.id }, lock: { mode: 'pessimistic_write' } });
  }
  const locked: WarehouseAllocation[] = [];
  for (const request of pending) {
    const allocation = await fulfillment.allocation(manager, request.id);
    if (allocation && ['reserved','ready'].includes(allocation.status)) locked.push(allocation);
  }
  // A bulk close can span several warehouse requests: lock the UNION in global stock order,
  // rather than acquiring request A's stock followed by request B's possibly earlier SKU.
  const warehouseIds = [...new Set(locked.map(a => a.warehouseId!))].sort();
  if (warehouseIds.length) {
    await manager.query('SELECT id FROM warehouses WHERE id=ANY($1::uuid[]) ORDER BY id FOR SHARE', [warehouseIds]);
    const items = await manager.find(PartRequestItem, { where: { partRequestId: In(locked.map(a => a.partRequestId)) } });
    const partIds = [...new Set(items.map(i => i.partCatalogId).filter((id): id is string => !!id))].sort();
    await manager.query(`SELECT warehouse_id,part_id FROM warehouse_stock WHERE warehouse_id=ANY($1::uuid[])
      AND part_id=ANY($2::uuid[]) ORDER BY warehouse_id,part_id FOR UPDATE`, [warehouseIds, partIds]);
  }
  for (const request of pending) {
    await fulfillment.release(manager, request, { id: request.technicianId, role: 'system' });
  }
}
