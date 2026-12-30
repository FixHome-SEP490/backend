import { AccountStatus, WarrantyClaimStatus } from '../../shared/enums';
import type { WarrantyClaim } from './entities/warranty-claim.entity';
import { FORMER_DECLINE_SINCE_SQL, FORMER_DECLINE_WAITING_SQL } from './warranty-former-decline';

/**
 * Why a warranty claim waits for a service manager (L05). The queue filter (SQL), the reason and the wait start shown on
 * each claim and the support-inbox badge all come from the one RULES list below, so they cannot drift apart. Order
 * matters: the first matching rule is the reason. `since` is when the wait began, so the queue can put the longest wait
 * first. A closed claim (resolved, rejected) does not wait for a manager, whatever flag it still carries: a pending decline
 * on a closed claim cannot be judged any more (reviewDecline refuses it), so it must not sit in the queue or the badge. The
 * one exception is the reason an earlier technician left behind: it decides his advance, open or closed, and can be judged.
 *
 * `since` never reads claim.updated_at where a steadier time exists: every write to the claim moves updated_at (a sweep
 * reminder, a technician's unfixable report), which would push a claim that already waits down the queue. An inspected
 * claim waits from its inspection report (the latest inspected visit). A technician's lock time is not stored, so a claim
 * held by a locked technician counts from its submission, like a claim with no technician (see
 * WARRANTY_NEEDS_ACTION_SINCE_SUBMISSION: the web labels those "since submission", not "since the step began").
 */
export const WARRANTY_NEEDS_ACTION_REASONS = [
  'disputed', 'inspected', 'no_show', 'no_response', 'declined', 'unfixable', 'no_technician', 'technician_locked', 'customer_agreed',
] as const;
export type WarrantyNeedsActionReason = (typeof WARRANTY_NEEDS_ACTION_REASONS)[number];

/** Reasons whose `since` is the claim's submission, not the start of the step the manager must take. */
export const WARRANTY_NEEDS_ACTION_SINCE_SUBMISSION: readonly WarrantyNeedsActionReason[] = ['no_technician', 'technician_locked'];

export const WARRANTY_CLOSED_STATUSES = [WarrantyClaimStatus.RESOLVED, WarrantyClaimStatus.REJECTED] as const;
export const CLOSED_STATUSES_SQL = `(${WARRANTY_CLOSED_STATUSES.map((s) => `'${s}'`).join(', ')})`;

const HOLDING_STATUSES: readonly WarrantyClaimStatus[] = [WarrantyClaimStatus.SUBMITTED, WarrantyClaimStatus.ACCEPTED, WarrantyClaimStatus.IN_PROGRESS];

type ClaimLike = Pick<WarrantyClaim, 'status' | 'declineReview' | 'declineReasonCode' | 'declinedAt' | 'unfixableReportedAt' | 'technicianId'
  | 'customerResponse' | 'customerRespondedAt' | 'awaitingPrompt' | 'submittedAt' | 'updatedAt'>
  & { technician?: { status: string; isActive: boolean } | null };

/**
 * Facts read from other tables: `inspectedAt` is when the latest inspected visit was reported (its updated_at),
 * `formerDecline` the oldest reason of an earlier technician still to be judged.
 */
export interface NeedsActionContext { inspectedAt?: DateLike; formerDecline?: { declinedAt: DateLike } | null }

type DateLike = Date | string | null | undefined;
const at = (value: DateLike): Date | null => (value ? new Date(value) : null);
const pending = (c: ClaimLike) => c.declineReview === 'pending';

interface NeedsActionRule {
  reason: WarrantyNeedsActionReason;
  /** SQL predicate; needs the `claim` alias and `technician` (LEFT JOIN users on claim.technician_id). */
  where: string;
  /** SQL expression for the start of the wait. */
  since: string;
  /** The same predicate on a loaded claim (`technician` relation loaded for technician_locked). */
  matches: (c: ClaimLike, ctx: NeedsActionContext) => boolean;
  /** The same wait start on a loaded claim. */
  sinceOf: (c: ClaimLike, ctx: NeedsActionContext) => Date | null;
}

/**
 * The latest inspected visit is not written again while the claim waits in `inspected` (the next write to it is the
 * re-service report, after the manager has decided), unlike the claim row. Same visit the read service picks: newest first.
 */
const INSPECTED_AT_SQL = `(SELECT v.updated_at FROM warranty_visits v WHERE v.warranty_claim_id = claim.id AND v.status = 'inspected' ORDER BY v.created_at DESC LIMIT 1)`;

const OPEN_CLAIM_RULES: ReadonlyArray<NeedsActionRule> = [
  {
    reason: 'disputed',
    where: `claim.status = 'disputed'`,
    since: 'COALESCE(claim.customer_responded_at, claim.updated_at)',
    matches: (c) => c.status === WarrantyClaimStatus.DISPUTED,
    sinceOf: (c) => at(c.customerRespondedAt) ?? at(c.updatedAt),
  },
  {
    reason: 'inspected',
    where: `claim.status = 'inspected'`,
    // Falls back to the claim's last change only for a claim whose inspected visit is missing (data from before visits).
    since: `COALESCE(${INSPECTED_AT_SQL}, claim.updated_at)`,
    matches: (c) => c.status === WarrantyClaimStatus.INSPECTED,
    sinceOf: (c, ctx) => at(ctx.inspectedAt) ?? at(c.updatedAt),
  },
  {
    reason: 'no_show',
    where: `(claim.decline_review = 'pending' AND claim.decline_reason_code = 'no_show')`,
    since: 'COALESCE(claim.declined_at, claim.updated_at)',
    matches: (c) => pending(c) && c.declineReasonCode === 'no_show',
    sinceOf: (c) => at(c.declinedAt) ?? at(c.updatedAt),
  },
  {
    reason: 'no_response',
    where: `(claim.decline_review = 'pending' AND claim.decline_reason_code = 'no_response')`,
    since: 'COALESCE(claim.declined_at, claim.updated_at)',
    matches: (c) => pending(c) && c.declineReasonCode === 'no_response',
    sinceOf: (c) => at(c.declinedAt) ?? at(c.updatedAt),
  },
  {
    // A technician's own refusal (busy, on_leave, out_of_area, other): never labelled as "no response".
    reason: 'declined',
    where: `claim.decline_review = 'pending'`,
    since: 'COALESCE(claim.declined_at, claim.updated_at)',
    matches: pending,
    sinceOf: (c) => at(c.declinedAt) ?? at(c.updatedAt),
  },
  {
    reason: 'unfixable',
    where: `(claim.status = 'in_progress' AND claim.unfixable_reported_at IS NOT NULL)`,
    since: 'claim.unfixable_reported_at',
    matches: (c) => c.status === WarrantyClaimStatus.IN_PROGRESS && !!c.unfixableReportedAt,
    sinceOf: (c) => at(c.unfixableReportedAt),
  },
  {
    reason: 'no_technician',
    where: `(claim.status = 'submitted' AND claim.technician_id IS NULL)`,
    since: 'claim.submitted_at',
    matches: (c) => c.status === WarrantyClaimStatus.SUBMITTED && !c.technicianId,
    sinceOf: (c) => at(c.submittedAt),
  },
  {
    reason: 'technician_locked',
    where: `(claim.status IN ('submitted', 'accepted', 'in_progress') AND technician.id IS NOT NULL AND (technician.status <> 'active' OR NOT technician.is_active))`,
    // The lock time is not stored and locking does not touch the claim: count from the submission (stable, honest label).
    since: 'claim.submitted_at',
    matches: (c) => HOLDING_STATUSES.includes(c.status) && !!c.technicianId && !!c.technician
      && (c.technician.status !== AccountStatus.ACTIVE || !c.technician.isActive),
    sinceOf: (c) => at(c.submittedAt),
  },
  {
    // The customer agreed but the claim is still open and no prompt is left: older claims, and an answer recorded without a
    // prompt (warranty-claims.service.ts, the plain "agreed" update). sweepCustomerSilent closes it after
    // warranty.customer_response_hours (warranty-sweep.service.ts); until then a manager may close it.
    reason: 'customer_agreed',
    where: `(claim.status = 'awaiting_customer' AND claim.customer_response = 'agreed' AND claim.awaiting_prompt IS NULL)`,
    since: 'COALESCE(claim.customer_responded_at, claim.updated_at)',
    matches: (c) => c.status === WarrantyClaimStatus.AWAITING_CUSTOMER && c.customerResponse === 'agreed' && !c.awaitingPrompt,
    sinceOf: (c) => at(c.customerRespondedAt) ?? at(c.updatedAt),
  },
];

const OPEN_SQL = `claim.status NOT IN ${CLOSED_STATUSES_SQL}`;
const isClosed = (c: ClaimLike) => (WARRANTY_CLOSED_STATUSES as readonly WarrantyClaimStatus[]).includes(c.status);

export const WARRANTY_NEEDS_ACTION_RULES: ReadonlyArray<NeedsActionRule> = [
  ...OPEN_CLAIM_RULES.map((rule) => ({
    ...rule, where: `(${OPEN_SQL} AND ${rule.where})`, matches: (c: ClaimLike, ctx: NeedsActionContext) => !isClosed(c) && rule.matches(c, ctx),
  })),
  {
    // The claim moved on, or closed, before anyone judged why the previous technician could not come: his advance waits on the
    // verdict. Last, so what the claim itself waits for is named first.
    reason: 'declined',
    where: FORMER_DECLINE_WAITING_SQL,
    since: FORMER_DECLINE_SINCE_SQL,
    matches: (_c, ctx) => !!ctx.formerDecline,
    sinceOf: (_c, ctx) => at(ctx.formerDecline?.declinedAt),
  },
];

/**
 * Needs the `claim` and `technician` aliases. Can be NULL (not only false) for a claim that needs nothing, because the
 * columns it compares are nullable: negate it with `IS NOT TRUE`, never with NOT (see FOLLOWING_SQL).
 */
export const NEEDS_ACTION_SQL = `(\n  ${WARRANTY_NEEDS_ACTION_RULES.map((r) => r.where).join('\n  OR ')}\n)`;

/** Reason (first matching rule) as a SQL expression, NULL when nothing waits for a manager. */
export const NEEDS_ACTION_REASON_SQL = `CASE ${WARRANTY_NEEDS_ACTION_RULES.map((r) => `WHEN ${r.where} THEN '${r.reason}'`).join(' ')} END`;

/** Start of the wait (first matching rule) as a SQL expression, NULL when nothing waits for a manager. */
export const NEEDS_ACTION_SINCE_SQL = `CASE ${WARRANTY_NEEDS_ACTION_RULES.map((r) => `WHEN ${r.where} THEN ${r.since}`).join(' ')} END`;

/** Open claims that do not wait for a manager (the technician or the customer has the next step). */
export const FOLLOWING_SQL = `(${OPEN_SQL} AND ${NEEDS_ACTION_SQL} IS NOT TRUE)`;

/** Closed claims with nothing left for a manager; one whose former technician's reason still waits is in needs_action until judged. */
export const CLOSED_SQL = `(claim.status IN ${CLOSED_STATUSES_SQL} AND ${NEEDS_ACTION_SQL} IS NOT TRUE)`;

/** The same decision on a claim already loaded (with its `technician` relation); kept equal to the SQL by its spec. */
export function warrantyNeedsAction(
  claim: ClaimLike,
  ctx: NeedsActionContext = {},
): { needsAction: boolean; reason: WarrantyNeedsActionReason | null; since: Date | null } {
  const rule = WARRANTY_NEEDS_ACTION_RULES.find((r) => r.matches(claim, ctx));
  return rule ? { needsAction: true, reason: rule.reason, since: rule.sinceOf(claim, ctx) } : { needsAction: false, reason: null, since: null };
}

