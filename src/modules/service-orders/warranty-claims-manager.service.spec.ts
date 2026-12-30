import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { IsNull } from 'typeorm';
import { describe, expect, it, vi } from 'vitest';
import { ROLES_KEY } from '../../common/decorators/roles.decorator';
import { PERMISSION_KEY } from '../../common/decorators/require-permission.decorator';
import { ErrorCodes } from '../../shared/constants/error-codes';
import {
  Role,
  WarrantyClaimStatus,
  WarrantyCustomerPrompt,
  WarrantyInspectionResult,
  WarrantyNotCoveredReason,
  WarrantyVisitStatus,
} from '../../shared/enums';
import {
  CloseWarrantyClaimDto,
  QueryWarrantyClaimsDto,
  RejectWarrantyClaimDto,
  ReviewWarrantyDeclineDto,
} from './dto/warranty-claim.dto';
import { WarrantyClaimsManagerController } from './warranty-claims-manager.controller';
import { FORMER_DECLINE_WAITING_SQL } from './warranty-former-decline';
import { NEEDS_ACTION_SQL, WarrantyClaimsManagerService } from './warranty-claims-manager.service';
import { CLOSED_SQL, FOLLOWING_SQL, NEEDS_ACTION_SINCE_SQL } from './warranty-needs-action';

import { resolveCoveredLines } from './warranty-covered-lines';
vi.mock('./warranty-covered-lines', () => ({
  resolveCoveredLines: vi.fn(async (_manager: unknown, _claim: unknown, input: { result: string; faultyInvoiceItemIds?: string[] | null }) => (
    input.result === 'not_covered' ? { coverageIds: [], faultyInvoiceItemIds: null } : { coverageIds: ['cov-1'], faultyInvoiceItemIds: input.faultyInvoiceItemIds ?? null }
  )),
}));


const SM = { id: 'sm-1', role: Role.SERVICE_MANAGER };

const makeClaim = (overrides: Record<string, unknown> = {}) => ({
  id: 'claim-1',
  serviceOrderId: 'order-1',
  customerId: 'customer-1',
  technicianId: 'tech-1',
  status: WarrantyClaimStatus.INSPECTED,
  customerResponse: null,
  reviewedByManagerId: null,
  ...overrides,
});
const makeVisit = (overrides: Record<string, unknown> = {}) => ({
  id: 'visit-1',
  warrantyClaimId: 'claim-1',
  status: WarrantyVisitStatus.INSPECTED,
  proposedResult: WarrantyInspectionResult.COVERED_PART,
  faultyPartIds: ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'],
  notCoveredReasonCode: null,
  ...overrides,
});

const makeService = (options: { claim?: unknown; visits?: unknown[]; technician?: unknown; queryRows?: unknown[][]; exited?: boolean; failing?: string } = {}) => {
  const claimTx = { update: vi.fn().mockResolvedValue({ affected: 1 }) };
  const userTx = { findOne: vi.fn().mockResolvedValue({ id: 'tech-2' }) };
  // FINAL F04: inside the assign transaction the shared eligibility rule is re-read for the chosen technician.
  const criteria = ['active', 'verified', 'available', 'notSuspended', 'funded', 'skilled', 'notHolder', 'notDecliner', 'neverHeld', 'cooperating'];
  const exitedQuery = vi.fn(async (sql: string) => {
    if (sql.includes('b.service_id')) return [{ serviceId: 'svc-1' }];
    if (sql.includes('wallet.minimum_balance')) return [{ value: '200000' }];
    if (sql.includes('WITH c AS')) {
      return [{ id: 'tech-2', fullName: 'Kỹ thuật viên B', ...Object.fromEntries(criteria.map((k) => [k,
        !((options.exited && k === 'cooperating') || options.failing === k)])) }];
    }
    return [];
  });
  const visitTx = { update: vi.fn().mockResolvedValue({ affected: 1 }) };
  const rows = [...(options.queryRows ?? [])];
  const makeBuilder = () => ({
    leftJoin: vi.fn().mockReturnThis(),
    leftJoinAndSelect: vi.fn().mockReturnThis(),
    andWhere: vi.fn().mockReturnThis(),
    select: vi.fn().mockReturnThis(),
    addSelect: vi.fn().mockReturnThis(),
    orderBy: vi.fn().mockReturnThis(),
    addOrderBy: vi.fn().mockReturnThis(),
    skip: vi.fn().mockReturnThis(),
    take: vi.fn().mockReturnThis(),
    getManyAndCount: vi.fn().mockResolvedValue([[makeClaim()], 1]),
    getRawOne: vi.fn().mockResolvedValue({ count_all: '6', count_needs_action: '2', count_following: '3', count_closed: '1' }),
  });
  // The list is built first, then its counts (L05).
  const queryBuilder = makeBuilder();
  const countBuilder = makeBuilder();
  const claimRepo = {
    findOne: vi.fn().mockResolvedValue('claim' in options ? options.claim : makeClaim()),
    createQueryBuilder: vi.fn().mockReturnValueOnce(queryBuilder).mockReturnValueOnce(countBuilder),
    update: vi.fn().mockResolvedValue({ affected: 1 }),
    manager: {
      transaction: vi.fn(async (cb: any) =>
        cb({
          getRepository: (entity: { name: string }) => (entity.name === 'WarrantyVisit' ? visitTx : entity.name === 'User' ? userTx : claimTx),
          // V3 C02: the exited check, run after the User lock.
          query: exitedQuery,
        }),
      ),
      query: vi.fn(async () => rows.shift() ?? []),
    },
  };
  const visitRepo = { find: vi.fn().mockResolvedValue(options.visits ?? [makeVisit()]) };
  const userRepo = {
    count: vi.fn().mockResolvedValue(1),
    findOne: vi.fn().mockResolvedValue('technician' in options ? options.technician : { id: 'tech-2', role: Role.TECHNICIAN }),
    find: vi.fn().mockResolvedValue([
      { id: 'tech-1', fullName: 'Kỹ thuật viên A' },
      { id: 'tech-2', fullName: 'Kỹ thuật viên B' },
    ]),
  };
  const decisionTx = {
    getRepository: () => ({ update: claimRepo.update }),
    findOneBy: vi.fn().mockResolvedValue(null),
    find: vi.fn().mockResolvedValue([]),
  };
  const dataSource = { transaction: vi.fn(async (cb: any) => cb(decisionTx)) };
  const cost = { settleUnfixed: vi.fn().mockResolvedValue(25000), penalize: vi.fn().mockResolvedValue(undefined), handover: vi.fn().mockResolvedValue(0), refundHandover: vi.fn().mockResolvedValue(undefined), payReplacement: vi.fn().mockResolvedValue(0), workPaidToOther: vi.fn().mockResolvedValue(false) };
  const reader = { toStaffViews: vi.fn().mockImplementation(async (claims: any[]) => claims.map((c) => ({ id: c.id }))) };
  const notifier = { toUser: vi.fn().mockResolvedValue(undefined), toManagers: vi.fn() };
  const auditLog = { log: vi.fn().mockResolvedValue(undefined) };
  const service = new WarrantyClaimsManagerService(
    claimRepo as any,
    visitRepo as any,
    userRepo as any,
    reader as any,
    notifier as any,
    auditLog as any,
    dataSource as any,
    cost as any,
  );
  return { service, claimRepo, queryBuilder, countBuilder, claimTx, visitTx, visitRepo, userRepo, reader, notifier, auditLog, decisionTx, cost, userTx, exitedQuery };
};

describe('manager warranty queue', () => {
  const COUNTS = { all: 6, needs_action: 2, following: 3, closed: 1 };
  const query = (fields: Record<string, unknown> = {}) => Object.assign(new QueryWarrantyClaimsDto(), { page: 1, limit: 20, ...fields });

  it('L05 default view "all": every claim in scope, newest first with a stable id tie-break, no needs-action priority', async () => {
    const { service, queryBuilder } = makeService();

    const result = await service.list(query({ page: 2, limit: 10, status: WarrantyClaimStatus.SUBMITTED, unassigned: true }));

    expect(queryBuilder.andWhere).toHaveBeenNthCalledWith(1, 'claim.status = :status', { status: WarrantyClaimStatus.SUBMITTED });
    expect(queryBuilder.andWhere).toHaveBeenNthCalledWith(2, 'claim.technician_id IS NULL');
    expect(queryBuilder.andWhere).toHaveBeenCalledTimes(2);
    expect(queryBuilder.skip).toHaveBeenCalledWith(10);
    expect(queryBuilder.take).toHaveBeenCalledWith(10);
    expect(queryBuilder.orderBy.mock.calls).toEqual([['claim.submittedAt', 'DESC']]);
    expect(queryBuilder.addOrderBy.mock.calls).toEqual([['claim.id', 'DESC']]);
    // The old "needs_action DESC first" priority is gone from the default view.
    expect(queryBuilder.addSelect).not.toHaveBeenCalled();
    expect(result).toEqual({ data: [{ id: 'claim-1' }], total: 1, counts: COUNTS });
  });

  it('L05 needs_action: only claims waiting for a manager, the longest wait first, then submission and id ascending', async () => {
    const { service, queryBuilder } = makeService();

    await service.list(query({ view: 'needs_action' }));

    expect(queryBuilder.andWhere).toHaveBeenCalledWith(NEEDS_ACTION_SQL);
    // Ordered through a selected alias: TypeORM's skip/take path cannot order by an unselected raw expression.
    expect(queryBuilder.addSelect).toHaveBeenCalledWith(NEEDS_ACTION_SINCE_SQL, 'needs_action_since');
    expect(queryBuilder.orderBy.mock.calls).toEqual([['needs_action_since', 'ASC', 'NULLS LAST']]);
    expect(queryBuilder.addOrderBy.mock.calls).toEqual([['claim.submittedAt', 'ASC'], ['claim.id', 'ASC']]);
  });

  it('L05 keeps needsAction=true without a view as the needs_action view (old clients); an explicit view wins', async () => {
    const old = makeService();
    await old.service.list(query({ needsAction: true }));
    expect(old.queryBuilder.andWhere).toHaveBeenCalledWith(NEEDS_ACTION_SQL);
    expect(old.queryBuilder.orderBy).toHaveBeenCalledWith('needs_action_since', 'ASC', 'NULLS LAST');

    const explicit = makeService();
    await explicit.service.list(query({ needsAction: true, view: 'all' }));
    expect(explicit.queryBuilder.andWhere).not.toHaveBeenCalled();
    expect(explicit.queryBuilder.orderBy).toHaveBeenCalledWith('claim.submittedAt', 'DESC');
  });

  it('L05 following: open claims that do not wait for a manager (NULL-safe), newest first', async () => {
    const { service, queryBuilder } = makeService();

    await service.list(query({ view: 'following' }));

    expect(queryBuilder.andWhere).toHaveBeenCalledWith(FOLLOWING_SQL);
    expect(FOLLOWING_SQL).toContain(`claim.status NOT IN ('resolved', 'rejected')`);
    // NOT (NULL) is NULL: a claim with no flag at all would vanish from every view, so the negation is IS NOT TRUE.
    expect(FOLLOWING_SQL).toContain(`${NEEDS_ACTION_SQL} IS NOT TRUE`);
    expect(queryBuilder.orderBy.mock.calls).toEqual([['claim.submittedAt', 'DESC']]);
    expect(queryBuilder.addOrderBy.mock.calls).toEqual([['claim.id', 'DESC']]);
  });

  it('L05 closed: resolved or rejected, most recently closed first, never-closed dates last', async () => {
    const { service, queryBuilder } = makeService();

    await service.list(query({ view: 'closed' }));

    expect(queryBuilder.andWhere).toHaveBeenCalledWith(CLOSED_SQL);
    // A closed claim whose former technician's reason still waits is shown in needs_action, so the four counts stay a split.
    expect(CLOSED_SQL).toBe(`(claim.status IN ('resolved', 'rejected') AND ${NEEDS_ACTION_SQL} IS NOT TRUE)`);
    expect(queryBuilder.orderBy.mock.calls).toEqual([['claim.resolvedAt', 'DESC', 'NULLS LAST']]);
    expect(queryBuilder.addOrderBy.mock.calls).toEqual([['claim.id', 'DESC']]);
  });

  it('combines literal search and filters before the view and paging, keeps legacy joins optional', async () => {
    const { service, queryBuilder, reader } = makeService();
    queryBuilder.getManyAndCount.mockResolvedValueOnce([[makeClaim({ id: 'a-matching-claim' })], 21]);

    const result = await service.list(query({
      page: 2,
      limit: 10,
      search: '  FH_100%  ',
      status: WarrantyClaimStatus.SUBMITTED,
      technicianId: 'tech-1',
      declineReview: 'pending' as const,
      view: 'needs_action',
    }));

    expect(queryBuilder.leftJoin.mock.calls).toEqual([
      ['service_orders', 'serviceOrder', 'serviceOrder.id = claim.service_order_id'],
      ['bookings', 'booking', 'booking.id = serviceOrder.booking_id'],
      ['users', 'customer', 'customer.id = booking.customer_id'],
    ]);
    expect(queryBuilder.leftJoinAndSelect).toHaveBeenCalledWith('claim.technician', 'technician');
    expect(queryBuilder.andWhere).toHaveBeenNthCalledWith(1, 'claim.status = :status', { status: WarrantyClaimStatus.SUBMITTED });
    expect(queryBuilder.andWhere).toHaveBeenNthCalledWith(2, 'claim.technician_id = :technicianId', { technicianId: 'tech-1' });
    expect(queryBuilder.andWhere).toHaveBeenNthCalledWith(3, `(claim.decline_review = :declineReview OR ${FORMER_DECLINE_WAITING_SQL})`, { declineReview: 'pending' });
    expect(queryBuilder.andWhere.mock.calls[3][0]).toContain('lower(left(claim.id::text, length(:search))) = lower(:search)');
    expect(queryBuilder.andWhere.mock.calls[3][0]).toContain('serviceOrder.code');
    expect(queryBuilder.andWhere.mock.calls[3][0]).toContain('customer.full_name');
    expect(queryBuilder.andWhere.mock.calls[3][0]).toContain('booking.service_name_snapshot');
    expect(queryBuilder.andWhere.mock.calls[3][0]).toContain('technician.full_name');
    expect(queryBuilder.andWhere.mock.calls[3][1]).toEqual({ search: 'FH_100%' });
    // The view comes after every filter and the search, and paging after the view.
    expect(queryBuilder.andWhere).toHaveBeenNthCalledWith(5, NEEDS_ACTION_SQL);
    const lastWhere = Math.max(...queryBuilder.andWhere.mock.invocationCallOrder);
    expect(queryBuilder.skip.mock.invocationCallOrder[0]).toBeGreaterThan(lastWhere);
    expect(queryBuilder.take.mock.invocationCallOrder[0]).toBeGreaterThan(lastWhere);
    expect(queryBuilder.skip).toHaveBeenCalledWith(10);
    expect(queryBuilder.take).toHaveBeenCalledWith(10);
    expect(result).toEqual({ data: [{ id: 'a-matching-claim' }], total: 21, counts: COUNTS });
    expect(reader.toStaffViews).toHaveBeenCalledWith([expect.objectContaining({ id: 'a-matching-claim' })]);
  });

  it('L05 counts the four views in one statement in the same filter/search scope, without view or paging', async () => {
    const { service, queryBuilder, countBuilder } = makeService();

    const result = await service.list(query({ search: 'FH-1', status: WarrantyClaimStatus.SUBMITTED, technicianId: 'tech-1', declineReview: 'pending' as const, view: 'closed' }));

    // Same joins (the technician one is needed by NEEDS_ACTION_SQL and the search), not selected.
    expect(countBuilder.leftJoin.mock.calls).toEqual([['claim.technician', 'technician'], ...queryBuilder.leftJoin.mock.calls]);
    expect(countBuilder.leftJoinAndSelect).not.toHaveBeenCalled();
    // Same scope: every filter and the search, and nothing of the view.
    expect(countBuilder.andWhere.mock.calls).toEqual(queryBuilder.andWhere.mock.calls.slice(0, 4));
    expect(countBuilder.andWhere.mock.calls.flat()).not.toContain(CLOSED_SQL);
    expect(countBuilder.skip).not.toHaveBeenCalled();
    expect(countBuilder.take).not.toHaveBeenCalled();
    expect(countBuilder.select).toHaveBeenCalledWith('COUNT(*)', 'count_all');
    expect(countBuilder.addSelect.mock.calls).toEqual([
      [`COUNT(*) FILTER (WHERE ${NEEDS_ACTION_SQL})`, 'count_needs_action'],
      [`COUNT(*) FILTER (WHERE ${FOLLOWING_SQL})`, 'count_following'],
      [`COUNT(*) FILTER (WHERE ${CLOSED_SQL})`, 'count_closed'],
    ]);
    // The counts are read as the database returns them; that the three views split every claim (so they add up to all)
    // is proven on the SQL itself by the truth table in warranty-needs-action.spec.ts, not on these mocked numbers.
    expect(result.counts).toEqual(COUNTS);
  });

  it('L05 reads missing count rows as zero', async () => {
    const { service, countBuilder } = makeService();
    countBuilder.getRawOne.mockResolvedValueOnce(undefined);
    expect((await service.list(query())).counts).toEqual({ all: 0, needs_action: 0, following: 0, closed: 0 });
  });

  it('L05 controller returns the counts in meta next to the page fields', async () => {
    const list = vi.fn().mockResolvedValue({ data: [{ id: 'claim-1' }], total: 21, counts: COUNTS });
    const controller = new WarrantyClaimsManagerController({ list } as any, {} as any, {} as any);

    const body = await controller.list(query({ page: 2, limit: 10, view: 'following' }));

    expect(list).toHaveBeenCalledWith(expect.objectContaining({ view: 'following' }));
    expect(body).toEqual({ data: [{ id: 'claim-1' }], meta: { page: 2, limit: 10, total: 21, totalPages: 3, counts: COUNTS } });
  });

  it('L05 validates the view and keeps needsAction as a query alias', async () => {
    const parse = (raw: Record<string, unknown>) => plainToInstance(QueryWarrantyClaimsDto, raw);
    for (const view of ['all', 'needs_action', 'following', 'closed']) expect(await validate(parse({ view }))).toEqual([]);
    expect((await validate(parse({ view: 'mine' })))[0]?.property).toBe('view');
    const alias = parse({ needsAction: 'true' });
    expect(await validate(alias)).toEqual([]);
    expect(alias.needsAction).toBe(true);
  });

  it('answers 404 for an unknown claim', async () => {
    const { service } = makeService({ claim: null });
    await expect(service.get('missing')).rejects.toMatchObject({ response: { code: ErrorCodes.NOT_FOUND } });
  });
});

describe('eligible technicians', () => {
  it('asks for verified, available technicians offering the service, leaving out the holder and the one who declined', async () => {
    const { service, claimRepo } = makeService({
      claim: makeClaim({ declinedByTechnicianId: 'tech-9' }),
      queryRows: [[{ serviceId: 'svc-1' }], [{ value: '300000' }], [{ id: 'tech-2', fullName: 'Kỹ thuật viên B' }]],
    });

    const result = await service.eligibleTechnicians('claim-1', { search: 'B_%', limit: 500, offset: 0 });

    const [sql, params] = (claimRepo.manager.query as any).mock.calls[2] as [string, unknown[]];
    expect(sql).toContain("verification_status = 'verified'");
    expect(sql).toContain('technician_skills');
    // FINAL F04: no hard cap of 200 rows without a way on; the name search escapes LIKE wildcards; the cap clamps to 200.
    expect(params).toEqual([300000, 'svc-1', 'tech-1', 'tech-9', 'order-1', 'claim-1', null, '%B\\_\\%%', 200, 0]);
    // V3 C02: technicians who stopped are left out unless they worked on this order.
    expect(sql).toContain("tc.state = 'EXITED'");
    expect(sql).toContain('ta.service_order_id = $5::uuid');
    expect(result).toEqual({ data: [{ id: 'tech-2', fullName: 'Kỹ thuật viên B', averageRating: undefined, openClaims: undefined }], total: 0, limit: 200, offset: 0 });
  });
});

describe('manager assign', () => {
  it('hands the claim to another technician, restarts it and cancels open visits', async () => {
    const { service, claimTx, visitTx, notifier, auditLog } = makeService({
      claim: makeClaim({ status: WarrantyClaimStatus.ACCEPTED }),
    });

    await service.assign('claim-1', { technicianId: 'tech-2' }, SM);

    expect(claimTx.update).toHaveBeenCalledWith(
      { id: 'claim-1', status: WarrantyClaimStatus.ACCEPTED, technicianId: 'tech-1', declineReview: IsNull() },
      expect.objectContaining({
        technicianId: 'tech-2', status: WarrantyClaimStatus.SUBMITTED, lastReminderAt: null, techRemindedAt: null, unfixableReportedAt: null, unfixableNote: null,
        unfixableEvidenceRefs: null, customerSlotRequired: false, declineReview: null, noShowFlaggedAt: null, customerResponse: null, awaitingPrompt: null,
      }),
    );
    expect(visitTx.update).toHaveBeenCalledWith(
      expect.objectContaining({ warrantyClaimId: 'claim-1' }),
      { status: WarrantyVisitStatus.CANCELLED },
    );
    expect(notifier.toUser).toHaveBeenCalledWith('tech-2', expect.any(String), expect.any(String), 'WARRANTY_INSPECTION_ASSIGNED', 'order-1', expect.anything());
    expect(notifier.toUser).toHaveBeenCalledWith('customer-1', expect.any(String), expect.any(String), 'WARRANTY_SLOT_REQUIRED', 'order-1', expect.anything());
    expect(auditLog.log).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'WARRANTY_CLAIM_ASSIGNED', resourceId: 'claim-1', actorUserId: 'sm-1' }),
    );
  });

  it('charges the original technician unless the account is locked or a manager accepted the reason', async () => {
    const charged = makeService({ claim: makeClaim({ status: WarrantyClaimStatus.ACCEPTED, preferredSlot: 'morning' }) });
    charged.userRepo.findOne.mockResolvedValueOnce({ id: 'tech-2' }).mockResolvedValueOnce({ id: 'tech-1', status: 'active', isActive: true });
    await charged.service.assign('claim-1', { technicianId: 'tech-2' }, SM);
    expect(charged.cost.handover).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ id: 'claim-1' }), expect.anything(), 'sm-1', expect.objectContaining({ justified: false }));
    expect(charged.claimTx.update).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ customerSlotRequired: true }));

    const locked = makeService({ claim: makeClaim({ status: WarrantyClaimStatus.ACCEPTED }) });
    locked.userRepo.findOne.mockResolvedValueOnce({ id: 'tech-2' }).mockResolvedValueOnce({ id: 'tech-1', status: 'locked', isActive: false });
    await locked.service.assign('claim-1', { technicianId: 'tech-2' }, SM);
    expect(locked.cost.handover).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.anything(), 'sm-1', expect.objectContaining({ justified: true }));
  });

  it('hands a claim the customer disputes, or has not answered, to another technician and clears the answer', async () => {
    for (const status of [WarrantyClaimStatus.DISPUTED, WarrantyClaimStatus.AWAITING_CUSTOMER]) {
      const h = makeService({ claim: makeClaim({ status, customerResponse: 'disputed', customerResponseNote: 'Vẫn hỏng', awaitingPrompt: WarrantyCustomerPrompt.COMPLETION, preferredSlot: 'morning' }) });
      await h.service.assign('claim-1', { technicianId: 'tech-2' }, SM);
      expect(h.claimTx.update).toHaveBeenCalledWith(
        expect.objectContaining({ status }),
        expect.objectContaining({ status: WarrantyClaimStatus.SUBMITTED, customerResponse: null, customerResponseNote: null, awaitingPrompt: null, customerSlotRequired: true, preferredSlot: null }),
      );
    }
  });

  it('gives the charge back when the reason is judged valid after the handover', async () => {
    const { service, cost } = makeService({ claim: makeClaim({ technicianId: 'tech-2', status: WarrantyClaimStatus.SUBMITTED, declineReview: 'pending', declinedByTechnicianId: 'tech-1' }) });
    await service.reviewDecline('claim-1', Object.assign(new ReviewWarrantyDeclineDto(), { valid: true, note: 'Có giấy nghỉ ốm hợp lệ.' }), SM);
    expect(cost.refundHandover).toHaveBeenCalledWith(expect.anything(), 'claim-1', 'tech-1');
  });

  it('V3 C02: refuses a technician who stopped cooperating, after locking the User row, and writes nothing', async () => {
    const { service, claimTx, userTx, exitedQuery } = makeService({ exited: true }) as any;
    await expect(service.assign('claim-1', { technicianId: 'tech-2' }, SM)).rejects.toMatchObject({
      response: { code: ErrorCodes.TECHNICIAN_COOPERATION_EXITED },
    });
    expect(userTx.findOne).toHaveBeenCalledWith({ where: { id: 'tech-2' }, lock: { mode: 'pessimistic_read' } });
    const [sql, params] = exitedQuery.mock.calls.find(([q]: [string]) => q.includes('WITH c AS'));
    expect(sql).toContain('EXISTS (SELECT 1 FROM technician_assignments ta WHERE ta.service_order_id = $5::uuid');
    expect(params).toEqual([200000, 'svc-1', 'tech-1', null, 'order-1', 'claim-1', 'tech-2']);
    expect(claimTx.update).not.toHaveBeenCalled();
  });

  it.each([
    ['funded', 'số dư ví dưới mức tối thiểu'], ['skilled', 'chưa có kỹ năng'], ['verified', 'chưa được xác minh'],
    ['notSuspended', 'tạm ngưng'], ['available', 'tắt nhận việc'], ['notDecliner', 'đã từ chối'],
  ])('FINAL F04: re-checks the list rule at assign and refuses a technician no longer %s, with the reason, writing nothing', async (criterion, reason) => {
    const { service, claimTx, cost } = makeService({ failing: criterion }) as any;
    await expect(service.assign('claim-1', { technicianId: 'tech-2' }, SM)).rejects.toMatchObject({
      response: { code: ErrorCodes.TECHNICIAN_NOT_ELIGIBLE, message: expect.stringContaining(reason) },
    });
    expect(claimTx.update).not.toHaveBeenCalled();
    expect(cost.handover).not.toHaveBeenCalled();
  });

  it('refuses a claim past inspection, a non-technician, and a lost race', async () => {
    const past = makeService({ claim: makeClaim({ status: WarrantyClaimStatus.RESOLVED }) });
    await expect(past.service.assign('claim-1', { technicianId: 'tech-2' }, SM)).rejects.toMatchObject({
      response: { code: ErrorCodes.CONFLICT },
    });

    const notTech = makeService({ technician: null });
    await expect(notTech.service.assign('claim-1', { technicianId: 'user-9' }, SM)).rejects.toMatchObject({
      response: { code: ErrorCodes.VALIDATION_FAILED },
    });

    const race = makeService();
    race.claimTx.update.mockResolvedValueOnce({ affected: 0 });
    await expect(race.service.assign('claim-1', { technicianId: 'tech-2' }, SM)).rejects.toMatchObject({
      response: { code: ErrorCodes.CONFLICT },
    });
  });
});

describe('manager approve', () => {
  it('approves a covered proposal: work starts and nothing is flagged as overridden', async () => {
    const { service, claimRepo, notifier, auditLog } = makeService();

    await service.approve('claim-1', {}, SM);

    expect(claimRepo.update).toHaveBeenCalledWith(
      { id: 'claim-1', status: WarrantyClaimStatus.INSPECTED },
      expect.objectContaining({
        status: WarrantyClaimStatus.IN_PROGRESS,
        awaitingPrompt: null,
        finalResult: WarrantyInspectionResult.COVERED_PART,
        smOverrodeProposal: false,
        reviewedByManagerId: 'sm-1',
      }),
    );
    expect(notifier.toUser).toHaveBeenCalledWith('tech-1', expect.any(String), expect.any(String), 'WARRANTY_APPROVED', 'order-1', expect.anything());
    expect(auditLog.log).toHaveBeenCalledWith(expect.objectContaining({ action: 'WARRANTY_PROPOSAL_APPROVED' }));
  });

  it('will not approve a part fault when the technician named no faulty part', async () => {
    const { service, claimRepo } = makeService({ visits: [makeVisit({ faultyPartIds: null })] });
    await expect(service.approve('claim-1', {}, SM)).rejects.toMatchObject({ response: { code: ErrorCodes.VALIDATION_FAILED } });
    expect(claimRepo.update).not.toHaveBeenCalled();
  });

  it('stores the lines the claim covers: the manager\'s choice, else what the technician found, none when not covered', async () => {
    const chosen = makeService({ claim: makeClaim({ coveredCoverageIds: ['cov-tech'] }) });
    await chosen.service.approve('claim-1', { coveredCoverageIds: ['cov-sm'] }, SM);
    expect(resolveCoveredLines).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ id: 'claim-1' }), expect.objectContaining({ coveredCoverageIds: ['cov-sm'] }));
    expect(chosen.claimRepo.update).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ coveredCoverageIds: ['cov-1'] }));

    const kept = makeService({ claim: makeClaim({ coveredCoverageIds: ['cov-tech'] }) });
    await kept.service.approve('claim-1', {}, SM);
    expect(resolveCoveredLines).toHaveBeenLastCalledWith(expect.anything(), expect.anything(), expect.objectContaining({ coveredCoverageIds: ['cov-tech'] }));

    const notCovered = makeService({ visits: [makeVisit({ proposedResult: WarrantyInspectionResult.NOT_COVERED, notCoveredReasonCode: WarrantyNotCoveredReason.CUSTOMER_MISUSE })] });
    await notCovered.service.approve('claim-1', { customerNote: 'Lỗi do khách tự tháo lắp van sau khi sửa.' }, SM);
    expect(notCovered.claimRepo.update).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ coveredCoverageIds: null }));
  });

  it('turns an approved not-covered proposal into a question for the customer', async () => {
    const { service, claimRepo, notifier } = makeService({
      visits: [makeVisit({ proposedResult: WarrantyInspectionResult.NOT_COVERED, notCoveredReasonCode: WarrantyNotCoveredReason.CUSTOMER_MISUSE })],
    });

    await service.approve('claim-1', { customerNote: 'Lỗi do khách tự tháo lắp van sau khi sửa.' }, SM);

    expect(claimRepo.update).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        status: WarrantyClaimStatus.AWAITING_CUSTOMER,
        awaitingPrompt: WarrantyCustomerPrompt.CONCLUSION,
        customerResponse: null,
        resolutionNotes: 'Lỗi do khách tự tháo lắp van sau khi sửa.',
        finalReasonCode: WarrantyNotCoveredReason.CUSTOMER_MISUSE,
      }),
    );
    expect(notifier.toUser).toHaveBeenCalledWith('customer-1', expect.any(String), expect.any(String), 'WARRANTY_CUSTOMER_RESPONSE_NEEDED', 'order-1', expect.anything());
  });

  it('records when the manager overrides the technician and demands a note and reason for not covered', async () => {
    const noNote = makeService();
    await expect(
      noNote.service.approve('claim-1', { result: WarrantyInspectionResult.NOT_COVERED, reasonCode: WarrantyNotCoveredReason.NORMAL_WEAR }, SM),
    ).rejects.toMatchObject({ response: { code: ErrorCodes.VALIDATION_FAILED } });

    const noReason = makeService();
    await expect(
      noReason.service.approve('claim-1', { result: WarrantyInspectionResult.NOT_COVERED, customerNote: 'Linh kiện đã hao mòn tự nhiên.' }, SM),
    ).rejects.toMatchObject({ response: { code: ErrorCodes.VALIDATION_FAILED } });

    const noOverrideReason = makeService();
    await expect(
      noOverrideReason.service.approve(
        'claim-1',
        { result: WarrantyInspectionResult.NOT_COVERED, reasonCode: WarrantyNotCoveredReason.NORMAL_WEAR, customerNote: 'Linh kiện đã hao mòn tự nhiên.' },
        SM,
      ),
    ).rejects.toMatchObject({ response: { code: ErrorCodes.VALIDATION_FAILED } });

    const ok = makeService();
    await ok.service.approve(
      'claim-1',
      {
        result: WarrantyInspectionResult.NOT_COVERED,
        reasonCode: WarrantyNotCoveredReason.NORMAL_WEAR,
        customerNote: 'Linh kiện đã hao mòn tự nhiên.',
        overrideReason: 'Ảnh cho thấy linh kiện đã mòn đều theo thời gian.',
      },
      SM,
    );
    expect(ok.claimRepo.update).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ smOverrodeProposal: true, finalResult: WarrantyInspectionResult.NOT_COVERED }),
    );
  });

  it('needs a proposal to approve and refuses a claim in another state or a lost race', async () => {
    const none = makeService({ visits: [] });
    await expect(none.service.approve('claim-1', {}, SM)).rejects.toMatchObject({ response: { code: ErrorCodes.CONFLICT } });

    const wrong = makeService({ claim: makeClaim({ status: WarrantyClaimStatus.ACCEPTED }) });
    await expect(wrong.service.approve('claim-1', {}, SM)).rejects.toMatchObject({ response: { code: ErrorCodes.CONFLICT } });

    const race = makeService();
    race.claimRepo.update.mockResolvedValueOnce({ affected: 0 });
    await expect(race.service.approve('claim-1', {}, SM)).rejects.toMatchObject({ response: { code: ErrorCodes.CONFLICT } });
  });
});

describe('manager review of a decline or missed response', () => {
  it('costs the technician reputation only when the manager says the decline was not justified', async () => {
    const invalid = makeService({ claim: makeClaim({ status: WarrantyClaimStatus.SUBMITTED, technicianId: null, declineReview: 'pending', declinedByTechnicianId: 'tech-1' }) });
    await invalid.service.reviewDecline('claim-1', Object.assign(new ReviewWarrantyDeclineDto(), { valid: false, note: 'Lịch của kỹ thuật viên còn trống.' }), SM);
    expect(invalid.claimRepo.update).toHaveBeenCalledWith(expect.objectContaining({ id: 'claim-1', declineReview: 'pending', status: WarrantyClaimStatus.SUBMITTED }), expect.objectContaining({ declineReview: 'invalid', techRemindedAt: null }));
    expect(invalid.cost.penalize).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ id: 'claim-1' }), 'decline', 'sm-1', expect.any(String));
    // The customer is told it is being handled (and not that anyone was judged).
    expect(invalid.notifier.toUser).toHaveBeenCalledWith('customer-1', expect.any(String), expect.not.stringContaining('trừ điểm'), 'WARRANTY_DECISION_MADE', 'order-1', expect.anything());

    const valid = makeService({ claim: makeClaim({ status: WarrantyClaimStatus.SUBMITTED, declineReview: 'pending', declinedByTechnicianId: 'tech-1' }) });
    await valid.service.reviewDecline('claim-1', Object.assign(new ReviewWarrantyDeclineDto(), { valid: true, note: 'Có đơn xin nghỉ được duyệt.' }), SM);
    expect(valid.claimRepo.update).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'claim-1', declineReview: 'pending', technicianId: 'tech-1', declinedByTechnicianId: 'tech-1' }),
      expect.objectContaining({ declineReview: 'valid', customerSlotRequired: true, status: WarrantyClaimStatus.SUBMITTED }),
    );
    expect(valid.claimRepo.update).toHaveBeenCalledWith({ warrantyClaimId: 'claim-1', status: WarrantyVisitStatus.SCHEDULED }, { status: WarrantyVisitStatus.CANCELLED });
    expect(valid.cost.penalize).not.toHaveBeenCalled();
    expect(valid.notifier.toUser).toHaveBeenCalledWith('customer-1', expect.any(String), expect.any(String), 'WARRANTY_SLOT_REQUIRED', 'order-1', expect.anything());
  });

  it('lets an excused silent technician keep the claim without asking the customer for a new session', async () => {
    const { claimRepo, service, notifier } = makeService({ claim: makeClaim({ status: WarrantyClaimStatus.SUBMITTED, declineReview: 'pending', declineReasonCode: 'no_response' }) });
    await service.reviewDecline('claim-1', Object.assign(new ReviewWarrantyDeclineDto(), { valid: true, note: 'Mất sóng điện thoại.' }), SM);
    expect(claimRepo.update).toHaveBeenCalledWith(expect.objectContaining({ id: 'claim-1', declineReview: 'pending', status: WarrantyClaimStatus.SUBMITTED }), expect.objectContaining({ declineReview: 'valid', techRemindedAt: null, lastReminderAt: null }));
    expect(notifier.toUser).not.toHaveBeenCalledWith('customer-1', expect.anything(), expect.anything(), 'WARRANTY_SLOT_REQUIRED', expect.anything());
  });

  it('treats a flagged no-show as a no-show, not a decline', async () => {
    const { service, cost } = makeService({
      // The claim may already be with someone else; the verdict is about the technician who did not show.
      claim: makeClaim({ status: WarrantyClaimStatus.SUBMITTED, technicianId: 'tech-2', declineReview: 'pending', declineReasonCode: 'no_show', declinedByTechnicianId: 'tech-1', noShowFlaggedAt: new Date() }),
    });
    await service.reviewDecline('claim-1', Object.assign(new ReviewWarrantyDeclineDto(), { valid: false, note: 'Không đến và không báo.' }), SM);
    expect(cost.penalize).toHaveBeenCalledWith(expect.anything(), expect.anything(), 'no_show', 'sm-1', expect.any(String));
  });

  it('has nothing to review unless a decline is pending, and loses a race cleanly', async () => {
    const none = makeService({ claim: makeClaim({ declineReview: null }) });
    await expect(none.service.reviewDecline('claim-1', Object.assign(new ReviewWarrantyDeclineDto(), { valid: false, note: 'Không có gì để xét.' }), SM))
      .rejects.toMatchObject({ response: { code: ErrorCodes.CONFLICT } });

    const race = makeService({ claim: makeClaim({ declineReview: 'pending' }) });
    race.claimRepo.update.mockResolvedValueOnce({ affected: 0 });
    await expect(race.service.reviewDecline('claim-1', Object.assign(new ReviewWarrantyDeclineDto(), { valid: false, note: 'Đã có người xét.' }), SM))
      .rejects.toMatchObject({ response: { code: ErrorCodes.CONFLICT } });
    expect(race.cost.penalize).not.toHaveBeenCalled();
  });
});

describe('manager close: the item could not be fixed', () => {
  it('refuses a refund before another technician has tried', async () => {
    const first = makeService({ claim: makeClaim({ status: WarrantyClaimStatus.IN_PROGRESS, handoverCount: 0, finalResult: WarrantyInspectionResult.COVERED_WORKMANSHIP, reviewedByManagerId: 'sm-1' }) });
    await expect(first.service.close('claim-1', { outcome: 'unfixed', note: 'Thợ báo không sửa được.' }, SM)).rejects.toMatchObject({ response: { code: ErrorCodes.VALIDATION_FAILED } });
    expect(first.cost.settleUnfixed).not.toHaveBeenCalled();
  });

  it('lets the manager hand a claim the technician reported unfixable to another technician, and clears the report', async () => {
    const h = makeService({ claim: makeClaim({ status: WarrantyClaimStatus.IN_PROGRESS, unfixableReportedAt: new Date() }) });
    await h.service.assign('claim-1', { technicianId: 'tech-2' }, SM);
    expect(h.claimTx.update).toHaveBeenCalledWith({ id: 'claim-1', status: WarrantyClaimStatus.IN_PROGRESS, technicianId: 'tech-1', declineReview: IsNull() }, expect.objectContaining({ unfixableReportedAt: null, status: WarrantyClaimStatus.SUBMITTED }));
  });

  const inProgress = () => makeClaim({ status: WarrantyClaimStatus.IN_PROGRESS, handoverCount: 1, finalResult: WarrantyInspectionResult.COVERED_WORKMANSHIP, reviewedByManagerId: 'sm-1' });

  it('refunds the customer wallet, charges the original technician, costs reputation in one commit', async () => {
    const { service, claimRepo, cost, decisionTx, notifier } = makeService({ claim: inProgress() });

    await service.close('claim-1', { outcome: 'unfixed', note: 'Đã thử hai lần nhưng không khắc phục được.', refundAmount: 25000 }, SM);

    expect(claimRepo.update).toHaveBeenCalledWith(
      { id: 'claim-1', status: WarrantyClaimStatus.IN_PROGRESS },
      expect.objectContaining({ status: WarrantyClaimStatus.RESOLVED, outcomeCode: 'unfixed', resolvedAt: expect.any(Date) }),
    );
    expect(cost.settleUnfixed).toHaveBeenCalledWith(decisionTx, expect.objectContaining({ id: 'claim-1' }), 25000, expect.anything());
    expect(claimRepo.update).toHaveBeenCalledWith({ id: 'claim-1' }, { refundAmount: 25000 });
    expect(cost.penalize).toHaveBeenCalledWith(decisionTx, expect.objectContaining({ id: 'claim-1' }), 'unfixed', 'sm-1', expect.any(String));
    expect(notifier.toUser).toHaveBeenCalledWith('customer-1', expect.any(String), expect.stringContaining('25.000'), 'WARRANTY_DECISION_MADE', 'order-1', expect.anything());
  });

  it('tells the technician who did the order what was taken from their wallet, apart from the one holding the claim', async () => {
    const { service, cost, claimRepo, notifier } = makeService({ claim: inProgress() });
    cost.settleUnfixed.mockImplementationOnce(async (_tx: unknown, _claim: unknown, amount: number, out: { technicianDebit: number; includesParts: boolean }) => { out.technicianDebit = 18000; return amount; });
    (claimRepo as any).manager.query = vi.fn().mockResolvedValue([{ technician_id: 'tech-original', code: 'FH-9' }]);
    await service.close('claim-1', { outcome: 'unfixed', note: 'Đã thử hai lần nhưng không khắc phục được.', refundAmount: 25000 }, SM);
    expect(notifier.toUser).toHaveBeenCalledWith('tech-original', expect.any(String), expect.stringContaining('18.000'), 'WARRANTY_TECHNICIAN_CHARGED', 'order-1', expect.anything());
    // The holder only hears the claim ended; the amount goes to the one charged.
    const holder = notifier.toUser.mock.calls.filter((call: unknown[]) => call[0] === 'tech-1' && call[3] === 'WARRANTY_DECISION_MADE');
    expect(holder).toHaveLength(1);
    expect(holder[0][2]).not.toContain('18.000');
  });

  it('always needs a note, even when the customer agreed, and refuses a claim that was never covered', async () => {
    const agreed = makeService({ claim: makeClaim({ status: WarrantyClaimStatus.AWAITING_CUSTOMER, customerResponse: 'agreed', finalResult: WarrantyInspectionResult.COVERED_PART }) });
    await expect(agreed.service.close('claim-1', { outcome: 'unfixed' }, SM)).rejects.toMatchObject({ response: { code: ErrorCodes.VALIDATION_FAILED } });

    const notCovered = makeService({ claim: makeClaim({ status: WarrantyClaimStatus.DISPUTED, finalResult: WarrantyInspectionResult.NOT_COVERED, reviewedByManagerId: 'sm-9' }) });
    await expect(notCovered.service.close('claim-1', { outcome: 'unfixed', note: 'Không thuộc bảo hành nên không hoàn.' }, SM))
      .rejects.toMatchObject({ response: { code: ErrorCodes.VALIDATION_FAILED } });
    await expect(notCovered.service.close('claim-1', { outcome: 'resolved', note: 'Không thuộc bảo hành.' }, SM))
      .rejects.toMatchObject({ response: { code: ErrorCodes.VALIDATION_FAILED } });
  });

  it('commits nothing when the refund fails', async () => {
    const { service, cost, notifier } = makeService({ claim: inProgress() });
    cost.settleUnfixed.mockRejectedValueOnce(new Error('wallet down'));
    await expect(service.close('claim-1', { outcome: 'unfixed', note: 'Không khắc phục được trong hạn.' }, SM)).rejects.toThrow('wallet down');
    expect(cost.penalize).not.toHaveBeenCalled();
    expect(notifier.toUser).not.toHaveBeenCalled();
  });

  it('accepts the new outcome and a whole-VND refund in the DTO only', async () => {
    expect(await validate(Object.assign(new CloseWarrantyClaimDto(), { outcome: 'unfixed', note: 'Không khắc phục được.', refundAmount: 25000 }))).toHaveLength(0);
    expect(await validate(Object.assign(new CloseWarrantyClaimDto(), { outcome: 'unfixed', refundAmount: 0 }))).not.toHaveLength(0);
    expect(await validate(Object.assign(new CloseWarrantyClaimDto(), { outcome: 'unfixed', refundAmount: 1.5 }))).not.toHaveLength(0);
  });
});

describe('manager reject and close', () => {
  it('rejects with a customer-facing reason, closes open visits and tells both sides', async () => {
    const { service, claimTx, visitTx, notifier } = makeService({ claim: makeClaim({ status: WarrantyClaimStatus.SUBMITTED }) });

    await service.reject(
      'claim-1',
      { reasonCode: WarrantyNotCoveredReason.EXPIRED, customerNote: 'Hạng mục đã hết hạn bảo hành từ tuần trước.' },
      SM,
    );

    expect(claimTx.update).toHaveBeenCalledWith(
      { id: 'claim-1', status: WarrantyClaimStatus.SUBMITTED },
      // the customer may still agree or dispute, like a "not covered" conclusion the manager approved
      expect.objectContaining({
        status: WarrantyClaimStatus.AWAITING_CUSTOMER,
        awaitingPrompt: expect.anything(),
        finalReasonCode: WarrantyNotCoveredReason.EXPIRED,
        resolutionNotes: 'Hạng mục đã hết hạn bảo hành từ tuần trước.',
      }),
    );
    expect(visitTx.update).toHaveBeenCalled();
    expect(notifier.toUser).toHaveBeenCalledTimes(2);
  });

  it('closes after the customer agreed without asking for a note, otherwise requires one', async () => {
    const agreed = makeService({
      claim: makeClaim({ status: WarrantyClaimStatus.AWAITING_CUSTOMER, customerResponse: 'agreed', reviewedByManagerId: 'sm-1' }),
    });
    await agreed.service.close('claim-1', { outcome: 'rejected' }, SM);
    expect(agreed.claimRepo.update).toHaveBeenCalledWith(
      { id: 'claim-1', status: WarrantyClaimStatus.AWAITING_CUSTOMER },
      expect.objectContaining({ status: WarrantyClaimStatus.REJECTED, resolvedAt: expect.any(Date) }),
    );

    const silent = makeService({ claim: makeClaim({ status: WarrantyClaimStatus.AWAITING_CUSTOMER, customerResponse: null }) });
    await expect(silent.service.close('claim-1', { outcome: 'rejected' }, SM)).rejects.toMatchObject({
      response: { code: ErrorCodes.VALIDATION_FAILED },
    });
  });

  it('sends a disputed claim to a different manager than the one who reviewed it, unless there is none', async () => {
    const same = makeService({ claim: makeClaim({ status: WarrantyClaimStatus.DISPUTED, reviewedByManagerId: 'sm-1' }) });
    await expect(
      same.service.close('claim-1', { outcome: 'resolved', note: 'Đã xem lại bằng chứng của hai bên.' }, SM),
    ).rejects.toMatchObject({ response: { code: ErrorCodes.RBAC_FORBIDDEN } });

    const sole = makeService({ claim: makeClaim({ status: WarrantyClaimStatus.DISPUTED, reviewedByManagerId: 'sm-1' }) });
    sole.userRepo.count.mockResolvedValue(0);
    await sole.service.close('claim-1', { outcome: 'resolved', note: 'Chỉ có một quản lý nên tự đóng.' }, SM);
    expect(sole.claimRepo.update).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ status: WarrantyClaimStatus.RESOLVED }));

    const other = makeService({ claim: makeClaim({ status: WarrantyClaimStatus.DISPUTED, reviewedByManagerId: 'sm-1' }) });
    await other.service.close('claim-1', { outcome: 'resolved', note: 'Đã xem lại bằng chứng của hai bên.' }, { id: 'sm-2', role: Role.SERVICE_MANAGER });
    expect(other.claimRepo.update).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ status: WarrantyClaimStatus.RESOLVED, resolutionNotes: 'Đã xem lại bằng chứng của hai bên.' }),
    );
  });
});

describe('technician warranty rates', () => {
  it('computes rates from the aggregates and flags small samples', async () => {
    const { service } = makeService({
      queryRows: [
        [{ technician_id: 'tech-1', orders: '20', claimed_orders: '4' }, { technician_id: 'tech-2', orders: '4', claimed_orders: '1' }],
        [
          { technician_id: 'tech-1', claims: '4', covered: '2', not_covered: '2', overridden: '1', decided: '4', disputed: '1', responded: '2' },
          { technician_id: 'tech-2', claims: '1', covered: '0', not_covered: '1', overridden: '0', decided: '1', disputed: '0', responded: '1' },
        ],
        [{ technician_id: 'tech-1', declines: '1' }],
      ],
    });

    const stats = await service.technicianStats(90);

    expect(stats.map((row) => row.technicianId)).toEqual(['tech-2', 'tech-1']);
    expect(stats.find((row) => row.technicianId === 'tech-1')).toMatchObject({
      technicianId: 'tech-1',
      fullName: 'Kỹ thuật viên A',
      ordersWithWarranty: 20,
      claims: 4,
      claimRate: 0.2,
      notCoveredRate: 0.5,
      overriddenRate: 0.25,
      disputedRate: 0.5,
      declines: 1,
      declineRate: 0.2,
      lowSample: false,
    });
    expect(stats[0]).toMatchObject({ technicianId: 'tech-2', claimRate: 0.25, lowSample: true });
  });

  it('rates disputes over the customer answers, so disputes at completion never push it past 100%', async () => {
    const { service } = makeService({
      queryRows: [
        [{ technician_id: 'tech-1', orders: '1', claimed_orders: '1' }],
        [{ technician_id: 'tech-1', claims: '5', covered: '4', not_covered: '1', overridden: '0', decided: '5', disputed: '2', responded: '4' }],
        [],
      ],
    });

    const [row] = await service.technicianStats(90);

    expect(row).toMatchObject({ disputed: 2, disputedRate: 0.5 });
  });

  it('rates orders that had a claim, never claims per order, so it stays within 0–100%', async () => {
    const { service } = makeService({
      queryRows: [
        [{ technician_id: 'tech-1', orders: '1', claimed_orders: '1' }],
        [{ technician_id: 'tech-1', claims: '5', covered: '1', not_covered: '0', overridden: '0', decided: '1', disputed: '0' }],
        [],
      ],
    });
    const [row] = await service.technicianStats(90);
    expect(row).toMatchObject({ ordersWithWarranty: 1, claims: 5, claimedOrders: 1, claimRate: 1 });
  });

  it('returns an empty list and no rates without a denominator', async () => {
    const empty = makeService({ queryRows: [[], [], []] });
    expect(await empty.service.technicianStats()).toEqual([]);

    const onlyDeclines = makeService({ queryRows: [[], [], [{ technician_id: 'tech-1', declines: '2' }]] });
    const [row] = await onlyDeclines.service.technicianStats();
    expect(row).toMatchObject({ claimRate: null, declines: 2, lowSample: true });
  });
});

describe('manager warranty DTOs and access', () => {
  it('needs a written explanation for a rejection', async () => {
    const errors = await validate(
      Object.assign(new RejectWarrantyClaimDto(), { reasonCode: WarrantyNotCoveredReason.EXPIRED, customerNote: 'ngắn' }),
    );
    expect(errors.map((e) => e.property)).toContain('customerNote');
    const bad = await validate(Object.assign(new CloseWarrantyClaimDto(), { outcome: 'maybe' }));
    expect(bad.map((e) => e.property)).toContain('outcome');
  });

  it('keeps reads open to managers and admins but decisions to service managers with the resolve permission', () => {
    const proto = WarrantyClaimsManagerController.prototype;
    expect(Reflect.getMetadata(ROLES_KEY, WarrantyClaimsManagerController)).toEqual([Role.SERVICE_MANAGER, Role.ADMIN]);
    expect(Reflect.getMetadata(PERMISSION_KEY, WarrantyClaimsManagerController)).toEqual(['support:read_all']);
    for (const handler of [proto.assign, proto.approve, proto.reject, proto.close]) {
      expect(Reflect.getMetadata(ROLES_KEY, handler)).toEqual([Role.SERVICE_MANAGER]);
      expect(Reflect.getMetadata(PERMISSION_KEY, handler)).toEqual(['support:resolve']);
    }
  });
});
