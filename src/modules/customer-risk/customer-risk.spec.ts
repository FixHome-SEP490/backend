import { describe, expect, it, vi } from 'vitest';
import { customerHighRiskMap, evaluateCustomerRisk, isCustomerHighRisk, type CustomerCancelAct } from './customer-risk';
import { CUSTOMER_RISK_EXCLUDED_CANCEL_REASONS, CUSTOMER_RISK_EXCLUDED_FROM_STATUSES, CUSTOMER_RISK_RULES } from './customer-risk-rules';
import { DECLARED_CASH_STATUSES, DECLARED_VISIT_CASH_STATUSES, DISPUTE_FINAL_CASE_STATUSES } from './customer-risk';

const NOW = new Date('2026-12-24T12:00:00.000Z');
const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3_600_000);
const daysAgo = (d: number) => hoursAgo(d * 24);
const none = { unpaidInspectionIssuedAt: [], cancels: [], reputationPoints: 100 };
const acts = (n: number, at: Date, afterAccept: boolean, prefix = 'k'): CustomerCancelAct[] =>
  Array.from({ length: n }, (_, i) => ({ key: `${prefix}${i}`, at, afterAccept }));

describe('evaluateCustomerRisk (PO 24/12/2026)', () => {
  it('a clean customer is not high risk', () => {
    expect(evaluateCustomerRisk(none, NOW)).toEqual([]);
  });

  it('1. unpaid inspection fee: 23h no, 25h yes', () => {
    expect(evaluateCustomerRisk({ ...none, unpaidInspectionIssuedAt: [hoursAgo(23)] }, NOW)).toEqual([]);
    expect(evaluateCustomerRisk({ ...none, unpaidInspectionIssuedAt: [hoursAgo(25)] }, NOW)).toEqual(['INSPECTION_FEE_OVERDUE']);
  });

  it('2. cancels after a technician took the job: 2 no, 3 yes within 30 days; older ones do not count', () => {
    expect(evaluateCustomerRisk({ ...none, cancels: acts(2, daysAgo(10), true) }, NOW)).toEqual([]);
    expect(evaluateCustomerRisk({ ...none, cancels: acts(3, daysAgo(10), true) }, NOW)).toEqual(['CANCEL_AFTER_ASSIGN']);
    expect(evaluateCustomerRisk({ ...none, cancels: [...acts(2, daysAgo(10), true), ...acts(1, daysAgo(31), true, 'old')] }, NOW)).toEqual([]);
  });

  it('2. one visit of several devices counts once', () => {
    const visit = [1, 2, 3].map(() => ({ key: 'visit-1', at: daysAgo(10), afterAccept: true }));
    expect(evaluateCustomerRisk({ ...none, cancels: visit }, NOW)).toEqual([]);
  });

  it('3. reputation: 70 no, 69 yes', () => {
    expect(evaluateCustomerRisk({ ...none, reputationPoints: 70 }, NOW)).toEqual([]);
    expect(evaluateCustomerRisk({ ...none, reputationPoints: 69 }, NOW)).toEqual(['LOW_REPUTATION']);
    expect(evaluateCustomerRisk({ ...none, reputationPoints: null }, NOW)).toEqual([]);
  });

  it('4. own cancels, before or after a technician: 2 no, 3 yes within 7 days; day 8 does not count', () => {
    expect(evaluateCustomerRisk({ ...none, cancels: acts(2, daysAgo(2), false) }, NOW)).toEqual([]);
    expect(evaluateCustomerRisk({ ...none, cancels: [...acts(2, daysAgo(2), false), ...acts(1, daysAgo(3), true, 'a')] }, NOW)).toEqual(['SELF_CANCEL_STREAK']);
    expect(evaluateCustomerRisk({ ...none, cancels: [...acts(2, daysAgo(2), false), ...acts(1, daysAgo(8), false, 'old')] }, NOW)).toEqual([]);
  });

  it('thresholds come from the rules file', () => {
    expect(CUSTOMER_RISK_RULES).toMatchObject({ unpaidInspectionHours: 24, cancelAfterAcceptCount: 3, cancelAfterAcceptDays: 30, reputationBelow: 70, selfCancelCount: 3, selfCancelDays: 7 });
    expect(CUSTOMER_RISK_EXCLUDED_CANCEL_REASONS).toContain('Official quotation rejected; no agreement');
  });
});

describe('customerHighRiskMap', () => {
  function manager(rows: { invoices?: unknown[]; cancels?: unknown[]; users?: unknown[]; overrides?: unknown[] }) {
    return {
      query: vi.fn(async (sql: string, _params?: unknown[]): Promise<any> => {
        if (sql.includes('FROM invoices')) return rows.invoices ?? [];
        if (sql.includes('FROM cancellations')) return rows.cancels ?? [];
        if (sql.includes('FROM customer_risk_overrides')) return rows.overrides ?? [];
        return rows.users ?? [];
      }),
    };
  }

  it('reads every customer in four queries (no N+1) and answers a boolean per customer', async () => {
    const m = manager({
      invoices: [{ customerId: 'c1', issuedAt: hoursAgo(30).toISOString() }],
      cancels: acts(3, daysAgo(1), false).map(a => ({ ...a, customerId: 'c2' })),
      users: [{ id: 'c1', points: 100 }, { id: 'c2', points: 100 }, { id: 'c3', points: '69' }, { id: 'c4', points: 90 }],
    });
    const map = await customerHighRiskMap(m as never, ['c1', 'c2', 'c3', 'c4', 'c1'], NOW);
    expect(m.query).toHaveBeenCalledTimes(4);
    expect([...map.entries()]).toEqual([['c1', true], ['c2', true], ['c3', true], ['c4', false]]);
    const cancelCall = m.query.mock.calls.find(([sql]) => String(sql).includes('FROM cancellations'))!;
    expect(cancelCall[1]).toEqual([['c1', 'c2', 'c3', 'c4'], 'customer', daysAgo(30), CUSTOMER_RISK_EXCLUDED_CANCEL_REASONS, CUSTOMER_RISK_EXCLUDED_FROM_STATUSES]);
  });

  it('1. an invoice the technician declared as cash (pending or confirmed, solo or visit) is not a debt', async () => {
    const m = manager({});
    await customerHighRiskMap(m as never, ['c1'], NOW);
    const [sql, params] = m.query.mock.calls.find(([q]) => String(q).includes('FROM invoices'))!;
    expect(String(sql)).toMatch(/NOT EXISTS \(SELECT 1 FROM cash_settlements cs\s+WHERE cs.service_order_id = i.service_order_id AND cs.status::text = ANY\(\$4::text\[\]\)\)/);
    expect(String(sql)).toMatch(/NOT EXISTS \(SELECT 1 FROM visit_group_payments vp\s+WHERE vp.rail = 'cash' AND vp.status = ANY\(\$5::text\[\]\)/);
    expect(String(sql)).toContain("jsonb_build_object('invoiceId', i.id::text)");
    expect(params).toEqual([['c1'], 'INSPECTION', 'unpaid', DECLARED_CASH_STATUSES, DECLARED_VISIT_CASH_STATUSES, DISPUTE_FINAL_CASE_STATUSES]);
    expect(DECLARED_CASH_STATUSES).toEqual(['pending_confirmation', 'confirmed']);
    expect(DECLARED_VISIT_CASH_STATUSES).toEqual(['pending_confirmation', 'verified']);
  });

  it('3. own cancels of a booking already closed for want of a technician do not count', async () => {
    const m = manager({});
    await customerHighRiskMap(m as never, ['c1'], NOW);
    const [sql] = m.query.mock.calls.find(([q]) => String(q).includes('FROM cancellations'))!;
    expect(String(sql)).toContain(`NOT (COALESCE(a."after"->>'fromStatus', '') = ANY($5::text[]))`);
    expect(String(sql)).toContain('NOT (c.reason = ANY($4::text[]))');
  });

  it('no customers: no query', async () => {
    const m = manager({});
    expect((await customerHighRiskMap(m as never, [], NOW)).size).toBe(0);
    expect(m.query).not.toHaveBeenCalled();
  });

  it('a failing read answers false for everyone and does not throw', async () => {
    const m = { query: vi.fn(async () => { throw new Error('db down'); }) };
    expect([...(await customerHighRiskMap(m as never, ['c1', 'c2'], NOW)).values()]).toEqual([false, false]);
    expect(await isCustomerHighRisk({} as never, 'c1', NOW)).toBe(false);
  });
});
