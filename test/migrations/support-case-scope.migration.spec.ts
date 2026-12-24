import { describe, expect, it, vi } from 'vitest';
import type { QueryRunner } from 'typeorm';
import { SupportCaseScope1799200000002 } from '../../src/database/migrations/1799200000002-SupportCaseScope';

const sqlOf = async (direction: 'up' | 'down') => {
  const runner = { query: vi.fn(async (_sql: string) => []) };
  await new SupportCaseScope1799200000002()[direction](runner as unknown as QueryRunner);
  return runner.query.mock.calls.map((call) => String(call[0])).join('\n').replace(/\s+/g, ' ');
};

// N01 + L03 (SM UAT closure 23/12/2026, DECISIONS_R4 E9): one additive scope for general cases and historical appeals.
describe('SupportCaseScope1799200000002', () => {
  it('adds three nullable columns and no enum value, table, permission or role grant', async () => {
    const sql = await sqlOf('up');
    expect(sql).toContain('ADD COLUMN IF NOT EXISTS case_scope varchar(24) NULL');
    expect(sql).toContain('ADD COLUMN IF NOT EXISTS support_category varchar(32) NULL');
    expect(sql).toContain('ADD COLUMN IF NOT EXISTS request_fingerprint char(64) NULL');
    expect(sql).not.toMatch(/ALTER TYPE|CREATE TABLE|INSERT INTO|permissions|role_permissions|UPDATE support_cases/i);
  });

  it('allows only the two scopes, a category only on general cases, and the shape of each', async () => {
    const sql = await sqlOf('up');
    expect(sql).toContain("CHECK (case_scope IS NULL OR case_scope IN ('general', 'historical_appeal'))");
    // CI 886: isolated suites skip TechnicianResponsibility1793293200001, so the CHECKs name only columns every chain has.
    for (const column of ['reason_class', 'reason_code', 'responsibility', 'liable_party', 'voucher_gross_refund_vnd']) {
      expect(sql).not.toMatch(new RegExp(`\\b${column}\\b`));
    }
    expect(sql).toContain("(case_scope IS DISTINCT FROM 'general' AND support_category IS NULL)");
    expect(sql).toContain("support_category IN ('account_login', 'profile_kyc', 'app_issue', 'wallet_payment', 'booking_help', 'other')");
    // General: no booking, no order, at most one party, always a request id and fingerprint.
    expect(sql).toMatch(/ck_support_cases_general_shape CHECK \(case_scope IS DISTINCT FROM 'general' OR \( case_type = 'other' AND booking_id IS NULL AND service_order_id IS NULL AND num_nonnulls\(customer_id, technician_id\) <= 1 AND request_id IS NOT NULL AND request_fingerprint IS NOT NULL/);
    // Appeal: never a customer party and never a booking (E7), always an order.
    expect(sql).toMatch(/ck_support_cases_appeal_shape CHECK \(case_scope IS DISTINCT FROM 'historical_appeal' OR \( case_type = 'cancellation_review' AND customer_id IS NULL AND booking_id IS NULL AND service_order_id IS NOT NULL/);
  });

  it('bounds open appeals per order and technician in the database (E4) and indexes general cases per owner', async () => {
    const sql = await sqlOf('up');
    expect(sql).toContain("CREATE UNIQUE INDEX IF NOT EXISTS uq_support_cases_open_historical_appeal ON support_cases (service_order_id, technician_id) WHERE case_scope = 'historical_appeal' AND status IN ('open', 'in_review')");
    expect(sql).toContain("CREATE INDEX IF NOT EXISTS ix_support_cases_general_owner ON support_cases (created_by_user_id, status) WHERE case_scope = 'general'");
  });

  it('rolls back only when no scoped case exists, and never cascades', async () => {
    const sql = await sqlOf('down');
    expect(sql.indexOf('RAISE EXCEPTION')).toBeLessThan(sql.indexOf('DROP INDEX'));
    expect(sql).toContain('WHERE case_scope IS NOT NULL');
    expect(sql).not.toMatch(/CASCADE/i);
    for (const name of ['case_scope', 'support_category', 'request_fingerprint']) expect(sql).toContain(`DROP COLUMN IF EXISTS ${name}`);
  });

  it('keeps the name the dev release records', () => {
    expect(new SupportCaseScope1799200000002().name).toBe('SupportCaseScope1799200000002');
  });
});
