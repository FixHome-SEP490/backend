import type { EntityManager } from 'typeorm';
import { GUARANTEE_STATUSES, type GuaranteeStatus } from '../booking-guarantee/entities/booking-guarantee.entity';
import type { FinanceTraceGuaranteeDto, FinanceTraceGuaranteeEntryDto } from './dto/finance-trace.dto';

/**
 * One SELECT, so the guarantee and its entries are read at the same moment and a settlement in between is never shown half
 * done. Wallet entries are found by the idempotency keys booking-guarantee.ts writes them with. A visit's cash credits are
 * limited to the invoices of this order; the other devices' parts are not named here.
 * $1 booking, $2 visit (null for a single booking), $3 order.
 */
export const FINANCE_TRACE_GUARANTEE_SQL = `SELECT g.id, g.visit_group_id AS "visitGroupId", g.status, g.amount_vnd AS "amountVnd", g.technician_share_bps AS "technicianShareBps",
    g.released_vnd AS "releasedVnd", g.applied_vnd AS "appliedVnd", g.retained_vnd AS "retainedVnd", g.technician_share_vnd AS "technicianShareVnd",
    g.platform_share_vnd AS "platformShareVnd", g.reason_text AS "reasonText", g.support_case_id AS "supportCaseId", g.held_at AS "heldAt", g.settled_at AS "settledAt",
    (SELECT COALESCE(SUM((a->>'amountVnd')::int), 0) FROM jsonb_array_elements(g.allocations) a WHERE a->>'serviceOrderId' = $3::text) AS "appliedToOrderVnd",
    (SELECT COALESCE(jsonb_agg(e ORDER BY e.at, e.id), '[]'::jsonb) FROM (
      SELECT c.id::text AS id, 'CUSTOMER' AS side, CASE c.type WHEN 'guarantee_hold' THEN 'HOLD' ELSE 'RELEASE' END AS kind, c.amount, c.created_at AS at
        FROM customer_wallet_transactions c
       WHERE c.idempotency_key IN ('GUARANTEE_HOLD:' || g.id, 'GUARANTEE_RELEASE:' || g.id) AND c.type IN ('guarantee_hold', 'guarantee_release')
      UNION ALL
      SELECT t.id::text, 'TECHNICIAN', CASE t.type::text WHEN 'guarantee_compensation' THEN 'COMPENSATION' ELSE 'APPLY' END, t.amount, t.created_at
        FROM wallet_transactions t
       WHERE t.idempotency_key IN (SELECT 'GUARANTEE_COMPENSATION:' || g.id UNION ALL
             SELECT 'GUARANTEE_CASH_CREDIT:' || g.id || ':' || (a->>'invoiceId') FROM jsonb_array_elements(g.allocations) a WHERE a->>'serviceOrderId' = $3::text)
    ) e) AS ledger
  FROM booking_guarantees g
  WHERE CASE WHEN $2::uuid IS NULL THEN g.booking_id = $1::uuid ELSE g.visit_group_id = $2::uuid END`;

const vnd = (value: unknown): number | null => {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= 0 ? number : null;
};
const iso = (value: unknown): string | null => {
  if (!(value instanceof Date) && typeof value !== 'string') return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
};
const text = (value: unknown): string | null => (typeof value === 'string' && value.trim() ? value : null);
const KINDS = ['HOLD', 'RELEASE', 'APPLY', 'COMPENSATION'];

/** What happened to the guarantee of this order's booking or visit. Null: there is none. Throws when it cannot be read. Reads only. */
export async function readFinanceTraceGuarantee(source: { query: EntityManager['query'] }, scope: { bookingId: string; visitGroupId: string | null; orderId: string },
  canReadSupport: boolean): Promise<FinanceTraceGuaranteeDto | null> {
  const rows = await source.query(FINANCE_TRACE_GUARANTEE_SQL, [scope.bookingId, scope.visitGroupId, scope.orderId]) as Array<Record<string, unknown>>;
  const row = rows[0];
  if (!row) return null;
  const entries = Array.isArray(row.ledger) ? row.ledger as Array<Record<string, unknown>> : [];
  return {
    id: String(row.id), scope: row.visitGroupId ? 'VISIT_GROUP' : 'BOOKING',
    status: (GUARANTEE_STATUSES as readonly unknown[]).includes(row.status) ? row.status as GuaranteeStatus : null,
    amountVnd: vnd(row.amountVnd), heldAt: iso(row.heldAt), settledAt: iso(row.settledAt),
    releasedVnd: vnd(row.releasedVnd), appliedVnd: vnd(row.appliedVnd), appliedToOrderVnd: vnd(row.appliedToOrderVnd), retainedVnd: vnd(row.retainedVnd),
    technicianShareVnd: vnd(row.technicianShareVnd), platformShareVnd: vnd(row.platformShareVnd), technicianShareBps: vnd(row.technicianShareBps),
    reasonText: text(row.reasonText), supportCaseId: canReadSupport ? text(row.supportCaseId) : null,
    ledger: entries.filter((entry) => text(entry.id) && KINDS.includes(String(entry.kind))).map((entry) => ({ id: String(entry.id),
      side: entry.side as FinanceTraceGuaranteeEntryDto['side'], kind: entry.kind as FinanceTraceGuaranteeEntryDto['kind'],
      amountVnd: vnd(entry.amount), createdAt: iso(entry.at) })),
  };
}
