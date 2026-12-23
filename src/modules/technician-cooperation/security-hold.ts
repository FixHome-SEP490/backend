import { In, type EntityManager } from 'typeorm';
import { readObligations } from './cooperation-reads';
import type { ObligationSnapshot, ReserveQuote } from './cooperation.types';
import { TechnicianExitEpisode } from './entities/technician-exit-episode.entity';
import { TechnicianSandboxLedgerEntry } from './entities/technician-sandbox-ledger-entry.entity';
import { TechnicianSecurityHold, type HoldPendingReason } from './entities/technician-security-hold.entity';
import { TechnicianSecurityReserve } from './entities/technician-security-reserve.entity';

/**
 * FINAL F11 (decision 2): one security hold per technician, on the sandbox ledger (fake money, no wallet row touched).
 * Every exit that needs a hold points at the technician's HELD one; a new hold is made only when there is none. It is
 * released once, when the union of those exits' orders has (1) nothing still in progress, (2) no warranty still to run
 * and (3) no open claim, an overdue one or one handed to another technician included. Returning never releases it.
 */

export const HOLD_REVIEW_AMOUNT_BELOW_POLICY = 'AMOUNT_BELOW_POLICY';
export const HOLD_RELEASE_REASON = 'OBLIGATIONS_CLEARED';

export function pendingReasonOf(o: ObligationSnapshot): HoldPendingReason | null {
  if (o.activeOrders > 0) return 'ACTIVE_ORDERS';
  if (o.activeWarranties > 0) return 'ACTIVE_WARRANTIES';
  if (o.openClaims > 0) return 'OPEN_CLAIMS';
  return null;
}

/**
 * At an exit confirmation, under the caller's User → cooperation locks (live money off). Returns what the exit's reserve
 * row records, or null when no hold applies (the V3 NONE / OWNER_REVIEW outcome stands).
 * - A HELD hold exists: the exit shares it. Nothing more is held; a hold below the current policy amount is flagged for
 *   review (never topped up, never blocks the exit: U40).
 * - None, sandbox on and the quote is sufficient: a new hold and its one HOLD ledger line (key = the exit requestId).
 */
export async function attachSecurityHold(manager: EntityManager, args: {
  technicianId: string; requestId: string; quote: ReserveQuote; sandbox: boolean; now: Date;
}): Promise<{ holdId: string; amountVnd: number } | null> {
  const { technicianId, requestId, quote, sandbox, now } = args;
  const existing = await manager.findOne(TechnicianSecurityHold, { where: { technicianId, state: 'HELD' }, lock: { mode: 'pessimistic_write' } });
  if (existing) {
    if (quote.amountVnd > Number(existing.amountVnd) && !existing.reviewRequired) {
      await manager.update(TechnicianSecurityHold, { id: existing.id, state: 'HELD' },
        { reviewRequired: true, reviewReason: HOLD_REVIEW_AMOUNT_BELOW_POLICY, version: existing.version + 1 });
    }
    return { holdId: existing.id, amountVnd: Number(existing.amountVnd) };
  }
  if (!sandbox || quote.status !== 'QUOTED' || quote.sufficient !== true || quote.amountVnd <= 0) return null;
  const hold = await manager.save(TechnicianSecurityHold, manager.create(TechnicianSecurityHold, {
    technicianId, ledger: 'SANDBOX', state: 'HELD', amountVnd: quote.amountVnd, holdKey: requestId, releaseKey: null,
    heldAt: now, releasedAt: null, releaseReason: null, pendingReason: null, lastCheckedAt: null,
    reviewRequired: false, reviewReason: null, version: 0,
  }));
  await manager.save(TechnicianSandboxLedgerEntry, manager.create(TechnicianSandboxLedgerEntry, {
    holdId: hold.id, technicianId, kind: 'HOLD', amountVnd: quote.amountVnd, idempotencyKey: `${requestId}:hold`,
  }));
  return { holdId: hold.id, amountVnd: quote.amountVnd };
}

/**
 * Reconcile step for one hold: reads the union of its exits' obligations (cutoff = the latest of their confirmations, so
 * work taken after the last exit never counts) and either records why it is still held, or releases it exactly once
 * with its RELEASE ledger line and every reserve row that shares it. A failed read is recorded, never taken as clear.
 */
export async function settleSecurityHold(manager: EntityManager, holdId: string, now: Date): Promise<'RELEASED' | 'PENDING' | null> {
  const hold = await manager.findOne(TechnicianSecurityHold, { where: { id: holdId }, lock: { mode: 'pessimistic_write' } });
  if (!hold || hold.state !== 'HELD') return null;
  const reserves = await manager.find(TechnicianSecurityReserve, { where: { holdId } });
  const episodes = reserves.length
    ? await manager.find(TechnicianExitEpisode, { where: { id: In(reserves.map((r) => r.episodeId)) } }) : [];
  if (!episodes.length) return null;
  const cutoff = new Date(Math.max(...episodes.map((e) => new Date(e.confirmedAt).getTime())));
  let reason: HoldPendingReason | null;
  try {
    reason = pendingReasonOf(await readObligations(manager, hold.technicianId, now, cutoff));
  } catch {
    reason = 'READ_FAILED';
  }
  if (reason) {
    await manager.update(TechnicianSecurityHold, { id: hold.id, state: 'HELD' }, { pendingReason: reason, lastCheckedAt: now });
    return 'PENDING';
  }
  const releaseKey = `${hold.id}:release`;
  const { affected } = await manager.update(TechnicianSecurityHold, { id: hold.id, state: 'HELD' }, {
    state: 'RELEASED', releasedAt: now, releaseKey, releaseReason: HOLD_RELEASE_REASON, pendingReason: null,
    lastCheckedAt: now, version: hold.version + 1,
  });
  if (!affected) return null;
  if (hold.ledger === 'SANDBOX') {
    await manager.save(TechnicianSandboxLedgerEntry, manager.create(TechnicianSandboxLedgerEntry, {
      holdId: hold.id, technicianId: hold.technicianId, kind: 'RELEASE', amountVnd: Number(hold.amountVnd), idempotencyKey: releaseKey,
    }));
  }
  for (const reserve of reserves.filter((r) => r.state === 'HELD')) {
    await manager.update(TechnicianSecurityReserve, { id: reserve.id, state: 'HELD' },
      { state: 'RELEASED', releasedAt: now, releaseReason: HOLD_RELEASE_REASON, version: reserve.version + 1 });
  }
  return 'RELEASED';
}

/** Read model of a hold for the technician and staff (no ledger lines; staff read those separately). */
export function holdView(hold: TechnicianSecurityHold, episodeIds: string[]) {
  return {
    id: hold.id, ledger: hold.ledger, state: hold.state, amountVnd: Number(hold.amountVnd),
    heldAt: new Date(hold.heldAt).toISOString(), releasedAt: hold.releasedAt ? new Date(hold.releasedAt).toISOString() : null,
    pendingReason: hold.pendingReason ?? null, lastCheckedAt: hold.lastCheckedAt ? new Date(hold.lastCheckedAt).toISOString() : null,
    reviewRequired: hold.reviewRequired === true, reviewReason: hold.reviewReason ?? null, episodeIds,
  };
}
export type SecurityHoldView = ReturnType<typeof holdView>;

/** Every hold of a technician, newest first, with the exits that share each one. */
export async function holdsOf(manager: EntityManager, technicianId: string): Promise<SecurityHoldView[]> {
  const holds = await manager.find(TechnicianSecurityHold, { where: { technicianId }, order: { heldAt: 'DESC' } });
  if (!holds.length) return [];
  const reserves = await manager.find(TechnicianSecurityReserve, { where: { holdId: In(holds.map((h) => h.id)) } });
  return holds.map((h) => holdView(h, reserves.filter((r) => r.holdId === h.id).map((r) => r.episodeId)));
}
