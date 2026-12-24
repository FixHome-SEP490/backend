import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import type { QueryRunner } from 'typeorm';
import { ContactRevealPermissions1799200000008 } from '../../src/database/migrations/1799200000008-ContactRevealPermissions';

const read = (path: string) => readFileSync(resolve(__dirname, '../..', path), 'utf8');

// D4 (SM UAT closure 23/12/2026): two codes granted per account only, off by default.
describe('ContactRevealPermissions1799200000008', () => {
  it('adds the two codes, grants them to no role and changes no table', async () => {
    const runner = { query: vi.fn(async (_sql: string) => []) };
    await new ContactRevealPermissions1799200000008().up(runner as unknown as QueryRunner);
    const sql = runner.query.mock.calls.map((call) => String(call[0])).join('\n');
    expect(sql).toContain("'user:reveal_customer_contact'");
    expect(sql).toContain("'user:reveal_technician_contact'");
    expect(sql).not.toMatch(/role_permissions|user_scopes|ALTER|CREATE|DROP|DELETE/i);
    expect(read('src/database/seeds/seed-rbac.ts')).not.toContain('user:reveal_');
  });

  it('is released on DEV by its own script and step, left out of the e2e replay, and its PG gate runs in CI', () => {
    const ci = read('.github/workflows/ci.yml');
    expect(ci.indexOf('contact-reveal-permissions-dev-release.js')).toBeGreaterThan(ci.indexOf('refund-admin-approval-dev-release.js'));
    expect(ci).toContain('src/modules/technicians/contact-reveal.postgres.spec.ts');
    expect(read('test/app.e2e-spec.ts')).toContain("'ContactRevealPermissions1799200000008'");
  });
});
