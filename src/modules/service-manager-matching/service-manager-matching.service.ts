import { BadRequestException, Injectable, Logger, NotFoundException, Optional, ServiceUnavailableException } from '@nestjs/common';
import { isUUID } from 'class-validator';
import { randomUUID } from 'crypto';
import { DataSource, EntityManager, In } from 'typeorm';
import { BusinessException } from '../../common/exceptions/business.exception';
import { ErrorCodes } from '../../shared/constants';
import { AccountStatus, BookingStatus, InvitationStatus, Role } from '../../shared/enums';
import { AuditLogService } from '../audit-log/audit-log.service';
import { AuditLog } from '../audit-log/entities/audit-log.entity';
import { BookingsService, type TechnicianCandidate } from '../bookings/bookings.service';
import { BookingInvitationGroup } from '../bookings/entities/booking-invitation-group.entity';
import { BookingInvitation } from '../bookings/entities/booking-invitation.entity';
import { Booking } from '../bookings/entities/booking.entity';
import { checkPendingVisitQuota, lockPendingVisitCustomer } from '../bookings/pending-visit-quota';
import { type TechnicianGuarantee, technicianGuarantees, UNKNOWN_GUARANTEE } from '../booking-guarantee/booking-guarantee';
import { COOPERATION_EXITED_REASON, technicianEligibility } from '../bookings/technician-eligibility';
import { HIGH_RISK_MISSES_SQL, queueCustomerHighRisk } from '../bookings/high-risk-unmatched';
import { mirrorGroupStatus } from '../bookings/visit-group-guard';
import { ensureBookingConversation } from '../messaging/ensure-conversation';
import { MessagingService } from '../messaging/messaging.service';
import { NotificationsService } from '../notifications/notifications.service';
import { effectivePermissions } from '../rbac/rbac.service';
import { ServiceOrder } from '../service-orders/entities/service-order.entity';
import { BusinessConfigService } from '../system-config/business-config.service';
import { VN_FROM, VN_TO } from '../technicians/admin-technicians.service';
import { User } from '../users/entities/user.entity';
import { VisitGroupItem } from '../visit-groups/entities/visit-group-item.entity';
import { VisitGroup } from '../visit-groups/entities/visit-group.entity';
import { visitGroupStatusSql } from '../visit-groups/visit-group-read';
import { CreateProactiveInvitationDto } from './dto/create-proactive-invitation.dto';
import { MATCHING_BUCKETS, MatchingQueueCountsQueryDto, MatchingQueueQueryDto, type MatchingBucket } from './dto/matching-queue.dto';
import {
  evaluateDispatchCapability,
  isCanonicalVisitGroupWindowInvalid,
  isVerifiedExhaustedUnit,
  type DispatchCapability,
  type MatchingUnitDispatchFacts,
} from './matching-dispatch-policy';

type Row = Record<string, any>;
/** A unit is a visit of several devices or one booking; its guarantee is found by the same id. */
const unitScope = (r: Row) => ({ id: String(r.unit_id), visitGroupId: r.unit_type === 'visit_group' ? String(r.unit_id) : null });
type Bind = (value: unknown) => string;

/** The verified-exhaustion test shared by the queue bucket, its sort order and the bucket counts. */
const VERIFIED_EXHAUSTION_SQL = `f.booking_status='closed' AND f.latest_group_exhausted_at IS NOT NULL AND f.latest_invite_group_id IS NOT NULL AND f.latest_group_invite_count>0 AND f.latest_group_invite_count=f.latest_group_terminal_customer_count AND f.pending_count=0 AND f.standby_count=0 AND f.accepted_count=0 AND f.order_id IS NULL AND NOT f.has_group_order AND f.preferred_end_at IS NOT NULL AND NOT f.overdue`;

/** A unit nobody has taken yet: open booking, no service order (any device of a visit), no accepted invitation. */
const HIGH_RISK_OPEN_SQL = `f.booking_status IN ('submitted','matching') AND f.order_id IS NULL AND NOT f.has_group_order AND f.accepted_count=0`;

/** F5 (DECISIONS_R4): one predicate per bucket, used by the list and by the counts, so the two can never disagree. */
const BUCKET_SQL: Record<MatchingBucket, string | null> = {
  waiting: `f.booking_status IN ('submitted','matching')`,
  active_matching: `f.booking_status='matching'`,
  exhausted: VERIFIED_EXHAUSTION_SQL,
  closed_other: `f.booking_status='closed' AND NOT (${VERIFIED_EXHAUSTION_SQL})`,
  // A work bucket: only units still waiting for a technician. Units already matched, cancelled or closed whose window has
  // passed need nothing from the SM (the overdue checkbox still finds them in any status).
  overdue: `f.overdue AND f.booking_status IN ('submitted','matching')`,
  // Still open (the notice's candidates: no technician yet), over the refused/expired threshold, plus "the customer is
  // labelled high risk", bound per request from highRiskCustomerIds (the label is not SQL).
  high_risk: `${HIGH_RISK_OPEN_SQL} AND ${HIGH_RISK_MISSES_SQL}`,
  all: null,
};
type Access = { role: string; orders: boolean; support: boolean; canDispatch: boolean };
const UUID_PREFIX = /^[0-9a-f-]{6,36}$/i;
export const SM_PROACTIVE_INVITATION_ACTION = 'SM_PROACTIVE_INVITATION_SEND';

export interface ProactiveInvitationResponse {
  invitationId: string;
  groupId: string;
  unitId: string;
  status: InvitationStatus;
  expiresAt: string;
  technicianId: string;
}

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

function toDispatchFacts(r: Row): MatchingUnitDispatchFacts {
  return {
    unitType: String(r.unit_type ?? 'booking'),
    bookingStatus: String(r.booking_status ?? ''),
    preferredStartAt: r.preferred_start_at ?? null,
    preferredEndAt: r.preferred_end_at ?? null,
    overdue: r.overdue === true,
    pendingCount: num(r.pending_count),
    standbyCount: num(r.standby_count),
    acceptedCount: num(r.accepted_count),
    hasLiveStaffInvite: r.has_live_staff_invite === true,
    hasOrder: Boolean(r.order_id) || r.has_group_order === true,
    hasGroupStatusInconsistency: r.has_group_status_inconsistency === true,
    hasGroupWindowInvalid: r.has_group_window_invalid === true,
    latestGroupExhaustedAt: r.latest_group_exhausted_at ?? null,
    latestInviteGroupId: r.latest_invite_group_id ? String(r.latest_invite_group_id) : null,
    latestGroupInviteCount: num(r.latest_group_invite_count),
    latestGroupTerminalCustomerCount: num(r.latest_group_terminal_customer_count),
    customerStatus: r.customer_status != null ? String(r.customer_status) : null,
    customerIsActive: typeof r.customer_is_active === 'boolean' ? r.customer_is_active : null,
    customerSuspendedUntil: r.customer_suspended_until ?? null,
    customerPhoneVerified: typeof r.customer_phone_verified === 'boolean' ? r.customer_phone_verified : null,
    customerOtherPendingVisits: num(r.customer_other_pending_visits),
  };
}

function parseOverrides(raw: unknown): Record<string, boolean> | null {
  if (!raw) return null;
  if (typeof raw === 'string') {
    try { return JSON.parse(raw) as Record<string, boolean>; } catch { return null; }
  }
  return typeof raw === 'object' ? (raw as Record<string, boolean>) : null;
}

@Injectable()
export class ServiceManagerMatchingService {
  private readonly logger = new Logger(ServiceManagerMatchingService.name);
  constructor(
    private readonly dataSource: DataSource,
    private readonly bookings: BookingsService,
    @Optional() private readonly configService?: BusinessConfigService,
    @Optional() private readonly auditLogService?: AuditLogService,
    @Optional() private readonly messagingService?: MessagingService,
    @Optional() private readonly notificationsService?: NotificationsService,
  ) {}

  private async query<T extends Row = Row>(sql: string, params: unknown[] = []): Promise<T[]> {
    try { return await this.dataSource.query(sql, params) as T[]; }
    catch { this.logger.warn('Service Manager matching read failed'); throw new ServiceUnavailableException('Unable to read the matching queue'); }
  }

  private async readActorAccess(
    executor: { query: (sql: string, params?: unknown[]) => Promise<any> },
    actorId: string,
    requireDispatch = false,
  ): Promise<Access> {
    const rows = (await executor.query(
      `SELECT u.role::text AS role, u.is_active AS "isActive", u.status::text AS status,
        COALESCE(array_agg(DISTINCT p.code::text) FILTER (WHERE p.code IS NOT NULL), ARRAY[]::text[]) AS permissions,
        us.permission_overrides AS "permissionOverrides"
      FROM users u LEFT JOIN roles r ON r.code = u.role::text LEFT JOIN role_permissions rp ON rp.role_id = r.id
      LEFT JOIN permissions p ON p.id = rp.permission_id AND p.code = ANY($2::text[]) LEFT JOIN user_scopes us ON us.user_id = u.id
      WHERE u.id = $1::uuid AND u.role::text = ANY($3::text[]) AND u.is_active IS TRUE AND u.status::text = $4
      GROUP BY u.id, u.role, u.is_active, u.status, us.permission_overrides`,
      [actorId, ['booking:read_all', 'assignment:override', 'order:read_related', 'support:read_all'], [Role.SERVICE_MANAGER, Role.ADMIN], AccountStatus.ACTIVE],
    )) as Row[];
    const row = rows[0];
    const perms = effectivePermissions(
      String(row?.role ?? ''),
      new Set(Array.isArray(row?.permissions) ? row.permissions.map(String) : []),
      parseOverrides(row?.permissionOverrides),
    );
    const hasRead = Boolean(row && row.isActive === true && row.status === AccountStatus.ACTIVE && perms.has('booking:read_all'));
    const canDispatch = hasRead && perms.has('assignment:override');
    if (!hasRead || (requireDispatch && !canDispatch)) {
      throw new BusinessException(
        ErrorCodes.RBAC_FORBIDDEN,
        requireDispatch ? 'Bạn không có quyền gửi lời mời điều phối chủ động.' : 'Bạn không có quyền xem hàng đợi matching.',
      );
    }
    return { role: String(row.role), orders: perms.has('order:read_related'), support: perms.has('support:read_all'), canDispatch };
  }

  private async currentAccess(actorId: string): Promise<Access> {
    try {
      return await this.readActorAccess(this.dataSource, actorId, false);
    } catch (error) {
      if (error instanceof BusinessException) throw error;
      this.logger.warn('Service Manager matching access check failed');
      throw new ServiceUnavailableException('Unable to read the matching queue');
    }
  }

  private async finalAccess(actorId: string, initial: Access): Promise<Access> {
    const latest = await this.currentAccess(actorId);
    if (initial.role !== latest.role) throw new BusinessException(ErrorCodes.RBAC_FORBIDDEN, 'Your role changed while this request was in progress.');
    return {
      role: latest.role,
      orders: initial.orders && latest.orders,
      support: initial.support && latest.support,
      canDispatch: initial.canDispatch && latest.canDispatch,
    };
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
        (SELECT COUNT(*)::int FROM booking_invitations bi WHERE bi.booking_id=u.lead_id AND bi.status::text='accepted') AS accepted_count,
        EXISTS(SELECT 1 FROM booking_invitations bi WHERE bi.booking_id=u.lead_id AND bi.status::text='pending' AND bi.expires_at <= now()) AS has_expired_pending,
        EXISTS(SELECT 1 FROM booking_invitations bi WHERE bi.booking_id=u.lead_id AND bi.manual_accept_only IS TRUE AND bi.status::text='pending' AND bi.expires_at > now()) AS has_live_staff_invite,
        (SELECT bi.priority_order FROM booking_invitations bi WHERE bi.booking_id=u.lead_id AND bi.status::text='pending' ORDER BY bi.priority_order, bi.id LIMIT 1) AS current_priority,
        (SELECT bi.expires_at FROM booking_invitations bi WHERE bi.booking_id=u.lead_id AND bi.status::text='pending' ORDER BY bi.priority_order, bi.id LIMIT 1) AS current_expires,
        (SELECT big.exhausted_at FROM booking_invitations bi JOIN booking_invitation_groups big ON big.id=bi.group_id AND big.booking_id=u.lead_id WHERE bi.booking_id=u.lead_id ORDER BY bi.priority_order DESC, bi.id DESC LIMIT 1) AS latest_group_exhausted_at,
        (SELECT bi.group_id FROM booking_invitations bi WHERE bi.booking_id=u.lead_id ORDER BY bi.priority_order DESC, bi.id DESC LIMIT 1) AS latest_invite_group_id,
        (SELECT COUNT(*)::int FROM booking_invitations bi WHERE bi.booking_id=u.lead_id AND bi.group_id IS NOT NULL AND bi.group_id=(SELECT bi2.group_id FROM booking_invitations bi2 WHERE bi2.booking_id=u.lead_id ORDER BY bi2.priority_order DESC, bi2.id DESC LIMIT 1)) AS latest_group_invite_count,
        (SELECT COUNT(*)::int FROM booking_invitations bi WHERE bi.booking_id=u.lead_id AND bi.group_id IS NOT NULL AND bi.group_id=(SELECT bi2.group_id FROM booking_invitations bi2 WHERE bi2.booking_id=u.lead_id ORDER BY bi2.priority_order DESC, bi2.id DESC LIMIT 1) AND bi.status::text IN ('declined','expired') AND bi.manual_accept_only IS FALSE) AS latest_group_terminal_customer_count,
        (SELECT so.id FROM service_orders so WHERE so.booking_id=u.lead_id ORDER BY so.created_at DESC, so.id DESC LIMIT 1) AS order_id,
        (SELECT so.code FROM service_orders so WHERE so.booking_id=u.lead_id ORDER BY so.created_at DESC, so.id DESC LIMIT 1) AS order_code,
        (SELECT so.status::text FROM service_orders so WHERE so.booking_id=u.lead_id ORDER BY so.created_at DESC, so.id DESC LIMIT 1) AS order_status,
        (u.unit_type='visit_group' AND EXISTS (
          SELECT 1 FROM visit_group_items grouped
          JOIN service_orders so ON so.booking_id=grouped.booking_id
          WHERE grouped.group_id=u.unit_id
        )) AS has_group_order,
        (u.unit_type='visit_group' AND (
          EXISTS (SELECT 1 FROM visit_groups vg0 WHERE vg0.id=u.unit_id AND vg0.status='cancelled')
          OR EXISTS (
            SELECT 1 FROM visit_group_items vgi0
            JOIN bookings b0 ON b0.id=vgi0.booking_id
            WHERE vgi0.group_id=u.unit_id AND b0.status::text <> u.booking_status
          )
        )) AS has_group_status_inconsistency,
        (u.unit_type='visit_group' AND (
          u.preferred_start_at IS NULL OR u.preferred_end_at IS NULL
          OR u.preferred_start_at >= u.preferred_end_at OR u.preferred_end_at <= now()
          OR EXISTS (
            SELECT 1 FROM visit_group_items vgi0
            JOIN bookings b0 ON b0.id=vgi0.booking_id
            WHERE vgi0.group_id=u.unit_id
              AND (
                b0.preferred_start_at IS NULL OR b0.preferred_end_at IS NULL
                OR b0.preferred_start_at >= b0.preferred_end_at OR b0.preferred_end_at <= now()
                OR b0.preferred_start_at IS DISTINCT FROM u.preferred_start_at
                OR b0.preferred_end_at IS DISTINCT FROM u.preferred_end_at
                OR b0.booking_mode IS DISTINCT FROM u.booking_mode
                OR b0.slot IS DISTINCT FROM u.slot
              )
          )
        )) AS has_group_window_invalid,
        cu.status::text AS customer_status,
        cu.is_active AS customer_is_active,
        cu.booking_suspended_until AS customer_suspended_until,
        cu.is_phone_verified AS customer_phone_verified,
        (SELECT COUNT(DISTINCT COALESCE(b2.visit_group_id, b2.id))::int
          FROM bookings b2
          WHERE b2.customer_id=u.customer_id
            AND b2.status IN ('submitted','matching')
            AND b2.preferred_end_at > now()
            AND COALESCE(b2.visit_group_id, b2.id) <> u.unit_id) AS customer_other_pending_visits
      FROM units u LEFT JOIN users cu ON cu.id=u.customer_id
    )`;
  }

  /** The queue filters other than the bucket: status, mode, unit type, overdue and the text search. */
  private unitFilters(query: MatchingQueueCountsQueryDto, bind: Bind): string[] {
    const where: string[] = [];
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
    return where;
  }

  /**
   * Customers of the units that reach the refused/expired threshold under the same filters, kept when labelled
   * high risk (after any override). One read of the units and one batch read of the label, whatever the count.
   */
  private async highRiskCustomerIds(query: MatchingQueueCountsQueryDto): Promise<string[]> {
    const params: unknown[] = [];
    const bind: Bind = (v: unknown) => { params.push(v); return `$${params.length}`; };
    const where = [BUCKET_SQL.high_risk as string, ...this.unitFilters(query, bind)];
    const rows = await this.query<{ customer_id: string }>(
      `${this.unitCte()} SELECT DISTINCT f.customer_id FROM facts f JOIN users cu ON cu.id=f.customer_id WHERE ${where.join(' AND ')}`,
      params,
    );
    const ids = rows.map((r) => String(r.customer_id));
    if (!ids.length) return [];
    const risk = await queueCustomerHighRisk(this.dataSource.manager, ids);
    return ids.filter((id) => risk.get(id) === true);
  }

  private async pagedUnits(query: MatchingQueueQueryDto) {
    const params: unknown[] = [];
    const bind: Bind = (v: unknown) => { params.push(v); return `$${params.length}`; };
    const bucket = query.bucket ?? 'waiting';
    const bucketSql = BUCKET_SQL[bucket];
    const where = [...(bucketSql ? [bucketSql] : []), ...this.unitFilters(query, bind)];
    if (bucket === 'high_risk') where.push(`f.customer_id = ANY(${bind(await this.highRiskCustomerIds(query))}::uuid[])`);
    const verifiedExhaustion = VERIFIED_EXHAUSTION_SQL;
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

  private async mapUnit(r: Row, ordersAccess: boolean, customerHighRisk: boolean, guarantee: TechnicianGuarantee | undefined) {
    const facts = toDispatchFacts(r);
    const verifiedExhausted = isVerifiedExhaustedUnit(facts, new Date());
    const matchingState = r.booking_status === 'cancelled' ? 'cancelled' :
      verifiedExhausted ? 'exhausted' :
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
      // "SM hỗ trợ khách có nhãn rủi ro": the label after any override, and the invitations technicians refused or let expire.
      customerHighRisk, ...(guarantee ?? UNKNOWN_GUARANTEE), refusedCount: num(r.declined_count), expiredInviteCount: num(r.expired_count),
      area: { provinceName: r.province_name ?? null, districtName: r.district_name ?? null }, linkedOrder,
    };
  }

  async queue(actorId: string, query: MatchingQueueQueryDto) {
    const access = await this.currentAccess(actorId);
    const page = await this.pagedUnits(query);
    const final = await this.finalAccess(actorId, access);
    const total = page.total;
    const risk = await queueCustomerHighRisk(this.dataSource.manager, page.rows.map((r) => String(r.customer_id)));
    const guarantees = await technicianGuarantees(this.dataSource.manager, page.rows.map(unitScope));
    const data = await Promise.all(page.rows.map((r) => this.mapUnit(r, final.orders, risk.get(String(r.customer_id)) === true, guarantees.get(String(r.unit_id)))));
    return { data, meta: { page: query.page, pageSize: query.pageSize, total, totalPages: Math.ceil(total / query.pageSize) } };
  }

  /**
   * L07(c) F5: dispatch units per bucket under the same filters as the queue, counted in one statement on the same CTE.
   * A failed read is a 503, never a row of zeros.
   */
  async queueCounts(actorId: string, query: MatchingQueueCountsQueryDto) {
    const access = await this.currentAccess(actorId);
    const params: unknown[] = [];
    const bind: Bind = (v: unknown) => { params.push(v); return `$${params.length}`; };
    const where = this.unitFilters(query, bind);
    const filterSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const highRiskIds = await this.highRiskCustomerIds(query);
    const columns = MATCHING_BUCKETS.map((bucket) => {
      const predicate = bucket === 'high_risk' ? `${BUCKET_SQL.high_risk} AND f.customer_id = ANY(${bind(highRiskIds)}::uuid[])` : BUCKET_SQL[bucket];
      return predicate ? `COUNT(*) FILTER (WHERE ${predicate})::int AS "${bucket}"` : `COUNT(*)::int AS "${bucket}"`;
    });
    const rows = await this.query(
      `${this.unitCte()}, filtered AS (SELECT f.* FROM facts f JOIN users cu ON cu.id=f.customer_id ${filterSql})
      SELECT ${columns.join(', ')} FROM filtered f`,
      params,
    );
    if (!rows[0]) throw new ServiceUnavailableException('Unable to read the matching queue');
    await this.finalAccess(actorId, access);
    const counts = Object.fromEntries(MATCHING_BUCKETS.map((bucket) => [bucket, num(rows[0][bucket])])) as Record<MatchingBucket, number>;
    return { asOf: new Date().toISOString(), unit: 'dispatch_unit' as const, counts };
  }

  private async resolveUnit(unitId: string): Promise<Row> {
    const rows = await this.query(`${this.unitCte()} SELECT f.*, cu.full_name AS customer_name, cu.phone_number AS customer_phone FROM facts f JOIN users cu ON cu.id=f.customer_id WHERE f.unit_id=$1::uuid OR f.lead_id=$1::uuid OR (f.unit_type='visit_group' AND EXISTS (SELECT 1 FROM bookings child WHERE child.id=$1::uuid AND child.visit_group_id=f.unit_id)) LIMIT 1`, [unitId]);
    if (!rows[0]) throw new NotFoundException('Không tìm thấy yêu cầu matching.');
    return rows[0];
  }

  /**
   * R4.42: canonical VisitGroup equality check for the GET unit capability.
   * Mirrors the POST invariant (group row valid + every member identical on
   * start/end/mode/NULL-safe slot) with an explicit NULL-safe comparison.
   */
  private async hasCanonicalGroupWindowInvalid(groupId: string): Promise<boolean> {
    const rows = await this.query<Row>(
      `SELECT vg.preferred_start_at AS "groupStart", vg.preferred_end_at AS "groupEnd",
        vg.booking_mode AS "groupMode", vg.slot AS "groupSlot",
        b.preferred_start_at AS "memberStart", b.preferred_end_at AS "memberEnd",
        b.booking_mode AS "memberMode", b.slot AS "memberSlot"
       FROM visit_groups vg
       JOIN visit_group_items i ON i.group_id=vg.id
       JOIN bookings b ON b.id=i.booking_id
       WHERE vg.id=$1::uuid
       ORDER BY i.sequence ASC, b.id ASC`,
      [groupId],
    );
    if (rows.length === 0) return true;
    return isCanonicalVisitGroupWindowInvalid(
      {
        preferredStartAt: rows[0].groupStart ?? null,
        preferredEndAt: rows[0].groupEnd ?? null,
        bookingMode: rows[0].groupMode ?? null,
        slot: rows[0].groupSlot ?? null,
      },
      rows.map((row) => ({
        preferredStartAt: row.memberStart ?? null,
        preferredEndAt: row.memberEnd ?? null,
        bookingMode: row.memberMode ?? null,
        slot: row.memberSlot ?? null,
      })),
      new Date(),
    );
  }

  async detail(actorId: string, unitId: string) {
    const access = await this.currentAccess(actorId);
    const base = await this.resolveUnit(unitId);
    const groupId = base.unit_type === 'visit_group' ? base.unit_id : null;
    const id = base.lead_id;
    const [devices, invitations, orders, cases, ttlMinutes, requirePhoneVerified, groupWindowInvalid] = await Promise.all([
      groupId ? this.query(`SELECT b.id AS "bookingId", i.sequence, b.service_id AS "serviceId", COALESCE(b.service_name_snapshot,s.name) AS "serviceName", b.status::text AS "bookingStatus", so.id AS "orderId", so.code AS "orderCode", so.status::text AS "orderStatus" FROM visit_group_items i JOIN bookings b ON b.id=i.booking_id LEFT JOIN services s ON s.id=b.service_id LEFT JOIN service_orders so ON so.booking_id=b.id WHERE i.group_id=$1::uuid AND b.status::text <> 'cancelled' ORDER BY i.sequence,i.booking_id LIMIT 5`, [groupId]) : this.query(`SELECT b.id AS "bookingId", 1 AS sequence, b.service_id AS "serviceId", COALESCE(b.service_name_snapshot,s.name) AS "serviceName", b.status::text AS "bookingStatus", so.id AS "orderId", so.code AS "orderCode", so.status::text AS "orderStatus" FROM bookings b LEFT JOIN services s ON s.id=b.service_id LEFT JOIN service_orders so ON so.booking_id=b.id WHERE b.id=$1::uuid`, [id]),
      this.query(`SELECT bi.id,bi.group_id AS "groupId",bi.priority_order AS "priorityOrder",bi.status::text AS status,bi.invited_at AS "invitedAt",bi.responded_at AS "respondedAt",bi.expires_at AS "expiresAt",bi.manual_accept_only AS "manualAcceptOnly",u.id AS "technicianId",u.full_name AS "fullName" FROM booking_invitations bi JOIN users u ON u.id=bi.technician_id WHERE bi.booking_id=$1::uuid ORDER BY bi.priority_order,bi.id LIMIT 100`, [id]),
      access.orders ? this.query(`SELECT so.id,so.code,so.status::text AS status FROM service_orders so JOIN bookings b ON b.id=so.booking_id WHERE ${groupId ? 'b.visit_group_id=$1::uuid' : 'b.id=$1::uuid'} ORDER BY so.created_at DESC,so.id DESC LIMIT 20`, [groupId ?? id]) : Promise.resolve([]),
      access.support ? this.query(`SELECT sc.id,sc.case_type::text AS "caseType",sc.status::text AS status,sc.created_at AS "createdAt" FROM support_cases sc WHERE ${groupId ? 'sc.booking_id IN (SELECT booking_id FROM visit_group_items WHERE group_id=$1::uuid)' : 'sc.booking_id=$1::uuid'} ORDER BY sc.created_at DESC,sc.id DESC LIMIT 20`, [groupId ?? id]) : Promise.resolve([]),
      this.configService ? this.configService.getInt('matching.invitation_ttl_minutes', 30) : Promise.resolve(30),
      this.configService ? this.configService.getInt('auth.require_phone_verified', 0) : Promise.resolve(0),
      groupId ? this.hasCanonicalGroupWindowInvalid(groupId) : Promise.resolve(false),
    ]);
    const final = await this.finalAccess(actorId, access);
    const risk = await queueCustomerHighRisk(this.dataSource.manager, [String(base.customer_id)]);
    const guarantees = await technicianGuarantees(this.dataSource.manager, [unitScope(base)]);
    const mapped = await this.mapUnit(base, final.orders, risk.get(String(base.customer_id)) === true, guarantees.get(String(base.unit_id)));
    const verified = mapped.matchingState === 'exhausted';
    const facts = toDispatchFacts(base);
    if (groupWindowInvalid) facts.hasGroupWindowInvalid = true;
    const dispatchCapability: DispatchCapability = evaluateDispatchCapability(facts, {
      canDispatch: final.canDispatch,
      ttlMinutes,
      requirePhoneVerified: requirePhoneVerified === 1,
    });
    return {
      ...mapped,
      dispatchCapability,
      exhaustionEvidence: {
        isVerifiedExhausted: verified,
        reasonCode: verified
          ? 'EXHAUSTED_SHORTLIST'
          : base.booking_status === 'closed'
            ? 'UNKNOWN_CLOSED'
            : base.booking_status === 'cancelled'
              ? 'CANCELLED'
              : base.order_id || base.has_group_order
                ? 'MATCHED'
                : 'STILL_ACTIVE',
        evidenceFlags: verified
          ? ['durable_group_exhausted_at', 'all_latest_group_invitations_terminal', 'no_linked_order', 'valid_arrival_window']
          : [],
      },
      devices: devices.map((d) => ({ bookingId: String(d.bookingId), sequence: num(d.sequence), serviceId: String(d.serviceId), serviceName: d.serviceName ?? null, bookingStatus: d.bookingStatus, linkedOrder: final.orders && d.orderId ? { id: String(d.orderId), code: d.orderCode, status: d.orderStatus } : null })),
      invitations: invitations.map((i) => {
        const manualAcceptOnly = i.manualAcceptOnly === true;
        return {
          id: String(i.id),
          groupId: i.groupId ?? null,
          priorityOrder: num(i.priorityOrder),
          status: i.status,
          invitedAt: iso(i.invitedAt),
          respondedAt: iso(i.respondedAt),
          expiresAt: iso(i.expiresAt),
          isExpiredAtRead: i.status === 'pending' && i.expiresAt != null && new Date(i.expiresAt).getTime() <= Date.now(),
          manualAcceptOnly,
          source: manualAcceptOnly ? ('staff_manual' as const) : ('customer_auto' as const),
          technician: { id: String(i.technicianId), code: displayCode('KTV', String(i.technicianId)), fullName: String(i.fullName ?? '') },
        };
      }),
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

  /**
   * R4.42: Send a proactive manual-accept invitation from a Service Manager / Admin.
   * Never creates a ServiceOrder directly; the invited technician must explicitly ACCEPT.
   * Supports solo bookings and whole VisitGroups ("all or none"; never a lone child booking).
   */
  async createProactiveInvitation(
    actorId: string,
    unitId: string,
    dto: CreateProactiveInvitationDto,
  ): Promise<ProactiveInvitationResponse> {
    if (!isUUID(unitId) || !isUUID(dto?.technicianId) || !isUUID(dto?.requestId) || typeof dto?.reason !== 'string') {
      throw new BadRequestException('Thông tin gửi lời mời không hợp lệ.');
    }
    const trimmedReason = dto.reason.trim();
    if (trimmedReason.length < 5 || trimmedReason.length > 500) {
      throw new BadRequestException('Lý do gửi lời mời phải từ 5 đến 500 ký tự.');
    }
    if (!this.auditLogService) {
      throw new ServiceUnavailableException('Audit logging service is unavailable');
    }

    // 1. Fresh pre-lock authorization check (both booking:read_all AND assignment:override).
    const initialAccess = await this.readActorAccess(this.dataSource, actorId, true);

    // 2. Resolve canonical target identity so we acquire customer -> lead -> group -> children locks deterministically.
    const target = await this.resolveCanonicalDispatchTarget(unitId);

    const ttlMinutes = this.configService ? await this.configService.getInt('matching.invitation_ttl_minutes', 30) : 30;
    const requirePhoneVerified = this.configService ? (await this.configService.getInt('auth.require_phone_verified', 0)) === 1 : false;

    let txResult: {
      created: boolean;
      leadBookingId: string;
      invitationId: string;
      groupId: string;
      unitId: string;
      status: InvitationStatus;
      expiresAt: string;
      technicianId: string;
    };

    try {
      txResult = await this.dataSource.transaction(async (manager) => {
        // Strict lock hierarchy: customer -> lead booking -> VisitGroup -> ordered group bookings.
        await lockPendingVisitCustomer(manager, target.customerId);

        const lead = await manager.findOne(Booking, {
          where: { id: target.leadBookingId },
          lock: { mode: 'pessimistic_write' },
        });
        if (!lead) throw new NotFoundException('Không tìm thấy yêu cầu matching.');
        if (lead.customerId !== target.customerId) {
          throw new BusinessException(ErrorCodes.CONFLICT, 'Thông tin khách hàng của yêu cầu đã thay đổi.');
        }

        let allMembers: Booking[] = [lead];
        let lockedGroup: VisitGroup | undefined;
        if (target.unitType === 'booking') {
          if (lead.visitGroupId != null) {
            throw new BusinessException(
              ErrorCodes.CONFLICT,
              'Không thể gửi lời mời riêng cho từng thiết bị trong nhóm lượt sửa; hãy thao tác trên cả lượt sửa.',
            );
          }
        } else {
          const visitGroup = await manager.findOne(VisitGroup, {
            where: { id: target.unitId },
            lock: { mode: 'pessimistic_write' },
          });
          if (!visitGroup || visitGroup.customerId !== target.customerId) {
            throw new NotFoundException('Không tìm thấy nhóm lượt sửa.');
          }
          lockedGroup = visitGroup;
          const items = await manager.find(VisitGroupItem, {
            where: { groupId: visitGroup.id },
            order: { sequence: 'ASC', bookingId: 'ASC' },
          });
          if (!items.length || items[0].bookingId !== lead.id) {
            throw new BusinessException(ErrorCodes.CONFLICT, 'Cấu trúc nhóm lượt sửa đã thay đổi; vui lòng tải lại.');
          }
          const lockedChildren = await manager.find(Booking, {
            where: { visitGroupId: visitGroup.id },
            order: { id: 'ASC' },
            lock: { mode: 'pessimistic_write' },
          });
          const itemIds = new Set(items.map((item) => item.bookingId));
          if (lockedChildren.length !== items.length || lockedChildren.some((child) => !itemIds.has(child.id) || child.customerId !== target.customerId)) {
            throw new BusinessException(ErrorCodes.CONFLICT, 'Danh sách thiết bị của nhóm lượt sửa không đồng nhất.');
          }
          allMembers = lockedChildren;
        }

        // Re-verify actor active status, unchanged role, and BOTH effective permissions AFTER locks and BEFORE writes.
        const txAccess = await this.readActorAccess(manager, actorId, true);
        if (txAccess.role !== initialAccess.role) {
          throw new BusinessException(ErrorCodes.RBAC_FORBIDDEN, 'Your role changed while this request was in progress.');
        }

        const now = new Date();

        // Idempotent command replay / requestId collision check BEFORE any mutation.
        const existingByRequestId = await manager.findOneBy(BookingInvitation, { id: dto.requestId });
        if (existingByRequestId) {
          const auditRow = await manager.findOne(AuditLog, {
            where: {
              action: SM_PROACTIVE_INVITATION_ACTION,
              resourceType: 'booking_invitation',
              resourceId: dto.requestId,
            },
            order: { createdAt: 'DESC' },
          });
          const after = auditRow?.after as Record<string, unknown> | null | undefined;
          const exactReplay =
            existingByRequestId.manualAcceptOnly === true &&
            existingByRequestId.bookingId === lead.id &&
            existingByRequestId.technicianId === dto.technicianId &&
            existingByRequestId.groupId != null &&
            auditRow != null &&
            auditRow.actorUserId === actorId &&
            after?.unitId === target.unitId &&
            after?.reason === trimmedReason;
          if (!exactReplay) {
            throw new BusinessException(
              ErrorCodes.CONFLICT,
              'Mã yêu cầu (requestId) đã được sử dụng cho một lời mời khác.',
            );
          }
          return {
            created: false,
            leadBookingId: lead.id,
            invitationId: existingByRequestId.id,
            groupId: existingByRequestId.groupId!,
            unitId: target.unitId,
            status: existingByRequestId.status,
            expiresAt: iso(existingByRequestId.expiresAt) ?? now.toISOString(),
            technicianId: existingByRequestId.technicianId,
          };
        }

        // Authoritative invariant checks under locks.
        if (lockedGroup?.status === 'cancelled') {
          throw new BusinessException(ErrorCodes.CONFLICT, 'Nhóm lượt sửa đã bị hủy.');
        }
        const memberIds = allMembers.map((member) => member.id);
        const existingOrderCount = await manager.count(ServiceOrder, { where: { bookingId: In(memberIds) } });
        if (existingOrderCount > 0) {
          throw new BusinessException(ErrorCodes.CONFLICT, 'Yêu cầu này đã có đơn sửa chữa nên không thể gửi lời mời mới.');
        }

        const previousStatus = lead.status;
        if (![BookingStatus.SUBMITTED, BookingStatus.MATCHING, BookingStatus.CLOSED].includes(previousStatus)) {
          throw new BusinessException(ErrorCodes.CONFLICT, 'Trạng thái yêu cầu hiện tại không cho phép gửi lời mời.');
        }
        if (allMembers.some((member) => member.status !== previousStatus)) {
          throw new BusinessException(ErrorCodes.CONFLICT, 'Trạng thái các thiết bị trong nhóm lượt sửa không đồng nhất.');
        }

        // Valid future arrival window across all members and positive TTL.
        if (!Number.isFinite(ttlMinutes) || ttlMinutes <= 0) {
          throw new BusinessException(ErrorCodes.CONFLICT, 'Thời hạn lời mời hiện không hợp lệ.');
        }
        let earliestMemberEndMs = Number.POSITIVE_INFINITY;
        for (const member of allMembers) {
          const start = member.preferredStartAt instanceof Date ? member.preferredStartAt : member.preferredStartAt ? new Date(member.preferredStartAt) : null;
          const end = member.preferredEndAt instanceof Date ? member.preferredEndAt : member.preferredEndAt ? new Date(member.preferredEndAt) : null;
          if (!start || !end || !Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime()) || !(start < end) || end.getTime() <= now.getTime()) {
            throw new BusinessException(ErrorCodes.CONFLICT, 'Khung giờ hẹn của yêu cầu đã hết hạn hoặc không hợp lệ.');
          }
          // Group creation and rescheduling mirror one canonical arrival session onto every booking.
          if (lockedGroup && (
            start.toISOString() !== iso(lockedGroup.preferredStartAt) ||
            end.toISOString() !== iso(lockedGroup.preferredEndAt) ||
            member.bookingMode !== lockedGroup.bookingMode ||
            (member.slot ?? null) !== (lockedGroup.slot ?? null)
          )) {
            throw new BusinessException(ErrorCodes.CONFLICT, 'Khung giờ hẹn của các thiết bị trong nhóm lượt sửa không đồng nhất.');
          }
          if (end.getTime() < earliestMemberEndMs) earliestMemberEndMs = end.getTime();
        }
        const configuredExpiryMs = now.getTime() + ttlMinutes * 60_000;
        const expiresAt = new Date(Math.min(configuredExpiryMs, earliestMemberEndMs));
        if (expiresAt.getTime() <= now.getTime()) {
          throw new BusinessException(ErrorCodes.CONFLICT, 'Thời gian còn lại của khung giờ hẹn không đủ để gửi lời mời.');
        }

        // Check existing invitations across lead and ensure no stray open/accepted invites on siblings.
        const siblingIds = memberIds.filter((id) => id !== lead.id);
        if (siblingIds.length > 0) {
          const siblingInvites = await manager.count(BookingInvitation, {
            where: {
              bookingId: In(siblingIds),
              status: In([InvitationStatus.PENDING, InvitationStatus.STANDBY, InvitationStatus.ACCEPTED]),
            },
          });
          if (siblingInvites > 0) {
            throw new BusinessException(ErrorCodes.CONFLICT, 'Nhóm lượt sửa có lời mời không hợp lệ trên thiết bị phụ.');
          }
        }

        const existingInvitations = await manager.find(BookingInvitation, {
          where: { bookingId: lead.id },
          order: { priorityOrder: 'ASC', id: 'ASC' },
        });
        if (existingInvitations.some((inv) => inv.status === InvitationStatus.ACCEPTED)) {
          throw new BusinessException(ErrorCodes.CONFLICT, 'Yêu cầu đã có kỹ thuật viên chấp nhận lời mời.');
        }

        const liveStaffPending = existingInvitations.filter(
          (inv) => inv.manualAcceptOnly === true && inv.status === InvitationStatus.PENDING && inv.expiresAt != null && new Date(inv.expiresAt).getTime() > now.getTime(),
        );
        if (liveStaffPending.length > 0) {
          throw new BusinessException(ErrorCodes.CONFLICT, 'Yêu cầu đang có một lời mời điều phối chủ động còn hiệu lực.');
        }

        // Durable exhaustion verification when reopening a CLOSED unit.
        if (previousStatus === BookingStatus.CLOSED) {
          await this.assertVerifiedClosedExhaustion(manager, lead.id, existingInvitations);
        }

        // Customer eligibility + quota (reopening CLOSED must fit quota; active SUBMITTED/MATCHING is not double-counted).
        const customer = await manager.findOneBy(User, { id: target.customerId });
        const customerSuspended = customer?.bookingSuspendedUntil != null && new Date(customer.bookingSuspendedUntil).getTime() > now.getTime();
        if (
          !customer ||
          customer.status !== AccountStatus.ACTIVE ||
          customer.isActive !== true ||
          customerSuspended ||
          (requirePhoneVerified && customer.isPhoneVerified !== true)
        ) {
          throw new BusinessException(ErrorCodes.CONFLICT, 'Tài khoản khách hàng hiện không đủ điều kiện để điều phối.');
        }
        if (previousStatus === BookingStatus.CLOSED) {
          const quotaOk = await checkPendingVisitQuota(manager, target.customerId, lead.visitGroupId ?? lead.id, false);
          if (!quotaOk) {
            throw new BusinessException(ErrorCodes.PENDING_VISIT_LIMIT_REACHED, 'Khách hàng đã đạt giới hạn tối đa hai lượt sửa đang chờ.');
          }
        }

        // Technician eligibility (authoritative shared check under transaction; never return 403 for ineligible tech).
        if (dto.technicianId === target.customerId) {
          throw new BusinessException(ErrorCodes.TECHNICIAN_NOT_ELIGIBLE, 'Không thể mời chính khách hàng làm kỹ thuật viên.');
        }
        // V3 C02: lock the technician's User row (shared) before eligibility, like every other work-handing path, so an
        // exit confirmation (User FOR UPDATE) and this invitation serialize: either the exit wins and the technician is
        // ineligible here, or the invitation wins and is an old obligation counted by the exit.
        const lockedTechnician = await manager.findOne(User, { where: { id: dto.technicianId }, lock: { mode: 'pessimistic_read' } });
        if (requirePhoneVerified) {
          const techUser = lockedTechnician;
          if (!techUser?.isPhoneVerified) {
            throw new BusinessException(ErrorCodes.TECHNICIAN_NOT_ELIGIBLE, 'Kỹ thuật viên chưa xác thực số điện thoại.');
          }
        }
        const eligibility = await technicianEligibility(manager, dto.technicianId, lead);
        if (eligibility.reason === COOPERATION_EXITED_REASON) {
          throw new BusinessException(ErrorCodes.TECHNICIAN_COOPERATION_EXITED, 'Kỹ thuật viên đã dừng hợp tác với FixHome, không nhận việc mới.');
        }
        if (!eligibility.eligible) {
          throw new BusinessException(
            ErrorCodes.TECHNICIAN_NOT_ELIGIBLE,
            eligibility.reason ?? 'Kỹ thuật viên không đủ điều kiện nhận yêu cầu này.',
          );
        }

        // Expire any overdue (already past expiresAt) staff PENDING invitations before creating the new staff invitation.
        const expiredStaffPendingIds = existingInvitations
          .filter(
            (inv) => inv.manualAcceptOnly === true && inv.status === InvitationStatus.PENDING && (inv.expiresAt == null || new Date(inv.expiresAt).getTime() <= now.getTime()),
          )
          .map((inv) => inv.id);
        if (expiredStaffPendingIds.length > 0) {
          await manager.update(
            BookingInvitation,
            { id: In(expiredStaffPendingIds) },
            { status: InvitationStatus.EXPIRED, respondedAt: now },
          );
        }

        // Cancel ONLY competing customer PENDING / STANDBY invitations, preserving all terminal history.
        const competingCustomerIds = existingInvitations
          .filter(
            (inv) => inv.manualAcceptOnly !== true && (inv.status === InvitationStatus.PENDING || inv.status === InvitationStatus.STANDBY),
          )
          .map((inv) => inv.id);
        if (competingCustomerIds.length > 0) {
          await manager
            .createQueryBuilder()
            .update(BookingInvitation)
            .set({ status: InvitationStatus.CANCELLED, respondedAt: now })
            .where('booking_id = :bookingId AND manual_accept_only = false AND status IN (:...statuses)', {
              bookingId: lead.id,
              statuses: [InvitationStatus.PENDING, InvitationStatus.STANDBY],
            })
            .execute();
        }

        const nextPriorityOrder = Math.max(0, ...existingInvitations.map((inv) => inv.priorityOrder)) + 1;
        const newGroup = manager.create(BookingInvitationGroup, {
          id: randomUUID(),
          bookingId: lead.id,
          exhaustedAt: null,
        });
        await manager.save(BookingInvitationGroup, newGroup);

        const newInvitation = {
          id: dto.requestId,
          groupId: newGroup.id,
          bookingId: lead.id,
          technicianId: dto.technicianId,
          priorityOrder: nextPriorityOrder,
          status: InvitationStatus.PENDING,
          invitedAt: now,
          respondedAt: null,
          expiresAt,
          manualAcceptOnly: true,
        };
        // Different bookings lock different rows. A concurrent requestId must never become an UPDATE.
        await manager.insert(BookingInvitation, newInvitation);

        await manager.update(Booking, lead.id, { status: BookingStatus.MATCHING });
        if (target.unitType === 'visit_group') {
          await mirrorGroupStatus(manager, lead, BookingStatus.MATCHING);
        }

        // Open/reuse conversation inside the transaction; never leak internal reason.
        if (this.messagingService) {
          await this.messagingService.ensureConversation(manager, lead, dto.technicianId);
        } else {
          await ensureBookingConversation(manager, lead, dto.technicianId);
        }

        // Mandatory strict transactional audit insert; failure rolls back the entire transaction.
        await this.auditLogService!.logWithManagerStrict(manager, {
          actorUserId: actorId,
          actorRole: txAccess.role,
          action: SM_PROACTIVE_INVITATION_ACTION,
          resourceType: 'booking_invitation',
          resourceId: newInvitation.id,
          before: {
            bookingStatus: previousStatus,
            cancelledCustomerInvitationIds: competingCustomerIds,
          },
          after: {
            requestId: dto.requestId,
            invitationId: newInvitation.id,
            groupId: newGroup.id,
            unitId: target.unitId,
            unitType: target.unitType,
            leadBookingId: lead.id,
            technicianId: dto.technicianId,
            reason: trimmedReason,
            source: 'staff_manual',
            manualAcceptOnly: true,
            expiresAt: expiresAt.toISOString(),
          },
        });

        return {
          created: true,
          leadBookingId: lead.id,
          invitationId: newInvitation.id,
          groupId: newGroup.id,
          unitId: target.unitId,
          status: InvitationStatus.PENDING,
          expiresAt: expiresAt.toISOString(),
          technicianId: dto.technicianId,
        };
      });
    } catch (error) {
      if ((error as { code?: string })?.code === '23505') {
        throw new BusinessException(
          ErrorCodes.CONFLICT,
          'Mã yêu cầu (requestId) đã được sử dụng cho một lời mời khác.',
        );
      }
      throw error;
    }

    // Post-commit technician notification: fire ONLY on newly created invitation, NEVER on replay, NEVER leak internal reason.
    if (txResult.created && this.notificationsService) {
      await this.notificationsService
        .createNotification({
          userId: txResult.technicianId,
          title: 'Lời mời nhận việc từ FixHome',
          message: 'Điều phối viên FixHome vừa gửi cho bạn một lời mời nhận việc. Vui lòng kiểm tra chi tiết và tự xác nhận trước khi hết hạn.',
          type: 'BOOKING_INVITATION',
          referenceId: txResult.leadBookingId,
          referenceType: 'BOOKING',
        })
        .catch(() => undefined);
    }

    return {
      invitationId: txResult.invitationId,
      groupId: txResult.groupId,
      unitId: txResult.unitId,
      status: txResult.status,
      expiresAt: txResult.expiresAt,
      technicianId: txResult.technicianId,
    };
  }

  private async resolveCanonicalDispatchTarget(unitId: string): Promise<{
    unitType: 'booking' | 'visit_group';
    unitId: string;
    leadBookingId: string;
    customerId: string;
  }> {
    const groupRows = await this.query<{
      unitId: string;
      customerId: string;
      leadBookingId: string | null;
    }>(
      `SELECT vg.id AS "unitId", vg.customer_id AS "customerId",
        (SELECT i.booking_id FROM visit_group_items i WHERE i.group_id = vg.id ORDER BY i.sequence ASC, i.booking_id ASC LIMIT 1) AS "leadBookingId"
       FROM visit_groups vg WHERE vg.id = $1::uuid LIMIT 1`,
      [unitId],
    );
    if (groupRows[0]) {
      if (!groupRows[0].leadBookingId) {
        throw new BusinessException(ErrorCodes.CONFLICT, 'Nhóm lượt sửa không có thiết bị đại diện hợp lệ.');
      }
      return {
        unitType: 'visit_group',
        unitId: String(groupRows[0].unitId),
        leadBookingId: String(groupRows[0].leadBookingId),
        customerId: String(groupRows[0].customerId),
      };
    }

    const bookingRows = await this.query<{
      id: string;
      customerId: string;
      visitGroupId: string | null;
    }>(
      `SELECT b.id, b.customer_id AS "customerId", b.visit_group_id AS "visitGroupId"
       FROM bookings b WHERE b.id = $1::uuid LIMIT 1`,
      [unitId],
    );
    if (!bookingRows[0]) {
      throw new NotFoundException('Không tìm thấy yêu cầu matching.');
    }
    if (bookingRows[0].visitGroupId != null) {
      throw new BusinessException(
        ErrorCodes.CONFLICT,
        'Không thể gửi lời mời riêng cho từng thiết bị trong nhóm lượt sửa; hãy thao tác trên cả lượt sửa.',
      );
    }
    return {
      unitType: 'booking',
      unitId: String(bookingRows[0].id),
      leadBookingId: String(bookingRows[0].id),
      customerId: String(bookingRows[0].customerId),
    };
  }

  private async assertVerifiedClosedExhaustion(
    manager: EntityManager,
    leadBookingId: string,
    invitations: BookingInvitation[],
  ): Promise<void> {
    if (invitations.length === 0) {
      throw new BusinessException(ErrorCodes.CONFLICT, 'Yêu cầu đã đóng nhưng không có bằng chứng hết ứng viên xác thực.');
    }
    if (invitations.some((inv) => [InvitationStatus.PENDING, InvitationStatus.STANDBY, InvitationStatus.ACCEPTED].includes(inv.status))) {
      throw new BusinessException(ErrorCodes.CONFLICT, 'Yêu cầu đã đóng có trạng thái lời mời không hợp lệ.');
    }
    const sortedDesc = [...invitations].sort((a, b) =>
      b.priorityOrder !== a.priorityOrder ? b.priorityOrder - a.priorityOrder : b.id.localeCompare(a.id),
    );
    const latestGroupId = sortedDesc[0]?.groupId ?? null;
    if (!latestGroupId) {
      throw new BusinessException(ErrorCodes.CONFLICT, 'Yêu cầu đã đóng không có nhóm lời mời xác thực.');
    }
    const latestGroup = await manager.findOne(BookingInvitationGroup, {
      where: { id: latestGroupId, bookingId: leadBookingId },
    });
    if (!latestGroup || latestGroup.exhaustedAt == null) {
      throw new BusinessException(ErrorCodes.CONFLICT, 'Yêu cầu đã đóng không có dấu vết hết ứng viên xác thực của lượt gần nhất.');
    }
    const latestGroupInvites = invitations.filter((inv) => inv.groupId === latestGroup.id);
    if (
      latestGroupInvites.length === 0 ||
      latestGroupInvites.some(
        (inv) =>
          inv.manualAcceptOnly === true ||
          (inv.status !== InvitationStatus.DECLINED && inv.status !== InvitationStatus.EXPIRED),
      )
    ) {
      throw new BusinessException(ErrorCodes.CONFLICT, 'Nhóm lời mời gần nhất chưa kết thúc hết ứng viên hợp lệ.');
    }
  }
}
