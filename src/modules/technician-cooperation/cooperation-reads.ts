import type { EntityManager } from 'typeorm';
import { WARRANTY_CLAIM_ACTIVE_STATUSES, WarrantyStatus } from '../../shared/enums';
import { COOPERATION_CONFIG_KEYS, type ExitConfigSnapshot, type ObligationItem, type ObligationKind, type ObligationSnapshot, type ReserveQuote } from './cooperation.types';

const on = (value: string | undefined) => (value ?? '').trim().toLowerCase() === 'on';

/**
 * The three keys straight from system_configs, not through the 60 s BusinessConfigService cache, so the preview and the
 * confirmation read the same version. A missing key keeps the safe default (off, 0, off).
 */
export async function readCooperationConfig(manager: EntityManager): Promise<ExitConfigSnapshot> {
  const keys = Object.values(COOPERATION_CONFIG_KEYS);
  const rows: Array<{ key: string; value: string; updatedAt: Date | string | null }> = await manager.query(
    'SELECT key, value, updated_at AS "updatedAt" FROM system_configs WHERE key = ANY($1::text[])', [keys]);
  const value = (key: string) => rows.find((r) => r.key === key)?.value;
  const updatedAt: Record<string, string | null> = {};
  for (const key of keys) {
    const at = rows.find((r) => r.key === key)?.updatedAt;
    updatedAt[key] = at ? new Date(at).toISOString() : null;
  }
  return {
    exitEnabled: on(value(COOPERATION_CONFIG_KEYS.exitEnabled)),
    // PO 26/12/2026: the security reserve and its live/sandbox switches are gone. Only wallet.minimum_balance is kept
    // back, so no exit quotes or holds money any more, whatever an old row in system_configs still says.
    reserveAmountVnd: 0,
    reserveLive: false,
    reserveSandbox: false,
    updatedAt,
  };
}

/**
 * PO 26/12/2026, one read for the wallet: a technician who confirmed an exit takes no new job, and keeps only
 * wallet.minimum_balance back (the amount above it stays withdrawable). Once that exit is in force (old orders, warranties
 * and claims all cleared) the minimum is released too. An exit ended by an approved return counts as active again.
 * `obligationsClearedAt` is when the server confirmed it: the only source of "Đã thanh lý" on the technician's screens.
 */
export async function cooperationWalletState(manager: EntityManager, technicianId: string):
Promise<{ exited: boolean; minimumReleased: boolean; obligationsClearedAt: string | null }> {
  const [row] = await manager.query(
    `SELECT (c.state = 'EXITED') AS exited, (c.state = 'EXITED' AND e.cleared_at IS NOT NULL) AS released, e.cleared_at AS "clearedAt"
     FROM technician_cooperations c
     CROSS JOIN LATERAL (SELECT max(x.obligations_cleared_at) AS cleared_at FROM technician_exit_episodes x
       WHERE x.technician_id = c.technician_id AND x.ended_at IS NULL) e
     WHERE c.technician_id = $1`, [technicianId],
  ) as Array<{ exited: boolean; released: boolean; clearedAt?: Date | string | null }> | undefined ?? [];
  const minimumReleased = row?.released === true;
  return {
    exited: row?.exited === true,
    minimumReleased,
    obligationsClearedAt: minimumReleased && row?.clearedAt ? new Date(row.clearedAt).toISOString() : null,
  };
}

/**
 * SM-07: one definition of each obligation, used by the counts and by the list so the two always agree.
 * Parameters are fixed: $1 technician, $2 observed time, $3 open claim statuses, $4 exit confirmation (null: everything
 * up to now), $5 warranty statuses still running. See obligationParams.
 */
const ORDER_FROM = 'technician_assignments a JOIN service_orders o ON o.id = a.service_order_id';
const ORDER_WHERE = `a.technician_id = $1 AND a.is_active AND o.status::text IN ('accepted', 'en_route', 'under_repair')
           AND ($4::timestamptz IS NULL OR a.assigned_at <= $4::timestamptz)`;
const WARRANTY_FROM = `warranty_coverages c
         CROSS JOIN LATERAL (SELECT a.technician_id, a.assigned_at FROM technician_assignments a WHERE a.service_order_id = c.service_order_id
                 ORDER BY a.assigned_at DESC LIMIT 1) last`;
const WARRANTY_WHERE = `c.status::text = ANY($5::text[]) AND c.expires_at > $2 AND last.technician_id = $1
           AND ($4::timestamptz IS NULL OR last.assigned_at <= $4::timestamptz)`;
const CLAIM_FROM = 'warranty_claims w';
const CLAIM_WHERE = `w.status::text = ANY($3::text[])
           AND (EXISTS (SELECT 1 FROM technician_assignments a WHERE a.service_order_id = w.service_order_id
                 AND a.technician_id = $1 AND ($4::timestamptz IS NULL OR a.assigned_at <= $4::timestamptz))
             OR (w.technician_id = $1 AND ($4::timestamptz IS NULL OR w.created_at <= $4::timestamptz)))`;

const obligationParams = (technicianId: string, now: Date, episodeConfirmedAt: Date | null): unknown[] =>
  [technicianId, now, [...WARRANTY_CLAIM_ACTIVE_STATUSES], episodeConfirmedAt, [WarrantyStatus.PENDING, WarrantyStatus.ACTIVE]];

/**
 * C04 adapter: the technician's old obligations, from data (never from a fixed number of days).
 * - orders: active assignments on orders still accepted, en route or under repair;
 * - warranties: orders whose last assignment is this technician with a coverage not ended (pending or active) and not
 *   past its date (FINAL F11: a pending coverage is a warranty still to run);
 * - claims: open warranty claims (an overdue one included) on this technician's orders, whoever holds them now (FINAL
 *   F11, decision 2: handing a claim to another technician does not end the obligation), or held by this technician.
 * V6 COOP-03: with `episodeConfirmedAt` the count is scoped to one exit: only orders this technician was assigned at or
 * before that confirmation (no new work could be handed out after it). Work taken after a return is never mixed into
 * an older exit; a claim opened late on one of those orders still counts. Without it: everything up to now (preview).
 * Any read error propagates: the caller never treats a failed read as clear.
 */
export async function readObligations(manager: EntityManager, technicianId: string, now = new Date(),
  episodeConfirmedAt: Date | null = null): Promise<ObligationSnapshot> {
  const [row] = await manager.query(
    `SELECT
       (SELECT count(*)::int FROM ${ORDER_FROM} WHERE ${ORDER_WHERE}) AS "activeOrders",
       (SELECT count(DISTINCT c.service_order_id)::int FROM ${WARRANTY_FROM} WHERE ${WARRANTY_WHERE}) AS "activeWarranties",
       (SELECT count(*)::int FROM ${CLAIM_FROM} WHERE ${CLAIM_WHERE}) AS "openClaims"`,
    obligationParams(technicianId, now, episodeConfirmedAt),
  ) as Array<{ activeOrders: number; activeWarranties: number; openClaims: number }>;
  if (!row) throw new Error('Obligation read returned nothing');
  const count = (n: unknown) => {
    const v = Number(n);
    if (!Number.isSafeInteger(v) || v < 0) throw new Error('Obligation read returned an invalid count');
    return v;
  };
  return { activeOrders: count(row.activeOrders), activeWarranties: count(row.activeWarranties), openClaims: count(row.openClaims), observedAt: now.toISOString() };
}

type ObligationRow = {
  kind: ObligationKind; orderId: string; orderCode: string | null; claimId: string | null; status: string; dueAt: Date | string | null;
  coverages: Array<{ id: string; label: string | null; status: string; expiresAt: string }> | null;
  held: boolean; holder: boolean; handedAway: boolean;
};

/**
 * SM-07: the obligations themselves, one page, from the same clauses, exit scope and moment as readObligations. A warranty
 * is one row per order (as it is counted) with its coverages inside. Order: jobs, then claims, then warranties; the
 * nearest date first. A claim another technician holds is listed read only: this read hands out no access of its own,
 * `canOpen` only repeats what the job and warranty screens already allow (see WarrantyClaimsTechnicianService.getMine).
 */
export async function listObligations(manager: EntityManager, technicianId: string, now: Date, episodeConfirmedAt: Date | null,
  query: { kind?: ObligationKind | null; page: number; limit: number }): Promise<ObligationItem[]> {
  const rows = await manager.query(
    `WITH items AS (
       SELECT 'ORDER' AS kind, 1 AS rank, o.id AS order_id, NULL::uuid AS claim_id, o.status::text AS status, o.scheduled_at AS due_at,
              NULL::jsonb AS coverages, true AS held, true AS holder, false AS handed_away
         FROM ${ORDER_FROM} WHERE ${ORDER_WHERE}
       UNION ALL
       SELECT 'CLAIM', 2, w.service_order_id, w.id, w.status::text, visit.scheduled_at, NULL::jsonb,
              w.technician_id IS NOT NULL, w.technician_id IS NOT DISTINCT FROM $1::uuid,
              EXISTS (SELECT 1 FROM warranty_handovers h WHERE h.warranty_claim_id = w.id AND h.from_technician_id = $1)
         FROM ${CLAIM_FROM}
         LEFT JOIN LATERAL (SELECT v.scheduled_at FROM warranty_visits v WHERE v.warranty_claim_id = w.id AND v.technician_id = $1
              AND w.technician_id = $1 AND v.status::text NOT IN ('completed', 'cancelled') ORDER BY v.created_at DESC LIMIT 1) visit ON true
        WHERE ${CLAIM_WHERE}
       UNION ALL
       SELECT 'WARRANTY', 3, c.service_order_id, NULL::uuid, CASE WHEN bool_or(c.status::text = 'active') THEN 'active' ELSE 'pending' END,
              max(c.expires_at),
              jsonb_agg(jsonb_build_object('id', c.id, 'label', i.description, 'status', c.status::text, 'expiresAt', c.expires_at)
                ORDER BY c.expires_at, c.id),
              true, true, false
         FROM ${WARRANTY_FROM} LEFT JOIN invoice_items i ON i.id = c.invoice_item_id
        WHERE ${WARRANTY_WHERE} GROUP BY c.service_order_id
     )
     SELECT t.kind, t.order_id AS "orderId", so.code AS "orderCode", t.claim_id AS "claimId", t.status, t.due_at AS "dueAt", t.coverages,
            t.held, t.holder, t.handed_away AS "handedAway"
       FROM items t LEFT JOIN service_orders so ON so.id = t.order_id
      WHERE $6::text IS NULL OR t.kind = $6::text
      ORDER BY t.rank, t.due_at ASC NULLS LAST, t.order_id, t.claim_id
      LIMIT $7 OFFSET $8`,
    [...obligationParams(technicianId, now, episodeConfirmedAt), query.kind ?? null, query.limit, (query.page - 1) * query.limit],
  ) as ObligationRow[];
  return rows.map(toObligationItem);
}

function toObligationItem(row: ObligationRow): ObligationItem {
  const mine = row.kind !== 'CLAIM' || row.holder === true;
  const handedAway = !mine && row.handedAway === true;
  return {
    kind: row.kind, orderId: row.orderId, orderCode: row.orderCode ?? null, claimId: row.claimId ?? null, status: row.status,
    dueAt: row.dueAt ? new Date(row.dueAt).toISOString() : null,
    coverages: (row.coverages ?? []).map((c) => ({ id: c.id, label: c.label?.trim() || 'Bảo hành dịch vụ', status: c.status,
      expiresAt: new Date(c.expiresAt).toISOString() })),
    canOpen: mine || handedAway,
    readOnly: !mine,
    blockedReason: mine ? null
      : handedAway ? 'Yêu cầu này đã giao cho kỹ thuật viên khác. Bạn chỉ xem được, không cần xử lý.'
        : row.held ? 'Yêu cầu này do kỹ thuật viên khác xử lý. Bạn cần thêm thông tin thì liên hệ hỗ trợ.'
          : 'Yêu cầu này đang chờ FixHome giao kỹ thuật viên. Bạn cần thêm thông tin thì liên hệ hỗ trợ.',
  };
}

export const obligationsClear = (o: ObligationSnapshot) => o.activeOrders === 0 && o.activeWarranties === 0 && o.openClaims === 0;

/**
 * C03 reserve quote. Off or 0: NOT_APPLIED, nothing read from the wallet. Live: spendable = balance − PENDING withdrawals −
 * wallet.minimum_balance (the withdrawal formula); short of the amount goes to OWNER_REVIEW, never a debt (D02 open).
 * `wallet` is the row the caller read (locked in the confirmation).
 */
export async function quoteReserve(manager: EntityManager, technicianId: string, config: ExitConfigSnapshot,
  wallet: { id: string; balance: number | string } | null): Promise<ReserveQuote> {
  // FINAL F11: the sandbox quotes like live (same spendable formula, wallet read only, never locked or written).
  const sandbox = !config.reserveLive && config.reserveSandbox === true;
  const base = { amountVnd: config.reserveAmountVnd, live: config.reserveLive, ...(sandbox ? { sandbox: true } : {}) };
  if ((!config.reserveLive && !sandbox) || config.reserveAmountVnd <= 0) {
    return { ...base, status: 'NOT_APPLIED', balanceVnd: null, pendingWithdrawalVnd: null, minimumBalanceVnd: null, spendableVnd: null, sufficient: null };
  }
  const balance = wallet ? Number(wallet.balance) : NaN;
  if (!wallet || !Number.isFinite(balance)) {
    return { ...base, status: 'UNKNOWN', balanceVnd: null, pendingWithdrawalVnd: null, minimumBalanceVnd: null, spendableVnd: null, sufficient: null };
  }
  const [pending] = await manager.query(
    `SELECT COALESCE(sum(amount), 0)::bigint AS total FROM withdrawal_requests WHERE technician_id = $1 AND status::text = 'PENDING'`, [technicianId],
  ) as Array<{ total: string | number }>;
  const [minimum] = await manager.query(`SELECT value FROM system_configs WHERE key = 'wallet.minimum_balance'`) as Array<{ value: string }>;
  const pendingVnd = Number(pending?.total ?? 0);
  const minimumVnd = minimum ? Number(minimum.value) : 200000;
  const spendable = balance - pendingVnd - minimumVnd;
  return { ...base, status: 'QUOTED', balanceVnd: balance, pendingWithdrawalVnd: pendingVnd, minimumBalanceVnd: minimumVnd,
    spendableVnd: spendable, sufficient: spendable >= config.reserveAmountVnd };
}
