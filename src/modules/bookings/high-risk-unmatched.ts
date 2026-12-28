import { Logger } from '@nestjs/common';
import type { DataSource, EntityManager } from 'typeorm';
import { customerHighRiskAfterOverride } from '../customer-risk/customer-risk';
import { CUSTOMER_RISK_RULES } from '../customer-risk/customer-risk-rules';
import { effectivePermissions } from '../rbac/rbac.service';

const logger = new Logger('HighRiskUnmatched');

export const HIGH_RISK_UNMATCHED_NOTICE = 'BOOKING_HIGH_RISK_UNMATCHED';

/** Read access to the SM matching queue plus the right to dispatch from it: who gets the notice. */
export const HIGH_RISK_NOTICE_PERMISSIONS = ['booking:read_all', 'assignment:override'] as const;

type Querier = Pick<EntityManager, 'query'>;

/** "Khách có rủi ro cao" as the SM queue and its notice read it: the label after a manager's override, in one batch. */
export function queueCustomerHighRisk(manager: Querier, customerIds: string[]): Promise<Map<string, boolean>> {
  return customerHighRiskAfterOverride(manager, customerIds);
}

/** Refused plus expired invitations of a unit's lead booking reach the bucket threshold. */
export function reachesHighRiskMisses(refusedCount: number, expiredInviteCount: number): boolean {
  return refusedCount + expiredInviteCount >= CUSTOMER_RISK_RULES.queueRefusedOrExpiredAtLeast;
}

/** The SQL side of reachesHighRiskMisses on the queue's `facts` row. */
export const HIGH_RISK_MISSES_SQL = `(f.declined_count + f.expired_count) >= ${Number(CUSTOMER_RISK_RULES.queueRefusedOrExpiredAtLeast)}`;

function parseOverrides(raw: unknown): Record<string, boolean> | null {
  if (!raw) return null;
  try {
    const value = typeof raw === 'string' ? JSON.parse(raw) : raw;
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, boolean> : null;
  } catch {
    return null;
  }
}

/** Active service managers who can read and dispatch the matching queue (role grants plus account overrides). Admins are left out. */
export async function highRiskNoticeRecipients(manager: Querier): Promise<string[]> {
  const rows: Array<{ id: string; role: string; permissions: string[] | null; overrides: unknown }> = await manager.query(
    `SELECT u.id, u.role::text AS role,
        COALESCE(array_agg(DISTINCT p.code::text) FILTER (WHERE p.code IS NOT NULL), ARRAY[]::text[]) AS permissions,
        us.permission_overrides AS overrides
       FROM users u
       LEFT JOIN roles r ON r.code = u.role::text
       LEFT JOIN role_permissions rp ON rp.role_id = r.id
       LEFT JOIN permissions p ON p.id = rp.permission_id AND p.code = ANY($1::text[])
       LEFT JOIN user_scopes us ON us.user_id = u.id
      WHERE u.role::text = 'service_manager' AND u.is_active IS TRUE AND u.status::text = 'active'
      GROUP BY u.id, u.role, us.permission_overrides`,
    [HIGH_RISK_NOTICE_PERMISSIONS],
  );
  return rows
    .filter((row) => {
      const perms = effectivePermissions(row.role, new Set(Array.isArray(row.permissions) ? row.permissions : []), parseOverrides(row.overrides));
      return HIGH_RISK_NOTICE_PERMISSIONS.every((code) => perms.has(code));
    })
    .map((row) => row.id);
}

interface Candidate { bookingId: string; customerId: string; misses: number | string }

/**
 * BOOKING_HIGH_RISK_UNMATCHED: once per booking, to the managers who dispatch, when a high-risk customer's
 * request is still open with no technician, at least `queueRefusedOrExpiredAtLeast` invitations were refused or
 * expired, and its window ends within `unmatchedNoticeMinutesBeforeEnd` minutes (one already past its window and
 * still open is told once too). Runs from the matching sweep. A visit's invitations sit on its lead booking, so
 * the lead is the one checked and recorded; the notice references the dispatch unit the SM queue opens
 * (`GET /service-manager/matching/units/:id`): the booking, or the visit group for a multi-device visit. Never sent twice: a booking is notified only when its row in
 * customer_risk_unmatched_notices was inserted here (ON CONFLICT DO NOTHING), in the same transaction as the
 * notices. Returns the bookings notified.
 */
export async function notifyHighRiskUnmatched(dataSource: Pick<DataSource, 'transaction'>): Promise<string[]> {
  return dataSource.transaction(async (manager) => {
    const candidates: Candidate[] = await manager.query(
      `SELECT b.id AS "bookingId", b.customer_id AS "customerId", m.misses
         FROM bookings b
         CROSS JOIN LATERAL (
           SELECT COUNT(*) FILTER (WHERE bi.status::text IN ('declined', 'expired'))::int AS misses
             FROM booking_invitations bi WHERE bi.booking_id = b.id) m
        WHERE b.status::text IN ('submitted', 'matching')
          AND b.preferred_end_at IS NOT NULL
          AND b.preferred_end_at <= now() + make_interval(mins => $1::int)
          AND m.misses >= $2::int
          AND NOT EXISTS (SELECT 1 FROM service_orders so WHERE so.booking_id = b.id)
          AND NOT EXISTS (SELECT 1 FROM booking_invitations a WHERE a.booking_id = b.id AND a.status::text = 'accepted')
          AND NOT EXISTS (SELECT 1 FROM customer_risk_unmatched_notices d WHERE d.booking_id = b.id)
        ORDER BY b.preferred_end_at ASC
        LIMIT 200`,
      [CUSTOMER_RISK_RULES.unmatchedNoticeMinutesBeforeEnd, CUSTOMER_RISK_RULES.queueRefusedOrExpiredAtLeast],
    );
    if (!candidates.length) return [];
    const risk = await queueCustomerHighRisk(manager, candidates.map((c) => c.customerId));
    const due = candidates.filter((c) => risk.get(c.customerId) === true && reachesHighRiskMisses(Number(c.misses), 0));
    if (!due.length) return [];
    const recipients = await highRiskNoticeRecipients(manager);
    if (!recipients.length) {
      // Nothing recorded: the notice goes out on a later sweep once a manager can dispatch.
      logger.warn(`no service manager can dispatch; ${due.length} high-risk request(s) left unnotified`);
      return [];
    }
    const claimed: Array<{ bookingId: string }> = await manager.query(
      `INSERT INTO customer_risk_unmatched_notices (booking_id, customer_id)
       SELECT * FROM unnest($1::uuid[], $2::uuid[])
       ON CONFLICT (booking_id) DO NOTHING
       RETURNING booking_id AS "bookingId"`,
      [due.map((c) => c.bookingId), due.map((c) => c.customerId)],
    );
    const ids = claimed.map((row) => row.bookingId);
    if (!ids.length) return [];
    await manager.query(
      `INSERT INTO notifications (user_id, title, message, type, is_read, reference_id, reference_type)
       SELECT r.user_id, 'Khách có rủi ro cao chưa có kỹ thuật viên',
              'Yêu cầu BK-' || upper(left(replace(b.id::text, '-', ''), 8)) || COALESCE(' (' || b.service_name_snapshot || ')', '')
                || ' của khách có rủi ro cao đã bị từ chối hoặc hết hạn lời mời nhiều lần và sắp hết khung giờ hẹn. Vui lòng hỗ trợ điều phối.',
              $3, false, COALESCE(b.visit_group_id, b.id), CASE WHEN b.visit_group_id IS NULL THEN 'BOOKING' ELSE 'VISIT_GROUP' END
         FROM bookings b CROSS JOIN unnest($2::uuid[]) AS r(user_id)
        WHERE b.id = ANY($1::uuid[])`,
      [ids, recipients, HIGH_RISK_UNMATCHED_NOTICE],
    );
    logger.log(`notified ${recipients.length} manager(s) about ${ids.length} high-risk unmatched request(s)`);
    return ids;
  });
}
