// src/modules/system-config/admin-config.service.spec.ts
import 'reflect-metadata';
import { describe, expect, it, beforeEach, vi } from 'vitest';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { guaranteeOffered, readGuaranteePolicy } from '../booking-guarantee/guarantee-policy';
import { invitationContactEnabled } from '../bookings/invitation-contact.service';
import { AdminConfigService } from './admin-config.service';
import { SystemConfig } from './entities/system-config.entity';

describe('AdminConfigService', () => {
  let adminConfigService: AdminConfigService;
  let mockConfigService: any;
  let mockAuditLogService: any;

  const makeConfig = (key: string, value: string, valueType: SystemConfig['valueType'] = 'int'): SystemConfig =>
    ({
      key,
      value,
      valueType,
      description: `${key} description`,
      updatedByUserId: null,
      updatedAt: new Date(),
    }) as SystemConfig;

  const seedConfigs: SystemConfig[] = [
    makeConfig('w3.shipping.max_new_fee_vnd', '0', 'int'),
    makeConfig('commission.rate_bps', '1000', 'int'),
    makeConfig('matching.mode', 'SEQUENTIAL', 'enum'),
    makeConfig('commission.base', 'LABOR', 'enum'),
    makeConfig('compensation.arrival.amount', '0', 'bigint'),
    makeConfig('ai.provider', 'stub', 'enum'),
    makeConfig('payment.mode', 'DEMO', 'enum'),
    makeConfig('matching.max_shortlist', '5', 'int'),
    makeConfig('matching.invitation_ttl_minutes', '30', 'int'),
    makeConfig('geofence.radius_meters', '300', 'int'),
    makeConfig('warranty.default_days', '30', 'int'),
    makeConfig('warranty.max_days', '365', 'int'),
    makeConfig('office.support_phone', '', 'string'),
    makeConfig('support.hotline', '', 'string'),
    makeConfig('strike.customer.threshold', '2', 'int'),
    makeConfig('cancel.grace_minutes_after_accept', '15', 'int'),
    makeConfig('reputation.violation_points', '10', 'int'),
    makeConfig('reputation.reset_months', '2', 'int'),
    makeConfig('reputation.penalty_1_below_points', '70', 'int'),
    makeConfig('reputation.penalty_1_hours', '72', 'int'),
    makeConfig('reputation.penalty_2_below_points', '40', 'int'),
    makeConfig('reputation.penalty_2_hours', '168', 'int'),
    makeConfig('reputation.penalty_3_at_most_points', '20', 'int'),
    makeConfig('reputation.penalty_3_hours', '720', 'int'),
    makeConfig('inspection_fee.enabled', 'false', 'boolean'),
    makeConfig('technician.cooperation_reserve_live', 'off', 'enum'),
    makeConfig('booking_guarantee.enabled', 'false', 'boolean'),
    makeConfig('booking_guarantee.cohort', 'high_risk', 'enum'),
    makeConfig('booking_guarantee.amount_vnd', '50000', 'int'),
    makeConfig('booking_guarantee.technician_share_bps', '9000', 'int'),
    makeConfig('invitation_contact.enabled', 'false', 'boolean'),
    makeConfig('inspection_fee.amount_vnd', '50000', 'int'),
  ];

  beforeEach(() => {
    mockConfigService = {
      getAll: vi.fn().mockResolvedValue(seedConfigs),
      set: vi.fn().mockImplementation(async (key: string, value: string) => ({
        ...seedConfigs.find((c) => c.key === key),
        value,
      })),
    };

    mockAuditLogService = {
      log: vi.fn().mockResolvedValue(undefined),
    };

    adminConfigService = new AdminConfigService(
      mockConfigService,
      mockAuditLogService,
      {} as any,
    );
  });

  describe('inspection fee keys (feature default OFF)', () => {
    it('both keys are ACTIVE and the seed keeps the switch off', async () => {
      const result = await adminConfigService.findAll();
      const enabled = result.find((r) => r.key === 'inspection_fee.enabled');
      const amount = result.find((r) => r.key === 'inspection_fee.amount_vnd');
      expect(enabled?.effectStatus).toBe('ACTIVE');
      expect(amount?.effectStatus).toBe('ACTIVE');
      expect(enabled?.value).toBe('false');
    });

    it('amount accepts 5000..1000000 only; the switch accepts booleans only', async () => {
      for (const bad of ['4999', '1000001', '0', '-5000', 'abc']) {
        await expect(adminConfigService.update('inspection_fee.amount_vnd', bad, 'user-uuid', 'admin')).rejects.toThrow();
      }
      for (const ok of ['5000', '1000000']) {
        await expect(adminConfigService.update('inspection_fee.amount_vnd', ok, 'user-uuid', 'admin')).resolves.toMatchObject({ value: ok });
      }
      await expect(adminConfigService.update('inspection_fee.enabled', 'yes', 'user-uuid', 'admin')).rejects.toThrow();
      await expect(adminConfigService.update('inspection_fee.enabled', 'true', 'user-uuid', 'admin')).resolves.toMatchObject({ value: 'true' });
    });
  });

  describe('fee keys are stored trimmed (night 27/12)', () => {
    it('stores " 1000 " as "1000" and still refuses decimals, exponents and out-of-range values', async () => {
      await expect(adminConfigService.update('commission.rate_bps', ' 1000 ', 'user-uuid', 'admin')).resolves.toMatchObject({ value: '1000' });
      expect(mockConfigService.set).toHaveBeenLastCalledWith('commission.rate_bps', '1000', 'user-uuid');
      expect(mockAuditLogService.log).toHaveBeenLastCalledWith(expect.objectContaining({ after: { key: 'commission.rate_bps', value: '1000' } }));
      for (const bad of ['10.5', '1e3', '0x10', '5001', '-1', '', ' ']) {
        await expect(adminConfigService.update('commission.rate_bps', bad, 'user-uuid', 'admin')).rejects.toThrow();
      }
    });

    it('keeps a string value exactly as typed', async () => {
      await expect(adminConfigService.update('support.hotline', ' 1900 1234 ', 'user-uuid', 'admin')).resolves.toBeDefined();
      expect(mockConfigService.set).toHaveBeenLastCalledWith('support.hotline', ' 1900 1234 ', 'user-uuid');
    });
  });

  describe('findAll', () => {
    it('returns all config keys with effect metadata', async () => {
      const result = await adminConfigService.findAll();
      expect(result).toHaveLength(seedConfigs.length - 1); // the retired exit reserve switch is left out
      expect(result[0]).toHaveProperty('effectStatus');
      expect(result[0]).toHaveProperty('key');
      expect(result[0]).toHaveProperty('value');
    });

    it('filters by search when provided', async () => {
      const result = await adminConfigService.findAll('commission');
      expect(result.every((r) => r.key.includes('commission'))).toBe(true);
    });

    it('annotates matching.mode as STALE_REVIEW', async () => {
      const result = await adminConfigService.findAll();
      const modeKey = result.find((r) => r.key === 'matching.mode');
      expect(modeKey?.effectStatus).toBe('STALE_REVIEW');
    });

    it('annotates compensation.arrival.amount as STALE_REVIEW', async () => {
      const result = await adminConfigService.findAll();
      const comp = result.find((r) => r.key === 'compensation.arrival.amount');
      expect(comp?.effectStatus).toBe('STALE_REVIEW');
    });

    it('annotates payment.mode as ACTIVE (gates VNPay URL issuance)', async () => {
      const result = await adminConfigService.findAll();
      const pm = result.find((r) => r.key === 'payment.mode');
      expect(pm?.effectStatus).toBe('ACTIVE');
    });

    it('hides commission.base: labour only by business rule, the cut on parts is its own key (PO 23/12/2026)', async () => {
      const result = await adminConfigService.findAll();
      const cb = result.find((r) => r.key === 'commission.base');
      expect(cb?.effectStatus).toBe('STALE_REVIEW');
      expect(cb?.consumerEvidence).toContain('parts.warranty_ops_fee_bps');
    });

    it('annotates matching.max_shortlist as informational: the shortlist is fixed at 1 or 2 (PO 07/10/2026)', async () => {
      const result = await adminConfigService.findAll();
      const k = result.find((r) => r.key === 'matching.max_shortlist');
      expect(k?.effectStatus).toBe('NOT_IMPLEMENTED');
    });

    it('annotates the BRX-063 departure keys as ACTIVE', async () => {
      const result = await adminConfigService.findAll();
      for (const key of ['order.departure_grace_minutes', 'order.departure_cancel_minutes']) {
        const k = result.find((r) => r.key === key);
        if (k) expect(k.effectStatus).toBe('ACTIVE');
      }
    });

    it('marks the old strike keys stale and the reputation keys in force as ACTIVE', async () => {
      const result = await adminConfigService.findAll();
      const status = (key: string) => result.find((r) => r.key === key)?.effectStatus;
      expect(status('strike.customer.threshold')).toBe('STALE_REVIEW');
      expect(status('cancel.grace_minutes_after_accept')).toBe('STALE_REVIEW');
      expect(status('reputation.violation_points')).toBe('ACTIVE');
      expect(status('reputation.reset_months')).toBe('ACTIVE');
    });

    it('annotates matching.invitation_ttl_minutes as ACTIVE', async () => {
      const result = await adminConfigService.findAll();
      const k = result.find((r) => r.key === 'matching.invitation_ttl_minutes');
      expect(k?.effectStatus).toBe('ACTIVE');
    });

    it('annotates geofence.radius_meters as ACTIVE (checkIn compares the distance with it)', async () => {
      const result = await adminConfigService.findAll();
      const k = result.find((r) => r.key === 'geofence.radius_meters');
      expect(k?.effectStatus).toBe('ACTIVE');
    });

    it('hides ai.provider (the server picks the AI engine) and wires the AI wait, the AI hourly limit and the photo size (PO 23/12/2026)', async () => {
      const result = await adminConfigService.findAll();
      const status = (key: string) => result.find((r) => r.key === key)?.effectStatus;
      expect(status('ai.provider')).toBe('STALE_REVIEW');
      for (const key of ['ai.timeout_ms', 'ai.rate_limit_per_user_per_hour', 'evidence.max_file_mb']) {
        if (result.some((r) => r.key === key)) expect(status(key)).toBe('ACTIVE');
      }
    });

    it('keeps the wired AI and photo keys inside what the code can apply', async () => {
      await expect(adminConfigService.update('evidence.max_file_mb', '11', 'user-uuid', 'admin')).rejects.toThrow();
      await expect(adminConfigService.update('ai.timeout_ms', '4000', 'user-uuid', 'admin')).rejects.toThrow();
      await expect(adminConfigService.update('ai.timeout_ms', '61000', 'user-uuid', 'admin')).rejects.toThrow();
      await expect(adminConfigService.update('ai.rate_limit_per_user_per_hour', '5', 'user-uuid', 'admin')).rejects.toThrow();
    });
  });

  describe('findOne', () => {
    it('PO 26/12/2026: the retired exit reserve keys are neither listed, read nor saved', async () => {
      await expect(adminConfigService.update('technician.cooperation_reserve_live', 'off', 'user-uuid', 'admin')).rejects.toThrow('not found');
      await expect(adminConfigService.findOne('technician.cooperation_reserve_live')).rejects.toThrow('not found');
      expect((await adminConfigService.findAll()).map((c) => c.key)).not.toContain('technician.cooperation_reserve_live');
    });

    it('FH-01: what the admin page may save is exactly what the guarantee and invitation contact readers accept', async () => {
      const saved: Record<string, string> = {};
      const save = async (key: string, value: string) => { saved[key] = (await adminConfigService.update(key, value, 'user-uuid', 'admin')).value; };
      const reader = { getString: async (key: string, fallback: string) => saved[key] ?? fallback, getInt: async (key: string, fallback: number) => Number(saved[key] ?? fallback) };
      await save('booking_guarantee.cohort', 'all');
      await save('booking_guarantee.amount_vnd', '50000');
      await save('booking_guarantee.technician_share_bps', '9000');
      // "All customers" alone offers nothing: the switch is a key of its own.
      expect(await readGuaranteePolicy(reader)).toMatchObject({ enabled: false, cohort: 'all' });
      await save('booking_guarantee.enabled', 'true');
      await save('invitation_contact.enabled', 'true');
      const policy = await readGuaranteePolicy(reader);
      expect(policy).toMatchObject({ enabled: true, cohort: 'all', amountVnd: 50000 });
      expect(await guaranteeOffered({ query: vi.fn() } as never, policy, 'any-customer')).toBe(true);
      expect(await invitationContactEnabled(reader as never)).toBe(true);
      for (const key of ['booking_guarantee.enabled', 'invitation_contact.enabled']) {
        await expect(adminConfigService.update(key, 'on', 'user-uuid', 'admin')).rejects.toThrow('"true" or "false"');
      }
    });

    it('returns a single config key', async () => {
      const result = await adminConfigService.findOne('commission.rate_bps');
      expect(result.key).toBe('commission.rate_bps');
      expect(result.value).toBe('1000');
    });

    it('throws NotFoundException for unknown key', async () => {
      await expect(adminConfigService.findOne('nonexistent.key')).rejects.toThrow(
        NotFoundException,
      );
    });
  });

  describe('update', () => {
    it('accepts a phone number or an empty value for the support phones, nothing else', async () => {
      for (const key of ['office.support_phone', 'support.hotline']) {
        for (const ok of ['0901234567', '+84901234567', '1900 1234', '']) {
          expect((await adminConfigService.update(key, ok, 'user-uuid', 'admin')).value).toBe(ok);
        }
        for (const bad of ['abc', '<b>1</b>', '0123', '😀', '19001234567890123456']) {
          await expect(adminConfigService.update(key, bad, 'user-uuid', 'admin')).rejects.toThrow('Số điện thoại không hợp lệ');
        }
      }
    });

    it('keeps the default warranty within the maximum warranty', async () => {
      await expect(adminConfigService.update('warranty.default_days', '400', 'user-uuid', 'admin')).rejects.toThrow('không được vượt');
      await expect(adminConfigService.update('warranty.max_days', '20', 'user-uuid', 'admin')).rejects.toThrow('không được nhỏ hơn');
      expect((await adminConfigService.update('warranty.default_days', '365', 'user-uuid', 'admin')).value).toBe('365');
      expect((await adminConfigService.update('warranty.max_days', '30', 'user-uuid', 'admin')).value).toBe('30');
    });

    it('keeps the reputation points and reset period within their bounds', async () => {
      await expect(adminConfigService.update('reputation.violation_points', '0', 'user-uuid', 'admin')).rejects.toThrow();
      await expect(adminConfigService.update('reputation.violation_points', '101', 'user-uuid', 'admin')).rejects.toThrow();
      await expect(adminConfigService.update('reputation.reset_months', '25', 'user-uuid', 'admin')).rejects.toThrow();
      expect((await adminConfigService.update('reputation.violation_points', '15', 'user-uuid', 'admin')).value).toBe('15');
      expect((await adminConfigService.update('reputation.reset_months', '3', 'user-uuid', 'admin')).value).toBe('3');
    });

    it('lets the admin set the penalty steps but keeps them in order (PO 23/12/2026)', async () => {
      const ok = async (key: string, value: string) => expect((await adminConfigService.update(key, value, 'user-uuid', 'admin')).value).toBe(value);
      await ok('reputation.penalty_1_below_points', '80');
      await ok('reputation.penalty_1_hours', '48');
      await ok('reputation.penalty_3_hours', '2160');
      await ok('reputation.penalty_3_at_most_points', '39');
      // second step at or above the first, third at or above the second, a ban shorter than the step before, out of range
      await expect(adminConfigService.update('reputation.penalty_2_below_points', '70', 'user-uuid', 'admin')).rejects.toThrow('giảm dần');
      await expect(adminConfigService.update('reputation.penalty_3_at_most_points', '40', 'user-uuid', 'admin')).rejects.toThrow('giảm dần');
      await expect(adminConfigService.update('reputation.penalty_2_hours', '48', 'user-uuid', 'admin')).rejects.toThrow('tăng dần');
      await expect(adminConfigService.update('reputation.penalty_1_hours', '200', 'user-uuid', 'admin')).rejects.toThrow('tăng dần');
      await expect(adminConfigService.update('reputation.penalty_3_hours', '9000', 'user-uuid', 'admin')).rejects.toThrow();
      await expect(adminConfigService.update('reputation.penalty_3_at_most_points', '0', 'user-uuid', 'admin')).rejects.toThrow();
      const all = await adminConfigService.findAll();
      for (const k of ['penalty_1_below_points', 'penalty_1_hours', 'penalty_2_below_points', 'penalty_2_hours', 'penalty_3_at_most_points', 'penalty_3_hours']) {
        expect(all.find((c) => c.key === `reputation.${k}`)?.effectStatus).toBe('ACTIVE');
      }
    });

    it('accepts zero commission', async () => {
      expect((await adminConfigService.update('commission.rate_bps', '0', 'user-uuid', 'admin')).value).toBe('0');
      expect(mockConfigService.set).toHaveBeenCalledWith('commission.rate_bps', '0', 'user-uuid');
    });
    it('updates commission.rate_bps with valid int value', async () => {
      const result = await adminConfigService.update(
        'commission.rate_bps',
        '800',
        'user-uuid',
        'admin',
      );
      expect(result.value).toBe('800');
      expect(mockAuditLogService.log).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'CONFIG_UPDATE',
          resourceType: 'system_config',
          resourceId: 'commission.rate_bps',
          before: expect.objectContaining({ value: '1000' }),
          after: expect.objectContaining({ value: '800' }),
        }),
      );
    });

    it('rejects int value below minimum', async () => {
      await expect(
        adminConfigService.update('commission.rate_bps', '-1', 'user-uuid', 'admin'),
      ).rejects.toThrow(BadRequestException);
    });

    it('rejects int value exceeding maximum', async () => {
      await expect(
        adminConfigService.update('commission.rate_bps', '9999', 'user-uuid', 'admin'),
      ).rejects.toThrow(BadRequestException);
    });

    it('rejects non-integer string for int key', async () => {
      await expect(
        adminConfigService.update('commission.rate_bps', 'abc', 'user-uuid', 'admin'),
      ).rejects.toThrow(BadRequestException);
    });

    it('rejects invalid enum value for matching.mode', async () => {
      await expect(
        adminConfigService.update('matching.mode', 'SIMULTANEOUS', 'user-uuid', 'admin'),
      ).rejects.toThrow(BadRequestException);
    });

    it('accepts valid enum value SEQUENTIAL for matching.mode', async () => {
      const result = await adminConfigService.update(
        'matching.mode',
        'SEQUENTIAL',
        'user-uuid',
        'admin',
      );
      expect(result.value).toBe('SEQUENTIAL');
    });

    it('rejects compensation.arrival.amount > 0 (locked at 0 per v1.4)', async () => {
      await expect(
        adminConfigService.update('compensation.arrival.amount', '50000', 'user-uuid', 'admin'),
      ).rejects.toThrow(BadRequestException);
    });

    it('throws NotFoundException for unknown config key on update', async () => {
      await expect(
        adminConfigService.update('totally.unknown.key', '1', 'user-uuid', 'admin'),
      ).rejects.toThrow(NotFoundException);
    });

    it('writes audit log on successful update', async () => {
      await adminConfigService.update('commission.rate_bps', '900', 'user-1', 'admin');
      expect(mockAuditLogService.log).toHaveBeenCalledTimes(1);
    });
  });

});
