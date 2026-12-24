import { ApiProperty } from '@nestjs/swagger';
import { IsString, Matches } from 'class-validator';
import type { EntityManager } from 'typeorm';
import { isCustomerHighRisk } from '../customer-risk/customer-risk';

/** The guarantee a customer may choose when booking (PO 24/12/2026, contract 09B section 1). Seeded OFF. */
export const GUARANTEE_ENABLED_KEY = 'booking_guarantee.enabled';
export const GUARANTEE_AMOUNT_KEY = 'booking_guarantee.amount_vnd';
export const GUARANTEE_COHORT_KEY = 'booking_guarantee.cohort';
export const GUARANTEE_TECHNICIAN_SHARE_KEY = 'booking_guarantee.technician_share_bps';
export const GUARANTEE_AMOUNT_MIN_VND = 10_000;
export const GUARANTEE_AMOUNT_MAX_VND = 1_000_000;
/** The smallest VNPay top-up (TopUpRequestDto). */
export const CUSTOMER_TOP_UP_MIN_VND = 10_000;

export interface GuaranteePolicy {
  enabled: boolean;
  cohort: 'high_risk' | 'all';
  amountVnd: number;
  technicianShareBps: number;
  policyVersion: string;
}

interface ConfigReader {
  getString(key: string, fallback: string): Promise<string>;
  getInt(key: string, fallback: number): Promise<number>;
}

/** Missing keys (migration not run) or an out-of-range value read as OFF: nothing is held. */
export async function readGuaranteePolicy(config: ConfigReader): Promise<GuaranteePolicy> {
  const amount = await config.getInt(GUARANTEE_AMOUNT_KEY, 0);
  const share = await config.getInt(GUARANTEE_TECHNICIAN_SHARE_KEY, -1);
  const cohort = await config.getString(GUARANTEE_COHORT_KEY, 'high_risk');
  const valid = Number.isSafeInteger(amount) && amount >= GUARANTEE_AMOUNT_MIN_VND && amount <= GUARANTEE_AMOUNT_MAX_VND
    && Number.isSafeInteger(share) && share >= 0 && share <= 10000;
  const enabled = valid && (await config.getString(GUARANTEE_ENABLED_KEY, 'false')) === 'true';
  const amountVnd = valid ? amount : 0;
  const technicianShareBps = valid ? share : 0;
  // The version names every term the customer agreed to, so changing any of them asks for a new consent.
  return { enabled, cohort: cohort === 'all' ? 'all' : 'high_risk', amountVnd, technicianShareBps, policyVersion: `BG1-${amountVnd}-${technicianShareBps}` };
}

/** Whether this customer is offered the choice. Never tells why. */
export async function guaranteeOffered(manager: Pick<EntityManager, 'query'>, policy: GuaranteePolicy, customerId: string): Promise<boolean> {
  return policy.enabled && (policy.cohort === 'all' || await isCustomerHighRisk(manager, customerId));
}

export interface GuaranteeOffer {
  offered: boolean;
  amountVnd: number;
  policyVersion: string;
  availableBalanceVnd: number;
  shortfallVnd: number;
  minTopUpVnd: number;
}

export function guaranteeOffer(policy: GuaranteePolicy, offered: boolean, balance: number): GuaranteeOffer {
  return { offered, amountVnd: policy.amountVnd, policyVersion: policy.policyVersion, availableBalanceVnd: balance,
    shortfallVnd: Math.max(policy.amountVnd - balance, 0), minTopUpVnd: CUSTOMER_TOP_UP_MIN_VND };
}

/** The guarantee policy version the customer saw and agreed to (GET /booking-guarantee/policy). */
export class GuaranteeConsentDto {
  @ApiProperty({ example: 'BG1-50000-9000', description: 'policyVersion trả về từ GET /booking-guarantee/policy. Sai phiên bản: 409 GUARANTEE_POLICY_CHANGED.' })
  @IsString() @Matches(/^BG1-\d{1,7}-\d{1,5}$/) policyVersion: string;
}
