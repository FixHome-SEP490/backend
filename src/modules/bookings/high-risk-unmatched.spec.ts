import { beforeEach, describe, expect, it, vi } from 'vitest';

const riskMock = vi.hoisted(() => ({ customerHighRiskAfterOverride: vi.fn() }));
vi.mock('../customer-risk/customer-risk', () => riskMock);

import { CUSTOMER_RISK_RULES } from '../customer-risk/customer-risk-rules';
import {
  HIGH_RISK_MISSES_SQL,
  HIGH_RISK_UNMATCHED_NOTICE,
  highRiskNoticeRecipients,
  notifyHighRiskUnmatched,
  queueCustomerHighRisk,
  reachesHighRiskMisses,
} from './high-risk-unmatched';

const SM_DISPATCH = { id: 'sm-1', role: 'service_manager', permissions: ['booking:read_all', 'assignment:override'], overrides: null };
const SM_READ_ONLY = { id: 'sm-2', role: 'service_manager', permissions: ['booking:read_all'], overrides: null };
const SM_REVOKED = { id: 'sm-3', role: 'service_manager', permissions: ['booking:read_all', 'assignment:override'], overrides: { 'booking:read_all': false } };

type Call = [string, unknown[]];

/** A transaction whose manager answers by statement: candidates, recipients, the claim and the notices. */
function harness(opts: { candidates: unknown[]; recipients?: unknown[]; claimed?: (ids: string[]) => string[] }) {
  const calls: Call[] = [];
  const manager = {
    query: vi.fn(async (sql: string, params: unknown[] = []) => {
      calls.push([sql, params]);
      if (sql.includes('FROM bookings b') && sql.includes('CROSS JOIN LATERAL')) return opts.candidates;
      if (sql.includes('FROM users u')) return opts.recipients ?? [SM_DISPATCH];
      if (sql.includes('INSERT INTO customer_risk_unmatched_notices')) {
        const ids = params[0] as string[];
        return (opts.claimed ? opts.claimed(ids) : ids).map((bookingId) => ({ bookingId }));
      }
      return [];
    }),
  };
  const dataSource = { transaction: vi.fn(async (work: (m: typeof manager) => Promise<unknown>) => work(manager)) };
  const statement = (needle: string) => calls.find(([sql]) => sql.includes(needle));
  return { dataSource, manager, calls, statement };
}

beforeEach(() => {
  riskMock.customerHighRiskAfterOverride.mockReset();
  riskMock.customerHighRiskAfterOverride.mockImplementation(async (_m: unknown, ids: string[]) => new Map(ids.map((id) => [id, id.startsWith('risky')])));
});

describe('high_risk threshold', () => {
  it('needs refused plus expired invitations to reach queueRefusedOrExpiredAtLeast (2)', () => {
    expect(CUSTOMER_RISK_RULES.queueRefusedOrExpiredAtLeast).toBe(2);
    expect(reachesHighRiskMisses(0, 0)).toBe(false);
    expect(reachesHighRiskMisses(1, 0)).toBe(false);
    expect(reachesHighRiskMisses(0, 1)).toBe(false);
    expect(reachesHighRiskMisses(1, 1)).toBe(true);
    expect(reachesHighRiskMisses(0, 2)).toBe(true);
    expect(reachesHighRiskMisses(3, 0)).toBe(true);
    expect(HIGH_RISK_MISSES_SQL).toBe('(f.declined_count + f.expired_count) >= 2');
  });

  it('reads the label after override, in one batch', async () => {
    const manager = { query: vi.fn() };
    await queueCustomerHighRisk(manager as never, ['risky-1', 'calm-1']);
    expect(riskMock.customerHighRiskAfterOverride).toHaveBeenCalledTimes(1);
    expect(riskMock.customerHighRiskAfterOverride).toHaveBeenCalledWith(manager, ['risky-1', 'calm-1']);
  });
});

describe('notice recipients', () => {
  it('keeps active service managers who can read and dispatch the queue, account overrides included', async () => {
    const manager = { query: vi.fn(async () => [SM_DISPATCH, SM_READ_ONLY, SM_REVOKED]) };
    expect(await highRiskNoticeRecipients(manager as never)).toEqual(['sm-1']);
    const [sql, params] = manager.query.mock.calls[0] as unknown as Call;
    expect(sql).toContain(`u.role::text = 'service_manager'`);
    expect(sql).toContain(`u.status::text = 'active'`);
    expect(params).toEqual([['booking:read_all', 'assignment:override']]);
  });
});

describe('BOOKING_HIGH_RISK_UNMATCHED', () => {
  it('picks open requests without a technician near the end of the window, with enough misses', async () => {
    const h = harness({ candidates: [] });
    expect(await notifyHighRiskUnmatched(h.dataSource as never)).toEqual([]);
    const [sql, params] = h.statement('CROSS JOIN LATERAL')!;
    expect(sql).toContain(`b.status::text IN ('submitted', 'matching')`);
    expect(sql).toContain('b.preferred_end_at <= now() + make_interval(mins => $1::int)');
    expect(sql).toContain('NOT EXISTS (SELECT 1 FROM service_orders so WHERE so.booking_id = b.id)');
    expect(sql).toContain('customer_risk_unmatched_notices');
    expect(params).toEqual([CUSTOMER_RISK_RULES.unmatchedNoticeMinutesBeforeEnd, CUSTOMER_RISK_RULES.queueRefusedOrExpiredAtLeast]);
    expect(CUSTOMER_RISK_RULES.unmatchedNoticeMinutesBeforeEnd).toBe(60);
    expect(h.statement('INSERT INTO notifications')).toBeUndefined();
  });

  it('notifies the dispatching managers only about high-risk customers, referencing the booking', async () => {
    const h = harness({
      candidates: [
        { bookingId: 'b-1', customerId: 'risky-a', misses: 2 },
        { bookingId: 'b-2', customerId: 'calm-b', misses: 3 },
      ],
      recipients: [SM_DISPATCH, SM_READ_ONLY],
    });
    expect(await notifyHighRiskUnmatched(h.dataSource as never)).toEqual(['b-1']);
    expect(h.statement('INSERT INTO customer_risk_unmatched_notices')![1]).toEqual([['b-1'], ['risky-a']]);
    expect(h.statement('ON CONFLICT (booking_id) DO NOTHING')).toBeDefined();
    const [sql, params] = h.statement('INSERT INTO notifications')!;
    // The SM queue's unit: the booking, or its visit group for a multi-device visit.
    expect(sql).toContain(`COALESCE(b.visit_group_id, b.id), CASE WHEN b.visit_group_id IS NULL THEN 'BOOKING' ELSE 'VISIT_GROUP' END`);
    expect(params).toEqual([['b-1'], ['sm-1'], HIGH_RISK_UNMATCHED_NOTICE]);
  });

  it('sends once: a booking already claimed (by an earlier sweep or another instance) gets no second notice', async () => {
    const claimedBefore = new Set<string>();
    const run = () => harness({
      candidates: [{ bookingId: 'b-1', customerId: 'risky-a', misses: 2 }],
      claimed: (ids) => ids.filter((id) => { if (claimedBefore.has(id)) return false; claimedBefore.add(id); return true; }),
    });
    const first = run();
    expect(await notifyHighRiskUnmatched(first.dataSource as never)).toEqual(['b-1']);
    expect(first.statement('INSERT INTO notifications')).toBeDefined();
    const second = run();
    expect(await notifyHighRiskUnmatched(second.dataSource as never)).toEqual([]);
    expect(second.statement('INSERT INTO notifications')).toBeUndefined();
  });

  it('records nothing when no manager can dispatch, so a later sweep still sends it', async () => {
    const h = harness({ candidates: [{ bookingId: 'b-1', customerId: 'risky-a', misses: 2 }], recipients: [SM_READ_ONLY] });
    expect(await notifyHighRiskUnmatched(h.dataSource as never)).toEqual([]);
    expect(h.statement('INSERT INTO customer_risk_unmatched_notices')).toBeUndefined();
    expect(h.statement('INSERT INTO notifications')).toBeUndefined();
  });

  it('does nothing when no candidate customer is high risk', async () => {
    const h = harness({ candidates: [{ bookingId: 'b-2', customerId: 'calm-b', misses: 5 }] });
    expect(await notifyHighRiskUnmatched(h.dataSource as never)).toEqual([]);
    expect(h.statement('FROM users u')).toBeUndefined();
    expect(h.statement('INSERT INTO customer_risk_unmatched_notices')).toBeUndefined();
  });
});
