import { QueryRunner } from 'typeorm';
import { describe, expect, it, vi } from 'vitest';
import { SmProactiveInvitationMarkers1797100000000 } from './1797100000000-SmProactiveInvitationMarkers';

const SCHEMA = 'web_accept_isolated';

describe('SmProactiveInvitationMarkers additive migration', () => {
  it('adds the manual-accept marker and the group exhaustion marker without backfilling', async () => {
    const query = vi.fn().mockResolvedValueOnce([{ target_schema: SCHEMA }]).mockResolvedValue(undefined);

    await new SmProactiveInvitationMarkers1797100000000().up({ query } as unknown as QueryRunner);

    const ddl = query.mock.calls.map(([sql]) => String(sql)).join('\n');
    expect(ddl).toContain('ALTER TABLE "web_accept_isolated"."booking_invitations"');
    expect(ddl).toContain('"manual_accept_only" boolean NOT NULL DEFAULT false');
    expect(ddl).toContain('ALTER TABLE "web_accept_isolated"."booking_invitation_groups"');
    expect(ddl).toContain('"exhausted_at" timestamptz NULL');
    expect(ddl).not.toMatch(/UPDATE\s+"web_accept_isolated"/i);
  });

  it('quotes the schema and drops only the two additive columns on rollback', async () => {
    const query = vi.fn().mockResolvedValueOnce([{ target_schema: 'schema"with"quotes' }]).mockResolvedValue(undefined);

    await new SmProactiveInvitationMarkers1797100000000().down({ query } as unknown as QueryRunner);

    const ddl = query.mock.calls.map(([sql]) => String(sql)).join('\n');
    expect(ddl).toContain('"schema""with""quotes"."booking_invitation_groups"');
    expect(ddl).toContain('DROP COLUMN "exhausted_at"');
    expect(ddl).toContain('"schema""with""quotes"."booking_invitations"');
    expect(ddl).toContain('DROP COLUMN "manual_accept_only"');
  });

  it('fails closed when the active schema cannot be resolved', async () => {
    const query = vi.fn().mockResolvedValueOnce([{ target_schema: null }]);
    await expect(new SmProactiveInvitationMarkers1797100000000().up({ query } as unknown as QueryRunner))
      .rejects.toThrow(/refusing proactive invitation migration/i);
  });
});
