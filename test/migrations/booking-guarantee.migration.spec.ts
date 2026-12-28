import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import type { QueryRunner } from 'typeorm';
import { BookingGuarantee1799200000009 } from '../../src/database/migrations/1799200000009-BookingGuarantee';

const read = (path: string) => readFileSync(resolve(__dirname, '../..', path), 'utf8');

// PO 24/12/2026 (contract 09B): booking guarantee and quote disputes. Applied for real by booking-guarantee.postgres.spec.ts in CI.
describe('BookingGuarantee1799200000009', () => {
  const upSql = async () => {
    const runner = { query: vi.fn(async (_sql: string) => []) };
    await new BookingGuarantee1799200000009().up(runner as unknown as QueryRunner);
    return runner.query.mock.calls.map((call) => String(call[0])).join('\n');
  };

  it('seeds every flag OFF and never overwrites a value an admin set', async () => {
    const sql = await upSql();
    expect(sql).toContain("('booking_guarantee.enabled', 'false'");
    expect(sql).toContain("('invitation_contact.enabled', 'false'");
    expect(sql).toContain("('booking_guarantee.amount_vnd', '50000'");
    expect(sql).toContain("('booking_guarantee.cohort', 'high_risk'");
    expect(sql).toContain("('booking_guarantee.technician_share_bps', '9000'");
    expect(sql).toContain('ON CONFLICT (key) DO NOTHING');
    expect(sql).not.toMatch(/inspection_fee/);
  });

  it('is additive: no table or column goes, no existing row is rewritten', async () => {
    const sql = await upSql();
    expect(sql).not.toMatch(/DROP TABLE|DROP COLUMN|DELETE FROM|TRUNCATE/i);
    expect(sql.replace(/BEFORE UPDATE/g, '')).not.toMatch(/\bUPDATE\s+\w+\s+SET/i);
    // Every link written before this keeps the rule it was written under: with 0 taken off, the check is the old one.
    expect(sql).toContain('guarantee_vnd bigint NOT NULL DEFAULT 0');
  });

  it('the database keeps one guarantee per booking or visit and the whole amount accounted for', async () => {
    const sql = await upSql();
    expect(sql).toContain('num_nonnulls(booking_id, visit_group_id) = 1');
    expect(sql).toContain('applied_vnd + released_vnd + retained_vnd = amount_vnd');
    expect(sql).toContain('technician_share_vnd + platform_share_vnd = retained_vnd');
  });

  it('extends the voucher links only where that table exists: the private-schema e2e suites have none, or build it themselves', async () => {
    const runner = { query: vi.fn(async (_sql: string) => []) };
    await new BookingGuarantee1799200000009().down(runner as unknown as QueryRunner);
    for (const sql of [await upSql(), runner.query.mock.calls.map((call) => String(call[0])).join('\n')]) {
      const guarded = sql.match(/DO \$\$ BEGIN IF to_regclass\('voucher_payment_links'\) IS NOT NULL THEN[\s\S]*?END IF; END \$\$;/g) ?? [];
      expect(guarded).toHaveLength(1);
      expect(guarded[0]).toMatch(/ALTER TABLE voucher_payment_links/);
      expect(sql.replace(guarded[0], '')).not.toMatch(/ALTER TABLE voucher_payment_links/);
    }
    // The hand-built table has every column the entity reads.
    const suite = read('test/app.e2e-spec.ts');
    const table = suite.slice(suite.indexOf('voucher_payment_links ('), suite.indexOf(')', suite.indexOf("guarantee_allocations")));
    expect(table).toContain('guarantee_vnd bigint NOT NULL DEFAULT 0');
    expect(table).toContain('guarantee_allocations jsonb NOT NULL');
    expect(read('src/database/booking-guarantee-dev-release.ts')).toContain('guarantee_allocations');
  });

  it('is released on DEV by its own step before the KYC preflight, left out of the e2e replay, and its PG gate runs in CI', () => {
    const ci = read('.github/workflows/ci.yml');
    const release = ci.indexOf('booking-guarantee-dev-release.js');
    expect(release).toBeGreaterThan(ci.indexOf('contact-reveal-permissions-dev-release.js'));
    expect(release).toBeLessThan(ci.lastIndexOf('kyc-profile-review-dev-release.js'));
    expect(ci).toContain('BOOKING_GUARANTEE_DEV_RELEASE=1');
    expect(ci).toContain('src/modules/booking-guarantee/booking-guarantee.postgres.spec.ts');
    expect(ci).toContain("BOOKING_GUARANTEE_ISOLATED_PG: '1'");
    expect(read('test/app.e2e-spec.ts')).toContain("'BookingGuarantee1799200000009'");
  });
});
