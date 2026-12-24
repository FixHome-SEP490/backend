import { describe, expect, it, vi } from 'vitest';
import { Role } from '../../shared/enums';
import { RbacService } from '../rbac/rbac.service';
import { ProfileReviewService } from '../technician-office-visits/profile-review.service';
import { NEEDS_ACTION_SQL } from '../service-orders/warranty-needs-action';
import { SupportInboxService } from './support-inbox.service';

const SM = { id: 'sm-1', role: Role.SERVICE_MANAGER };

const makeService = (permissions: string[]) => {
  const queries: string[] = [];
  const dataSource = {
    query: vi.fn(async (sql: string) => {
      queries.push(sql);
      return /FROM warranty_claims claim/.test(sql) ? [{ total: 7 }] : [{ total: 0 }];
    }),
  };
  const rbac = { hasPermission: vi.fn(async (_role: string, code: string) => permissions.includes(code)) };
  const reviews = { scanAll: vi.fn(async () => []) };
  const moduleRef = {
    get: vi.fn((token: unknown) => {
      if (token === RbacService) return rbac;
      if (token === ProfileReviewService) return reviews;
      throw new Error('unknown provider');
    }),
  };
  return { service: new SupportInboxService(dataSource as any, moduleRef as any), queries };
};

describe('L05 inbox badge for warranty claims', () => {
  it('counts exactly the needs_action predicate of the warranty queue, with the technician join it needs', async () => {
    const { service, queries } = makeService(['support:read_all']);

    const summary = await service.workSummary(SM);

    expect(summary.counters.pendingWarrantyClaims).toEqual({ state: 'ok', count: 7 });
    const badge = queries.filter((sql) => /FROM warranty_claims claim/.test(sql));
    expect(badge).toEqual([
      `SELECT count(*)::int AS total FROM warranty_claims claim LEFT JOIN users technician ON technician.id = claim.technician_id WHERE ${NEEDS_ACTION_SQL}`,
    ]);
    // The badge follows the shared rules, including the legacy agreed branch and the closed-claim guard.
    expect(badge[0]).toContain(`claim.awaiting_prompt IS NULL`);
    expect(badge[0]).toContain(`claim.status NOT IN ('resolved', 'rejected')`);
  });

  it('hides the badge from a role without support:read_all and runs no warranty query', async () => {
    const { service, queries } = makeService([]);

    const summary = await service.workSummary(SM);

    expect(summary.counters.pendingWarrantyClaims).toEqual({ state: 'hidden' });
    expect(queries.some((sql) => /FROM warranty_claims/.test(sql))).toBe(false);
  });
});
