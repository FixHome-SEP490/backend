import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import type { QueryRunner } from 'typeorm';
import { AssistedBookingDrafts1799200000004 } from '../../src/database/migrations/1799200000004-AssistedBookingDrafts';

const sqlOf = async (direction: 'up' | 'down') => {
  const runner = { query: vi.fn(async (_sql: string) => []) };
  await new AssistedBookingDrafts1799200000004()[direction](runner as unknown as QueryRunner);
  return runner.query.mock.calls.map((call) => String(call[0])).join('\n').replace(/\s+/g, ' ');
};

// D2 (SM UAT closure 23/12/2026, DECISIONS_R4 D): one new table for booking drafts a service manager prepares.
describe('AssistedBookingDrafts1799200000004', () => {
  it('adds one table with row level security and leaves the personal draft tables alone', async () => {
    const sql = await sqlOf('up');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS assisted_booking_drafts');
    expect(sql).toContain('ENABLE ROW LEVEL SECURITY');
    expect(sql).not.toMatch(/(?<!assisted_)\bbooking_drafts\b|booking_draft_submit_receipts/);
    expect(sql).not.toMatch(/ALTER TABLE (support_cases|bookings|visit_groups|users)\b/i);
    expect(sql).not.toMatch(/ALTER TYPE|INSERT INTO|role_permissions/i);
  });

  it('keeps one pending draft per case, a single target once accepted, and only the customer deciding', async () => {
    const sql = await sqlOf('up');
    expect(sql).toContain("CREATE UNIQUE INDEX IF NOT EXISTS uq_assisted_booking_drafts_pending ON assisted_booking_drafts (case_id) WHERE status = 'PENDING'");
    expect(sql).toContain("(status <> 'ACCEPTED' AND booking_id IS NULL AND visit_group_id IS NULL)");
    expect(sql).toContain("status NOT IN ('ACCEPTED', 'DECLINED') OR decided_by = customer_id");
    expect(sql).toContain('octet_length(request::text) <= 65536');
    expect(sql).toContain('decision_operation_key uuid NULL CONSTRAINT uq_assisted_booking_drafts_decision UNIQUE');
  });

  it('references only tables every migration chain has (isolated suites skip some migrations)', async () => {
    const sql = await sqlOf('up');
    const targets = [...sql.matchAll(/REFERENCES (\w+)\(/g)].map((m) => m[1]);
    expect([...new Set(targets)].sort()).toEqual(['bookings', 'support_cases', 'users', 'visit_groups']);
    expect(sql).not.toMatch(/\b(reason_class|voucher_payment_links|cash_payment_intents)\b/);
  });

  it('rolls back only an empty table, and never cascades', async () => {
    const sql = await sqlOf('down');
    expect(sql.indexOf('RAISE EXCEPTION')).toBeLessThan(sql.indexOf('DROP TABLE'));
    expect(sql).not.toMatch(/CASCADE/i);
  });

  it('is released on DEV by its own script and step, and left out of the e2e replay', () => {
    expect(new AssistedBookingDrafts1799200000004().name).toBe('AssistedBookingDrafts1799200000004');
    const ci = readFileSync(resolve(__dirname, '../../.github/workflows/ci.yml'), 'utf8');
    expect(ci.indexOf('assisted-booking-drafts-dev-release.js')).toBeGreaterThan(ci.indexOf('support-case-refund-proposals-dev-release.js'));
    expect(ci.indexOf('assisted-booking-drafts-dev-release.js')).toBeLessThan(ci.indexOf('kyc-profile-review-dev'));
    expect(readFileSync(resolve(__dirname, '../app.e2e-spec.ts'), 'utf8')).toContain("'AssistedBookingDrafts1799200000004'");
  });
});
