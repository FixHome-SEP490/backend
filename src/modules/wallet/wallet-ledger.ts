import { BadRequestException } from '@nestjs/common';
import type { SelectQueryBuilder } from 'typeorm';
import { WithdrawalStatus, WalletTransactionType } from '../../shared/enums';

/**
 * L08 (SM UAT closure 23/12/2026): reconciling a technician's wallet ledger. Filters, links and totals are read from the
 * ledger rows and their foreign keys only; descriptions are never parsed or searched.
 */

/** Every reference_type a ledger writer uses today. */
export const LEDGER_REFERENCE_TYPES = [
  'SERVICE_ORDER', 'WARRANTY_CLAIM', 'WITHDRAWAL_REQUEST', 'TOP_UP', 'ADMIN_ADJUSTMENT',
  'VOUCHER_FUNDING', 'VOUCHER_REFUND', 'BOOKING_GUARANTEE', 'UAT_FIXTURE',
] as const;
export type LedgerReferenceType = (typeof LEDGER_REFERENCE_TYPES)[number];
/** NONE = rows written with no reference. */
export const LEDGER_REFERENCE_FILTERS = [...LEDGER_REFERENCE_TYPES, 'NONE'] as const;
export type LedgerReferenceFilter = (typeof LEDGER_REFERENCE_FILTERS)[number];

/** F7: order links, order codes and the order filter need both codes, checked fresh on every request. */
export const LEDGER_LINK_PERMISSIONS = ['order:read_related', 'invoice:read_related'] as const;
/** `missing`: the codes of LEDGER_LINK_PERMISSIONS this account does not have. */
export type LedgerViewer = { canLink: boolean; missing?: string[] };
export const NO_LINK_VIEWER: LedgerViewer = { canLink: false };

const LINK_PERMISSION_NAMES: Record<string, string> = { 'order:read_related': 'xem đơn', 'invoice:read_related': 'xem hoá đơn' };

/** FH-06: what the list's meta says about links: available, or which permissions are missing and why, ready to show. */
export function ledgerLinkMeta(viewer: LedgerViewer): { linksAvailable: boolean; linksUnavailableReason: string | null; linksMissingPermissions: string[] } {
  if (viewer.canLink) return { linksAvailable: true, linksUnavailableReason: null, linksMissingPermissions: [] };
  const missing = viewer.missing?.length ? viewer.missing : [...LEDGER_LINK_PERMISSIONS];
  return { linksAvailable: false, linksMissingPermissions: missing,
    linksUnavailableReason: `Tài khoản chưa có quyền ${missing.map((code) => LINK_PERMISSION_NAMES[code] ?? code).join(' và ')}, nên chưa xem được mã đơn, chưa mở đơn và chưa lọc theo đơn. Nhờ quản trị viên cấp quyền.` };
}

export interface LedgerFilters {
  type?: WalletTransactionType;
  dateFrom?: string;
  dateTo?: string;
  serviceOrderId?: string;
  orderCode?: string;
  referenceType?: LedgerReferenceFilter;
  referenceId?: string;
}

const CREDIT_TYPES = [WalletTransactionType.TOP_UP, WalletTransactionType.ONLINE_EARNING, WalletTransactionType.WITHDRAW_REFUND,
  WalletTransactionType.GUARANTEE_COMPENSATION];
const DEBIT_TYPES = [WalletTransactionType.WITHDRAW, WalletTransactionType.PLATFORM_FEE];

const trimmed = (value: string | undefined) => (typeof value === 'string' && value.trim() ? value.trim() : undefined);

/**
 * One instant for both sides: the bound is parsed once and sent to SQL, compared and echoed as the same UTC ISO string,
 * so PostgreSQL never reads it in another time zone than Node did. ISO forms neither can read (week or ordinal dates)
 * are a 400, never a 500 or 503 from the database. The bound must carry a time and an offset (Z or ±hh:mm).
 */
const OFFSET_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/i;

function ledgerInstant(value: string | undefined, field: 'dateFrom' | 'dateTo'): string | undefined {
  const text = trimmed(value);
  if (!text) return undefined;
  // Review L08 (L1): a date alone is read as UTC and a time without an offset in the server zone; both are refused.
  const instant = OFFSET_INSTANT.test(text) ? new Date(text) : new Date(Number.NaN);
  if (Number.isNaN(instant.getTime())) throw new BadRequestException(`${field}: thời điểm không hợp lệ (cần ngày giờ ISO 8601, ví dụ 2026-12-01T00:00:00+07:00).`);
  return instant.toISOString();
}

const UUID_KEYED_REFERENCES: ReadonlyArray<string> = ['SERVICE_ORDER', 'WARRANTY_CLAIM', 'WITHDRAWAL_REQUEST', 'BOOKING_GUARANTEE'];
const UUID_TEXT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The filters as the queries use them: blank text is "not sent", codes are matched whole after trimming, ids are
 * compared as PostgreSQL writes them (lower-case), and the bounds are one UTC instant.
 */
export function normaliseLedgerFilters(input: LedgerFilters): LedgerFilters {
  const referenceId = trimmed(input.referenceId);
  return {
    type: input.type,
    dateFrom: ledgerInstant(input.dateFrom, 'dateFrom'),
    dateTo: ledgerInstant(input.dateTo, 'dateTo'),
    serviceOrderId: trimmed(input.serviceOrderId)?.toLowerCase(),
    orderCode: trimmed(input.orderCode),
    referenceType: input.referenceType,
    referenceId: referenceId && UUID_KEYED_REFERENCES.includes(String(input.referenceType)) && UUID_TEXT.test(referenceId)
      ? referenceId.toLowerCase() : referenceId,
  };
}

/** Refuses combinations the DTO alone cannot: an empty period, two order filters, an id without its type. */
export function assertLedgerFilters(f: LedgerFilters): void {
  if (f.dateFrom && f.dateTo && new Date(f.dateFrom).getTime() >= new Date(f.dateTo).getTime()) {
    throw new BadRequestException('Khoảng thời gian không hợp lệ: "từ" phải trước "đến".');
  }
  if (f.serviceOrderId && f.orderCode) {
    throw new BadRequestException('Chỉ lọc theo một đơn: gửi serviceOrderId hoặc orderCode, không gửi cả hai.');
  }
  if (f.referenceId && (!f.referenceType || f.referenceType === 'NONE')) {
    throw new BadRequestException('referenceId cần đi kèm referenceType.');
  }
}

export const hasOrderFilter = (f: LedgerFilters) => Boolean(f.serviceOrderId || f.orderCode);
/** Filters that pick a subset of the period (the period figures never depend on them). */
export const hasSubsetFilter = (f: LedgerFilters) => Boolean(f.type || hasOrderFilter(f) || f.referenceType || f.referenceId);

/** Text of a UUID, checked before a reference_id is cast, so the joins compare uuid to uuid and use the primary keys. */
const UUID_PATTERN_SQL = `'^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'`;
const referenceUuid = (alias: string) => `(CASE WHEN ${alias}.reference_id ~* ${UUID_PATTERN_SQL} THEN ${alias}.reference_id::uuid END)`;

/** F6 (review L08 M1): the voucher entry of a row: any entry for VOUCHER_FUNDING, the subsidy reversal for VOUCHER_REFUND. */
const VOUCHER_ENTRY_OF_ROW_SQL = (entry: string, tx: string) => `${entry}.wallet_transaction_id = ${tx}.id
    AND (${tx}.reference_type = 'VOUCHER_FUNDING' OR (${tx}.reference_type = 'VOUCHER_REFUND' AND ${entry}.kind = 'SUBSIDY_REVERSAL'))`;

/**
 * F6: the rows of one order, by reference_type: SERVICE_ORDER directly, WARRANTY_CLAIM through the claim's order,
 * VOUCHER_FUNDING and VOUCHER_REFUND through their funding entry's invoice, BOOKING_GUARANTEE through the invoice named in
 * its idempotency key (one guarantee can credit several invoices of a visit) or, when kept, the order of the case that
 * decided it. Every other type belongs to no order.
 * `orderUuid` is a uuid condition (`= …` or `IN (…)`), `orderText` the same set as text for reference_id. Each branch
 * starts from the order side (review L08 M3), so no claim or entry is read for rows of other types.
 */
export const ORDER_ROWS_SQL = (alias: string, orderUuid: string, orderText: string) => `(
    (${alias}.reference_type = 'SERVICE_ORDER' AND ${alias}.reference_id ${orderText})
    OR (${alias}.reference_type = 'WARRANTY_CLAIM' AND ${alias}.reference_id IN (
      SELECT lwc.id::text FROM warranty_claims lwc WHERE lwc.service_order_id ${orderUuid}))
    OR (${alias}.reference_type IN ('VOUCHER_FUNDING', 'VOUCHER_REFUND') AND EXISTS (
      SELECT 1 FROM voucher_funding_entries lve JOIN invoices lvi ON lvi.id = lve.invoice_id
      WHERE ${VOUCHER_ENTRY_OF_ROW_SQL('lve', alias)} AND lvi.service_order_id ${orderUuid}))
    OR (${alias}.reference_type = 'BOOKING_GUARANTEE' AND (${alias}.idempotency_key IN (
      SELECT 'GUARANTEE_CASH_CREDIT:' || ${alias}.reference_id || ':' || lgi.id::text FROM invoices lgi WHERE lgi.service_order_id ${orderUuid})
      OR ${alias}.idempotency_key IN (SELECT 'GUARANTEE_COMPENSATION:' || lg.id::text FROM booking_guarantees lg
        JOIN support_cases lgc ON lgc.id = lg.support_case_id WHERE lgc.service_order_id ${orderUuid}))))`;

/** One filter for the list, its count and the summary subset, so the three always agree. Alias must be `tx`. */
export function applyLedgerFilters<T extends object>(qb: SelectQueryBuilder<T>, walletId: string, f: LedgerFilters): SelectQueryBuilder<T> {
  qb.where('tx.wallet_id = :walletId', { walletId });
  if (f.type) qb.andWhere('tx.type = :ledgerType', { ledgerType: f.type });
  if (f.dateFrom) qb.andWhere('tx.created_at >= :ledgerFrom', { ledgerFrom: f.dateFrom });
  if (f.dateTo) qb.andWhere('tx.created_at < :ledgerTo', { ledgerTo: f.dateTo });
  if (f.referenceType === 'NONE') qb.andWhere('tx.reference_type IS NULL');
  else if (f.referenceType) qb.andWhere('tx.reference_type = :ledgerRefType', { ledgerRefType: f.referenceType });
  if (f.referenceId) qb.andWhere('tx.reference_id = :ledgerRefId', { ledgerRefId: f.referenceId });
  if (f.serviceOrderId) {
    qb.andWhere(ORDER_ROWS_SQL('tx', '= CAST(:ledgerOrderId AS uuid)', '= :ledgerOrderId'), { ledgerOrderId: f.serviceOrderId });
  }
  if (f.orderCode) {
    // FH-06: codes are written in capitals; one typed in small letters is the same order (still the whole code).
    const codes = 'lso.code IN (:ledgerOrderCode, :ledgerOrderCodeUpper)';
    qb.andWhere(ORDER_ROWS_SQL('tx', `IN (SELECT lso.id FROM service_orders lso WHERE ${codes})`,
      `IN (SELECT lso.id::text FROM service_orders lso WHERE ${codes})`), { ledgerOrderCode: f.orderCode, ledgerOrderCodeUpper: f.orderCode.toUpperCase() });
  }
  return qb;
}

/** The links of one page of rows, read by id in one statement (never joined into the paged query). $1 wallet, $2 ids. */
export const LEDGER_LINK_SQL = `SELECT tx.id::text AS id, so.id::text AS "serviceOrderId", so.code AS "serviceOrderCode",
    wc.id::text AS "warrantyClaimId", wr.id::text AS "withdrawalRequestId", wr.status::text AS "withdrawalStatus",
    e.kind AS "voucherEntryKind", g.reason_text AS "guaranteeReason", g.support_case_id::text AS "guaranteeCaseId"
  FROM wallet_transactions tx
  LEFT JOIN warranty_claims wc ON tx.reference_type = 'WARRANTY_CLAIM' AND wc.id = ${referenceUuid('tx')}
  LEFT JOIN voucher_funding_entries e ON tx.reference_type IN ('VOUCHER_FUNDING', 'VOUCHER_REFUND') AND ${VOUCHER_ENTRY_OF_ROW_SQL('e', 'tx')}
  LEFT JOIN invoices i ON i.id = e.invoice_id
  LEFT JOIN withdrawal_requests wr ON tx.reference_type = 'WITHDRAWAL_REQUEST' AND wr.id = ${referenceUuid('tx')} AND wr.wallet_id = tx.wallet_id
  LEFT JOIN invoices gi ON gi.id = CASE WHEN tx.reference_type = 'BOOKING_GUARANTEE' AND tx.idempotency_key LIKE 'GUARANTEE_CASH_CREDIT:%'
    THEN split_part(tx.idempotency_key, ':', 3)::uuid END
  LEFT JOIN booking_guarantees g ON tx.idempotency_key LIKE 'GUARANTEE_COMPENSATION:%' AND tx.reference_type = 'BOOKING_GUARANTEE' AND g.id = ${referenceUuid('tx')}
  LEFT JOIN support_cases gc ON gc.id = g.support_case_id
  LEFT JOIN service_orders so ON so.id = CASE tx.reference_type
    WHEN 'SERVICE_ORDER' THEN ${referenceUuid('tx')}
    WHEN 'WARRANTY_CLAIM' THEN wc.service_order_id
    WHEN 'VOUCHER_FUNDING' THEN i.service_order_id
    WHEN 'VOUCHER_REFUND' THEN i.service_order_id
    WHEN 'BOOKING_GUARANTEE' THEN COALESCE(gi.service_order_id, gc.service_order_id) END
  WHERE tx.wallet_id = $1 AND tx.id = ANY($2::uuid[])`;

export type LedgerLinkRow = {
  id: string; serviceOrderId: string | null; serviceOrderCode: string | null; warrantyClaimId: string | null;
  withdrawalRequestId: string | null; withdrawalStatus: string | null; voucherEntryKind: string | null;
  guaranteeReason?: string | null; guaranteeCaseId?: string | null;
};

export type LedgerLink = {
  source: LedgerReferenceType | 'UNKNOWN';
  serviceOrderId: string | null;
  serviceOrderCode: string | null;
  warrantyClaimId: string | null;
  withdrawalRequestId: string | null;
  withdrawalStatus: WithdrawalStatus | null;
  voucherEntryKind: string | null;
  /** Only on the technician's share of a guarantee that was kept: the manager's reason and the case. Never the amount held or the platform's part. */
  guaranteeReason: string | null;
  guaranteeCaseId: string | null;
};

const WITHDRAWAL_STATUSES = Object.values(WithdrawalStatus) as string[];

/**
 * The link of one row. A reference that does not resolve stays null, never guessed. Without both F7 codes the order,
 * its code and the claim stay null (the raw referenceId on the row is still shown, unlinked).
 */
export function ledgerLink(referenceType: string | null | undefined, row: LedgerLinkRow | undefined, viewer: LedgerViewer): LedgerLink {
  const source = (LEDGER_REFERENCE_TYPES as readonly string[]).includes(String(referenceType)) ? referenceType as LedgerReferenceType : 'UNKNOWN';
  const voucher = source === 'VOUCHER_FUNDING' || source === 'VOUCHER_REFUND';
  const orderSide = viewer.canLink && (source === 'SERVICE_ORDER' || source === 'WARRANTY_CLAIM' || source === 'BOOKING_GUARANTEE' || voucher);
  return {
    source,
    serviceOrderId: orderSide ? row?.serviceOrderId ?? null : null,
    serviceOrderCode: orderSide ? row?.serviceOrderCode ?? null : null,
    warrantyClaimId: orderSide && source === 'WARRANTY_CLAIM' ? row?.warrantyClaimId ?? null : null,
    withdrawalRequestId: source === 'WITHDRAWAL_REQUEST' ? row?.withdrawalRequestId ?? null : null,
    withdrawalStatus: source === 'WITHDRAWAL_REQUEST' && WITHDRAWAL_STATUSES.includes(String(row?.withdrawalStatus))
      ? row!.withdrawalStatus as WithdrawalStatus : null,
    voucherEntryKind: voucher ? row?.voucherEntryKind ?? null : null,
    guaranteeReason: orderSide && source === 'BOOKING_GUARANTEE' ? row?.guaranteeReason ?? null : null,
    guaranteeCaseId: orderSide && source === 'BOOKING_GUARANTEE' ? row?.guaranteeCaseId ?? null : null,
  };
}

/** The exact signed movement of a row is balance_after − balance_before; the sign never comes from the type. */
export function ledgerMovement(balanceBefore: unknown, balanceAfter: unknown): { direction: 'credit' | 'debit' | null; signedAmount: number | null } {
  const before = Number(balanceBefore);
  const after = Number(balanceAfter);
  if (!Number.isSafeInteger(before) || !Number.isSafeInteger(after)) return { direction: null, signedAmount: null };
  const signed = after - before;
  if (!Number.isSafeInteger(signed)) return { direction: null, signedAmount: null };
  return { direction: signed > 0 ? 'credit' : signed < 0 ? 'debit' : null, signedAmount: signed };
}

/** SUM(bigint) arrives as a numeric string: a whole VND amount, or null when it is not one (never 0 for unknown). */
export function ledgerVnd(value: unknown): number | null {
  if (typeof value === 'number') return Number.isSafeInteger(value) ? value : null;
  if (typeof value !== 'string' || !/^-?\d+$/.test(value.trim())) return null;
  const parsed = Number(value.trim());
  return Number.isSafeInteger(parsed) ? parsed : null;
}

/** F8: a row is broken when its amount is not positive, its balances do not move by exactly that amount, or they move the wrong way for its type. */
const ROW_OK_SQL = `(t.amount > 0 AND abs(t.d) = t.amount AND CASE
    WHEN t.type IN (${CREDIT_TYPES.map((type) => `'${type}'`).join(', ')}) THEN t.d > 0
    WHEN t.type IN (${DEBIT_TYPES.map((type) => `'${type}'`).join(', ')}) THEN t.d < 0
    ELSE t.d <> 0 END)`;

/**
 * The period of one wallet in one snapshot: $1 wallet id, $2 dateFrom (or null), $3 dateTo (or null). Not affected by
 * the type/order/reference filters. Opening and closing are worked back from the wallet balance by summing movements,
 * so rows that share a created_at (one transaction) never need an order:
 *   opening = W − Σd[created_at ≥ from] (no from: W − Σd[all]); closing = W − Σd[created_at ≥ to] (no to: W).
 */
export const LEDGER_PERIOD_SQL = `WITH t AS (
    SELECT tx.type::text AS type, tx.amount, tx.balance_after - tx.balance_before AS d, tx.created_at,
      ($2::timestamptz IS NULL OR tx.created_at >= $2::timestamptz) AND ($3::timestamptz IS NULL OR tx.created_at < $3::timestamptz) AS in_period
    FROM wallet_transactions tx WHERE tx.wallet_id = $1
  )
  SELECT (SELECT w.balance::text FROM wallets w WHERE w.id = $1) AS balance,
    date_trunc('milliseconds', now()) + CASE WHEN now() = date_trunc('milliseconds', now()) THEN interval '0' ELSE interval '1 millisecond' END AS "asOf",
    COALESCE(SUM(t.d), 0)::text AS "sumAll",
    COALESCE(SUM(t.d) FILTER (WHERE $2::timestamptz IS NOT NULL AND t.created_at >= $2::timestamptz), 0)::text AS "sumSinceFrom",
    COALESCE(SUM(t.d) FILTER (WHERE $3::timestamptz IS NOT NULL AND t.created_at >= $3::timestamptz), 0)::text AS "sumSinceTo",
    COUNT(*) FILTER (WHERE t.in_period)::int AS count,
    COALESCE(SUM(t.d) FILTER (WHERE t.in_period AND t.d > 0), 0)::text AS credits,
    COALESCE(SUM(-t.d) FILTER (WHERE t.in_period AND t.d < 0), 0)::text AS debits,
    COUNT(*) FILTER (WHERE NOT ${ROW_OK_SQL})::int AS "brokenRows"
  FROM t`;

export type LedgerPeriodRow = {
  balance: string | null; asOf: Date | string; sumAll: string; sumSinceFrom: string; sumSinceTo: string;
  count: number | string; credits: string; debits: string; brokenRows: number | string;
};

export type LedgerSummary = {
  walletId: string;
  technicianId: string;
  asOf: string;
  currentBalance: number | null;
  /** F8: W − Σ every ledger row, the balance the wallet had before its first row (legacy wallets start above 0). Not an error. */
  balanceBeforeLedger: number | null;
  period: {
    dateFrom: string | null; dateTo: string | null; count: number;
    openingBalance: number | null; credits: number | null; debits: number | null; net: number | null; closingBalance: number | null;
  };
  filtered: null | {
    filters: { type: string | null; serviceOrderId: string | null; orderCode: string | null; referenceType: string | null; referenceId: string | null };
    count: number; credits: number | null; debits: number | null; net: number | null;
  };
  integrity: 'OK' | 'LEDGER_INCONSISTENT';
  inconsistentRows: number;
};

const iso = (value: Date | string | null | undefined) => {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
};

const minus = (a: number | null, b: number | null) => (a === null || b === null || !Number.isSafeInteger(a - b) ? null : a - b);

/** The period figures from one LEDGER_PERIOD_SQL row. Opening/closing are null only when a row is really broken (F8). */
export function ledgerPeriod(row: LedgerPeriodRow, f: LedgerFilters) {
  const balance = ledgerVnd(row.balance);
  const brokenRows = Number(row.brokenRows) || 0;
  const credits = ledgerVnd(row.credits);
  const debits = ledgerVnd(row.debits);
  const consistent = brokenRows === 0;
  const opening = consistent ? minus(balance, ledgerVnd(f.dateFrom ? row.sumSinceFrom : row.sumAll)) : null;
  const closing = consistent ? (f.dateTo ? minus(balance, ledgerVnd(row.sumSinceTo)) : balance) : null;
  return {
    asOf: iso(row.asOf) ?? new Date().toISOString(),
    currentBalance: balance,
    balanceBeforeLedger: consistent ? minus(balance, ledgerVnd(row.sumAll)) : null,
    period: {
      dateFrom: f.dateFrom ? iso(f.dateFrom) : null,
      dateTo: f.dateTo ? iso(f.dateTo) : null,
      count: Number(row.count) || 0,
      openingBalance: opening,
      credits,
      debits,
      net: minus(credits, debits),
      closingBalance: closing,
    },
    integrity: consistent ? 'OK' as const : 'LEDGER_INCONSISTENT' as const,
    inconsistentRows: brokenRows,
  };
}

/** The filtered subset from the shared filter's aggregate row. */
export function ledgerSubset(row: { count?: unknown; credits?: unknown; debits?: unknown } | undefined, f: LedgerFilters): LedgerSummary['filtered'] {
  const credits = ledgerVnd(row?.credits);
  const debits = ledgerVnd(row?.debits);
  return {
    filters: {
      type: f.type ?? null, serviceOrderId: f.serviceOrderId ?? null, orderCode: f.orderCode ?? null,
      referenceType: f.referenceType ?? null, referenceId: f.referenceId ?? null,
    },
    count: Number(row?.count) || 0,
    credits,
    debits,
    net: minus(credits, debits),
  };
}

/** Aggregate select of the filtered subset (alias `tx`). */
export const LEDGER_SUBSET_SELECT = [
  ['COUNT(*)::int', 'count'],
  ['COALESCE(SUM(tx.balance_after - tx.balance_before) FILTER (WHERE tx.balance_after > tx.balance_before), 0)::text', 'credits'],
  ['COALESCE(SUM(tx.balance_before - tx.balance_after) FILTER (WHERE tx.balance_after < tx.balance_before), 0)::text', 'debits'],
] as const;

/** Fresh read of the F7 codes for one active account (role permissions plus a service manager's own overrides). */
export const LEDGER_VIEWER_SQL = `SELECT u.role::text AS role,
    COALESCE(array_agg(DISTINCT p.code::text) FILTER (WHERE p.code IS NOT NULL), ARRAY[]::text[]) AS permissions,
    us.permission_overrides AS "permissionOverrides"
  FROM users u
  LEFT JOIN roles r ON r.code = u.role::text
  LEFT JOIN role_permissions rp ON rp.role_id = r.id
  LEFT JOIN permissions p ON p.id = rp.permission_id AND p.code = ANY($2::text[])
  LEFT JOIN user_scopes us ON us.user_id = u.id
  WHERE u.id = $1::uuid AND u.is_active = true AND u.status::text = $3
  GROUP BY u.id, u.role, us.permission_overrides`;
