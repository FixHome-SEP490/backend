import { beforeEach, describe, expect, it, vi } from 'vitest';

const riskMock = vi.hoisted(() => ({ customerHighRiskAfterOverride: vi.fn() }));
vi.mock('../customer-risk/customer-risk', () => riskMock);

import { Role } from '../../shared/enums';
import { ServiceManagerMatchingService } from './service-manager-matching.service';

const granted = { role: Role.SERVICE_MANAGER, isActive: true, status: 'active', permissions: ['booking:read_all'], permissionOverrides: null };
const unit = (customerId: string, declined: number, expired: number) => ({
  unit_id: `unit-${customerId}`, unit_type: 'booking', lead_id: `lead-${customerId}`, customer_id: customerId, customer_name: 'Khách', customer_phone: '0901234567',
  booking_status: 'matching', booking_mode: 'scheduled', slot: 'morning', preferred_start_at: null, preferred_end_at: null, created_at: new Date('2026-01-01T00:00:00Z'),
  device_count: 1, service_names: ['Điều hòa'], overdue: false, invite_count: declined + expired, declined_count: declined, expired_count: expired,
  cancelled_count: 0, pending_count: 0, standby_count: 0, has_expired_pending: false, current_priority: null, current_expires: null, order_id: null,
});

type Call = [string, unknown[]];
const OPEN = `f.booking_status IN ('submitted','matching') AND f.order_id IS NULL AND NOT f.has_group_order AND f.accepted_count=0`;
function makeService(responses: unknown[][]) {
  const calls: Call[] = [];
  const query = vi.fn(async (sql: string, params: unknown[] = []) => { calls.push([sql, params]); return responses.shift() ?? []; });
  const dataSource = { query, manager: { query: vi.fn() } };
  return { service: new ServiceManagerMatchingService(dataSource as never, {} as never), calls, dataSource };
}

beforeEach(() => {
  riskMock.customerHighRiskAfterOverride.mockReset();
  riskMock.customerHighRiskAfterOverride.mockImplementation(async (_m: unknown, ids: string[]) => new Map(ids.map((id) => [id, id.startsWith('risky')])));
});

describe('SM queue: high-risk customers', () => {
  it('adds customerHighRisk, refusedCount and expiredInviteCount to every unit, from one batch read of the label', async () => {
    const { service } = makeService([[granted], [unit('risky-1', 1, 1), unit('calm-1', 3, 0)], [{ total: 2 }], [granted]]);
    const result = await service.queue('staff', { page: 1, pageSize: 20 } as never);
    expect(result.data.map((u) => [u.customerHighRisk, u.refusedCount, u.expiredInviteCount])).toEqual([[true, 1, 1], [false, 3, 0]]);
    expect(riskMock.customerHighRiskAfterOverride).toHaveBeenCalledTimes(1);
    expect(riskMock.customerHighRiskAfterOverride.mock.calls[0][1]).toEqual(['risky-1', 'calm-1']);
  });

  it('?bucket=high_risk keeps units over the threshold whose customer is labelled after override', async () => {
    const { service, calls } = makeService([[granted], [{ customer_id: 'risky-1' }, { customer_id: 'calm-1' }], [unit('risky-1', 2, 0)], [{ total: 1 }], [granted]]);
    const result = await service.queue('staff', { page: 1, pageSize: 20, bucket: 'high_risk' } as never);
    expect(result.meta.total).toBe(1);
    const [candidateSql] = calls[1];
    expect(candidateSql).toContain('SELECT DISTINCT f.customer_id');
    expect(candidateSql).toContain('(f.declined_count + f.expired_count) >= 2');
    const [listSql, listParams] = calls.find(([sql]) => sql.includes('COUNT(*)::int AS total'))!;
    expect(listSql).toContain('(f.declined_count + f.expired_count) >= 2');
    expect(listSql).toContain('f.customer_id = ANY($1::uuid[])');
    expect(listParams).toEqual([['risky-1']]);
  });

  it('counts high_risk with the same threshold and the same labelled customers', async () => {
    const counted = { waiting: 2, active_matching: 2, exhausted: 0, closed_other: 0, overdue: 0, high_risk: 1, all: 2 };
    const { service, calls } = makeService([[granted], [{ customer_id: 'risky-1' }], [counted], [granted]]);
    const result = await service.queueCounts('staff', {} as never);
    expect(result.counts.high_risk).toBe(1);
    const [countSql, params] = calls.find(([sql]) => sql.includes('AS "all"'))!;
    expect(countSql).toContain(`COUNT(*) FILTER (WHERE ${OPEN} AND (f.declined_count + f.expired_count) >= 2 AND f.customer_id = ANY($1::uuid[]))::int AS "high_risk"`);
    expect(params).toEqual([['risky-1']]);
  });

  it('keeps only units nobody has taken yet: the label is read for open units only, and the list filters the same way', async () => {
    const { service, calls } = makeService([[granted], [], [], [{ total: 0 }], [granted]]);
    await service.queue('staff', { page: 1, pageSize: 20, bucket: 'high_risk' } as never);
    const [candidateSql] = calls[1];
    expect(candidateSql).toContain(`WHERE ${OPEN} AND (f.declined_count + f.expired_count) >= 2`);
    const [listSql] = calls.find(([sql]) => sql.includes('COUNT(*)::int AS total'))!;
    expect(listSql).toContain(`WHERE ${OPEN} AND (f.declined_count + f.expired_count) >= 2`);
    for (const sql of [candidateSql, listSql]) {
      expect(sql).toContain("f.booking_status IN ('submitted','matching')");
      expect(sql).toContain('f.order_id IS NULL');
      expect(sql).toContain('NOT f.has_group_order');
      expect(sql).toContain('f.accepted_count=0');
    }
    // No open unit over the threshold: no customer is sent to the label read (only the empty page is).
    expect(riskMock.customerHighRiskAfterOverride.mock.calls.every(([, ids]) => (ids as string[]).length === 0)).toBe(true);
  });

  it('skips the label read when no unit reaches the threshold', async () => {
    const { service } = makeService([[granted], [], [{ waiting: 0, active_matching: 0, exhausted: 0, closed_other: 0, overdue: 0, high_risk: 0, all: 0 }], [granted]]);
    const result = await service.queueCounts('staff', {} as never);
    expect(result.counts.high_risk).toBe(0);
    expect(riskMock.customerHighRiskAfterOverride).not.toHaveBeenCalled();
  });
});
