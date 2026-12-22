import type { EntityManager } from 'typeorm';
import { WARRANTY_CLAIM_ACTIVE_STATUSES } from '../../shared/enums';
import { COOPERATION_CONFIG_KEYS, type ExitConfigSnapshot, type ObligationSnapshot, type ReserveQuote } from './cooperation.types';

const on = (value: string | undefined) => (value ?? '').trim().toLowerCase() === 'on';
const amount = (value: string | undefined) => {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : 0;
};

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
    reserveAmountVnd: amount(value(COOPERATION_CONFIG_KEYS.reserveAmount)),
    reserveLive: on(value(COOPERATION_CONFIG_KEYS.reserveLive)),
    updatedAt,
  };
}

/**
 * C04 adapter: the technician's old obligations, from data (never from a fixed number of days).
 * - orders: active assignments on orders still accepted, en route or under repair;
 * - warranties: orders whose last assignment is this technician with a coverage active and not past its date;
 * - claims: warranty claims held by this technician in an active status (a claim opened late still counts).
 * V6 COOP-03: with `episodeConfirmedAt` the count is scoped to one exit: only orders this technician was assigned at or
 * before that confirmation (no new work could be handed out after it). Work taken after a return is never mixed into
 * an older exit; a claim opened late on one of those orders still counts. Without it: everything up to now (preview).
 * Any read error propagates: the caller never treats a failed read as clear.
 */
export async function readObligations(manager: EntityManager, technicianId: string, now = new Date(),
  episodeConfirmedAt: Date | null = null): Promise<ObligationSnapshot> {
  const [row] = await manager.query(
    `SELECT
       (SELECT count(*)::int FROM technician_assignments a JOIN service_orders o ON o.id = a.service_order_id
         WHERE a.technician_id = $1 AND a.is_active AND o.status::text IN ('accepted', 'en_route', 'under_repair')
           AND ($4::timestamptz IS NULL OR a.assigned_at <= $4::timestamptz)) AS "activeOrders",
       (SELECT count(DISTINCT c.service_order_id)::int FROM warranty_coverages c
         CROSS JOIN LATERAL (SELECT a.technician_id, a.assigned_at FROM technician_assignments a WHERE a.service_order_id = c.service_order_id
                 ORDER BY a.assigned_at DESC LIMIT 1) last
         WHERE c.status::text = 'active' AND c.expires_at > $2 AND last.technician_id = $1
           AND ($4::timestamptz IS NULL OR last.assigned_at <= $4::timestamptz)) AS "activeWarranties",
       (SELECT count(*)::int FROM warranty_claims w WHERE w.technician_id = $1 AND w.status::text = ANY($3::text[])
           AND ($4::timestamptz IS NULL OR EXISTS (SELECT 1 FROM technician_assignments a WHERE a.service_order_id = w.service_order_id
                 AND a.technician_id = $1 AND a.assigned_at <= $4::timestamptz))) AS "openClaims"`,
    [technicianId, now, [...WARRANTY_CLAIM_ACTIVE_STATUSES], episodeConfirmedAt],
  ) as Array<{ activeOrders: number; activeWarranties: number; openClaims: number }>;
  if (!row) throw new Error('Obligation read returned nothing');
  const count = (n: unknown) => {
    const v = Number(n);
    if (!Number.isSafeInteger(v) || v < 0) throw new Error('Obligation read returned an invalid count');
    return v;
  };
  return { activeOrders: count(row.activeOrders), activeWarranties: count(row.activeWarranties), openClaims: count(row.openClaims), observedAt: now.toISOString() };
}

export const obligationsClear = (o: ObligationSnapshot) => o.activeOrders === 0 && o.activeWarranties === 0 && o.openClaims === 0;

/**
 * C03 reserve quote. Off or 0: NOT_APPLIED, nothing read from the wallet. Live: spendable = balance − PENDING withdrawals −
 * wallet.minimum_balance (the withdrawal formula); short of the amount goes to OWNER_REVIEW, never a debt (D02 open).
 * `wallet` is the row the caller read (locked in the confirmation).
 */
export async function quoteReserve(manager: EntityManager, technicianId: string, config: ExitConfigSnapshot,
  wallet: { id: string; balance: number | string } | null): Promise<ReserveQuote> {
  const base = { amountVnd: config.reserveAmountVnd, live: config.reserveLive };
  if (!config.reserveLive || config.reserveAmountVnd <= 0) {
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

/** Held reserves lower what a technician can withdraw (never the balance, never the job minimum: D03). */
export async function heldReserveTotal(manager: EntityManager, technicianId: string): Promise<number> {
  const [row] = await manager.query(
    `SELECT COALESCE(sum(amount_vnd), 0)::bigint AS total FROM technician_security_reserves WHERE technician_id = $1 AND state = 'HELD'`,
    [technicianId],
  ) as Array<{ total: string | number }> | undefined ?? [];
  const total = Number(row?.total ?? 0);
  return Number.isFinite(total) && total > 0 ? total : 0;
}
