import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { describe, expect, it, vi } from 'vitest';
import { PERMISSION_KEY } from '../../common/decorators';
import { ROLES_KEY } from '../../common/decorators/roles.decorator';
import { Role, SupportCaseStatus } from '../../shared/enums';
import { QuerySupportCasesDto } from './dto';
import { SupportCasesController } from './support-cases.controller';
import { SupportCasesService } from './support-cases.service';

const SM = { id: '11111111-1111-4111-8111-111111111111', role: Role.SERVICE_MANAGER };

const countService = (rows: Array<{ status: string; n: string }>, permissions = ['support:read_all', 'support:resolve']) => {
  const qb = {
    andWhere: vi.fn().mockReturnThis(), select: vi.fn().mockReturnThis(), addSelect: vi.fn().mockReturnThis(),
    groupBy: vi.fn().mockReturnThis(), getRawMany: vi.fn().mockResolvedValue(rows),
  };
  const supportRepository = { createQueryBuilder: vi.fn(() => qb), manager: { query: vi.fn(), find: vi.fn().mockResolvedValue([]) } };
  const rbac = { hasPermission: vi.fn(async (_role: string, code: string) => permissions.includes(code)) };
  const service = new SupportCasesService(supportRepository as any, {} as any, { find: vi.fn().mockResolvedValue([]) } as any,
    {} as any, {} as any, {} as any, { log: vi.fn() } as any, { get: vi.fn(() => rbac) } as any);
  return { service, qb };
};

// Web wireframe 24/12 (Hỗ trợ · tab "Hồ sơ"): four cards from one statement, same filters as the list.
describe('GET /support/cases/counts', () => {
  it('groups by status once; closed = resolved + rejected; missing statuses are real zeros', async () => {
    const { service, qb } = countService([
      { status: SupportCaseStatus.OPEN, n: '12' }, { status: SupportCaseStatus.IN_REVIEW, n: '7' },
      { status: SupportCaseStatus.RESOLVED, n: '100' },
    ]);
    const result = await service.countByStatus(plainToInstance(QuerySupportCasesDto, {}), SM);
    expect(result).toEqual({ total: 119, open: 12, inReview: 7, resolved: 100, rejected: 0, closed: 100 });
    expect(qb.groupBy).toHaveBeenCalledWith('supportCase.status');
    expect(qb.getRawMany).toHaveBeenCalledTimes(1);
  });

  it('applies the list filters but never the status filter, paging or sort', async () => {
    const { service, qb } = countService([]);
    await service.countByStatus(plainToInstance(QuerySupportCasesDto, {
      status: SupportCaseStatus.OPEN, caseType: 'warranty_dispute', unassigned: 'true', overdue: 'true', search: 'máy lạnh', page: 3, limit: 5,
    }), SM);
    const clauses = qb.andWhere.mock.calls.map(([text]) => String(text));
    expect(clauses.some((text) => text.includes('supportCase.caseType = :caseType'))).toBe(true);
    expect(clauses.some((text) => text.includes('assignedManagerId IS NULL'))).toBe(true);
    expect(clauses.some((text) => text.includes('respondBy < CURRENT_TIMESTAMP'))).toBe(true);
    expect(clauses.some((text) => text.includes('ILIKE :search'))).toBe(true);
    expect(clauses.some((text) => text.includes('supportCase.status = :status'))).toBe(false);
  });

  /** A repository holding `rows`, whose query builder really applies the clauses the filters add. */
  const store = (rows: Array<{ id: string; status: string; caseScope: string | null; supportCategory: string | null }>) => {
    const supportRepository = {
      createQueryBuilder: () => {
        let kept = [...rows];
        const qb: any = {
          andWhere: (text: string, params: any = {}) => {
            const apply: Record<string, (r: (typeof rows)[number]) => boolean> = {
              'supportCase.caseScope IS NULL': (r) => r.caseScope === null,
              'supportCase.caseScope = :caseScope': (r) => r.caseScope === params.caseScope,
              'supportCase.supportCategory = :supportCategory': (r) => r.supportCategory === params.supportCategory,
              'supportCase.status = :status': (r) => r.status === params.status,
              'supportCase.status IN (:...closedStatuses)': (r) => params.closedStatuses.includes(r.status),
            };
            if (!apply[text]) throw new Error(`unexpected clause ${text}`);
            kept = kept.filter(apply[text]);
            return qb;
          },
          getRawMany: async () => [...new Set(kept.map((r) => r.status))].map((status) => ({ status, n: String(kept.filter((r) => r.status === status).length) })),
          getManyAndCount: async () => [[], kept.length],
        };
        for (const name of ['select', 'addSelect', 'groupBy', 'orderBy', 'skip', 'take']) qb[name] = () => qb;
        return qb;
      },
      manager: { query: vi.fn().mockResolvedValue([]), find: vi.fn().mockResolvedValue([]) },
    };
    return new SupportCasesService(supportRepository as any, {} as any, { find: vi.fn().mockResolvedValue([]) } as any,
      {} as any, {} as any, {} as any, { log: vi.fn() } as any, { get: vi.fn() } as any);
  };
  const row = (id: string, status: string, caseScope: string | null = null, supportCategory: string | null = null) => ({ id, status, caseScope, supportCategory });
  const rows = [
    row('1', 'open'), row('2', 'resolved'), row('3', 'rejected'), row('4', 'resolved'),
    row('5', 'resolved', 'general', 'wallet_payment'), row('6', 'open', 'general', 'wallet_payment'), row('7', 'rejected', 'general', 'app_issue'),
    row('8', 'in_review', 'historical_appeal'), row('9', 'rejected', 'historical_appeal'),
  ];

  it.each([
    [{}, 9, 6], [{ scope: 'ORDER' }, 4, 3], [{ scope: 'GENERAL' }, 3, 2], [{ scope: 'HISTORICAL_APPEAL' }, 2, 1],
    [{ category: 'wallet_payment' }, 2, 1], [{ scope: 'GENERAL', category: 'app_issue' }, 1, 1], [{ scope: 'ORDER', category: 'app_issue' }, 0, 0],
  ])('the cards equal the lists they open for %j', async (filters, total, closed) => {
    const service = store(rows);
    const query = (extra = {}) => plainToInstance(QuerySupportCasesDto, { ...filters, ...extra });
    const counts = await service.countByStatus(query(), SM);
    expect(counts).toMatchObject({ total, closed });
    expect((await service.findAll(query(), SM)).total).toBe(counts.total);
    expect((await service.findAll(query({ statusGroup: 'closed' }), SM)).total).toBe(counts.closed);
    expect((await service.findAll(query({ status: 'open' }), SM)).total).toBe(counts.open);
    expect((await service.findAll(query({ status: 'in_review' }), SM)).total).toBe(counts.inReview);
    // The card numbers stay the same while its own list is open.
    expect(await service.countByStatus(query({ statusGroup: 'closed' }), SM)).toEqual(counts);
  });

  it('refuses status together with statusGroup on both routes, and any unknown value', async () => {
    const service = store(rows);
    const both = plainToInstance(QuerySupportCasesDto, { status: 'open', statusGroup: 'closed' });
    await expect(service.findAll(both, SM)).rejects.toMatchObject({ status: 400 });
    await expect(service.countByStatus(both, SM)).rejects.toMatchObject({ status: 400 });
    for (const bad of [{ statusGroup: 'open' }, { scope: 'general' }, { category: 'refund' }]) {
      expect(await validate(plainToInstance(QuerySupportCasesDto, bad))).toHaveLength(1);
    }
    expect(await validate(plainToInstance(QuerySupportCasesDto, { statusGroup: 'closed', scope: 'GENERAL', category: 'other' }))).toEqual([]);
  });

  it('the "Đến lượt bạn" scope needs read and resolve, exactly like the list, and is echoed', async () => {
    const { service } = countService([{ status: SupportCaseStatus.OPEN, n: '2' }]);
    await expect(service.countByStatus(plainToInstance(QuerySupportCasesDto, { actionable: 'true' }), SM))
      .resolves.toMatchObject({ open: 2, total: 2, appliedScope: 'actionable' });
    const denied = countService([], ['support:read_all']);
    await expect(denied.service.countByStatus(plainToInstance(QuerySupportCasesDto, { actionable: 'true' }), SM)).rejects.toThrow();
  });

  it('is the list route\'s sibling: service manager or admin with support:read_all, declared before :id', () => {
    expect(Reflect.getMetadata(ROLES_KEY, SupportCasesController.prototype.counts) ?? Reflect.getMetadata(ROLES_KEY, SupportCasesController))
      .toEqual([Role.SERVICE_MANAGER, Role.ADMIN]);
    expect(Reflect.getMetadata(PERMISSION_KEY, SupportCasesController.prototype.counts) ?? Reflect.getMetadata(PERMISSION_KEY, SupportCasesController))
      .toEqual(['support:read_all']);
    const names = Object.getOwnPropertyNames(SupportCasesController.prototype);
    const paths = names.map((name) => Reflect.getMetadata('path', (SupportCasesController.prototype as any)[name])).filter(Boolean);
    expect(paths.indexOf('counts')).toBeGreaterThanOrEqual(0);
    expect(paths.indexOf('counts')).toBeLessThan(paths.indexOf(':id'));
  });
});
