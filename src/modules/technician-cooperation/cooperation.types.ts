import { COOPERATION_TERMS } from './cooperation-terms';

export { COOPERATION_TERMS };

/** V3 C: technician stops cooperating and may ask to come back (docs: SM-V3-2112 C, decisions 21/12/2026). */

export const EXIT_REASON_CODES = ['TEMPORARY_BREAK', 'CHANGE_JOB', 'OTHER'] as const;
export type ExitReasonCode = typeof EXIT_REASON_CODES[number];

/**
 * Version of the exit terms the technician reads at step 1 and accepts at step 2 (cooperation-terms.ts). Exits confirmed
 * before V5 keep '2026-12' on their receipt. D05 (wording for real accounts, retention) is still open.
 */
export const COOPERATION_POLICY_VERSION = COOPERATION_TERMS.version;
export const EXIT_PREVIEW_TTL_MS = 15 * 60_000;

export const COOPERATION_CONFIG_KEYS = {
  exitEnabled: 'technician.cooperation_exit_enabled',
  reserveAmount: 'wallet.technician_cooperation_security_reserve_vnd',
  reserveLive: 'technician.cooperation_reserve_live',
  reserveSandbox: 'technician.cooperation_reserve_sandbox',
} as const;

/** FINAL F11: the sandbox key only works on a server that also sets this env flag (never set on production). */
export const COOPERATION_SANDBOX_ENV = 'COOPERATION_RESERVE_SANDBOX';

export interface ExitConfigSnapshot {
  exitEnabled: boolean;
  reserveAmountVnd: number;
  reserveLive: boolean;
  /** FINAL F11: fake-money ledger (config on, env flag set, live off). Optional for snapshots stored before F11. */
  reserveSandbox?: boolean;
  /** system_configs.updated_at of each key read (audit only; not part of the fingerprint). */
  updatedAt: Record<string, string | null>;
}

/** Old obligations at one moment. Counts are null when they could not be read: never treated as clear. */
export interface ObligationSnapshot {
  activeOrders: number;
  activeWarranties: number;
  openClaims: number;
  observedAt: string;
}

export const OBLIGATION_KINDS = ['ORDER', 'WARRANTY', 'CLAIM'] as const;
export type ObligationKind = typeof OBLIGATION_KINDS[number];

/** SM-07: one obligation as the technician sees it. `dueAt`: the appointment (ORDER, own CLAIM) or the last warranty day (WARRANTY). */
export interface ObligationItem {
  kind: ObligationKind;
  orderId: string;
  orderCode: string | null;
  claimId: string | null;
  status: string;
  dueAt: string | null;
  /** WARRANTY only: the order's coverages still running. */
  coverages: Array<{ id: string; label: string; status: string; expiresAt: string }>;
  /** The technician's own screens can show it. False: say blockedReason and offer support instead. */
  canOpen: boolean;
  /** Nothing to do on it (a claim another technician holds). */
  readOnly: boolean;
  blockedReason: string | null;
}

/**
 * The reserve as shown at step 1 and kept on the receipt.
 * NOT_APPLIED: reserve_live off or amount 0 (display only, "Chưa áp dụng").
 * QUOTED: live, wallet read; `sufficient` says whether it would be HELD or go to OWNER_REVIEW.
 * UNKNOWN: live but the wallet could not be read ("Chưa xác minh").
 */
export interface ReserveQuote {
  status: 'NOT_APPLIED' | 'QUOTED' | 'UNKNOWN';
  amountVnd: number;
  live: boolean;
  /** FINAL F11: quoted for the sandbox ledger (fake money); absent on quotes stored before F11. */
  sandbox?: boolean;
  balanceVnd: number | null;
  pendingWithdrawalVnd: number | null;
  minimumBalanceVnd: number | null;
  spendableVnd: number | null;
  sufficient: boolean | null;
}
