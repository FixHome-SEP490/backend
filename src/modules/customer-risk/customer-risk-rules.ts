import { QUOTE_REJECTED_REASON } from '../finance/inspection-fee-terms';

/**
 * "Khách có rủi ro cao" (PO 24/12/2026): one label the invited or assigned technician sees.
 * Thresholds live here so they can be tuned quickly; there is no Admin setting yet.
 * The label never blocks accepting a job and never costs points.
 */
export const CUSTOMER_RISK_RULES = {
  /** 1. An INSPECTION invoice still unpaid this long after it was issued. */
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
 * Cancellations that are not the customer's doing and never count:
 * refusing the official quotation (the inspection fee rule covers an unpaid fee) and
 * cancelling after the technician reported being late.
 */
export const CUSTOMER_RISK_EXCLUDED_CANCEL_REASONS: readonly string[] = [
  QUOTE_REJECTED_REASON,
  'Khách hủy vì kỹ thuật viên báo trễ',
  'Khách hủy cả lượt vì kỹ thuật viên báo trễ',
];

export type CustomerRiskReason = 'UNPAID_INSPECTION_FEE' | 'CANCELS_AFTER_ACCEPT' | 'LOW_REPUTATION' | 'SELF_CANCELS';
