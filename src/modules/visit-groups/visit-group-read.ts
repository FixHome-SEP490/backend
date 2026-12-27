export const VISIT_GROUP_READ_STATUSES = [
  'submitted',
  'matching',
  'no_technician',
  'accepted',
  'en_route',
  'under_repair',
  'completed',
  'cancelled',
  'failed',
  'quote_declined',
  'mixed',
] as const;

export type VisitGroupReadStatus = (typeof VISIT_GROUP_READ_STATUSES)[number];

export const VISIT_GROUP_TECHNICIAN_TABS = [
  'all',
  'in_progress',
  'accepted',
  'en_route',
  'under_repair',
  'completed',
  'cancelled',
  'failed',
  'quote_declined',
  'mixed',
] as const;

export type VisitGroupTechnicianTab = (typeof VISIT_GROUP_TECHNICIAN_TABS)[number];

export interface VisitGroupReadItemStatus {
  bookingStatus?: string | null;
  orderStatus?: string | null;
  outcome?: string | null;
  hasActiveAssignment?: boolean;
}

const isTerminal = (item: VisitGroupReadItemStatus) =>
  item.outcome != null ||
  item.orderStatus === 'completed' ||
  item.orderStatus === 'cancelled' ||
  item.bookingStatus === 'cancelled';

/**
 * Derive the parent row's status from its child lifecycle; VisitGroup.status is only a legacy submitted/cancelled marker.
 * A group left with no device at all has nothing to derive from: its cancelled marker is all there is, and it used to
 * fall through to "no_technician" and show as a live request to the customer and in the matching queue (28/12).
 */
export function deriveVisitGroupStatus(items: readonly VisitGroupReadItemStatus[], legacyStatus?: string | null): VisitGroupReadStatus {
  if (!items.length && legacyStatus === 'cancelled') return 'cancelled';
  const active = items.filter(item => !isTerminal(item));
  if (active.some((item) => item.orderStatus === 'under_repair')) return 'under_repair';
  if (active.some((item) => item.orderStatus === 'en_route' && item.hasActiveAssignment)) return 'en_route';
  if (active.some((item) => item.orderStatus === 'accepted' && item.hasActiveAssignment)) return 'accepted';
  if (
    active.some((item) => item.bookingStatus === 'closed') ||
    active.some((item) => ['accepted', 'en_route'].includes(item.orderStatus ?? '') && !item.hasActiveAssignment)
  ) return 'no_technician';

  if (items.length && items.every(isTerminal)) {
    if (items.every((item) => item.outcome == null && (item.orderStatus === 'cancelled' || (item.bookingStatus === 'cancelled' && item.orderStatus == null)))) {
      return 'cancelled';
    }
    if (items.every((item) => item.outcome === 'failed')) return 'failed';
    if (items.every((item) => item.outcome === 'quote_declined')) return 'quote_declined';
    if (items.every((item) => item.outcome === 'succeeded' || (item.outcome == null && item.orderStatus === 'completed'))) return 'completed';
    return 'mixed';
  }

  if (active.some((item) => item.bookingStatus === 'matching')) return 'matching';
  if (active.some((item) => item.bookingStatus === 'submitted')) return 'submitted';
  return 'no_technician';
}

/** Parameter-free, fixed SQL expression used to filter parent rows before COUNT/OFFSET/LIMIT. */
export function visitGroupStatusSql(groupAlias = 'vg'): string {
  const activeChild = "vgi.outcome IS NULL AND (vo.status IS NULL OR vo.status NOT IN ('completed', 'cancelled')) AND vb.status <> 'cancelled'";
  const childExists = (condition: string) => `EXISTS (
    SELECT 1 FROM visit_group_items vgi
    JOIN bookings vb ON vb.id = vgi.booking_id
    LEFT JOIN service_orders vo ON vo.booking_id = vb.id
    WHERE vgi.group_id = ${groupAlias}.id AND (${condition})
  )`;
  // A NULL predicate is not a proven match (notably a completed order without outcome).
  const childrenExcept = (condition: string) => `EXISTS (
    SELECT 1 FROM visit_group_items vgi
    JOIN bookings vb ON vb.id = vgi.booking_id
    LEFT JOIN service_orders vo ON vo.booking_id = vb.id
    WHERE vgi.group_id = ${groupAlias}.id AND (${condition}) IS NOT TRUE
  )`;
  const hasActiveOrder = (status: string) => `EXISTS (
    SELECT 1 FROM visit_group_items vgi
    JOIN service_orders vo ON vo.booking_id = vgi.booking_id
    JOIN technician_assignments vta ON vta.service_order_id = vo.id AND vta.is_active = true
    JOIN bookings vb ON vb.id = vgi.booking_id
    WHERE vgi.group_id = ${groupAlias}.id AND ${activeChild} AND vo.status = '${status}'
  )`;
  const hasChildren = childExists('true');
  const allTerminal = `${hasChildren} AND NOT ${childrenExcept("vgi.outcome IS NOT NULL OR vo.status IN ('completed', 'cancelled') OR vb.status = 'cancelled'")}`;
  const allCancelled = `${hasChildren} AND NOT ${childrenExcept("vgi.outcome IS NULL AND (vo.status = 'cancelled' OR (vb.status = 'cancelled' AND vo.id IS NULL))")}`;
  const allFailed = `${hasChildren} AND NOT ${childrenExcept("vgi.outcome = 'failed'")}`;
  const allQuoteDeclined = `${hasChildren} AND NOT ${childrenExcept("vgi.outcome = 'quote_declined'")}`;
  const allSucceeded = `${hasChildren} AND NOT ${childrenExcept("vgi.outcome = 'succeeded' OR (vgi.outcome IS NULL AND vo.status = 'completed')")}`;

  return `CASE
    WHEN NOT ${hasChildren} AND ${groupAlias}.status = 'cancelled' THEN 'cancelled'
    WHEN ${childExists(`${activeChild} AND vo.status = 'under_repair'`)} THEN 'under_repair'
    WHEN ${hasActiveOrder('en_route')} THEN 'en_route'
    WHEN ${hasActiveOrder('accepted')} THEN 'accepted'
    WHEN ${childExists(`${activeChild} AND (vb.status = 'closed' OR (vo.status IN ('accepted', 'en_route') AND NOT EXISTS (SELECT 1 FROM technician_assignments vta WHERE vta.service_order_id = vo.id AND vta.is_active = true)))`)} THEN 'no_technician'
    WHEN ${allTerminal} AND ${allCancelled} THEN 'cancelled'
    WHEN ${allTerminal} AND ${allFailed} THEN 'failed'
    WHEN ${allTerminal} AND ${allQuoteDeclined} THEN 'quote_declined'
    WHEN ${allTerminal} AND ${allSucceeded} THEN 'completed'
    WHEN ${allTerminal} THEN 'mixed'
    WHEN ${childExists(`${activeChild} AND vb.status = 'matching'`)} THEN 'matching'
    WHEN ${childExists(`${activeChild} AND vb.status = 'submitted'`)} THEN 'submitted'
    ELSE 'no_technician'
  END`;
}
