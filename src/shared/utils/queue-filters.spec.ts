import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { describe, expect, it, vi } from 'vitest';
import { QueryCustomerVerificationsDto } from '../../modules/customer-verifications/dto/customer-verification.dto';
import { CustomerVerificationsService } from '../../modules/customer-verifications/customer-verifications.service';
import { ProfileReviewListQueryDto } from '../../modules/technician-office-visits/dto/office-visit.dto';
import { AdminProfileReviewsController } from '../../modules/technician-office-visits/office-visit.controllers';
import { ProfileReviewService } from '../../modules/technician-office-visits/profile-review.service';
import { QuerySkillVerificationsDto } from '../../modules/technician-skill-verifications/dto/query-skill-verifications.dto';
import { TechnicianSkillVerificationsService } from '../../modules/technician-skill-verifications/technician-skill-verifications.service';
import { QueryVerificationsDto } from '../../modules/technician-verifications/dto/query-verifications.dto';
import { TechnicianVerificationsService } from '../../modules/technician-verifications/technician-verifications.service';
import { applyDateRange, applyPersonSearch } from './queue-filters';

/** Chainable query builder that records every where clause with its parameters. */
function recorder(rows: unknown[] = [], total = 0) {
  const wheres: Array<{ sql: string; params?: Record<string, unknown> }> = [];
  const calls: Record<string, unknown[]> = {};
  const qb: Record<string, unknown> = {};
  const chain = (name: string) => (...args: unknown[]) => { calls[name] = args; return qb; };
  for (const name of ['leftJoinAndSelect', 'orderBy', 'addOrderBy', 'skip', 'take']) qb[name] = vi.fn(chain(name));
  qb.where = vi.fn((sql: string, params?: Record<string, unknown>) => { wheres.push({ sql, params }); return qb; });
  qb.andWhere = vi.fn((sql: string, params?: Record<string, unknown>) => { wheres.push({ sql, params }); return qb; });
  qb.getManyAndCount = vi.fn(async () => [rows, total]);
  qb.getMany = vi.fn(async () => rows);
  qb.getCount = vi.fn(async () => total);
  return { qb, wheres, calls };
}
const sqlOf = (wheres: Array<{ sql: string }>) => wheres.map((w) => w.sql).join(' AND ');
const paramsOf = (wheres: Array<{ params?: Record<string, unknown> }>) => Object.assign({}, ...wheres.map((w) => w.params ?? {}));

const FROM = '2026-12-22T17:00:00.000Z'; // 23/12 00:00 Vietnam time
const TO = '2026-12-23T17:00:00.000Z';

describe('FINAL F09 queue filter DTOs', () => {
  const cases = [
    ['technician verifications', QueryVerificationsDto],
    ['skill verifications', QuerySkillVerificationsDto],
    ['customer verifications', QueryCustomerVerificationsDto],
    ['profile reviews', ProfileReviewListQueryDto],
  ] as const;

  it.each(cases)('%s: accepts search and ISO bounds, refuses a bound that is not ISO 8601', async (_name, Dto) => {
    expect(await validate(plainToInstance(Dto as never, { search: 'Nguyễn 0901', dateFrom: FROM, dateTo: TO }) as object)).toEqual([]);
    const bad = await validate(plainToInstance(Dto as never, { dateFrom: '23/12/2026', dateTo: 'yesterday' }) as object);
    expect(bad.map((e) => e.property).sort()).toEqual(['dateFrom', 'dateTo']);
  });

  it('profile reviews: page and limit are optional numbers, limit at most 200; nothing sent stays undefined', async () => {
    const none = plainToInstance(ProfileReviewListQueryDto, {});
    expect(none.page).toBeUndefined();
    expect(none.limit).toBeUndefined();
    const paged = plainToInstance(ProfileReviewListQueryDto, { page: '2', limit: '50', stage: 'profile_review' });
    expect(await validate(paged)).toEqual([]);
    expect(paged).toMatchObject({ page: 2, limit: 50 });
    expect((await validate(plainToInstance(ProfileReviewListQueryDto, { limit: '201' }))).map((e) => e.property)).toEqual(['limit']);
  });
});

describe('FINAL F09 query helpers', () => {
  it('searches the quoted user alias by name, email and phone, and escapes LIKE wildcards', () => {
    const { qb, wheres } = recorder();
    applyPersonSearch(qb as never, 'user', '50%_a');
    expect(wheres[0].sql).toContain('"user".full_name');
    expect(wheres[0].sql).toContain('"user".email');
    expect(wheres[0].params).toMatchObject({ folded: '%50\\%\\_a%' });
    const phone = recorder();
    applyPersonSearch(phone.qb as never, 'technician', '+84 90 123 4567');
    expect(phone.wheres[0].sql).toContain('"technician".phone_number');
    expect(phone.wheres[0].params).toMatchObject({ phoneDigits: '%0901234567%' });
  });

  it('lower bound inclusive, upper bound exclusive; nothing sent adds nothing', () => {
    const { qb, wheres } = recorder();
    applyDateRange(qb as never, 'v.submitted_at', { dateFrom: FROM, dateTo: TO });
    expect(wheres.map((w) => w.sql)).toEqual(['v.submitted_at >= :qfDateFrom', 'v.submitted_at < :qfDateTo']);
    expect(paramsOf(wheres)).toEqual({ qfDateFrom: new Date(FROM), qfDateTo: new Date(TO) });
    const empty = recorder();
    applyPersonSearch(empty.qb as never, 'user', '   ');
    applyDateRange(empty.qb as never, 'v.submitted_at', {});
    expect(empty.wheres).toEqual([]);
  });
});

describe('FINAL F09 queues filter on the server, and the total counts the same filter', () => {
  it('technician verifications: by technician and submitted date', async () => {
    const { qb, wheres } = recorder([], 7);
    const service = Object.assign(Object.create(TechnicianVerificationsService.prototype), {
      verificationRepository: { createQueryBuilder: () => qb } }) as TechnicianVerificationsService;
    const dto = plainToInstance(QueryVerificationsDto, { status: 'pending', search: 'An', dateFrom: FROM, dateTo: TO });
    const result = await service.findAll(dto);
    expect(sqlOf(wheres)).toContain('"technician".full_name');
    expect(sqlOf(wheres)).toContain('v.submitted_at >= :qfDateFrom');
    expect(sqlOf(wheres)).toContain('v.submitted_at < :qfDateTo');
    expect(result.meta.total).toBe(7);
  });

  it('technician verifications: no filter sent, only the status clause as before', async () => {
    const { qb, wheres } = recorder();
    const service = Object.assign(Object.create(TechnicianVerificationsService.prototype), {
      verificationRepository: { createQueryBuilder: () => qb } }) as TechnicianVerificationsService;
    await service.findAll(plainToInstance(QueryVerificationsDto, { status: 'pending' }));
    expect(wheres.map((w) => w.sql)).toEqual(['v.status = :status']);
  });

  it('skill verifications: by technician and submitted date', async () => {
    const { qb, wheres } = recorder([], 3);
    const service = Object.assign(Object.create(TechnicianSkillVerificationsService.prototype), {
      verificationRepo: { createQueryBuilder: () => qb } }) as TechnicianSkillVerificationsService;
    (service as unknown as { withHistory: (x: unknown[]) => Promise<unknown[]> }).withHistory = async (x) => x;
    const result = await service.findAll(plainToInstance(QuerySkillVerificationsDto, { search: '0901234567', dateFrom: FROM }));
    expect(sqlOf(wheres)).toContain('"user".phone_number');
    expect(sqlOf(wheres)).toContain('v.submitted_at >= :qfDateFrom');
    expect(sqlOf(wheres)).not.toContain(':qfDateTo');
    expect(result.meta.total).toBe(3);
  });

  it('customer verifications: the existing search plus the submitted date range', async () => {
    const { qb, wheres } = recorder([], 0);
    const service = Object.assign(Object.create(CustomerVerificationsService.prototype), {
      verificationRepo: { createQueryBuilder: () => qb } }) as CustomerVerificationsService;
    await service.list(plainToInstance(QueryCustomerVerificationsDto, { dateFrom: FROM, dateTo: TO }));
    expect(wheres.map((w) => w.sql)).toEqual(['v.submitted_at >= :qfDateFrom', 'v.submitted_at < :qfDateTo']);
  });

  const reviews = (qb: unknown) => {
    const service = Object.assign(Object.create(ProfileReviewService.prototype), {
      profiles: { createQueryBuilder: () => qb },
    }) as ProfileReviewService;
    (service as unknown as { rowsFor: (p: Array<{ userId: string; stage?: string }>) => Promise<unknown[]> }).rowsFor =
      async (profiles) => profiles.map((p) => ({ technicianId: p.userId, stage: p.stage ?? 'profile_review' }));
    return service;
  };

  it('profile reviews: without page/limit the old array, filtered; with them the envelope whose total uses the same query', async () => {
    const old = recorder([{ userId: 't1' }]);
    const controller = new AdminProfileReviewsController(reviews(old.qb));
    expect(await controller.list(plainToInstance(ProfileReviewListQueryDto, { search: 'An', dateTo: TO }))).toEqual([{ technicianId: 't1', stage: 'profile_review' }]);
    expect(sqlOf(old.wheres)).toContain('"user".full_name');
    expect(sqlOf(old.wheres)).toContain('p.identity_verified_at < :qfDateTo');
    expect(old.calls.take).toEqual([200]);

    const paged = recorder([{ userId: 't2' }], 41);
    const result = await new AdminProfileReviewsController(reviews(paged.qb))
      .list(plainToInstance(ProfileReviewListQueryDto, { page: '3', limit: '20', search: 'An', dateFrom: FROM }));
    expect(result).toEqual({ data: [{ technicianId: 't2', stage: 'profile_review' }],
      meta: { total: 41, page: 3, limit: 20, totalPages: 3, complete: true } });
    expect(paged.calls.skip).toEqual([40]);
    expect(paged.calls.take).toEqual([20]);
    expect(sqlOf(paged.wheres)).toContain('p.identity_verified_at >= :qfDateFrom');
    expect((paged.qb.getCount as ReturnType<typeof vi.fn>)).toHaveBeenCalledTimes(1);
  });

  it('profile reviews: hasVisit filters data and total with one condition (row.visit), only with page/limit', async () => {
    expect(plainToInstance(ProfileReviewListQueryDto, { hasVisit: 'true' }).hasVisit).toBe(true);
    expect(plainToInstance(ProfileReviewListQueryDto, { hasVisit: 'false' }).hasVisit).toBe(false);
    expect(plainToInstance(ProfileReviewListQueryDto, {}).hasVisit).toBeUndefined();
    expect((await validate(plainToInstance(ProfileReviewListQueryDto, { hasVisit: 'yes' }))).map((e) => e.property)).toEqual(['hasVisit']);

    const withVisit = recorder([{ userId: 't3' }], 5);
    const result = await new AdminProfileReviewsController(reviews(withVisit.qb))
      .list(plainToInstance(ProfileReviewListQueryDto, { page: '1', limit: '20', hasVisit: 'true' }));
    expect(result).toMatchObject({ meta: { total: 5, page: 1, limit: 20 } });
    const visitClause = withVisit.wheres.find((w) => w.sql.includes('technician_office_visits'))!;
    expect(visitClause.sql).toMatch(/^EXISTS/);
    expect(visitClause.sql).toContain('ov.review_attempt_id IS NOT DISTINCT FROM p.review_attempt_id');
    expect(visitClause.params).toEqual({ hasVisitStatuses: ['scheduled', 'attended'] });
    // The count and the page read the same builder, so the total follows the same condition.
    expect(withVisit.qb.getCount).toHaveBeenCalledTimes(1);

    const without = recorder([], 0);
    await reviews(without.qb).listPage({ page: 1, limit: 20, hasVisit: false });
    expect(without.wheres.find((w) => w.sql.includes('technician_office_visits'))!.sql).toMatch(/^NOT EXISTS/);

    // Not sent, or sent without page/limit (old array): no visit condition at all.
    const none = recorder([], 0);
    await reviews(none.qb).listPage({ page: 1, limit: 20 });
    const legacy = recorder([{ userId: 't4' }]);
    await new AdminProfileReviewsController(reviews(legacy.qb)).list(plainToInstance(ProfileReviewListQueryDto, { search: 'An', hasVisit: 'true' }));
    expect([...none.wheres, ...legacy.wheres].some((w) => w.sql.includes('technician_office_visits'))).toBe(false);
  });

  it('profile reviews: with a stage the filtered queue is read whole, then paged; total is the stage count', async () => {
    const rows = [
      { userId: 'a', stage: 'profile_review' }, { userId: 'b', stage: 'visit_required' },
      { userId: 'c', stage: 'profile_review' }, { userId: 'd', stage: 'profile_review' },
    ];
    const { qb } = recorder(rows);
    const result = await reviews(qb).listPage({ stage: 'profile_review', page: 2, limit: 2 });
    expect(result).toEqual({ data: [{ technicianId: 'd', stage: 'profile_review' }],
      meta: { total: 3, page: 2, limit: 2, totalPages: 2, complete: true } });
  });
});
