import 'reflect-metadata';
import { describe, expect, it, vi } from 'vitest';
import { Logger, RequestMethod } from '@nestjs/common';
import { HEADERS_METADATA, HTTP_CODE_METADATA, METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { PERMISSION_KEY } from '../../common/decorators';
import { ROLES_KEY } from '../../common/decorators/roles.decorator';
import { RISK_RATE_LIMITS } from '../../common/rate-limit/risk-rate-limit';
import { Role } from '../../shared/enums';
import { SERVICE_MANAGER_ACCOUNT_ONLY_CODES, SERVICE_MANAGER_TOGGLEABLE_CODES } from '../rbac/service-manager-permissions';
import { ContactRevealController } from './contact-reveal.controller';
import { CONTACT_REVEAL_PERMISSIONS, ContactRevealService } from './contact-reveal.service';
import { ContactRevealDto } from './dto/contact-reveal.dto';

const SM = { id: 'sm-1', role: Role.SERVICE_MANAGER };
const TARGET = '11111111-1111-4111-8111-111111111111';
const PHONE = '0901112233', EMAIL = 'khach@example.test';
const dto = (extra: Record<string, unknown> = {}) => ({ requestId: '22222222-2222-4222-8222-222222222222', field: 'phone', reason: 'Khách nhờ gọi lại về lịch hẹn', ...extra }) as ContactRevealDto;

function harness(options: { overrides?: Record<string, boolean>; user?: { phone_number: string | null; email: string | null } | null; auditFails?: boolean; commitFails?: boolean } = {}) {
  const steps: string[] = [];
  const user = options.user === undefined ? { phone_number: PHONE, email: EMAIL } : options.user;
  const tx = { query: vi.fn(async (sql: string, _params: unknown[]) => {
    if (sql.includes('FROM user_scopes')) return [{ overrides: options.overrides ?? { 'user:reveal_customer_contact': true } }];
    if (sql.includes('FROM roles')) return [{ code: 'user:read_all' }];
    if (sql.includes('AS value')) { steps.push('read'); return user ? [{ value: sql.includes('phone_number') ? user.phone_number : user.email }] : []; }
    return [{ role: Role.SERVICE_MANAGER }];
  }) };
  const audit = { logWithManagerStrict: vi.fn(async (_tx: unknown, _entry: Record<string, unknown>) => {
    if (options.auditFails) throw new Error(`insert failed for ${PHONE}`);
    steps.push('audit');
  }) };
  const dataSource = { transaction: vi.fn(async (work: (t: unknown) => unknown) => {
    const result = await work(tx);
    if (options.commitFails) throw new Error('commit failed');
    steps.push('commit');
    return result;
  }) };
  return { service: new ContactRevealService(dataSource as never, audit as never), tx, audit, dataSource, steps };
}

describe('D4 contact reveal', () => {
  it('returns one field after the audit row commits, and the audit row holds no contact', async () => {
    const h = harness();
    const result = await h.service.reveal(SM, 'customer', TARGET, dto());
    expect(result).toEqual({ field: 'phone', value: PHONE, revealedAt: expect.any(String) });
    expect(h.steps).toEqual(['read', 'audit', 'commit']);
    const entry = h.audit.logWithManagerStrict.mock.calls[0][1];
    expect(entry).toMatchObject({ actorUserId: SM.id, action: 'SM_CONTACT_REVEAL', resourceId: TARGET,
      after: { targetRole: 'customer', field: 'phone', reason: dto().reason, requestId: dto().requestId, hasValue: true } });
    expect(JSON.stringify(entry)).not.toMatch(new RegExp(`${PHONE}|${EMAIL}`));
    expect((await h.service.reveal(SM, 'customer', TARGET, dto({ field: 'email' }))).value).toBe(EMAIL);
    const none = harness({ user: { phone_number: null, email: EMAIL } });
    expect((await none.service.reveal(SM, 'customer', TARGET, dto())).value).toBeNull();
  });

  it('needs the code of that very role on the account; an admin or a role grant is not enough', async () => {
    await expect(harness({ overrides: {} }).service.reveal(SM, 'customer', TARGET, dto())).rejects.toMatchObject({ status: 403 });
    await expect(harness().service.reveal(SM, 'technician', TARGET, dto())).rejects.toMatchObject({ status: 403 });
    await expect(harness().service.reveal({ id: 'admin', role: Role.ADMIN }, 'customer', TARGET, dto())).rejects.toMatchObject({ status: 403 });
    const denied = harness({ overrides: { 'user:reveal_customer_contact': true, 'user:read_all': false } });
    await expect(denied.service.reveal(SM, 'customer', TARGET, dto())).rejects.toMatchObject({ status: 403 });
    expect(denied.steps).toEqual([]);
  });

  it('a target of another role is 404, not audited', async () => {
    const h = harness({ user: null });
    await expect(h.service.reveal(SM, 'customer', TARGET, dto())).rejects.toMatchObject({ status: 404 });
    expect(h.audit.logWithManagerStrict).not.toHaveBeenCalled();
  });

  it('a failed audit or commit is 503 with no value, in the answer or in the log', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    try {
      for (const options of [{ auditFails: true }, { commitFails: true }]) {
        const error = await harness(options).service.reveal(SM, 'customer', TARGET, dto()).then(() => null, (e: { getStatus(): number; getResponse(): unknown }) => e);
        expect(error?.getStatus()).toBe(503);
        expect(JSON.stringify(error?.getResponse())).not.toContain(PHONE);
      }
      expect(warn).toHaveBeenCalledTimes(2);
      expect(JSON.stringify(warn.mock.calls)).not.toContain(PHONE);
    } finally {
      warn.mockRestore();
    }
  });

  it('refuses a reason that carries a phone number or an email, and accepts an order code or an amount', async () => {
    for (const reason of ['Gọi lại số 0901 112 233 giúp khách', 'Khách dùng số +84901112233', `Gửi thư tới ${EMAIL} cho khách`]) {
      const h = harness();
      await expect(h.service.reveal(SM, 'customer', TARGET, dto({ reason }))).rejects.toMatchObject({ response: { code: 'VALIDATION_FAILED' } });
      expect(h.dataSource.transaction).not.toHaveBeenCalled();
    }
    for (const reason of ['Đơn FH-20261224-0001 cần gọi khách', 'Đối soát 1.000.000.000 đồng ngày 24/12/2026']) {
      await expect(harness().service.reveal(SM, 'customer', TARGET, dto({ reason }))).resolves.toMatchObject({ value: PHONE });
    }
  });

  it('body: a uuid, one known field, a reason of 10 to 300 characters after trimming', async () => {
    const errors = async (raw: Record<string, unknown>) => (await validate(plainToInstance(ContactRevealDto, dto(raw)))).map((e) => e.property);
    expect(await errors({})).toEqual([]);
    expect(await errors({ requestId: 'x' })).toEqual(['requestId']);
    for (const field of ['citizenId', ['phone', 'email'], undefined]) expect(await errors({ field })).toEqual(['field']);
    for (const reason of ['   ngắn      ', 'a'.repeat(301), undefined]) expect(await errors({ reason })).toEqual(['reason']);
  });

  it('routes: managers only, one code each, POST, uncached, their own rate limit; the codes are per account only', () => {
    const proto = ContactRevealController.prototype;
    expect(Reflect.getMetadata(ROLES_KEY, ContactRevealController)).toEqual([Role.SERVICE_MANAGER]);
    for (const [handler, path, code] of [
      [proto.customer, 'customers/:id/contact-reveal', CONTACT_REVEAL_PERMISSIONS.customer],
      [proto.technician, 'technicians/:id/contact-reveal', CONTACT_REVEAL_PERMISSIONS.technician],
    ] as const) {
      expect(Reflect.getMetadata(PATH_METADATA, handler)).toBe(path);
      expect(Reflect.getMetadata(METHOD_METADATA, handler)).toBe(RequestMethod.POST);
      expect(Reflect.getMetadata(HTTP_CODE_METADATA, handler)).toBe(200);
      expect(Reflect.getMetadata(HEADERS_METADATA, handler)).toEqual([{ name: 'Cache-Control', value: 'no-store' }]);
      expect(Reflect.getMetadata('fixhome:risk-limit-bucket', handler)).toBe('contact-reveal');
      expect(Reflect.getMetadata(PERMISSION_KEY, handler)).toEqual([code]);
      expect(SERVICE_MANAGER_ACCOUNT_ONLY_CODES.has(code)).toBe(true);
      expect(SERVICE_MANAGER_TOGGLEABLE_CODES.has(code)).toBe(false);
    }
    expect(RISK_RATE_LIMITS['contact-reveal']).toEqual({ limit: 10, windowMs: 600_000 });
  });
});
