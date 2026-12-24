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
/** Put before the words of a cancellation a manager made at the customer's request (PO 09/12/2026). */
export const ON_BEHALF_OF_CUSTOMER_PREFIX = 'Theo yêu cầu của khách: ';
/** A manager found the quotation unreasonable while the order was open (PO 24/12/2026): closed free of charge, never the customer's fault. */
export const QUOTE_UNREASONABLE_REASON = 'Quản lý dịch vụ kết luận báo giá không hợp lý';
/** Texts only the server writes, for an end that is never the customer's fault: a cancel typed by a person may not use them. */
export const SYSTEM_CANCEL_REASONS: string[] = [DELAY_NOTICE_CANCEL_REASON, DELAY_NOTICE_VISIT_CANCEL_REASON, SUPPORT_REBOOK_CONSENT_REASON];
