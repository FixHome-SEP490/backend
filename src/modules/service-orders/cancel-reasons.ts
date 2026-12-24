/**
 * Fixed Cancellation.reason values written by the server (no free text). Rules that leave a
 * cancellation out (customer-risk, counts, Priority Boost) import these instead of matching a
 * sentence. Stored rows keep the value they were written with: changing a value here leaves
 * old rows unmatched, which cancel-reasons.spec.ts refuses.
 */
export const DELAY_NOTICE_CANCEL_REASON = 'Khách hủy vì kỹ thuật viên báo trễ';
export const DELAY_NOTICE_VISIT_CANCEL_REASON = 'Khách hủy cả lượt vì kỹ thuật viên báo trễ';
/** B01: a customer-consented rebook proposed by support after a problem on the job. */
export const SUPPORT_REBOOK_CONSENT_REASON = 'SUPPORT_REBOOK_CONSENT';
