/**
 * N01 + L03 (SM UAT closure 23/12/2026, DECISIONS_R4 E): the two support case kinds that have no order flow of their own.
 * A case with a scope never moves money or an order; the database CHECKs (migration 1799200000002) keep each shape.
 */
export const SUPPORT_CASE_SCOPES = ['general', 'historical_appeal'] as const;
export type SupportCaseScope = (typeof SUPPORT_CASE_SCOPES)[number];

/** Topics a customer or technician picks for a general case. */
export const SUPPORT_GENERAL_CATEGORIES = ['account_login', 'profile_kyc', 'app_issue', 'wallet_payment', 'booking_help', 'other'] as const;
export type SupportGeneralCategory = (typeof SUPPORT_GENERAL_CATEGORIES)[number];

/** API view of the scope: order-flow cases are ORDER. */
export type SupportCaseScopeView = 'ORDER' | 'GENERAL' | 'HISTORICAL_APPEAL';
export const scopeView = (scope: string | null | undefined): SupportCaseScopeView =>
  scope === 'general' ? 'GENERAL' : scope === 'historical_appeal' ? 'HISTORICAL_APPEAL' : 'ORDER';

/** Open general cases one customer or technician may hold at a time (E4). */
export const SUPPORT_CASE_MAX_OPEN_GENERAL_PER_ACTOR = 3;

/** The only outcomes a general case can record: it never reassigns, cancels, prices or refunds anything. */
export const GENERAL_RESOLUTION_CODES = ['no_action', 'escalate_admin'] as const;
