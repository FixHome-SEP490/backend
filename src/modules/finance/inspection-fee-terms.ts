import { BusinessException } from '../../common/exceptions/business.exception';
import { ErrorCodes } from '../../shared/constants';
import { ServicePricingMode } from '../../shared/enums';

/**
 * Inspection fee policy and the terms a booking freezes (INSPECTION-FEE-PROPOSAL bản 5).
 * No entity imports here, so the Booking entity can reference the type.
 */
export const INSPECTION_FEE_ENABLED_KEY = 'inspection_fee.enabled';
export const INSPECTION_FEE_AMOUNT_KEY = 'inspection_fee.amount_vnd';
/** Version of the consent wording shown to the customer; bump when the text changes. */
export const INSPECTION_FEE_TERMS_VERSION = 'IF1';
export const INSPECTION_FEE_MIN_VND = 5000;
export const INSPECTION_FEE_MAX_VND = 1_000_000;
/** invoice_items.source_type of the one line of an INSPECTION invoice. */
export const INSPECTION_FEE_SOURCE_TYPE = 'INSPECTION_FEE';
export const INSPECTION_FEE_LINE_LABEL = 'Phí kiểm tra';
/** Strict receipt: the customer acknowledged the fee when refusing the quotation. */
export const INSPECTION_FEE_ACK_ACTION = 'INSPECTION_FEE_ACKNOWLEDGED';
/** Reason written by QuotationsService.closeNoAgreement; value unchanged since before the fee. */
export const QUOTE_REJECTED_REASON = 'Official quotation rejected; no agreement';

export interface InspectionFeePolicy {
  enabled: boolean;
  amountVnd: number;
  policyVersion: string;
}

/** Frozen on bookings.inspection_fee_terms; shape also enforced by a DB CHECK. */
export interface InspectionFeeTerms {
  enabled: true;
  amountVnd: number;
  policyVersion: string;
  acceptedAt: string;
}

export interface InspectionFeeConsentInput {
  policyVersion: string;
}

interface ConfigReader {
  getString(key: string, fallback: string): Promise<string>;
  getInt(key: string, fallback: number): Promise<number>;
}

export const inspectionPolicyVersion = (amountVnd: number) => `${INSPECTION_FEE_TERMS_VERSION}-${amountVnd}`;

/** Missing keys (migration not run) or an out-of-range amount read as OFF: nothing is charged. */
export async function readInspectionFeePolicy(config: ConfigReader): Promise<InspectionFeePolicy> {
  const amount = await config.getInt(INSPECTION_FEE_AMOUNT_KEY, 0);
  const valid = Number.isSafeInteger(amount) && amount >= INSPECTION_FEE_MIN_VND && amount <= INSPECTION_FEE_MAX_VND;
  const enabled = valid && (await config.getString(INSPECTION_FEE_ENABLED_KEY, 'false')) === 'true';
  const amountVnd = valid ? amount : 0;
  return { enabled, amountVnd, policyVersion: inspectionPolicyVersion(amountVnd) };
}

/**
 * Terms to freeze on a new booking, or null when no fee applies (policy OFF or
 * a firm price). With the policy ON for an inspection-required device the
 * customer must have agreed to exactly the current version.
 */
export function inspectionFeeTermsForBooking(
  policy: InspectionFeePolicy,
  pricingMode: ServicePricingMode | null | undefined,
  consent: InspectionFeeConsentInput | null | undefined,
  now: Date,
): InspectionFeeTerms | null {
  if (!policy.enabled || pricingMode !== ServicePricingMode.INSPECTION_REQUIRED) return null;
  const current = { enabled: policy.enabled, amountVnd: policy.amountVnd, policyVersion: policy.policyVersion };
  if (!consent?.policyVersion) {
    throw new BusinessException(ErrorCodes.INSPECTION_FEE_CONSENT_REQUIRED,
      'Vui lòng đồng ý chính sách phí kiểm tra trước khi đặt lịch.', { policy: current });
  }
  if (consent.policyVersion !== policy.policyVersion) {
    throw new BusinessException(ErrorCodes.INSPECTION_FEE_POLICY_CHANGED,
      'Chính sách phí kiểm tra vừa thay đổi. Vui lòng xem lại và đồng ý trước khi đặt lịch.', { policy: current });
  }
  return { enabled: true, amountVnd: policy.amountVnd, policyVersion: policy.policyVersion, acceptedAt: now.toISOString() };
}

/** Reads a stored snapshot; anything malformed grants no fee. */
export function readInspectionFeeTerms(value: unknown): InspectionFeeTerms | null {
  const t = value as Partial<InspectionFeeTerms> | null | undefined;
  if (!t || t.enabled !== true || !Number.isSafeInteger(t.amountVnd) || (t.amountVnd as number) <= 0 ||
      typeof t.policyVersion !== 'string' || !t.policyVersion ||
      typeof t.acceptedAt !== 'string' || !Number.isFinite(Date.parse(t.acceptedAt))) return null;
  return { enabled: true, amountVnd: t.amountVnd as number, policyVersion: t.policyVersion, acceptedAt: t.acceptedAt };
}
