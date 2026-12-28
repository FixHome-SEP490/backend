/**
 * Phần B (PO 24/12/2026, pending PO confirmation): when a technician's quote refusals deserve a manager's look.
 * flagged = refusalRate >= rate AND quotations >= minQuotations. No settings screen yet; change here.
 */
export const QUOTE_REFUSAL_THRESHOLDS = { rate: 0.5, minQuotations: 5 } as const;
export const QUOTE_REPORT_WINDOWS = [7, 30, 90] as const;
export type QuoteReportWindow = (typeof QUOTE_REPORT_WINDOWS)[number];
/** An official quotation: sent to the customer at least once (a draft never counts). */
export const OFFICIAL_QUOTATION_STATUSES = ['sent', 'approved', 'rejected', 'superseded'] as const;

export function isQuoteRefusalFlagged(row: { quotations: number; refusalRate: number }): boolean {
  return row.quotations >= QUOTE_REFUSAL_THRESHOLDS.minQuotations && row.refusalRate >= QUOTE_REFUSAL_THRESHOLDS.rate;
}
