import { BookingStatus } from '../../shared/enums';
import { QUOTE_REJECTED_REASON } from '../finance/inspection-fee-terms';
import { DELAY_NOTICE_CANCEL_REASON, DELAY_NOTICE_VISIT_CANCEL_REASON, SUPPORT_REBOOK_CONSENT_REASON } from '../service-orders/cancel-reasons';

/**
 * "Khách có rủi ro cao" (PO 24/12/2026): one label the invited or assigned technician sees.
 * Thresholds live here so they can be tuned quickly; there is no Admin setting yet.
 * The label never blocks accepting a job and never costs points.
 */
export const CUSTOMER_RISK_RULES = {
  /**
   * 1. An INSPECTION invoice still unpaid this long after it was issued. An invoice the technician already
   * declared as cash (waiting for the customer or confirmed) is not a debt: a customer who never confirms is
   * the cash flow's business, not this label's.
   */
  unpaidInspectionHours: 24,
  /** 2. Cancellations by the customer after a technician took the job, within the window. */
  cancelAfterAcceptCount: 3,
  cancelAfterAcceptDays: 30,
  /** 3. Reputation points strictly below this. */
  reputationBelow: 70,
  /** 4. Cancellations by the customer of their own bookings (before or after a technician), within the window. */
  selfCancelCount: 3,
  selfCancelDays: 7,
  /** Matching queue: a labelled customer's unit goes to the high_risk bucket once this many invitations were refused or expired. */
  queueRefusedOrExpiredAtLeast: 2,
  /** BOOKING_HIGH_RISK_UNMATCHED goes out once when such a unit is this close to the end of its window with no technician. */
  unmatchedNoticeMinutesBeforeEnd: 60,
} as const;

/** Lifting the label: the only lengths a service manager may choose. */
export const CUSTOMER_RISK_OVERRIDE_DAYS = [7, 14, 30] as const;

/**
 * Cancellations that are not the customer's doing and never count. Stable values shared with the code that
 * writes them (cancel-reasons.spec.ts locks them):
 * - refusing the official quotation (the unpaid-fee rule covers a fee the customer owes);
 * - cancelling after the technician reported being late (one order or the whole visit);
 * - accepting a rebook support proposed after a problem on the job.
 * A technician withdrawing, a no-show handled by staff and staff cancels are written with the technician or
 * staff as actor, so they never count either. A booking the system closed for want of a technician and the
 * customer then cancelled is left out through the audit `fromStatus` (CUSTOMER_RISK_EXCLUDED_FROM_STATUSES).
 */
export const CUSTOMER_RISK_EXCLUDED_CANCEL_REASONS: readonly string[] = [
  QUOTE_REJECTED_REASON,
  DELAY_NOTICE_CANCEL_REASON,
  DELAY_NOTICE_VISIT_CANCEL_REASON,
  SUPPORT_REBOOK_CONSENT_REASON,
];

/** BOOKING_CANCEL / VISIT_GROUP_CANCEL audit rows whose booking(s) were already closed (no technician found). */
export const CUSTOMER_RISK_EXCLUDED_FROM_STATUSES: readonly string[] = [BookingStatus.CLOSED];

export type CustomerRiskReason = 'INSPECTION_FEE_OVERDUE' | 'CANCEL_AFTER_ASSIGN' | 'LOW_REPUTATION' | 'SELF_CANCEL_STREAK';
