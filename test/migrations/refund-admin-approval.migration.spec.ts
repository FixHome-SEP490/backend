import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import type { QueryRunner } from 'typeorm';
import { RefundAdminApproval1799200000007 } from '../../src/database/migrations/1799200000007-RefundAdminApproval';

const sqlOf = async (direction: 'up' | 'down') => {
  const runner = { query: vi.fn(async (_sql: string) => []) };
  await new RefundAdminApproval1799200000007()[direction](runner as unknown as QueryRunner);
  return runner.query.mock.calls.map((call) => String(call[0])).join('\n').replace(/\s+/g, ' ');
};

// PO 24/12/2026: a service manager proposes a wallet refund, an admin approves it.
describe('RefundAdminApproval1799200000007', () => {
  it('grants refund:approve to the admin role only, and can run twice', async () => {
    const sql = await sqlOf('up');
    expect(sql).toContain("WHERE r.code = 'admin' AND p.code = 'refund:approve' ON CONFLICT DO NOTHING");
    expect(sql).toContain('ON CONFLICT (code) DO NOTHING');
    expect(sql).toContain("r.code <> 'admin' AND p.code = 'refund:approve'");
  });

  it('changes no table and leaves the account settings and the proposals as they are', async () => {
    for (const direction of ['up', 'down'] as const) {
      expect(await sqlOf(direction)).not.toMatch(/user_scopes|support_case|ALTER|CREATE|DROP|TRUNCATE/i);
    }
  });

  it('is released on DEV by its own script and step before KYC, left out of the e2e replay, and seeded for a fresh database', () => {
    const read = (path: string) => readFileSync(resolve(__dirname, '../..', path), 'utf8');
    const ci = read('.github/workflows/ci.yml');
    const step = ci.indexOf('refund-admin-approval-dev-release.js');
    expect(step).toBeGreaterThan(ci.indexOf('quote-report-permission-dev-release.js'));
    expect(ci).toContain('src/modules/support-cases/refund-admin-approval.postgres.spec.ts');
    expect(read('test/app.e2e-spec.ts')).toContain("'RefundAdminApproval1799200000007'");
    expect(read('src/database/seeds/seed-rbac.ts').match(/'refund:approve'/g)).toHaveLength(2);
  });
});
