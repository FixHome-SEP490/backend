import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import type { QueryRunner } from 'typeorm';
import { QuoteDisputeTarget1799700000000 } from '../../src/database/migrations/1799700000000-QuoteDisputeTarget';

const sqlOf = async (step: 'up' | 'down') => {
  const runner = { query: vi.fn(async (_sql: string) => []) };
  await new QuoteDisputeTarget1799700000000()[step](runner as unknown as QueryRunner);
  return runner.query.mock.calls.map((call) => String(call[0])).join('\n').replace(/\s+/g, ' ');
};

// request 27/12/2026 (SM-03): one dispute table, two targets.
describe('QuoteDisputeTarget1799700000000', () => {
  it('keeps every existing row an initial quotation, requires exactly one target and one dispute per additional cost', async () => {
    const sql = await sqlOf('up');
    expect(sql).toContain("target_type varchar(24) NOT NULL DEFAULT 'INITIAL_QUOTATION'");
    expect(sql).toContain('ALTER COLUMN quotation_id DROP NOT NULL');
    expect(sql).toContain('UNIQUE (additional_cost_request_id)');
    expect(sql).toContain("target_type = 'INITIAL_QUOTATION' AND quotation_id IS NOT NULL AND additional_cost_request_id IS NULL");
    expect(sql).toContain("target_type = 'ADDITIONAL_COST' AND additional_cost_request_id IS NOT NULL AND quotation_id IS NULL");
    expect(sql).not.toMatch(/UPDATE |DELETE FROM|TRUNCATE|DROP TABLE|DROP COLUMN/i);
  });

  it('refuses to roll back over an additional cost dispute', async () => {
    const sql = await sqlOf('down');
    expect(sql.indexOf('RAISE EXCEPTION')).toBeLessThan(sql.indexOf('SET NOT NULL'));
  });

  it('is released on DEV by its own step before KYC and left out of the e2e replay', () => {
    const read = (path: string) => readFileSync(resolve(__dirname, '../..', path), 'utf8');
    const ci = read('.github/workflows/ci.yml');
    expect(ci.indexOf('quote-dispute-target-dev-release.js')).toBeGreaterThan(ci.indexOf('booking-guarantee-dev-release.js'));
    expect(ci.indexOf('quote-dispute-target-dev-release.js')).toBeLessThan(ci.indexOf('kyc-profile-review-dev-release.js'));
    expect(read('test/app.e2e-spec.ts')).toContain("'QuoteDisputeTarget1799700000000'");
  });
});
