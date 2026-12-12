import { Injectable, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { BusinessException } from '../../common/exceptions/business.exception';
import { ErrorCodes } from '../../shared/constants';
import { AccountStatus, Role } from '../../shared/enums';
import { effectivePermissions } from '../rbac/rbac.service';
import { BookingsService, type TechnicianCandidate } from '../bookings/bookings.service';
import { MatchingQueueQueryDto } from './dto/matching-queue.dto';
import { VN_FROM, VN_TO } from '../technicians/admin-technicians.service';
import { visitGroupStatusSql } from '../visit-groups/visit-group-read';

type Row = Record<string, any>;
type Access = { role: string; orders: boolean; support: boolean };
const UUID_PREFIX = /^[0-9a-f-]{6,36}$/i;

function iso(v: unknown): string | null {
  if (v == null) return null;
  const d = v instanceof Date ? v : new Date(String(v));
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}
function num(v: unknown): number { const n = Number(v); return Number.isFinite(n) ? n : 0; }
function maskPhone(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const digits = v.replace(/\D/g, '');
  return digits.length < 7 ? null : `${digits.slice(0, 3)}${'•'.repeat(Math.max(1, digits.length - 6))}${digits.slice(-3)}`;
}
function displayCode(prefix: 'BK' | 'VG' | 'KH' | 'KTV', id: string): string { return `${prefix}-${id.replace(/-/g, '').slice(0, 8).toUpperCase()}`; }
function candidateSafe(c: TechnicianCandidate) {
  const km = c.distanceKm;
  const distanceBand = km == null || !Number.isFinite(km) || km < 0 ? null : (() => {
    const edges = [1, 3, 5, 10, 20, 40]; let minKm = 0;
    for (const maxKm of edges) { if (km < maxKm) return { minKm, maxKm }; minKm = maxKm; }
    return { minKm, maxKm: null };
  })();
  return {
    userId: c.userId,
    code: displayCode('KTV', c.userId),
    fullName: c.fullName,
    distanceBand,
    ratingSummary: { averageRating: c.averageRating, ratingCount: c.ratingCount },
    reliabilityScore: c.reliabilityScore,
    isAvailable: c.isAvailable,
  };
}

@Injectable()
export class ServiceManagerMatchingService {
  private readonly logger = new Logger(ServiceManagerMatchingService.name);
  constructor(private readonly dataSource: DataSource, private readonly bookings: BookingsService) {}

  private async query<T extends Row = Row>(sql: string, params: unknown[] = []): Promise<T[]> {
    try { return await this.dataSource.query(sql, params) as T[]; }
    catch { this.logger.warn('Service Manager matching read failed'); throw new ServiceUnavailableException('Unable to read the matching queue'); }
  }

  private async currentAccess(actorId: string): Promise<Access> {
    const rows = await this.query(`SELECT u.role::text AS role, u.is_active AS "isActive", u.status::text AS status,
        COALESCE(array_agg(DISTINCT p.code::text) FILTER (WHERE p.code IS NOT NULL), ARRAY[]::text[]) AS permissions,
        us.permission_overrides AS "permissionOverrides"
      FROM users u LEFT JOIN roles r ON r.code = u.role::text LEFT JOIN role_permissions rp ON rp.role_id = r.id
      LEFT JOIN permissions p ON p.id = rp.permission_id AND p.code = ANY($2::text[]) LEFT JOIN user_scopes us ON us.user_id = u.id
      WHERE u.id = $1::uuid AND u.role::text = ANY($3::text[]) AND u.is_active IS TRUE AND u.status::text = $4
      GROUP BY u.id, u.role, u.is_active, u.status, us.permission_overrides`,
    [actorId, ['booking:read_all', 'order:read_related', 'support:read_all'], [Role.SERVICE_MANAGER, Role.ADMIN], AccountStatus.ACTIVE]);
    const row = rows[0];
    let overrides = row?.permissionOverrides;
    if (typeof overrides === 'string') { try { overrides = JSON.parse(overrides); } catch { overrides = null; } }
    const perms = effectivePermissions(String(row?.role ?? ''), new Set(Array.isArray(row?.permissions) ? row.permissions.map(String) : []), overrides);
    if (!row || row.isActive !== true || row.status !== AccountStatus.ACTIVE || !perms.has('booking:read_all')) {
      throw new BusinessException(ErrorCodes.RBAC_FORBIDDEN, 'Bạn không có quyền xem hàng đợi matching.');
    }
    return { role: String(row.role), orders: perms.has('order:read_related'), support: perms.has('support:read_all') };
  }
  private async finalAccess(actorId: string, initial: Access): Promise<Access> {
    const latest = await this.currentAccess(actorId);
    if (initial.role !== latest.role) throw new BusinessException(ErrorCodes.RBAC_FORBIDDEN, 'Your role changed while this request was in progress.');
    return { role: latest.role, orders: initial.orders && latest.orders, support: initial.support && latest.support };
  }

  private unitCte(): string {
    return `WITH units AS (
      SELECT b.id AS unit_id, 'booking'::text AS unit_type, b.id AS lead_id, b.customer_id, b.status::text AS booking_status, b.status::text AS effective_status,
        b.booking_mode, b.slot, b.preferred_start_at, b.preferred_end_at, b.created_at,
        b.service_name_snapshot AS lead_service_name, b.province_name_snapshot AS province_name, b.district_name_snapshot AS district_name,
        1::int AS device_count, ARRAY[COALESCE(b.service_name_snapshot, s.name)]::text[] AS service_names
      FROM bookings b LEFT JOIN services s ON s.id=b.service_id WHERE b.visit_group_id IS NULL
      UNION ALL
      SELECT vg.id, 'visit_group'::text, lead.id, vg.customer_id, lead.status::text, ${visitGroupStatusSql('vg')}, vg.booking_mode, vg.slot,
        vg.preferred_start_at, vg.preferred_end_at, vg.created_at,
        lead.service_name_snapshot, lead.province_name_snapshot, lead.district_name_snapshot,
        COUNT(*) FILTER (WHERE child.status::text <> 'cancelled')::int,
        array_agg(DISTINCT COALESCE(child.service_name_snapshot, svc.name) ORDER BY COALESCE(child.service_name_snapshot, svc.name))
      FROM visit_groups vg
      JOIN LATERAL (SELECT b0.* FROM visit_group_items i0 JOIN bookings b0 ON b0.id=i0.booking_id
        WHERE i0.group_id=vg.id ORDER BY i0.sequence ASC, b0.id ASC LIMIT 1) lead ON TRUE
      JOIN visit_group_items i ON i.group_id=vg.id JOIN bookings child ON child.id=i.booking_id
      LEFT JOIN services svc ON svc.id=child.service_id
      WHERE EXISTS (SELECT 1 FROM visit_group_items ix JOIN bookings bx ON bx.id=ix.booking_id
        WHERE ix.group_id=vg.id AND bx.status::text <> 'cancelled')
      GROUP BY vg.id, vg.customer_id, vg.booking_mode, vg.slot, vg.preferred_start_at, vg.preferred_end_at,
        vg.created_at, lead.id, lead.status, lead.service_name_snapshot,
        lead.province_name_snapshot, lead.district_name_snapshot
    ), facts AS (
      SELECT u.*, (u.preferred_end_at IS NOT NULL AND u.preferred_end_at <= now()) AS overdue,
        (SELECT COUNT(*)::int FROM booking_invitations bi WHERE bi.booking_id=u.lead_id) AS invite_count,
        (SELECT COUNT(*)::int FROM booking_invitations bi WHERE bi.booking_id=u.lead_id AND bi.status::text='declined') AS declined_count,
        (SELECT COUNT(*)::int FROM booking_invitations bi WHERE bi.booking_id=u.lead_id AND bi.status::text='expired') AS expired_count,
        (SELECT COUNT(*)::int FROM booking_invitations bi WHERE bi.booking_id=u.lead_id AND bi.status::text='cancelled') AS cancelled_count,
        (SELECT COUNT(*)::int FROM booking_invitations bi WHERE bi.booking_id=u.lead_id AND bi.status::text='pending') AS pending_count,
        (SELECT COUNT(*)::int FROM booking_invitations bi WHERE bi.booking_id=u.lead_id AND bi.status::text='standby') AS standby_count,
        EXISTS(SELECT 1 FROM booking_invitations bi WHERE bi.booking_id=u.lead_id AND bi.status::text='pending' AND bi.expires_at <= now()) AS has_expired_pending,
        (SELECT bi.priority_order FROM booking_invitations bi WHERE bi.booking_id=u.lead_id AND bi.status::text='pending' ORDER BY bi.priority_order, bi.id LIMIT 1) AS current_priority,
        (SELECT bi.expires_at FROM booking_invitations bi WHERE bi.booking_id=u.lead_id AND bi.status::text='pending' ORDER BY bi.priority_order, bi.id LIMIT 1) AS current_expires,
        (SELECT so.id FROM service_orders so WHERE so.booking_id=u.lead_id ORDER BY so.created_at DESC, so.id DESC LIMIT 1) AS order_id,
        (SELECT so.code FROM service_orders so WHERE so.booking_id=u.lead_id ORDER BY so.created_at DESC, so.id DESC LIMIT 1) AS order_code,
        (SELECT so.status::text FROM service_orders so WHERE so.booking_id=u.lead_id ORDER BY so.created_at DESC, so.id DESC LIMIT 1) AS order_status,
        (u.unit_type='visit_group' AND EXISTS (
          SELECT 1 FROM visit_group_items grouped
          JOIN service_orders so ON so.booking_id=grouped.booking_id
          WHERE grouped.group_id=u.unit_id
        )) AS has_group_order,
        EXISTS(SELECT 1 FROM notifications n WHERE n.reference_id=u.lead_id AND n.reference_type='BOOKING' AND n.type='BOOKING_MATCHING_EXHAUSTED') AS has_exhausted_notice,
        EXISTS(SELECT 1 FROM notifications n WHERE n.reference_id=u.lead_id AND n.reference_type='BOOKING' AND n.type IN ('ORDER_CANCELLED','TECHNICIAN_RELEASED','TECHNICIAN_WITHDRAWAL_NO_REPLACEMENT')) AS has_conflicting_notice
      FROM units u LEFT JOIN users cu ON cu.id=u.customer_id
    )`;
  }

  private async pagedUnits(query: MatchingQueueQueryDto) {
    const params: unknown[] = [];
    const where: string[] = [];
    const bind = (v: unknown) => { params.push(v); return `$${params.length}`; };
    const bucket = query.bucket ?? 'waiting';
    if (bucket === 'waiting') where.push(`f.booking_status IN ('submitted','matching')`);
    if (bucket === 'active_matching') where.push(`f.booking_status='matching'`);
    const verifiedExhaustion = `f.booking_status='closed' AND f.invite_count>0 AND f.invite_count=f.declined_count+f.expired_count AND f.pending_count=0 AND f.standby_count=0 AND f.cancelled_count=0 AND f.order_id IS NULL AND NOT f.has_group_order AND f.has_exhausted_notice AND NOT f.has_conflicting_notice`;
    if (bucket === 'exhausted') where.push(verifiedExhaustion);
    if (bucket === 'closed_other') where.push(`f.booking_status='closed' AND NOT (${verifiedExhaustion})`);
    if (bucket === 'overdue') where.push(`f.overdue`);
    if (query.status) where.push(`f.booking_status=${bind(query.status)}`);
    if (query.bookingMode) where.push(`f.booking_mode=${bind(query.bookingMode)}`);
    if (query.unitType) where.push(`f.unit_type=${bind(query.unitType)}`);
    if (query.overdue !== undefined) where.push(`f.overdue=${bind(query.overdue)}`);
    if (query.search?.trim()) {
      const search = query.search.trim(); const folded = search.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/g, 'd').replace(/Đ/g, 'D').toLowerCase().replace(/[\\%_]/g, '\\$&');
      const like = bind(`%${folded}%`);
      const terms = [`translate(lower(COALESCE(f.lead_service_name,'')), '${VN_FROM}', '${VN_TO}') LIKE ${like} ESCAPE '\\'`,
        `translate(lower(COALESCE(cu.full_name,'')), '${VN_FROM}', '${VN_TO}') LIKE ${like} ESCAPE '\\'`];
      if (UUID_PREFIX.test(search)) terms.push(`f.unit_id::text LIKE ${bind(search.toLowerCase() + '%')}`, `f.lead_id::text LIKE ${bind(search.toLowerCase() + '%')}`);
      const code = /^(BK|VG)-([0-9a-f]{8})$/i.exec(search);
      if (code) terms.push(`replace(f.unit_id::text,'-','') ILIKE ${bind(code[2].toLowerCase() + '%')}`);
      where.push(`(${terms.join(' OR ')})`);
    }
    const sort = query.sort ?? 'attention';
    const order = sort === 'appointment_asc' ? 'f.preferred_start_at ASC NULLS LAST, f.created_at DESC' : sort === 'created_desc' ? 'f.created_at DESC' :
      `CASE WHEN (${verifiedExhaustion}) THEN 0 WHEN f.overdue AND f.booking_status IN ('submitted','matching') THEN 1 WHEN f.booking_mode='urgent' AND f.booking_status='matching' THEN 2 WHEN f.booking_status='matching' THEN 3 WHEN f.booking_status='submitted' THEN 4 ELSE 5 END, f.preferred_start_at ASC NULLS LAST, f.created_at DESC`;
    const offset = (query.page - 1) * query.pageSize;
    params.push(query.pageSize, offset);
    const filterSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const base = `${this.unitCte()}, filtered AS (SELECT f.*, cu.full_name AS customer_name, cu.phone_number AS customer_phone FROM facts f JOIN users cu ON cu.id=f.customer_id ${filterSql})`;
    const pageSql = `${base} SELECT * FROM filtered f ORDER BY ${order}, f.lead_id ASC LIMIT $${params.length - 1} OFFSET $${params.length}`;
    const countSql = `${base} SELECT COUNT(*)::int AS total FROM filtered`;
    const dataParams = params.slice(0, -2).concat(params.slice(-2));
    const countParams = params.slice(0, -2);
    const [rows, counts] = await Promise.all([this.query(pageSql, dataParams), this.query<{ total: number }>(countSql, countParams)]);
    return { rows, total: num(counts[0]?.total) };
  }

  private async mapUnit(r: Row, ordersAccess: boolean) {
    const matchingState = r.booking_status === 'cancelled' ? 'cancelled' :
      r.booking_status === 'closed' && r.has_exhausted_notice && num(r.invite_count) > 0 && num(r.invite_count) === num(r.declined_count) + num(r.expired_count) && !num(r.pending_count) && !num(r.standby_count) && !num(r.cancelled_count) && !r.order_id && !r.has_group_order && !r.has_conflicting_notice ? 'exhausted' :
      r.booking_status === 'closed' ? 'closed_unknown' : r.booking_status === 'matched' || r.order_id ? 'matched' :
      r.has_expired_pending ? 'pending_expired_awaiting_sweep' : num(r.pending_count) || num(r.standby_count) ? 'pending_invite' : 'uninvited';
    const linkedOrder = ordersAccess ? (r.order_id ? { id: String(r.order_id), code: r.order_code ?? null, status: r.order_status ?? null } : null) : null;
    return {
      unitId: String(r.unit_id), unitType: r.unit_type, unitCode: displayCode(r.unit_type === 'visit_group' ? 'VG' : 'BK', String(r.unit_id)),
      leadBookingId: String(r.lead_id), deviceCount: num(r.device_count), serviceNames: Array.isArray(r.service_names) ? r.service_names.filter(Boolean) : [],
      bookingMode: r.booking_mode, slot: r.slot ?? null, preferredStartAt: iso(r.preferred_start_at), preferredEndAt: iso(r.preferred_end_at), createdAt: iso(r.created_at),
      bookingStatus: r.booking_status, effectiveStatus: r.effective_status ?? r.booking_status, isOverdueWindow: r.overdue === true, matchingState,
      invitationSummary: { totalInvites: num(r.invite_count), declinedCount: num(r.declined_count), expiredCount: num(r.expired_count), cancelledCount: num(r.cancelled_count), pendingCount: num(r.pending_count), standbyCount: num(r.standby_count), hasExpiredPending: r.has_expired_pending === true, currentPriorityOrder: r.current_priority == null ? null : num(r.current_priority), currentExpiresAt: iso(r.current_expires) },
      customer: { id: String(r.customer_id), code: displayCode('KH', String(r.customer_id)), fullName: String(r.customer_name ?? ''), maskedPhone: maskPhone(r.customer_phone) },
      area: { provinceName: r.province_name ?? null, districtName: r.district_name ?? null }, linkedOrder,
    };
  }

  async queue(actorId: string, query: MatchingQueueQueryDto) {
    const access = await this.currentAccess(actorId);
    const page = await this.pagedUnits(query);
    const final = await this.finalAccess(actorId, access);
    const total = page.total;
    const data = await Promise.all(page.rows.map((r) => this.mapUnit(r, final.orders)));
    return { data, meta: { page: query.page, pageSize: query.pageSize, total, totalPages: Math.ceil(total / query.pageSize) } };
  }

  private async resolveUnit(unitId: string): Promise<Row> {
    const rows = await this.query(`${this.unitCte()} SELECT f.*, cu.full_name AS customer_name, cu.phone_number AS customer_phone FROM facts f JOIN users cu ON cu.id=f.customer_id WHERE f.unit_id=$1::uuid OR f.lead_id=$1::uuid OR (f.unit_type='visit_group' AND EXISTS (SELECT 1 FROM bookings child WHERE child.id=$1::uuid AND child.visit_group_id=f.unit_id)) LIMIT 1`, [unitId]);
    if (!rows[0]) throw new NotFoundException('Không tìm thấy yêu cầu matching.');
    return rows[0];
  }

  async detail(actorId: string, unitId: string) {
    const access = await this.currentAccess(actorId);
    const base = await this.resolveUnit(unitId);
    const groupId = base.unit_type === 'visit_group' ? base.unit_id : null;
    const id = base.lead_id;
    const [devices, invitations, orders, cases] = await Promise.all([
      groupId ? this.query(`SELECT b.id AS "bookingId", i.sequence, b.service_id AS "serviceId", COALESCE(b.service_name_snapshot,s.name) AS "serviceName", b.status::text AS "bookingStatus", so.id AS "orderId", so.code AS "orderCode", so.status::text AS "orderStatus" FROM visit_group_items i JOIN bookings b ON b.id=i.booking_id LEFT JOIN services s ON s.id=b.service_id LEFT JOIN service_orders so ON so.booking_id=b.id WHERE i.group_id=$1::uuid AND b.status::text <> 'cancelled' ORDER BY i.sequence,i.booking_id LIMIT 5`, [groupId]) : this.query(`SELECT b.id AS "bookingId", 1 AS sequence, b.service_id AS "serviceId", COALESCE(b.service_name_snapshot,s.name) AS "serviceName", b.status::text AS "bookingStatus", so.id AS "orderId", so.code AS "orderCode", so.status::text AS "orderStatus" FROM bookings b LEFT JOIN services s ON s.id=b.service_id LEFT JOIN service_orders so ON so.booking_id=b.id WHERE b.id=$1::uuid`, [id]),
      this.query(`SELECT bi.id,bi.group_id AS "groupId",bi.priority_order AS "priorityOrder",bi.status::text AS status,bi.invited_at AS "invitedAt",bi.responded_at AS "respondedAt",bi.expires_at AS "expiresAt",u.id AS "technicianId",u.full_name AS "fullName" FROM booking_invitations bi JOIN users u ON u.id=bi.technician_id WHERE bi.booking_id=$1::uuid ORDER BY bi.priority_order,bi.id LIMIT 100`, [id]),
      access.orders ? this.query(`SELECT so.id,so.code,so.status::text AS status FROM service_orders so JOIN bookings b ON b.id=so.booking_id WHERE ${groupId ? 'b.visit_group_id=$1::uuid' : 'b.id=$1::uuid'} ORDER BY so.created_at DESC,so.id DESC LIMIT 20`, [groupId ?? id]) : Promise.resolve([]),
      access.support ? this.query(`SELECT sc.id,sc.case_type::text AS "caseType",sc.status::text AS status,sc.created_at AS "createdAt" FROM support_cases sc WHERE ${groupId ? 'sc.booking_id IN (SELECT booking_id FROM visit_group_items WHERE group_id=$1::uuid)' : 'sc.booking_id=$1::uuid'} ORDER BY sc.created_at DESC,sc.id DESC LIMIT 20`, [groupId ?? id]) : Promise.resolve([]),
    ]);
    const final = await this.finalAccess(actorId, access);
    const mapped = await this.mapUnit(base, final.orders);
    const verified = mapped.matchingState === 'exhausted';
    return {
      ...mapped,
      exhaustionEvidence: { isVerifiedExhausted: verified, reasonCode: verified ? 'EXHAUSTED_SHORTLIST' : base.booking_status === 'closed' ? 'UNKNOWN_CLOSED' : base.booking_status === 'cancelled' ? 'CANCELLED' : base.order_id ? 'MATCHED' : 'STILL_ACTIVE', evidenceFlags: verified ? ['exhaustion_notification', 'all_invitations_terminal', 'no_linked_order'] : [] },
      devices: devices.map((d) => ({ bookingId: String(d.bookingId), sequence: num(d.sequence), serviceId: String(d.serviceId), serviceName: d.serviceName ?? null, bookingStatus: d.bookingStatus, linkedOrder: final.orders && d.orderId ? { id: String(d.orderId), code: d.orderCode, status: d.orderStatus } : null })),
      invitations: invitations.map((i) => ({ id: String(i.id), groupId: i.groupId ?? null, priorityOrder: num(i.priorityOrder), status: i.status, invitedAt: iso(i.invitedAt), respondedAt: iso(i.respondedAt), expiresAt: iso(i.expiresAt), isExpiredAtRead: i.status === 'pending' && i.expiresAt != null && new Date(i.expiresAt).getTime() <= Date.now(), technician: { id: String(i.technicianId), code: displayCode('KTV', String(i.technicianId)), fullName: String(i.fullName ?? '') } })),
      linkedOrders: final.orders ? orders.map((o) => ({ id: String(o.id), code: o.code ?? null, status: o.status })) : null,
      linkedSupportCases: final.support ? cases.map((c) => ({ id: String(c.id), code: null, caseType: c.caseType, status: c.status, createdAt: iso(c.createdAt) })) : null,
    };
  }

  async candidateDiagnostics(actorId: string, actorRole: string, unitId: string) {
    const access = await this.currentAccess(actorId);
    const unit = await this.resolveUnit(unitId);
    const candidates = await this.bookings.getCandidatesWithDiagnostics(String(unit.lead_id), { id: actorId, role: actorRole }, { asVisit: unit.unit_type === 'visit_group' });
    const final = await this.finalAccess(actorId, access);
    return {
      emptyReason: candidates.emptyReason,
      skilledCount: null,
      locationEligibleCount: null,
      eligibleCount: null,
      topRejectionSummary: null,
      candidates: candidates.candidates.map(candidateSafe),
      availableSections: { orders: final.orders, support: final.support },
    };
  }
}
