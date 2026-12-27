import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import type { QueryRunner } from 'typeorm';
import { SupportCaseChatImages1799800000000 } from '../../src/database/migrations/1799800000000-SupportCaseChatImages';

// SM-04 (SM UAT 27/12/2026): photos in the support chat.
describe('SupportCaseChatImages1799800000000', () => {
  const run = async (direction: 'up' | 'down') => {
    const runner = { query: vi.fn(async (_sql: string) => []) };
    await new SupportCaseChatImages1799800000000()[direction](runner as unknown as QueryRunner);
    return runner.query.mock.calls.map((call) => String(call[0])).join('\n').replace(/\s+/g, ' ');
  };

  it('adds nullable columns only and can run twice', async () => {
    const sql = await run('up');
    expect(sql.match(/ADD COLUMN IF NOT EXISTS attachment_(kind|ref|mime|size) [a-z0-9()]+ NULL/g)).toHaveLength(4);
    expect(sql).not.toMatch(/ADD COLUMN (?!IF NOT EXISTS)/);
    expect(sql.indexOf('DROP CONSTRAINT IF EXISTS ck_support_case_messages_attachment')).toBeLessThan(
      sql.indexOf('ADD CONSTRAINT ck_support_case_messages_attachment'));
    expect(sql).not.toMatch(/DROP COLUMN|DROP TABLE|TRUNCATE|DELETE FROM|UPDATE /i);
    // Photos only.
    expect(sql).toContain("attachment_kind = 'image'");
    expect(sql).not.toContain('video');
  });

  it('goes back without failing on a table that never had the columns', async () => {
    const sql = await run('down');
    expect(sql.match(/DROP COLUMN IF EXISTS attachment_(kind|ref|mime|size)/g)).toHaveLength(4);
    expect(sql).toContain('DROP CONSTRAINT IF EXISTS ck_support_case_messages_attachment');
  });

  it('is released on DEV by its own step before KYC and left out of the e2e replay', () => {
    const read = (path: string) => readFileSync(resolve(__dirname, '../..', path), 'utf8');
    const ci = read('.github/workflows/ci.yml');
    const step = ci.indexOf('SUPPORT_CASE_CHAT_IMAGES_DEV_RELEASE=1 backend node dist/database/support-case-chat-images-dev-release.js');
    expect(step).toBeGreaterThan(ci.indexOf('assisted-draft-chat-dev-release.js'));
    expect(step).toBeLessThan(ci.indexOf('kyc-profile-review-dev-release.js'));
    expect(read('test/app.e2e-spec.ts')).toContain("'SupportCaseChatImages1799800000000'");
  });
});
