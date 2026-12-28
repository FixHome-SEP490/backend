import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import type { QueryRunner } from 'typeorm';
import { AssistedDraftChat1799600000000 } from '../../src/database/migrations/1799600000000-AssistedDraftChat';
import { effectivePermissions } from '../../src/modules/rbac/rbac.service';

// request 27/12/2026: draft cards in the support chat; preparing a draft is a service manager default.
describe('AssistedDraftChat1799600000000', () => {
  it('adds one nullable column and grants the code to service managers only, and can run twice', async () => {
    const runner = { query: vi.fn(async (_sql: string) => []) };
    await new AssistedDraftChat1799600000000().up(runner as unknown as QueryRunner);
    const sql = runner.query.mock.calls.map((call) => String(call[0])).join('\n').replace(/\s+/g, ' ');
    expect(sql).toContain('ADD COLUMN IF NOT EXISTS assisted_draft_id uuid REFERENCES assisted_booking_drafts(id) ON DELETE SET NULL');
    expect(sql).toContain("WHERE r.code = 'service_manager' AND p.code = 'booking:draft_assist' ON CONFLICT DO NOTHING");
    expect(sql).not.toMatch(/user_scopes|DROP|TRUNCATE|DELETE FROM/i);
  });

  it('is released on DEV by its own step before KYC, left out of the e2e replay, and seeded for a fresh database', () => {
    const read = (path: string) => readFileSync(resolve(__dirname, '../..', path), 'utf8');
    const ci = read('.github/workflows/ci.yml');
    expect(ci.indexOf('assisted-draft-chat-dev-release.js')).toBeGreaterThan(ci.indexOf('assisted-booking-drafts-dev-release.js'));
    expect(ci.indexOf('assisted-draft-chat-dev-release.js')).toBeLessThan(ci.indexOf('kyc-profile-review-dev-release.js'));
    expect(read('test/app.e2e-spec.ts')).toContain("'AssistedDraftChat1799600000000'");
    expect(read('src/database/seeds/seed-rbac.ts').match(/'booking:draft_assist'/g)).toHaveLength(2);
  });

  it('comes from the role, and an account an admin switched off stays off', () => {
    const role = new Set(['booking:draft_assist']);
    expect(effectivePermissions('service_manager', role, null).has('booking:draft_assist')).toBe(true);
    expect(effectivePermissions('service_manager', role, { 'booking:draft_assist': false }).has('booking:draft_assist')).toBe(false);
  });
});
