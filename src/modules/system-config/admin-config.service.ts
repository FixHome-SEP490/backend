// src/modules/system-config/admin-config.service.ts
import {
  BadRequestException,
  ForbiddenException,
  HttpException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { DataSource } from 'typeorm';
import { User } from '../users/entities/user.entity';
import { AccountStatus, Role } from '../../shared/enums';
import { parseW3ShippingCap, W3_SHIPPING_CAP_KEY, W3_SHIPPING_CAP_MAX } from './w3-shipping-safety-cap';
import { BusinessConfigService } from './business-config.service';
import { AuditLogService } from '../audit-log/audit-log.service';
import { SystemConfig } from './entities/system-config.entity';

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
  [W3_SHIPPING_CAP_KEY]: { type: 'int', min: 0, max: W3_SHIPPING_CAP_MAX },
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
  'evidence.max_file_mb':               { type: 'int', min: 1, max: 50 },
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
  'ai.timeout_ms':                      { type: 'int', min: 1000, max: 60000 },
  'ai.rate_limit_per_user_per_hour':    { type: 'int', min: 1, max: 1000 },
  'payment.mode':                       { type: 'enum', enumValues: ['DEMO', 'LIVE'] },
  'wallet.minimum_balance':             { type: 'bigint', min: 0, max: 100000000 },
  'warranty.tech_response_hours':       { type: 'int', min: 1, max: 720 },
  'warranty.inspection_hours':          { type: 'int', min: 1, max: 720 },
  'warranty.customer_response_hours':   { type: 'int', min: 1, max: 720 },
  'warranty.faulty_return_days':        { type: 'int', min: 1, max: 60 },
  'warranty.faulty_return_reminder_hours': { type: 'int', min: 1, max: 240 },
  'reputation.warranty_violation_points': { type: 'int', min: 1, max: 100 },
  'part_return.deadline_hours':         { type: 'int', min: 1, max: 720 },
  'part_return.reminder_hours':         { type: 'int', min: 1, max: 168 },
  'office.support_phone':               { type: 'phone' },
  'support.hotline':                    { type: 'phone' },
  'office.max_missed_visits':           { type: 'int', min: 1, max: 5 },
  'office.visit_days_ahead':            { type: 'int', min: 1, max: 30 },
  'office.min_notice_hours':            { type: 'int', min: 0, max: 72 },
  'auth.require_phone_verified':        { type: 'int', min: 0, max: 1 },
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
  [W3_SHIPPING_CAP_KEY]: { status: 'ACTIVE', evidence: null },
  'office.support_phone': { status: 'ACTIVE', evidence: null },
  'office.max_missed_visits': { status: 'ACTIVE', evidence: null },
  'office.visit_days_ahead': { status: 'ACTIVE', evidence: null },
  'office.min_notice_hours': { status: 'ACTIVE', evidence: null },
  'auth.require_phone_verified': { status: 'ACTIVE', evidence: null },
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
  // TO_WIRE: KYC DTO still hard-codes 10 MB limit; no BusinessConfigService read found
  'evidence.max_file_mb': {
    status: 'TO_WIRE',
    evidence:
      'src/modules/technician-verifications/ DTO (and likely media upload DTOs) hard-code a 10 MB size limit rather than reading this key from BusinessConfigService. Wire into file-validation middleware/DTO to make ACTIVE.',
  },
  // ACTIVE: read and enforced via BusinessConfigService
  'strike.window.days': {
    status: 'ACTIVE',
    evidence: null,
  },
  // ACTIVE: read and enforced via BusinessConfigService
  'strike.customer.threshold': {
    status: 'ACTIVE',
    evidence: null,
  },
  // ACTIVE: read and enforced via BusinessConfigService
  'strike.technician.threshold': {
    status: 'ACTIVE',
    evidence: null,
  },
  // ACTIVE: read and enforced via BusinessConfigService
  'customer.suspension.hours': {
    status: 'ACTIVE',
    evidence: null,
  },
  // ACTIVE: read and enforced via BusinessConfigService
  'technician.suspension.hours': {
    status: 'ACTIVE',
    evidence: null,
  },
  // ACTIVE: read and enforced via BusinessConfigService
  'cancel.grace_minutes_after_accept': {
    status: 'ACTIVE',
    evidence: null,
  },
  // STALE_REVIEW: v1.4 §4 removed monetary Customer-arrival-cancellation compensation.
  // Value corrected to 0; key preserved for any reader.
  'compensation.arrival.amount': {
    status: 'STALE_REVIEW',
    evidence:
      'v1.4 §4 removed monetary Customer arrival-cancellation compensation. Value corrected to 0. Key preserved to avoid breaking any reader. Do not build new compensation logic against this value.',
  },
  // TO_WIRE: service-orders.service.ts hard-codes `const commissionBase = \'LABOR\'`
  // rather than reading from BusinessConfigService.
  'commission.base': {
    status: 'TO_WIRE',
    evidence:
      'src/modules/service-orders/service-orders.service.ts — commission base is hard-coded as \'LABOR\' (const commissionBase = \'LABOR\'); this key is NOT consumed from the DB. Wire BusinessConfigService.getString(\'commission.base\', \'LABOR\') to make ACTIVE.',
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
  'warranty.tech_response_hours': {
    status: 'ACTIVE',
    evidence: 'src/modules/service-orders/warranty-sweep.service.ts: sweepUnresponded and sweepUnassigned.',
  },
  'warranty.faulty_return_days': {
    status: 'ACTIVE',
    evidence: 'src/modules/service-orders/warranty-cost.service.ts: startReturnClock; warranty-sweep.service.ts: sweepFaultyReturn.',
  },
  'warranty.faulty_return_reminder_hours': {
    status: 'ACTIVE',
    evidence: 'src/modules/service-orders/warranty-sweep.service.ts: sweepFaultyReturn.',
  },
  'warranty.inspection_hours': {
    status: 'ACTIVE',
    evidence: 'src/modules/service-orders/warranty-sweep.service.ts: sweepNoShow.',
  },
  'warranty.customer_response_hours': {
    status: 'ACTIVE',
    evidence: 'src/modules/service-orders/warranty-sweep.service.ts: sweepCustomerSilent.',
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
  // TO_WIRE: ai-diagnosis module exists but reads provider/timeout from .env/ConfigService,
  // not from BusinessConfigService. These DB config values have no runtime consumer yet.
  'ai.provider': {
    status: 'TO_WIRE',
    evidence:
      'src/modules/ai-diagnosis/ — AI provider is configured via environment variable (AI_PROVIDER or similar), not read from BusinessConfigService. Wire BusinessConfigService.getString(\'ai.provider\', \'stub\') to make ACTIVE.',
  },
  'ai.timeout_ms': {
    status: 'TO_WIRE',
    evidence:
      'src/modules/ai-diagnosis/ — AI timeout is configured via environment/static constant, not read from BusinessConfigService. Wire BusinessConfigService.getInt(\'ai.timeout_ms\', 15000) to make ACTIVE.',
  },
  'ai.rate_limit_per_user_per_hour': {
    status: 'TO_WIRE',
    evidence:
      'src/modules/ai-diagnosis/ — AI rate limit is not read from BusinessConfigService; no rate-limiting consumer found in current source. Wire into AI diagnosis rate-limiting logic to make ACTIVE.',
  },
  // ACTIVE: src/modules/finance/finance.service.ts getPaymentMode() gates both
  // initiateInvoicePayment (legacy sync verify) and createVnpayPaymentUrl (VNPay redirect).
  // Must be 'LIVE' — with VNPAY_* env vars set — before VNPay URLs are issued.
  'payment.mode': {
    status: 'ACTIVE',
    evidence: null,
  },
  'part_return.deadline_hours': {
    status: 'ACTIVE',
    evidence: 'src/modules/part-requests/part-return-violations.service.ts: deadlines and overdue violation sweep.',
  },
  'part_return.reminder_hours': {
    status: 'ACTIVE',
    evidence: 'src/modules/part-requests/part-return-violations.service.ts: pre-deadline technician reminder sweep.',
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
    if (key === W3_SHIPPING_CAP_KEY) return this.updateShippingCap(value, actorUserId, actorRole);
    // Ensure key exists
    const all = await this.configService.getAll();
    const current = all.find((c) => c.key === key);
    if (!current) {
      throw new NotFoundException(`Config key "${key}" not found`);
    }

    // Per-key typed validation
    this.validateValue(key, value, current.valueType);
    this.validateWarrantyPair(key, value, all);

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

  /** W3 safety control: fresh authorization, locked before-value and strict atomic audit.
   * Last serialized Admin write wins; each receipt records its actual predecessor. */
  private async updateShippingCap(value: string, actorUserId: string, actorRole: string): Promise<ConfigKeyMeta> {
    if (actorRole !== Role.ADMIN) throw new ForbiddenException();
    if (parseW3ShippingCap(value, 'int') === null)
      throw new BadRequestException('Giới hạn phí giao phải là số nguyên từ 0 đến 100.000.000 ₫.');
    try {
      const saved = await this.source.transaction('READ COMMITTED', async (manager) => {
        const user = await manager.findOne(User, {
          where: { id: actorUserId },
          lock: { mode: 'pessimistic_read' },
        });
        if (!user || user.role !== Role.ADMIN || !user.isActive || user.status !== AccountStatus.ACTIVE)
          throw new ForbiddenException();
        const grants = await manager.query(`SELECT rp.role_id, rp.permission_id FROM role_permissions rp
          INNER JOIN roles r ON r.id=rp.role_id INNER JOIN permissions p ON p.id=rp.permission_id
          WHERE r.code=$1 AND p.code=$2 FOR SHARE OF rp,r,p`, [Role.ADMIN, 'config:update']);
        if (grants.length !== 1) throw new ForbiddenException();
        const current = await manager.findOne(SystemConfig, {
          where: { key: W3_SHIPPING_CAP_KEY }, lock: { mode: 'pessimistic_write' },
        });
        if (!current) throw new NotFoundException('Chưa có cấu hình giới hạn phí giao.');
        const before = { key: current.key, value: current.value };
        current.value = value;
        current.valueType = 'int';
        current.updatedByUserId = actorUserId;
        const result = await manager.save(SystemConfig, current);
        await this.auditLogService.logWithManagerStrict(manager, {
          actorUserId, actorRole, action: 'CONFIG_UPDATE', resourceType: 'system_config',
          resourceId: current.key, before, after: { key: current.key, value },
        });
        return result;
      });
      this.configService.invalidateCache();
      return this.toMeta(saved);
    } catch (error) {
      if (error instanceof HttpException) throw error;
      throw new ServiceUnavailableException('Chưa thể lưu giới hạn phí giao. Vui lòng thử lại.');
    }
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
