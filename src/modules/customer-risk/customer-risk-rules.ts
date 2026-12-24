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
} as const;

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

export type CustomerRiskReason = 'UNPAID_INSPECTION_FEE' | 'CANCELS_AFTER_ACCEPT' | 'LOW_REPUTATION' | 'SELF_CANCELS';
