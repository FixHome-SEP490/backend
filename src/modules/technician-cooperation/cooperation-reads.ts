import type { EntityManager } from 'typeorm';
import { WARRANTY_CLAIM_ACTIVE_STATUSES, WarrantyStatus } from '../../shared/enums';
import { COOPERATION_CONFIG_KEYS, type ExitConfigSnapshot, type ObligationSnapshot, type ReserveQuote } from './cooperation.types';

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
 */
export async function cooperationWalletState(manager: EntityManager, technicianId: string): Promise<{ exited: boolean; minimumReleased: boolean }> {
  const [row] = await manager.query(
    `SELECT (c.state = 'EXITED') AS exited,
       (c.state = 'EXITED' AND EXISTS (SELECT 1 FROM technician_exit_episodes e WHERE e.technician_id = c.technician_id
          AND e.ended_at IS NULL AND e.obligations_cleared_at IS NOT NULL)) AS released
     FROM technician_cooperations c WHERE c.technician_id = $1`, [technicianId],
  ) as Array<{ exited: boolean; released: boolean }> | undefined ?? [];
  return { exited: row?.exited === true, minimumReleased: row?.released === true };
}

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
       (SELECT count(*)::int FROM technician_assignments a JOIN service_orders o ON o.id = a.service_order_id
         WHERE a.technician_id = $1 AND a.is_active AND o.status::text IN ('accepted', 'en_route', 'under_repair')
           AND ($4::timestamptz IS NULL OR a.assigned_at <= $4::timestamptz)) AS "activeOrders",
       (SELECT count(DISTINCT c.service_order_id)::int FROM warranty_coverages c
         CROSS JOIN LATERAL (SELECT a.technician_id, a.assigned_at FROM technician_assignments a WHERE a.service_order_id = c.service_order_id
                 ORDER BY a.assigned_at DESC LIMIT 1) last
         WHERE c.status::text = ANY($5::text[]) AND c.expires_at > $2 AND last.technician_id = $1
           AND ($4::timestamptz IS NULL OR last.assigned_at <= $4::timestamptz)) AS "activeWarranties",
       (SELECT count(*)::int FROM warranty_claims w WHERE w.status::text = ANY($3::text[])
           AND (EXISTS (SELECT 1 FROM technician_assignments a WHERE a.service_order_id = w.service_order_id
                 AND a.technician_id = $1 AND ($4::timestamptz IS NULL OR a.assigned_at <= $4::timestamptz))
             OR (w.technician_id = $1 AND ($4::timestamptz IS NULL OR w.created_at <= $4::timestamptz)))) AS "openClaims"`,
    [technicianId, now, [...WARRANTY_CLAIM_ACTIVE_STATUSES], episodeConfirmedAt, [WarrantyStatus.PENDING, WarrantyStatus.ACTIVE]],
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
