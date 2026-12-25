import { createHmac, randomUUID, timingSafeEqual } from 'crypto';
import { vnParts } from '../../../shared/utils/vn-time';

export interface VnpayBuildUrlInput {
  paymentUrl: string;
  tmnCode: string;
  hashSecret: string;
  amount: number;
  txnRef: string;
  orderInfo: string;
  returnUrl: string;
  ipAddr: string;
  createdAt?: Date;
  /** Stored on the attempt and sent as vnp_ExpireDate; VNPay refuses to pay the URL after it. */
  expiresAt?: Date | null;
}

/**
 * PO 01/11/2026 (bug 39): a payment URL is payable for 15 minutes after vnp_CreateDate.
 * Without vnp_ExpireDate an abandoned attempt stayed open forever and blocked cash.
 */
export const VNPAY_URL_TTL_MS = 15 * 60 * 1000;

/**
 * How long after vnp_ExpireDate an attempt still counts as in flight. VNPay sends the IPN of a
 * payment made just before the expiry within seconds and retries a failed delivery for a few
 * minutes, so 15 more minutes lets that IPN land first; only then may cash close the attempt.
 */
export const VNPAY_EXPIRY_GRACE_MS = 15 * 60 * 1000;

/** failure_code of an attempt closed because its URL expired and the customer chose another rail. */
export const VNPAY_URL_EXPIRED = 'VNPAY_URL_EXPIRED';
/** failure_code once a signed success IPN arrived for an attempt already closed as expired. */
export const VNPAY_PAID_AFTER_EXPIRY = 'VNPAY_PAID_AFTER_EXPIRY';

/**
 * failure_code once a signed success IPN arrived for an attempt closed for any other reason (paid
 * by wallet, cash, another link, the order cancelled...). The money is held for staff (FIN-01).
 */
export const VNPAY_PAID_AFTER_CLOSE = 'VNPAY_PAID_AFTER_CLOSE';

/** Shown when another rail or a second link is refused because a VNPay link can still take money. */
export const VNPAY_LINK_OPEN_MESSAGE =
  'Đơn đang có link thanh toán VNPay chưa hết hạn. Vui lòng hoàn tất trên VNPay, hoặc chờ link hết hạn (khoảng 15 phút) rồi chọn cách khác.';

/** A link handed out again must leave the customer time to pay; VNPay refuses it after vnp_ExpireDate. */
export const VNPAY_REUSE_MIN_LEFT_MS = 2 * 60 * 1000;

export function isHeldVnpayCode(code: string | null | undefined): boolean {
  return code === VNPAY_PAID_AFTER_EXPIRY || code === VNPAY_PAID_AFTER_CLOSE;
}

/**
 * True while VNPay may still take payment on the link (before vnp_ExpireDate). An attempt with no
 * stored expiry predates vnp_ExpireDate (before 01/11/2026) and is long dead.
 */
export function vnpayLinkStillPayable(expiresAt: Date | string | null | undefined, now = new Date()): boolean {
  if (!expiresAt) return false;
  const expiry = new Date(expiresAt).getTime();
  return Number.isFinite(expiry) && now.getTime() < expiry;
}

/**
 * FIN-02: the open attempt the same customer can be sent back to instead of a second attempt on the
 * same bill: same amount, and enough time left on the link to finish paying.
 */
export function reusableVnpayAttempt(
  row: { requestedByUserId?: string | null; amount: number | string; expiresAt?: Date | string | null },
  customerId: string, dueVnd: number, now = new Date(),
): boolean {
  if (row.requestedByUserId !== customerId || Number(row.amount) !== dueVnd || !row.expiresAt) return false;
  return new Date(row.expiresAt).getTime() - now.getTime() >= VNPAY_REUSE_MIN_LEFT_MS;
}

export function vnpayExpiry(createdAt: Date): Date {
  return new Date(createdAt.getTime() + VNPAY_URL_TTL_MS);
}

/**
 * True only when the stored expiry plus the grace has passed. An attempt without a stored
 * expiry (opened before vnp_ExpireDate existed) is never guessed abandoned.
 */
export function isAbandonedVnpayAttempt(expiresAt: Date | string | null | undefined, now: Date): boolean {
  if (!expiresAt) return false;
  const expiry = new Date(expiresAt).getTime();
  return Number.isFinite(expiry) && now.getTime() >= expiry + VNPAY_EXPIRY_GRACE_MS;
}

function sortedQueryString(params: Record<string, string>): string {
  return Object.keys(params)
    .sort()
    .map((key) => `${key}=${encodeURIComponent(params[key]).replace(/%20/g, '+')}`)
    .join('&');
}

function sign(query: Record<string, string>, hashSecret: string): string {
  return createHmac('sha512', hashSecret)
    .update(Buffer.from(sortedQueryString(query), 'utf-8'))
    .digest('hex');
}

/** yyyyMMddHHmmss in Vietnam time, which VNPay requires whatever the server zone. */
export function formatVnpayDate(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  const p = vnParts(date);
  return `${p.year}${pad(p.month)}${pad(p.day)}${pad(p.hour)}${pad(p.minute)}${pad(p.second)}`;
}

export function buildPaymentUrl(input: VnpayBuildUrlInput): string {
  const params: Record<string, string> = {
    vnp_Version: '2.1.0',
    vnp_Command: 'pay',
    vnp_TmnCode: input.tmnCode,
    vnp_Amount: String(Math.round(input.amount * 100)),
    vnp_CurrCode: 'VND',
    vnp_TxnRef: input.txnRef,
    vnp_OrderInfo: input.orderInfo,
    vnp_OrderType: 'other',
    vnp_Locale: 'vn',
    vnp_ReturnUrl: input.returnUrl,
    vnp_IpAddr: input.ipAddr,
    vnp_CreateDate: formatVnpayDate(input.createdAt ?? new Date()),
  };
  // Signed with the other fields; VNPay 2.1.0 reads it as GMT+7 yyyyMMddHHmmss like vnp_CreateDate.
  if (input.expiresAt) params.vnp_ExpireDate = formatVnpayDate(input.expiresAt);
  const secureHash = sign(params, input.hashSecret);
  return `${input.paymentUrl}?${sortedQueryString(params)}&vnp_SecureHash=${secureHash}`;
}

/** Verifies vnp_SecureHash on an IPN/return query. Query values must be raw strings (not yet URL-decoded twice). */
export function verifySignature(
  query: Record<string, string>,
  hashSecret: string,
): boolean {
  const { vnp_SecureHash, vnp_SecureHashType: _ignored, ...rest } = query;
  if (!vnp_SecureHash) return false;
  // VNPay signs only its own vnp_* fields; anything else on the return URL
  // (our `web` marker) is ours and must not take part in the check.
  const signed = Object.fromEntries(Object.entries(rest).filter(([key]) => key.startsWith('vnp_')));
  const expected = sign(signed, hashSecret);
  return expected.toLowerCase() === vnp_SecureHash.toLowerCase();
}

export interface VnpayQueryDrInput {
  tmnCode: string;
  hashSecret: string;
  txnRef: string;
  orderInfo: string;
  transactionDate: Date;
  ipAddr: string;
  requestId?: string;
}

/**
 * Builds a signed "querydr" (transaction status query) request body for VNPay's
 * merchant_webapi/api/transaction endpoint — used to reconcile a payment when the
 * async IPN notification hasn't landed (e.g. localhost can't receive it in dev).
 * @see https://sandbox.vnpayment.vn/apis/docs/truy-van-hoan-tien/querydr&refund.html
 */
export function buildQueryDrRequest(input: VnpayQueryDrInput): Record<string, string> {
  const requestId = input.requestId ?? randomUUID().replace(/-/g, '');
  const createDate = formatVnpayDate(new Date());
  const transactionDate = formatVnpayDate(input.transactionDate);
  const fields = [
    requestId,
    '2.1.0',
    'querydr',
    input.tmnCode,
    input.txnRef,
    transactionDate,
    createDate,
    input.ipAddr,
    input.orderInfo,
  ];
  const secureHash = createHmac('sha512', input.hashSecret)
    .update(Buffer.from(fields.join('|'), 'utf-8'))
    .digest('hex');
  return {
    vnp_RequestId: requestId,
    vnp_Version: '2.1.0',
    vnp_Command: 'querydr',
    vnp_TmnCode: input.tmnCode,
    vnp_TxnRef: input.txnRef,
    vnp_OrderInfo: input.orderInfo,
    vnp_TransactionDate: transactionDate,
    vnp_CreateDate: createDate,
    vnp_IpAddr: input.ipAddr,
    vnp_SecureHash: secureHash,
  };
}

/**
 * Carries the web origin that started the payment through VNPay, so the return
 * leg can send the browser back to that same site (a local dev server and the
 * deployed site can share one backend). It is only a hint: the return leg
 * accepts it solely when it is one of the CORS origins.
 */
export function withWebOrigin(returnUrl: string, webOrigin?: string): string {
  if (!webOrigin) return returnUrl;
  const url = new URL(returnUrl);
  url.searchParams.set('web', webOrigin);
  return url.toString();
}

/**
 * The site to send the browser back to: the payment's own web origin when it
 * is exactly one of the allowed origins, otherwise the configured default.
 * Never an arbitrary address, so the return leg cannot become an open redirect.
 */
export function pickWebOrigin(candidate: string | undefined, allowedOrigins: string, fallback: string): string {
  if (!candidate) return fallback;
  let origin: string;
  try {
    origin = new URL(candidate).origin;
  } catch {
    return fallback;
  }
  if (origin !== candidate.replace(/\/+$/, '')) return fallback;
  const allowed = allowedOrigins.split(',').map((o) => o.trim().replace(/\/+$/, '')).filter(Boolean);
  return allowed.includes(origin) ? origin : fallback;
}

/** Fields of a querydr response that VNPay signs, in the order of the 2.1.0 specification. */
const QUERYDR_RESPONSE_FIELDS = [
  'vnp_ResponseId', 'vnp_Command', 'vnp_ResponseCode', 'vnp_Message', 'vnp_TmnCode', 'vnp_TxnRef',
  'vnp_Amount', 'vnp_BankCode', 'vnp_PayDate', 'vnp_TransactionNo', 'vnp_TransactionType',
  'vnp_TransactionStatus', 'vnp_OrderInfo', 'vnp_PromotionCode', 'vnp_PromotionAmount',
] as const;

/**
 * BUG DETECTOR 60: a querydr answer is trusted only when VNPay's own signature
 * over it checks out and it is about this merchant and this transaction.
 */
export function verifyQueryDrResponse(
  data: Record<string, unknown> | null | undefined,
  expected: { hashSecret: string; tmnCode: string; txnRef: string },
): boolean {
  if (!data || typeof data.vnp_SecureHash !== 'string' || !data.vnp_SecureHash) return false;
  if (data.vnp_TmnCode !== expected.tmnCode || data.vnp_TxnRef !== expected.txnRef) return false;
  const signed = QUERYDR_RESPONSE_FIELDS.map((key) => (data[key] == null ? '' : String(data[key]))).join('|');
  const digest = createHmac('sha512', expected.hashSecret).update(Buffer.from(signed, 'utf-8')).digest('hex');
  const given = data.vnp_SecureHash.toLowerCase();
  return given.length === digest.length && timingSafeEqual(Buffer.from(given), Buffer.from(digest));
}
