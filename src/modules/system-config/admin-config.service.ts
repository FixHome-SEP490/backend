// src/modules/system-config/admin-config.service.ts
import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { DataSource } from 'typeorm';
import { BusinessConfigService } from './business-config.service';
import { AuditLogService } from '../audit-log/audit-log.service';
import { SystemConfig } from './entities/system-config.entity';
import { DEFAULT_PENALTY_RULES, PENALTY_HOURS_MAX, PENALTY_RULE_KEYS, penaltyRulesProblem, type PenaltyRules } from '../reputation/reputation-rules';
import { AI_HOURLY_MAX, AI_HOURLY_MIN, AI_TIMEOUT_MAX_MS, AI_TIMEOUT_MIN_MS } from '../ai-diagnosis/ai-config-limits';
import { EVIDENCE_HARD_MAX_MB } from '../media/evidence-limits';

/**
 * Effect status of a config key at runtime.
 *
 * ACTIVE          — code currently reads this value from DB at runtime.
 * TO_WIRE         — value is in DB but at least one consumer still hard-codes it;
 *                   lists exact file:line evidence in consumerEvidence.
 * NOT_IMPLEMENTED — feature/provider not yet implemented; value has no runtime effect.
 * STALE_REVIEW    — old value/semantics conflict with v1.4 baseline;
 *                   corrected in this session or flagged for team review.
 */
export type ConfigEffectStatus =
  | 'ACTIVE'
  | 'TO_WIRE'
  | 'NOT_IMPLEMENTED'
  | 'STALE_REVIEW';

export interface ConfigKeyMeta {
  key: string;
  value: string;
  valueType: SystemConfig['valueType'];
  description: string | null;
  updatedByUserId: string | null;
  updatedAt: Date;
  effectStatus: ConfigEffectStatus;
  /** Exact consumer/file evidence for TO_WIRE keys. Null for other statuses. */
  consumerEvidence: string | null;
}

/**
 * Per-key validation rules. Applied on PATCH /admin/config/:key.
 * Enumerates the allowed range so Admin cannot submit arbitrary JSON.
 */
interface KeyValidationRule {
  type: 'int' | 'bigint' | 'string' | 'enum' | 'boolean' | 'phone';
  /** Allowed enum values (for type=enum). */
  enumValues?: string[];
  /** Inclusive min (for int/bigint). */
  min?: number;
  /** Inclusive max (for int/bigint). */
  max?: number;
  /** Max string length (for string). */
  maxLength?: number;
}

const KEY_VALIDATION: Record<string, KeyValidationRule> = {
  'matching.max_shortlist':              { type: 'int', min: 1, max: 2 },
  // matching.mode was SIMULTANEOUS (stale). v1.4 canonical is SEQUENTIAL.
  // Corrected in seed. No runtime consumer currently reads this key; sequential
  // invitation behavior is implemented independently in the Dev1-owned flow.
  'matching.mode':                       { type: 'enum', enumValues: ['SEQUENTIAL'] },
  'matching.invitation_ttl_minutes':     { type: 'int', min: 5, max: 1440 },
  'order.departure_grace_minutes':       { type: 'int', min: 0, max: 240 },
  'order.departure_cancel_minutes':      { type: 'int', min: 1, max: 240 },
  'geofence.radius_meters':             { type: 'int', min: 10, max: 10000 },
  'geofence.min_gps_accuracy_meters':   { type: 'int', min: 5, max: 10000 },
  'evidence.before.min_count':          { type: 'int', min: 0, max: 10 },
  'evidence.after.min_count':           { type: 'int', min: 0, max: 10 },
  'parts.receipt_required_from_vnd':    { type: 'int', min: 0, max: 100000000 },
  'parts.markup_flag_pct':              { type: 'int', min: 0, max: 1000 },
  'parts.warranty_ops_fee_bps':         { type: 'int', min: 0, max: 500 },
  'parts.reference_ratio_flag':         { type: 'int', min: 1, max: 100 },
  'parts.customer_paid_mismatch_pct':   { type: 'int', min: 0, max: 1000 },
  'evidence.max_file_mb':               { type: 'int', min: 1, max: EVIDENCE_HARD_MAX_MB },
  'strike.window.days':                 { type: 'int', min: 1, max: 365 },
  'strike.customer.threshold':          { type: 'int', min: 1, max: 20 },
  'strike.technician.threshold':        { type: 'int', min: 1, max: 20 },
  'customer.suspension.hours':          { type: 'int', min: 1, max: 8760 },
  'technician.suspension.hours':        { type: 'int', min: 1, max: 8760 },
  'cancel.grace_minutes_after_accept':  { type: 'int', min: 0, max: 120 },
  // compensation.arrival.amount is STALE — v1.4 removed monetary-arrival compensation.
  // Key is preserved because code may still reference it; value corrected to 0.
  'compensation.arrival.amount':        { type: 'bigint', min: 0, max: 0 },
  'commission.base':                    { type: 'enum', enumValues: ['LABOR'] },
  'commission.rate_bps':                { type: 'int', min: 0, max: 5000 },
  'additional_cost.approval_ttl_minutes': { type: 'int', min: 5, max: 1440 },
  'warranty.default_days':              { type: 'int', min: 0, max: 3650 },
  'warranty.max_days':                  { type: 'int', min: 0, max: 3650 },
  'ai.provider':                        { type: 'enum', enumValues: ['stub', 'gemini', 'openai', 'fixhome'] },
  'ai.timeout_ms':                      { type: 'int', min: AI_TIMEOUT_MIN_MS, max: AI_TIMEOUT_MAX_MS },
  'ai.rate_limit_per_user_per_hour':    { type: 'int', min: AI_HOURLY_MIN, max: AI_HOURLY_MAX },
  'payment.mode':                       { type: 'enum', enumValues: ['DEMO', 'LIVE'] },
  'wallet.minimum_balance':             { type: 'bigint', min: 0, max: 100000000 },
  'warranty.tech_remind_hours':         { type: 'int', min: 1, max: 720 },
  'warranty.tech_response_hours':       { type: 'int', min: 1, max: 720 },
  'warranty.unavailable_review_hours':  { type: 'int', min: 1, max: 720 },
  'warranty.replacement_labor_cap':     { type: 'bigint', min: 0, max: 100000000 },
  'warranty.replacement_visit_fee':     { type: 'bigint', min: 0, max: 100000000 },
  'warranty.inspection_hours':          { type: 'int', min: 1, max: 720 },
  'warranty.customer_response_hours':   { type: 'int', min: 1, max: 720 },
  'warranty.customer_slot_expire_days': { type: 'int', min: 1, max: 60 },
  'warranty.decline_ban_days':          { type: 'int', min: 0, max: 90 },
  'reputation.warranty_violation_points': { type: 'int', min: 1, max: 100 },
  // Reputation points (PO 08/10/2026): the discipline rule in force, read by ReputationService.
  'reputation.violation_points':        { type: 'int', min: 1, max: 100 },
  'reputation.reset_months':            { type: 'int', min: 1, max: 24 },
  // Penalty steps (PO 23/12/2026); the order between them is checked by validateReputationSteps.
  'reputation.penalty_1_below_points':  { type: 'int', min: 3, max: 100 },
  'reputation.penalty_1_hours':         { type: 'int', min: 1, max: PENALTY_HOURS_MAX },
  'reputation.penalty_2_below_points':  { type: 'int', min: 2, max: 99 },
  'reputation.penalty_2_hours':         { type: 'int', min: 1, max: PENALTY_HOURS_MAX },
  'reputation.penalty_3_at_most_points': { type: 'int', min: 1, max: 98 },
  'reputation.penalty_3_hours':         { type: 'int', min: 1, max: PENALTY_HOURS_MAX },
  'office.support_phone':               { type: 'phone' },
  'support.hotline':                    { type: 'phone' },
  'office.max_missed_visits':           { type: 'int', min: 1, max: 5 },
  'office.visit_days_ahead':            { type: 'int', min: 1, max: 30 },
  'office.min_notice_hours':            { type: 'int', min: 0, max: 72 },
  'auth.require_phone_verified':        { type: 'int', min: 0, max: 1 },
  // V3 C (decisions 21/12/2026): exit can be switched on; the reserve is display only. Real money stays off until
  // D01–D03 are settled, so the live flag accepts only 'off' for now.
  'technician.cooperation_exit_enabled': { type: 'enum', enumValues: ['off', 'on'] },
  'wallet.technician_cooperation_security_reserve_vnd': { type: 'bigint', min: 0, max: 100000000 },
  'technician.cooperation_reserve_live': { type: 'enum', enumValues: ['off'] },
  // FINAL F11: fake-money ledger for UAT; has no effect unless the server also sets COOPERATION_RESERVE_SANDBOX=1.
  'technician.cooperation_reserve_sandbox': { type: 'enum', enumValues: ['off', 'on'] },
  // Inspection fee (proposal bản 5): seeded OFF; bounds match INSPECTION_FEE_MIN_VND/MAX_VND.
  'inspection_fee.enabled':             { type: 'boolean' },
  'inspection_fee.amount_vnd':          { type: 'int', min: 5000, max: 1000000 },
  // Optional booking guarantee (PO 24/12/2026): seeded OFF; the amount and share are frozen on each guarantee.
  'booking_guarantee.enabled':          { type: 'boolean' },
  'booking_guarantee.amount_vnd':       { type: 'int', min: 10000, max: 1000000 },
  'booking_guarantee.cohort':           { type: 'enum', enumValues: ['high_risk', 'all'] },
  'booking_guarantee.technician_share_bps': { type: 'int', min: 0, max: 10000 },
  'invitation_contact.enabled':         { type: 'boolean' },
};

/**
 * Effect-status classification for each key.
 *
 * ACTIVE:          value is consumed at runtime from DB.
 * TO_WIRE:         at least one consumer still uses a hard-coded fallback;
 *                  consumerEvidence lists file:function.
 * NOT_IMPLEMENTED: feature code not yet present; value has no runtime effect.
 * STALE_REVIEW:    old semantics corrected in this pass.
 *
 * Dev1-owned flows (Booking/Matching/ServiceOrder) are marked TO_WIRE rather
 * than rewriting their logic in this branch.
 */
const KEY_EFFECT: Record<
  string,
  { status: ConfigEffectStatus; evidence: string | null }
> = {
  'office.support_phone': { status: 'ACTIVE', evidence: null },
  'office.max_missed_visits': { status: 'ACTIVE', evidence: null },
  'office.visit_days_ahead': { status: 'ACTIVE', evidence: null },
  'office.min_notice_hours': { status: 'ACTIVE', evidence: null },
  'auth.require_phone_verified': { status: 'ACTIVE', evidence: null },
  'technician.cooperation_exit_enabled': { status: 'ACTIVE', evidence: null },
  'wallet.technician_cooperation_security_reserve_vnd': { status: 'ACTIVE', evidence: null },
  'technician.cooperation_reserve_live': {
    status: 'NOT_IMPLEMENTED',
    evidence: 'Real holding is coded behind this flag but locked to off until D01–D03 are settled; the reserve is display only.',
  },
  'technician.cooperation_reserve_sandbox': {
    status: 'ACTIVE',
    evidence: 'Sandbox ledger only (fake money, no wallet row); ignored unless the server env sets COOPERATION_RESERVE_SANDBOX=1.',
  },
  // Read for new bookings only; each booking keeps the terms it agreed to.
  'inspection_fee.enabled': { status: 'ACTIVE', evidence: null },
  'inspection_fee.amount_vnd': { status: 'ACTIVE', evidence: null },
  // Read for new bookings only; each guarantee keeps the terms it was held with.
  'booking_guarantee.enabled': { status: 'ACTIVE', evidence: null },
  'booking_guarantee.amount_vnd': { status: 'ACTIVE', evidence: null },
  'booking_guarantee.cohort': { status: 'ACTIVE', evidence: null },
  'booking_guarantee.technician_share_bps': { status: 'ACTIVE', evidence: null },
  'invitation_contact.enabled': { status: 'ACTIVE', evidence: null },
  'wallet.minimum_balance': {
    status: 'ACTIVE',
    evidence: null,
  },
  // Product decision (PO 07/10/2026): a customer shortlists one or two
  // technicians; the shortlist API enforces it, so this value only documents it.
  'matching.max_shortlist': {
    status: 'NOT_IMPLEMENTED',
    evidence:
      'Shortlist size is fixed at 1 or 2 by product decision (PO 07/10/2026) and enforced by the shortlist DTO and invitations.service.ts; this value is informational.',
  },
  // ACTIVE: service-orders.service.ts sweepDepartures (BRX-063)
  'order.departure_grace_minutes': {
    status: 'ACTIVE',
    evidence: null,
  },
  'order.departure_cancel_minutes': {
    status: 'ACTIVE',
    evidence: null,
  },
  // STALE_REVIEW: seed corrected SIMULTANEOUS→SEQUENTIAL per v1.4 §10.
  // No runtime consumer reads this key; sequential logic is hard-coded in Dev1 flow.
  'matching.mode': {
    status: 'STALE_REVIEW',
    evidence:
      'Seed corrected SIMULTANEOUS→SEQUENTIAL per v1.4 §10. No runtime consumer reads this key from DB; Dev1 sequential invitation logic is hard-coded independently. Reclassify to ACTIVE once invitations.service.ts reads it.',
  },
  // ACTIVE: src/modules/bookings/invitations.service.ts reads this key in multiple places
  'matching.invitation_ttl_minutes': {
    status: 'ACTIVE',
    evidence: null,
  },
  // ACTIVE: checkIn() compares the distance to the booking with this radius.
  'geofence.radius_meters': {
    status: 'ACTIVE',
    evidence: null,
  },
  // ACTIVE: read and applied in check-in result determination
  'geofence.min_gps_accuracy_meters': {
    status: 'ACTIVE',
    evidence: null,
  },
  // ACTIVE: read by ReputationService on every violation and on the periodic reset.
  'reputation.violation_points': { status: 'ACTIVE', evidence: null },
  'reputation.reset_months': { status: 'ACTIVE', evidence: null },
  'reputation.penalty_1_below_points': { status: 'ACTIVE', evidence: null },
  'reputation.penalty_1_hours': { status: 'ACTIVE', evidence: null },
  'reputation.penalty_2_below_points': { status: 'ACTIVE', evidence: null },
  'reputation.penalty_2_hours': { status: 'ACTIVE', evidence: null },
  'reputation.penalty_3_at_most_points': { status: 'ACTIVE', evidence: null },
  'reputation.penalty_3_hours': { status: 'ACTIVE', evidence: null },
  // ACTIVE: read and enforced via BusinessConfigService
  'evidence.before.min_count': {
    status: 'ACTIVE',
    evidence: null,
  },
  // ACTIVE: read and enforced via BusinessConfigService
  'evidence.after.min_count': {
    status: 'ACTIVE',
    evidence: null,
  },
  // ACTIVE: part records (part-records.ts)
  'parts.receipt_required_from_vnd': { status: 'ACTIVE', evidence: null },
  'parts.markup_flag_pct': { status: 'ACTIVE', evidence: null },
  'parts.warranty_ops_fee_bps': { status: 'ACTIVE', evidence: null },
  'parts.reference_ratio_flag': { status: 'ACTIVE', evidence: null },
  'parts.customer_paid_mismatch_pct': { status: 'ACTIVE', evidence: null },
  // ACTIVE (PO 23/12/2026): OrderEvidenceStorage.validate reads it for every order, part and
  // warranty photo; the 10 MB multer limit of each route stays the ceiling.
  'evidence.max_file_mb': {
    status: 'ACTIVE',
    evidence: null,
  },
  // STALE_REVIEW: no reader since reputation points replaced strike counting (PO 08/10/2026).
  'strike.window.days': {
    status: 'STALE_REVIEW',
    evidence: 'Replaced by reputation points: see reputation.violation_points and reputation.reset_months.',
  },
  // STALE_REVIEW: no reader since reputation points replaced strike counting (PO 08/10/2026).
  'strike.customer.threshold': {
    status: 'STALE_REVIEW',
    evidence: 'Replaced by reputation points: see reputation.violation_points and reputation.reset_months.',
  },
  // STALE_REVIEW: no reader since reputation points replaced strike counting (PO 08/10/2026).
  'strike.technician.threshold': {
    status: 'STALE_REVIEW',
    evidence: 'Replaced by reputation points: see reputation.violation_points and reputation.reset_months.',
  },
  // STALE_REVIEW: no reader since reputation points replaced strike counting (PO 08/10/2026).
  'customer.suspension.hours': {
    status: 'STALE_REVIEW',
    evidence: 'Replaced by reputation points: see reputation.violation_points and reputation.reset_months.',
  },
  // STALE_REVIEW: no reader since reputation points replaced strike counting (PO 08/10/2026).
  'technician.suspension.hours': {
    status: 'STALE_REVIEW',
    evidence: 'Replaced by reputation points: see reputation.violation_points and reputation.reset_months.',
  },
  // STALE_REVIEW: no reader since reputation points replaced strike counting (PO 08/10/2026).
  'cancel.grace_minutes_after_accept': {
    status: 'STALE_REVIEW',
    evidence: 'Replaced by reputation points: see reputation.violation_points and reputation.reset_months.',
  },
  // STALE_REVIEW: v1.4 §4 removed monetary Customer-arrival-cancellation compensation.
  // Value corrected to 0; key preserved for any reader.
  'compensation.arrival.amount': {
    status: 'STALE_REVIEW',
    evidence:
      'v1.4 §4 removed monetary Customer arrival-cancellation compensation. Value corrected to 0. Key preserved to avoid breaking any reader. Do not build new compensation logic against this value.',
  },
  // Not admin-settable: commission is on labour only by business rule (v1.4); the platform's cut on
  // parts is parts.warranty_ops_fee_bps. LABOR is the only allowed value, so the page hides it.
  'commission.base': {
    status: 'STALE_REVIEW',
    evidence: 'Commission is on labour only (v1.4); the cut on parts is parts.warranty_ops_fee_bps. LABOR is the only value, so there is nothing to set.',
  },
  // ACTIVE: generateInvoice reads it and snapshots it on the invoice; dues and
  // settlement use that snapshot (backend #71).
  'commission.rate_bps': {
    status: 'ACTIVE',
    evidence: null,
  },
  // STALE_REVIEW (key mismatch): seed uses key \'additional_cost.approval_ttl_minutes\'
  // but quotations.service.ts reads \'additional_cost.ttl_minutes\' (different key) with fallback 120.
  // The seed key is never consumed; the code key is not seeded. Both must be unified.
  'additional_cost.approval_ttl_minutes': {
    status: 'STALE_REVIEW',
    evidence:
      'KEY MISMATCH: seed registers key \'additional_cost.approval_ttl_minutes\' but src/modules/quotations/quotations.service.ts reads \'additional_cost.ttl_minutes\' (with fallback 120). The seeded key is never consumed by any code path. To fix: rename seed key to \'additional_cost.ttl_minutes\' OR update quotations.service.ts to read the seeded key; coordinate with Dev1 before changing.',
  },
  'warranty.default_days': {
    status: 'ACTIVE',
    evidence:
      'src/modules/service-orders/labor-warranty.ts — laborWarrantyDefault() falls back to this when the technician set no labor warranty for the service nor a default; snapshotted onto service_orders.labor_warranty_days at assignment.',
  },
  'warranty.tech_remind_hours': {
    status: 'ACTIVE',
    evidence: 'src/modules/service-orders/warranty-sweep.service.ts: sweepRemind.',
  },
  'warranty.tech_response_hours': {
    status: 'ACTIVE',
    evidence: 'src/modules/service-orders/warranty-sweep.service.ts: sweepUnresponded and sweepUnassigned.',
  },
  'warranty.replacement_labor_cap': {
    status: 'ACTIVE',
    evidence: 'src/modules/service-orders/warranty-cost.service.ts: handoverAdvance and payReplacement.',
  },
  'warranty.replacement_visit_fee': {
    status: 'ACTIVE',
    evidence: 'src/modules/service-orders/warranty-cost.service.ts: payReplacement.',
  },
  'warranty.unavailable_review_hours': {
    status: 'ACTIVE',
    evidence: 'src/modules/service-orders/warranty-sweep.service.ts: sweepReviewOverdue.',
  },
  'warranty.inspection_hours': {
    status: 'ACTIVE',
    evidence: 'src/modules/service-orders/warranty-sweep.service.ts: sweepNoShow.',
  },
  'warranty.customer_response_hours': {
    status: 'ACTIVE',
    evidence: 'src/modules/service-orders/warranty-sweep.service.ts: sweepCustomerSilent.',
  },
  'warranty.customer_slot_expire_days': {
    status: 'ACTIVE',
    evidence: 'src/modules/service-orders/warranty-sweep.service.ts: sweepCustomerSlot.',
  },
  'warranty.decline_ban_days': {
    status: 'ACTIVE',
    evidence: 'src/modules/reputation/reputation.service.ts: penalizeWarranty.',
  },
  'reputation.warranty_violation_points': {
    status: 'ACTIVE',
    evidence: 'src/modules/reputation/reputation.service.ts: penalizeWarranty.',
  },
  'warranty.max_days': {
    status: 'ACTIVE',
    evidence:
      'src/modules/service-orders/labor-warranty.ts — maxLaborWarrantyDays() caps the technician default, per-service warranty and quotation/additional-cost labor warrantyDays.',
  },
  // The AI engine is chosen by the server (AI_ENGINE and the AI Service address in .env); the
  // providers this key lists are not how FixHome calls AI, so the page hides it (PO 23/12/2026).
  'ai.provider': {
    status: 'STALE_REVIEW',
    evidence: 'The AI engine is set by the server environment (AI_ENGINE, AI_SERVICE_URL); stub/gemini/openai are not used. Not admin-settable.',
  },
  // ACTIVE (PO 23/12/2026): AiDiagnosisService.requestTimeoutMs, 5 to 60 s.
  'ai.timeout_ms': {
    status: 'ACTIVE',
    evidence: null,
  },
  // ACTIVE (PO 23/12/2026): AiThrottlerGuard counts every AI call per person per hour, 10 to 1000.
  'ai.rate_limit_per_user_per_hour': {
    status: 'ACTIVE',
    evidence: null,
  },
  // ACTIVE: src/modules/finance/finance.service.ts getPaymentMode() gates both
  // initiateInvoicePayment (legacy sync verify) and createVnpayPaymentUrl (VNPay redirect).
  // Must be 'LIVE' — with VNPAY_* env vars set — before VNPay URLs are issued.
  'payment.mode': {
    status: 'ACTIVE',
    evidence: null,
  },
};

@Injectable()
export class AdminConfigService {
  constructor(
    private readonly configService: BusinessConfigService,
    private readonly auditLogService: AuditLogService,
    private readonly source: DataSource,
  ) {}

  /** Return all config keys with effect metadata. */
  async findAll(search?: string): Promise<ConfigKeyMeta[]> {
    const configs = await this.configService.getAll();
    const filtered = search
      ? configs.filter((c) =>
          c.key.toLowerCase().includes(search.toLowerCase()),
        )
      : configs;

    return filtered.map((c) => this.toMeta(c));
  }

  /** Return a single config key with effect metadata. */
  async findOne(key: string): Promise<ConfigKeyMeta> {
    const all = await this.configService.getAll();
    const config = all.find((c) => c.key === key);
    if (!config) {
      throw new NotFoundException(`Config key "${key}" not found`);
    }
    return this.toMeta(config);
  }

  /**
   * Update a config key after typed/per-key validation.
   * Writes audit before/after.
   */
  async update(
    key: string,
    value: string,
    actorUserId: string,
    actorRole: string,
  ): Promise<ConfigKeyMeta> {
    // Ensure key exists
    const all = await this.configService.getAll();
    const current = all.find((c) => c.key === key);
    if (!current) {
      throw new NotFoundException(`Config key "${key}" not found`);
    }

    // Per-key typed validation
    this.validateValue(key, value, current.valueType);
    this.validateWarrantyPair(key, value, all);
    this.validateReputationSteps(key, value, all);

    const before = { key, value: current.value };

    const saved = await this.configService.set(key, value, actorUserId);

    await this.auditLogService.log({
      actorUserId,
      actorRole,
      action: 'CONFIG_UPDATE',
      resourceType: 'system_config',
      resourceId: key,
      before,
      after: { key, value },
    });

    return this.toMeta(saved);
  }

  private toMeta(config: SystemConfig): ConfigKeyMeta {
    const effectInfo = KEY_EFFECT[config.key] ?? {
      status: 'NOT_IMPLEMENTED' as ConfigEffectStatus,
      evidence: 'Key not registered in effect registry.',
    };
    return {
      key: config.key,
      value: config.value,
      valueType: config.valueType,
      description: config.description,
      updatedByUserId: config.updatedByUserId,
      updatedAt: config.updatedAt,
      effectStatus: effectInfo.status,
      consumerEvidence: effectInfo.evidence,
    };
  }

  /**
   * Per-key typed validation.
   * Rejects values that violate the key's declared type/range.
   */
  private validateValue(
    key: string,
    value: string,
    declaredType: SystemConfig['valueType'],
  ): void {
    const rule = KEY_VALIDATION[key];

    if (!rule) {
      // Unknown key: validate only against declared type
      this.validateByType(key, value, declaredType, undefined);
      return;
    }

    this.validateByType(key, value, rule.type, rule);
  }

  /** The three penalty steps stay in order with the new value in place (PO 23/12/2026). */
  private validateReputationSteps(key: string, value: string, all: Array<{ key: string; value: string }>): void {
    const fields = Object.keys(PENALTY_RULE_KEYS) as Array<keyof PenaltyRules>;
    if (!fields.some((f) => PENALTY_RULE_KEYS[f] === key)) return;
    const read = (f: keyof PenaltyRules) => {
      const raw = PENALTY_RULE_KEYS[f] === key ? value : all.find((c) => c.key === PENALTY_RULE_KEYS[f])?.value;
      const n = Number(raw);
      return raw === undefined || raw === null || !Number.isFinite(n) ? DEFAULT_PENALTY_RULES[f] : n;
    };
    const problem = penaltyRulesProblem(Object.fromEntries(fields.map((f) => [f, read(f)])) as unknown as PenaltyRules);
    if (problem) throw new BadRequestException(problem);
  }

  /** Bảo hành mặc định không được vượt bảo hành tối đa (và ngược lại). */
  private validateWarrantyPair(key: string, value: string, all: Array<{ key: string; value: string }>): void {
    if (key !== 'warranty.default_days' && key !== 'warranty.max_days') return;
    const other = (k: string) => Number(all.find((c) => c.key === k)?.value);
    const defaultDays = key === 'warranty.default_days' ? Number(value) : other('warranty.default_days');
    const maxDays = key === 'warranty.max_days' ? Number(value) : other('warranty.max_days');
    if (Number.isFinite(defaultDays) && Number.isFinite(maxDays) && defaultDays > maxDays) {
      throw new BadRequestException(
        key === 'warranty.default_days'
          ? `Thời hạn bảo hành mặc định không được vượt thời hạn tối đa (${maxDays} ngày).`
          : `Thời hạn bảo hành tối đa không được nhỏ hơn thời hạn mặc định (${defaultDays} ngày).`,
      );
    }
  }

  private validateByType(
    key: string,
    value: string,
    type: string,
    rule: KeyValidationRule | undefined,
  ): void {
    switch (type) {
      case 'int': {
        const n = parseInt(value, 10);
        if (!Number.isInteger(n) || String(n) !== value.trim()) {
          throw new BadRequestException(
            `Config "${key}": value must be an integer, got "${value}"`,
          );
        }
        if (rule?.min !== undefined && n < rule.min) {
          throw new BadRequestException(
            `Config "${key}": value ${n} is below minimum ${rule.min}`,
          );
        }
        if (rule?.max !== undefined && n > rule.max) {
          throw new BadRequestException(
            `Config "${key}": value ${n} exceeds maximum ${rule.max}`,
          );
        }
        break;
      }
      case 'bigint': {
        try {
          const bn = BigInt(value);
          if (rule?.min !== undefined && bn < BigInt(rule.min)) {
            throw new BadRequestException(
              `Config "${key}": value ${bn} is below minimum ${rule.min}`,
            );
          }
          if (rule?.max !== undefined && bn > BigInt(rule.max)) {
            throw new BadRequestException(
              `Config "${key}": value ${bn} exceeds maximum ${rule.max}`,
            );
          }
        } catch {
          throw new BadRequestException(
            `Config "${key}": value must be a valid integer (bigint), got "${value}"`,
          );
        }
        break;
      }
      case 'boolean': {
        if (value !== 'true' && value !== 'false') {
          throw new BadRequestException(
            `Config "${key}": value must be "true" or "false", got "${value}"`,
          );
        }
        break;
      }
      case 'enum': {
        if (!rule?.enumValues?.includes(value)) {
          throw new BadRequestException(
            `Config "${key}": value must be one of [${rule?.enumValues?.join(', ') ?? ''}], got "${value}"`,
          );
        }
        break;
      }
      case 'phone': {
        // Để trống = không hiện số; có giá trị thì phải là số điện thoại hoặc tổng đài (VD 0901234567, +84901234567, 19001234).
        const compact = value.trim().replace(/[\s.]/g, '');
        if (compact !== '' && !/^(\+84|0)\d{9,10}$|^1[89]00\d{4,6}$/.test(compact)) {
          throw new BadRequestException('Số điện thoại không hợp lệ. Ví dụ: 0901234567, +84901234567 hoặc 19001234.');
        }
        break;
      }
      case 'string': {
        const maxLen = rule?.maxLength ?? 512;
        if (value.length > maxLen) {
          throw new BadRequestException(
            `Config "${key}": value exceeds max length ${maxLen}`,
          );
        }
        break;
      }
      default:
        // Unknown type — allow (don't silently break unknown keys)
        break;
    }
  }
}
