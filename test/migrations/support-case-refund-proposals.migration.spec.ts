import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import type { QueryRunner } from 'typeorm';
import { SupportCaseRefundProposals1799200000003 } from '../../src/database/migrations/1799200000003-SupportCaseRefundProposals';

const sqlOf = async (direction: 'up' | 'down') => {
  const runner = { query: vi.fn(async (_sql: string) => []) };
  await new SupportCaseRefundProposals1799200000003()[direction](runner as unknown as QueryRunner);
  return runner.query.mock.calls.map((call) => String(call[0])).join('\n').replace(/\s+/g, ' ');
};

// D3 (SM UAT closure 23/12/2026, DECISIONS_R4 C): one new table for two-person wallet refunds.
describe('SupportCaseRefundProposals1799200000003', () => {
  it('adds one table with row level security and changes nothing existing', async () => {
    const sql = await sqlOf('up');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS support_case_refund_proposals');
    expect(sql).toContain('ENABLE ROW LEVEL SECURITY');
    expect(sql).not.toMatch(/ALTER TABLE (support_cases|invoices|service_orders|users|customer_wallet_transactions)\b/i);
    expect(sql).not.toMatch(/ALTER TYPE|INSERT INTO|role_permissions/i);
  });

  it('keeps one pending and one executed proposal per case, four eyes on every decision, and a positive ordinary refund', async () => {
    const sql = await sqlOf('up');
    expect(sql).toContain("CREATE UNIQUE INDEX IF NOT EXISTS uq_support_case_refund_proposals_pending ON support_case_refund_proposals (case_id) WHERE status = 'PENDING'");
    expect(sql).toContain("CREATE UNIQUE INDEX IF NOT EXISTS uq_support_case_refund_proposals_executed ON support_case_refund_proposals (case_id) WHERE status = 'EXECUTED'");
    expect(sql).toContain("status NOT IN ('EXECUTED', 'REJECTED', 'FAILED') OR (decided_by IS NOT NULL AND decided_by <> proposed_by)");
    expect(sql).toContain('(funded = (gross_refund_vnd IS NOT NULL)) AND (funded OR amount_vnd > 0)');
  });

  it('references only tables every migration chain has (isolated suites skip some migrations)', async () => {
    const sql = await sqlOf('up');
    const targets = [...sql.matchAll(/REFERENCES (\w+)\(/g)].map((m) => m[1]);
    expect([...new Set(targets)].sort()).toEqual(['customer_wallet_transactions', 'invoices', 'service_orders', 'support_cases', 'users']);
    expect(sql).not.toMatch(/\b(reason_class|voucher_payment_links|voucher_funding_entries)\b/);
  });

  it('rolls back only an empty table, and never cascades', async () => {
    const sql = await sqlOf('down');
    expect(sql.indexOf('RAISE EXCEPTION')).toBeLessThan(sql.indexOf('DROP TABLE'));
    expect(sql).not.toMatch(/CASCADE/i);
  });

  it('is released on DEV by its own script and step, and left out of the e2e replay', () => {
    expect(new SupportCaseRefundProposals1799200000003().name).toBe('SupportCaseRefundProposals1799200000003');
    const ci = readFileSync(resolve(__dirname, '../../.github/workflows/ci.yml'), 'utf8');
    expect(ci.indexOf('support-case-refund-proposals-dev-release.js')).toBeGreaterThan(ci.indexOf('support-case-scope-dev-release.js'));
    expect(readFileSync(resolve(__dirname, '../app.e2e-spec.ts'), 'utf8')).toContain("'SupportCaseRefundProposals1799200000003'");
  });
});
