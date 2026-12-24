import 'reflect-metadata';
import { readFileSync } from 'fs';
import { join } from 'path';
import { ServiceUnavailableException } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { RequestMethod } from '@nestjs/common/enums/request-method.enum';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PERMISSION_KEY } from '../../common/decorators/require-permission.decorator';
import { ROLES_KEY } from '../../common/decorators/roles.decorator';
import { Role } from '../../shared/enums';
import { SERVICE_MANAGER_ACCOUNT_ONLY_CODES } from '../rbac/service-manager-permissions';
import { customerHighRiskAfterOverride, customerHighRiskMap, customerRiskDetail } from './customer-risk';
import { CustomerRiskController } from './customer-risk.controller';
import { CUSTOMER_RISK_OVERRIDE_REVOKED, CUSTOMER_RISK_OVERRIDE_SET, CustomerRiskService } from './customer-risk.service';

vi.mock('../rbac/fresh-account-permissions', () => ({ hasFreshServiceManagerPermissions: vi.fn(async () => true) }));
import { hasFreshServiceManagerPermissions } from '../rbac/fresh-account-permissions';

const CUSTOMER = '11111111-1111-4111-8111-111111111111';
const SM = { id: '22222222-2222-4222-8222-222222222222', role: Role.SERVICE_MANAGER };
const REQ = '33333333-3333-4333-8333-333333333333';
const REQ2 = '44444444-4444-4444-8444-444444444444';

type Row = Record<string, any>;
/** An in-memory customer_risk_overrides table behind the statements the service sends. */
function fakeDb(opts: { customer?: boolean } = {}) {
  const overrides: Row[] = [];
  const audits: Row[] = [];
  const query = vi.fn(async (sql: string, p: any[] = []): Promise<any> => {
    if (sql.includes('FROM users WHERE id = $1 AND role::text')) return opts.customer === false ? [] : [{ id: p[0] }];
    if (sql.includes('SELECT full_name AS "name"')) return [{ name: 'Quản lý A' }];
    if (sql.includes('WHERE request_id = $1 OR revoke_request_id = $1')) return overrides.filter((o) => o.request_id === p[0] || o.revoke_request_id === p[0]);
    if (sql.includes('FROM customer_risk_overrides WHERE customer_id = $1 AND revoked_at IS NULL')) {
      return overrides.filter((o) => o.customer_id === p[0] && !o.revoked_at && o.until > p[1]);
    }
    if (sql.startsWith('INSERT INTO customer_risk_overrides')) {
      const row = { id: `ov-${overrides.length + 1}`, customer_id: p[0], until: p[1], days: p[2], reason: p[3], created_by: p[4], created_at: p[5], request_id: p[6], revoked_at: null, revoked_by: null, revoke_reason: null, revoke_request_id: null };
      overrides.push(row);
      return [row];
    }
    if (sql.startsWith('UPDATE customer_risk_overrides')) {
      const row = overrides.find((o) => o.id === p[0])!;
      Object.assign(row, { revoked_at: p[1], revoked_by: p[2], revoke_reason: p[3], revoke_request_id: p[4] });
      return [];
    }
    throw new Error(`unexpected statement: ${sql.slice(0, 60)}`);
  });
  const tx = { query };
  const dataSource = { query, manager: tx, transaction: vi.fn(async (work: (m: unknown) => unknown) => work(tx)) };
  const audit = { logWithManagerStrict: vi.fn(async (_m: unknown, entry: Row) => { audits.push(entry); }) };
  const service = new CustomerRiskService(dataSource as never, audit as never);
  return { service, overrides, audits, query, audit };
}

beforeEach(() => vi.mocked(hasFreshServiceManagerPermissions).mockResolvedValue(true));

describe('Phần A: /users/:customerId/risk routes', () => {
  const meta = (name: keyof CustomerRiskController) => {
    const handler = CustomerRiskController.prototype[name];
    return {
      path: Reflect.getMetadata(PATH_METADATA, handler), method: Reflect.getMetadata(METHOD_METADATA, handler),
      permission: Reflect.getMetadata(PERMISSION_KEY, handler), roles: Reflect.getMetadata(ROLES_KEY, handler),
    };
  };

  it('reads need customer_risk:read (manager or admin); lifting needs the manager-only customer_risk:override', () => {
    expect(Reflect.getMetadata(PATH_METADATA, CustomerRiskController)).toBe('users');
    expect(meta('detail')).toMatchObject({ path: ':customerId/risk', method: RequestMethod.GET, roles: [Role.SERVICE_MANAGER, Role.ADMIN] });
    expect(JSON.stringify(meta('detail').permission)).toContain('customer_risk:read');
    expect(meta('history')).toMatchObject({ path: ':customerId/risk/history', method: RequestMethod.GET, roles: [Role.SERVICE_MANAGER, Role.ADMIN] });
    expect(JSON.stringify(meta('history').permission)).toContain('customer_risk:read');
    for (const name of ['setOverride', 'revokeOverride'] as const) {
      expect(meta(name)).toMatchObject({ path: ':customerId/risk/override', roles: [Role.SERVICE_MANAGER] });
      expect(JSON.stringify(meta(name).permission)).toContain('customer_risk:override');
    }
    expect(meta('setOverride').method).toBe(RequestMethod.POST);
    expect(meta('revokeOverride').method).toBe(RequestMethod.DELETE);
    expect([...SERVICE_MANAGER_ACCOUNT_ONLY_CODES]).toContain('customer_risk:override');
  });
});

describe('Phần A: lifting the label', () => {
  const dto = { days: 7 as const, reason: 'Khách đã thanh toán đủ phí kiểm tra', requestId: REQ };

  it('sets a lift for the chosen days, audited strictly in the same transaction', async () => {
    const db = fakeDb();
    const before = Date.now();
    const result = await db.service.setOverride(CUSTOMER, dto, SM);
    expect(result.replayed).toBe(false);
    expect(result.override).toMatchObject({ reason: dto.reason, byName: 'Quản lý A' });
    const days = (Date.parse(result.override.until) - before) / 86_400_000;
    expect(days).toBeGreaterThan(6.99); expect(days).toBeLessThan(7.01);
    expect(db.audits).toEqual([expect.objectContaining({ action: CUSTOMER_RISK_OVERRIDE_SET, resourceType: 'customer_risk', resourceId: CUSTOMER,
      after: expect.objectContaining({ overrideId: 'ov-1', days: 7, reason: dto.reason, until: result.override.until }) })]);
    expect(hasFreshServiceManagerPermissions).toHaveBeenCalledWith(expect.anything(), SM.id, ['customer_risk:override']);
  });

  it('the same request again answers the first lift without a second row or audit', async () => {
    const db = fakeDb();
    const first = await db.service.setOverride(CUSTOMER, dto, SM);
    const again = await db.service.setOverride(CUSTOMER, dto, SM);
    expect(again).toEqual({ override: first.override, replayed: true });
    expect(db.overrides).toHaveLength(1);
    expect(db.audits).toHaveLength(1);
  });

  it('the same requestId for a different command is 409 CUSTOMER_RISK_REQUEST_REUSED', async () => {
    const db = fakeDb();
    await db.service.setOverride(CUSTOMER, dto, SM);
    await expect(db.service.setOverride(CUSTOMER, { ...dto, days: 14 }, SM)).rejects.toMatchObject({ response: { code: 'CUSTOMER_RISK_REQUEST_REUSED' } });
    await expect(db.service.revokeOverride(CUSTOMER, { reason: 'Gỡ nhầm, khôi phục nhãn', requestId: REQ }, SM)).rejects.toMatchObject({ response: { code: 'CUSTOMER_RISK_REQUEST_REUSED' } });
  });

  it('a second lift while one is active is 409 CUSTOMER_RISK_OVERRIDE_STATE_CHANGED', async () => {
    const db = fakeDb();
    await db.service.setOverride(CUSTOMER, dto, SM);
    await expect(db.service.setOverride(CUSTOMER, { ...dto, requestId: REQ2 }, SM)).rejects.toMatchObject({ response: { code: 'CUSTOMER_RISK_OVERRIDE_STATE_CHANGED' } });
    expect(db.overrides).toHaveLength(1);
  });

  it('refuses without the fresh per-account grant, before touching the customer', async () => {
    vi.mocked(hasFreshServiceManagerPermissions).mockResolvedValue(false);
    const db = fakeDb();
    await expect(db.service.setOverride(CUSTOMER, dto, SM)).rejects.toMatchObject({ response: { code: 'RBAC_FORBIDDEN' } });
    await expect(db.service.revokeOverride(CUSTOMER, { reason: 'Khôi phục nhãn rủi ro', requestId: REQ2 }, SM)).rejects.toMatchObject({ response: { code: 'RBAC_FORBIDDEN' } });
    expect(db.query).not.toHaveBeenCalled();
  });

  it('a user who is not a customer is 404', async () => {
    const db = fakeDb({ customer: false });
    await expect(db.service.setOverride(CUSTOMER, dto, SM)).rejects.toMatchObject({ response: { code: 'NOT_FOUND' } });
    await expect(db.service.detail(CUSTOMER)).rejects.toMatchObject({ response: { code: 'NOT_FOUND' } });
  });
});

describe('Phần A: restoring the label', () => {
  const revoke = { reason: 'Khách lại nợ phí kiểm tra', requestId: REQ2 };

  it('with no active lift is 409 CUSTOMER_RISK_OVERRIDE_STATE_CHANGED', async () => {
    const db = fakeDb();
    await expect(db.service.revokeOverride(CUSTOMER, revoke, SM)).rejects.toMatchObject({ response: { code: 'CUSTOMER_RISK_OVERRIDE_STATE_CHANGED' } });
  });

  it('revokes the active lift once, audited; the same request replays', async () => {
    const db = fakeDb();
    await db.service.setOverride(CUSTOMER, { days: 30, reason: 'Đã xác minh khách quen', requestId: REQ }, SM);
    const done = await db.service.revokeOverride(CUSTOMER, revoke, SM);
    expect(done.replayed).toBe(false);
    expect(db.overrides[0]).toMatchObject({ revoked_by: SM.id, revoke_reason: revoke.reason, revoke_request_id: REQ2 });
    expect(db.audits[1]).toMatchObject({ action: CUSTOMER_RISK_OVERRIDE_REVOKED, resourceId: CUSTOMER, after: expect.objectContaining({ overrideId: 'ov-1', reason: revoke.reason }) });
    expect(await db.service.revokeOverride(CUSTOMER, revoke, SM)).toEqual({ revokedAt: done.revokedAt, replayed: true });
    expect(db.audits).toHaveLength(2);
  });
});

describe('Phần A: reading the label', () => {
  it('a failed read is a 503, never "no reason"', async () => {
    const query = vi.fn(async (sql: string): Promise<any> => {
      if (sql.includes('FROM users WHERE id = $1 AND role::text')) return [{ id: CUSTOMER }];
      throw new Error('db down');
    });
    const service = new CustomerRiskService({ query, manager: { query } } as never);
    await expect(service.detail(CUSTOMER)).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('history reads the two audit actions for this customer, newest first', async () => {
    const query = vi.fn(async (sql: string): Promise<any> => {
      if (sql.includes('FROM users WHERE id = $1 AND role::text')) return [{ id: CUSTOMER }];
      return [
        { action: CUSTOMER_RISK_OVERRIDE_REVOKED, at: '2026-12-24T05:00:00.000Z', byName: 'B', after: { reason: 'Khôi phục nhãn', until: '2026-12-31T00:00:00.000Z' } },
        { action: CUSTOMER_RISK_OVERRIDE_SET, at: '2026-12-24T04:00:00.000Z', byName: 'A', after: { reason: 'Gỡ nhãn tạm', days: 7, until: '2026-12-31T00:00:00.000Z' } },
      ];
    });
    const service = new CustomerRiskService({ query, manager: { query } } as never);
    const items = await service.history(CUSTOMER);
    expect(items).toEqual([
      { action: 'revoke', at: '2026-12-24T05:00:00.000Z', byName: 'B', reason: 'Khôi phục nhãn', until: '2026-12-31T00:00:00.000Z', days: null },
      { action: 'set', at: '2026-12-24T04:00:00.000Z', byName: 'A', reason: 'Gỡ nhãn tạm', until: '2026-12-31T00:00:00.000Z', days: 7 },
    ]);
    const [sql, params] = query.mock.calls[1] as unknown as [string, unknown[]];
    expect(sql).toContain('ORDER BY a.created_at DESC');
    expect(params).toEqual([CUSTOMER, CUSTOMER_RISK_OVERRIDE_SET, CUSTOMER_RISK_OVERRIDE_REVOKED]);
  });

  it('detail lists every reason with its numbers and keeps them under an active lift', async () => {
    const issuedAt = new Date(Date.now() - 30 * 3_600_000).toISOString();
    const lift = { id: 'ov-1', customerId: CUSTOMER, until: new Date(Date.now() + 86_400_000).toISOString(), reason: 'Gỡ nhãn tạm thời', byUserId: SM.id, byName: 'A', at: new Date().toISOString() };
    const make = (overrides: unknown[]) => ({ query: vi.fn(async (sql: string): Promise<any> => {
      if (sql.includes('FROM invoices')) return [{ customerId: CUSTOMER, issuedAt, serviceOrderId: 'so-1' }];
      if (sql.includes('FROM cancellations')) return [];
      if (sql.includes('FROM customer_risk_overrides')) return overrides;
      return [{ id: CUSTOMER, points: 60 }];
    }) });
    const plain = await customerRiskDetail(make([]) as never, CUSTOMER);
    expect(plain.highRisk).toBe(true);
    expect(plain.reasons).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'INSPECTION_FEE_OVERDUE', count: 1, refId: 'so-1' }),
      expect.objectContaining({ code: 'LOW_REPUTATION', points: 60 }),
    ]));
    expect(plain.override).toBeNull();
    const lifted = await customerRiskDetail(make([lift]) as never, CUSTOMER);
    expect(lifted.highRisk).toBe(false);
    expect(lifted.reasons).toEqual(plain.reasons);
    expect(lifted.override).toEqual({ until: lift.until, reason: lift.reason, byName: 'A', at: lift.at });
  });
});

describe('Phần A item 8: an active lift clears the technician label everywhere', () => {
  it('customerHighRiskMap answers false for a labelled customer under a lift', async () => {
    const lift = { id: 'ov-1', customerId: 'c1', until: new Date(Date.now() + 86_400_000).toISOString(), reason: 'Gỡ nhãn', byUserId: 'sm', byName: null, at: new Date().toISOString() };
    const manager = (overrides: unknown[]) => ({ query: vi.fn(async (sql: string): Promise<any> => {
      if (sql.includes('FROM customer_risk_overrides')) return overrides;
      if (sql.includes('FROM invoices') || sql.includes('FROM cancellations')) return [];
      return [{ id: 'c1', points: 10 }, { id: 'c2', points: 10 }];
    }) });
    expect([...(await customerHighRiskMap(manager([]) as never, ['c1', 'c2'])).entries()]).toEqual([['c1', true], ['c2', true]]);
    expect([...(await customerHighRiskMap(manager([lift]) as never, ['c1', 'c2'])).entries()]).toEqual([['c1', false], ['c2', true]]);
    expect([...(await customerHighRiskAfterOverride(manager([lift]) as never, ['c1', 'c2'])).entries()]).toEqual([['c1', false], ['c2', true]]);
  });

  it.each([
    ['GET /invitations/my', 'bookings/invitations.service.ts', /customerHighRiskMap\(this\.dataSource\.manager/],
    ['GET /bookings/:id', 'bookings/bookings.service.ts', /isCustomerHighRisk\(this\.dataSource\.manager/],
    ['GET /service-orders/:id and the order list', 'service-orders/service-orders.service.ts', /customerHighRiskMap\(this\.dataSource\.manager[\s\S]*isCustomerHighRisk\(this\.dataSource\.manager/],
  ])('%s reads the label through the lift-aware helper', (_route, file, pattern) => {
    const source = readFileSync(join(__dirname, '..', file), 'utf8');
    expect(source).toMatch(pattern);
    expect(source).not.toMatch(/evaluateCustomerRisk\(/);
  });
});
