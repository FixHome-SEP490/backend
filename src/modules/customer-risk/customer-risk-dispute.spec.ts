import { describe, expect, it, vi } from 'vitest';
import { customerHighRiskAfterOverride, customerHighRiskMap, customerRiskDetail, DISPUTE_FINAL_CASE_STATUSES } from './customer-risk';

/**
 * An INSPECTION invoice the customer disputes (a support case they opened on its service order, not final yet) is not
 * a debt. The database applies it with a NOT EXISTS inside the invoice read; here a fake database applies the same
 * rule to fixtures, driven by the parameters the read sends, so the three cases are checked end to end.
 * test/customer-risk-dispute.e2e-spec.ts runs the very statement on PostgreSQL.
 */
const NOW = new Date('2026-12-24T12:00:00.000Z');
const issued = new Date(NOW.getTime() - 30 * 3_600_000).toISOString();

interface Case { serviceOrderId: string; createdBy: string; status: string }
interface Invoice { customerId: string; serviceOrderId: string }

function database(invoices: Invoice[], cases: Case[]) {
  return {
    query: vi.fn(async (sql: string, params: unknown[] = []): Promise<any> => {
      if (sql.includes('FROM invoices')) {
        // The clause under test must be there, correlated on the invoice's order and on the customer who opened it.
        if (!/NOT EXISTS \(SELECT 1 FROM support_cases sc\s+WHERE sc.service_order_id = i.service_order_id AND sc.created_by_user_id = b.customer_id\s+AND NOT \(sc.status::text = ANY\(\$6::text\[\]\)\)\)/.test(sql)) {
          throw new Error('dispute clause missing');
        }
        const final = params[5] as string[];
        return invoices
          .filter((inv) => !cases.some((c) => c.serviceOrderId === inv.serviceOrderId && c.createdBy === inv.customerId && !final.includes(c.status)))
          .map((inv) => ({ customerId: inv.customerId, issuedAt: issued, serviceOrderId: inv.serviceOrderId }));
      }
      if (sql.includes('FROM users')) return [{ id: 'c1', points: 100 }];
      return [];
    }),
  };
}

const invoice: Invoice = { customerId: 'c1', serviceOrderId: 'so-1' };

describe('disputed inspection fee is not a debt (rule 1)', () => {
  it('final statuses come from the real enum: resolved and rejected; open and in_review are still a dispute', () => {
    expect(DISPUTE_FINAL_CASE_STATUSES).toEqual(['resolved', 'rejected']);
  });

  it.each(['open', 'in_review'])('a %s case of the customer on the same order: not counted', async (status) => {
    const db = database([invoice], [{ serviceOrderId: 'so-1', createdBy: 'c1', status }]);
    expect((await customerHighRiskMap(db as never, ['c1'], NOW)).get('c1')).toBe(false);
    expect((await customerHighRiskAfterOverride(db as never, ['c1'], NOW)).get('c1')).toBe(false);
    const detail = await customerRiskDetail(db as never, 'c1', NOW);
    expect(detail.reasons.map((r) => r.code)).not.toContain('INSPECTION_FEE_OVERDUE');
  });

  it.each(['resolved', 'rejected'])('a %s case: the unpaid fee counts again, from its issued_at', async (status) => {
    const db = database([invoice], [{ serviceOrderId: 'so-1', createdBy: 'c1', status }]);
    expect((await customerHighRiskMap(db as never, ['c1'], NOW)).get('c1')).toBe(true);
    expect((await customerHighRiskAfterOverride(db as never, ['c1'], NOW)).get('c1')).toBe(true);
    const detail = await customerRiskDetail(db as never, 'c1', NOW);
    expect(detail.reasons).toContainEqual(expect.objectContaining({ code: 'INSPECTION_FEE_OVERDUE', count: 1, refId: 'so-1' }));
  });

  it('an open case on another order does not cover this invoice', async () => {
    const db = database([invoice], [{ serviceOrderId: 'so-2', createdBy: 'c1', status: 'open' }]);
    expect((await customerHighRiskMap(db as never, ['c1'], NOW)).get('c1')).toBe(true);
    const detail = await customerRiskDetail(db as never, 'c1', NOW);
    expect(detail.reasons).toContainEqual(expect.objectContaining({ code: 'INSPECTION_FEE_OVERDUE', count: 1 }));
  });

  it('an open case someone else opened (staff, technician) does not cover it', async () => {
    const db = database([invoice], [{ serviceOrderId: 'so-1', createdBy: 'staff-1', status: 'open' }]);
    expect((await customerHighRiskMap(db as never, ['c1'], NOW)).get('c1')).toBe(true);
  });

  it('stays one invoice read for many customers (no query per customer)', async () => {
    const db = database([invoice, { customerId: 'c2', serviceOrderId: 'so-9' }], []);
    await customerHighRiskMap(db as never, ['c1', 'c2'], NOW);
    expect(db.query.mock.calls.filter(([sql]) => String(sql).includes('FROM invoices'))).toHaveLength(1);
  });
});
