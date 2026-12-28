import 'reflect-metadata';
import { BadRequestException, ConflictException, ForbiddenException, NotFoundException, ValidationPipe } from '@nestjs/common';
import { Equal, IsNull, Or } from 'typeorm';
import { validate } from 'class-validator';
import { describe, expect, it, vi } from 'vitest';
import { ROLES_KEY } from '../../common/decorators/roles.decorator';
import { PERMISSION_KEY } from '../../common/decorators/require-permission.decorator';
import { Role, ServiceOrderStatus, SupportCaseStatus, SupportCaseType } from '../../shared/enums';
import { isCompletionHeld } from './completion-hold';
import { QuerySupportCasesDto, ResolveSupportCaseDto, SetSupportCaseHoldDto } from './dto';
import { SupportCase } from './entities/support-case.entity';
import { SupportCasesController } from './support-cases.controller';
import { SupportCasesService } from './support-cases.service';

const SM = { id: 'sm-1', role: Role.SERVICE_MANAGER };

const makeCase = (overrides: Partial<SupportCase> = {}): SupportCase =>
  ({
    id: 'case-1',
    createdAt: new Date('2026-09-29T00:00:00.000Z'),
    updatedAt: new Date('2026-09-29T00:00:00.000Z'),
    caseType: SupportCaseType.QUALITY,
    status: SupportCaseStatus.OPEN,
    bookingId: 'booking-1',
    serviceOrderId: 'order-1',
    customerId: 'customer-1',
    technicianId: 'tech-1',
    createdByUserId: 'customer-1',
    assignedManagerId: null,
    reason: 'Thợ làm hỏng gạch ốp tường',
    description: null,
    resolutionCode: null,
    resolutionReason: null,
    evidenceRefs: null,
    resolvedAt: null,
    isUrgent: false,
    respondBy: null,
    holdCompletion: false,
    workflowVersion: 0,
    liableParty: null,
    amount: null,
    ...overrides,
  }) as SupportCase;

const makeService = (supportCase = makeCase(), withNotifications = true) => {
  const txRepo = {
    findOne: vi.fn().mockResolvedValue(supportCase),
    update: vi.fn().mockResolvedValue({ affected: 1 }),
    findOneByOrFail: vi.fn().mockResolvedValue(supportCase),
  };
  const queryBuilder = {
    andWhere: vi.fn().mockReturnThis(),
    orderBy: vi.fn().mockReturnThis(),
    addOrderBy: vi.fn().mockReturnThis(),
    skip: vi.fn().mockReturnThis(),
    take: vi.fn().mockReturnThis(),
    getManyAndCount: vi.fn().mockResolvedValue([[supportCase], 1]),
  };
  const supportRepository = {
    create: vi.fn((v) => v),
    save: vi.fn(async (v) => ({ ...v, id: 'case-new' })),
    count: vi.fn().mockResolvedValue(0),
    findOneBy: vi.fn().mockResolvedValue(supportCase),
    update: vi.fn().mockResolvedValue({ affected: 1 }),
    createQueryBuilder: vi.fn(() => queryBuilder),
    manager: {
      find: vi.fn().mockResolvedValue([{ id: 'sm-1' }, { id: 'sm-2' }]),
      findOne: vi.fn().mockResolvedValue(null),
      // D01: closing reads the case's safety pause (none here).
      transaction: vi.fn(async (cb: any) => cb({ getRepository: () => txRepo, count: async () => 0 })),
    },
  };
  const bookingRepository = { findOne: vi.fn().mockResolvedValue({ id: 'booking-1', customerId: 'customer-1' }) };
  const orderRepository = {
    findOne: vi.fn().mockResolvedValue({
      id: 'order-1',
      bookingId: 'booking-1',
      status: ServiceOrderStatus.UNDER_REPAIR,
      completedAt: null,
    }),
    find: vi.fn().mockResolvedValue([{ id: 'order-1', code: 'SO-0001' }]),
  };
  const assignmentRepository = { findOne: vi.fn().mockResolvedValue({ technicianId: 'tech-1' }) };
  const auditLogService = { log: vi.fn().mockResolvedValue(undefined), logWithManagerStrict: vi.fn().mockResolvedValue(undefined) };
  const notifications = { createManyNotifications: vi.fn().mockResolvedValue([]) };
  const service = new SupportCasesService(
    supportRepository as any,
    bookingRepository as any,
    orderRepository as any,
    { findOne: vi.fn() } as any,
    { findOne: vi.fn() } as any,
    assignmentRepository as any,
    auditLogService as any,
    { get: vi.fn() } as any,
    (withNotifications ? notifications : undefined) as any,
  );
  return { service, supportRepository, txRepo, queryBuilder, auditLogService, notifications, orderRepository };
};

/**
 * setHold runs in one transaction: order lock, then the case with NOWAIT (a command already holding the case makes it a
 * retryable conflict instead of an inverse wait), checks under the lock, one write and a strict audit in the same tx.
 */
const holdHarness = (caseOverrides: Partial<SupportCase> = {}, orderOverrides: Record<string, unknown> = {}) => {
  const f = makeService(makeCase(caseOverrides));
  const supportCase = makeCase(caseOverrides);
  const order = { id: 'order-1', status: ServiceOrderStatus.UNDER_REPAIR, completedAt: null, ...orderOverrides };
  const locks: string[] = [];
  const tx = {
    findOneBy: vi.fn(async () => supportCase),
    findOne: vi.fn(async (entity: { name: string }, query: { lock?: { mode: string; onLocked?: string } }) => {
      if (query.lock) locks.push(`${entity.name}:${query.lock.onLocked ?? 'wait'}`);
      return entity.name === 'ServiceOrder' ? order : supportCase;
    }),
    update: vi.fn(async () => ({ affected: 1 })),
  };
  f.supportRepository.manager.transaction = vi.fn(async (cb: any) => cb(tx));
  return { ...f, tx, locks };
};

describe('manager takes and holds a case', () => {
  it('moves OPEN to IN_REVIEW for the calling manager and audits it', async () => {
    const { service, supportRepository, auditLogService } = makeService();

    await service.startReview('case-1', SM);

    expect(supportRepository.update).toHaveBeenCalledWith(
      { id: 'case-1', status: SupportCaseStatus.OPEN, assignedManagerId: Or(IsNull(), Equal(SM.id)) },
      expect.objectContaining({ status: SupportCaseStatus.IN_REVIEW, assignedManagerId: 'sm-1', workflowVersion: expect.any(Function) }),
    );
    expect(auditLogService.log).toHaveBeenCalledWith(expect.objectContaining({ action: 'SUPPORT_CASE_REVIEW_STARTED' }));
  });

  it('answers 409 when someone already took it, 404 when missing, 403 for non managers', async () => {
    const taken = makeService();
    taken.supportRepository.update.mockResolvedValueOnce({ affected: 0 });
    await expect(taken.service.startReview('case-1', SM)).rejects.toBeInstanceOf(ConflictException);

    const missing = makeService();
    missing.supportRepository.update.mockResolvedValueOnce({ affected: 0 });
    missing.supportRepository.findOneBy.mockResolvedValueOnce(null);
    await expect(missing.service.startReview('nope', SM)).rejects.toBeInstanceOf(NotFoundException);

    await expect(makeService().service.startReview('case-1', { id: 'a', role: Role.ADMIN })).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('rejects a stale hold version before any write or audit', async () => {
    const f = holdHarness({ assignedManagerId: SM.id, workflowVersion: 1, status: SupportCaseStatus.IN_REVIEW });
    await expect(f.service.setHold('case-1', false, SM, 0)).rejects.toBeInstanceOf(ConflictException);
    expect(f.tx.update).not.toHaveBeenCalled();
    expect(f.auditLogService.logWithManagerStrict).not.toHaveBeenCalled();
  });

  it('requires an integer hold version at the API boundary and accepts zero', async () => {
    for (const version of [undefined, null, -1, 0.5]) {
      const dto = Object.assign(new SetSupportCaseHoldDto(), { hold: true, expectedVersion: version });
      expect(await validate(dto)).toEqual(expect.arrayContaining([expect.objectContaining({ property: 'expectedVersion' })]));
    }
    expect(await validate(Object.assign(new SetSupportCaseHoldDto(), { hold: true, expectedVersion: 0 }))).toEqual([]);
  });

  it('updates a hold against the version read under the order and case locks, and never waits on a busy case', async () => {
    const f = holdHarness({ assignedManagerId: SM.id, workflowVersion: 4, status: SupportCaseStatus.IN_REVIEW });
    await f.service.setHold('case-1', true, SM, 4);
    expect(f.locks).toEqual(['ServiceOrder:wait', 'SupportCase:nowait']);
    expect(f.tx.update).toHaveBeenCalledWith(SupportCase, 'case-1', { holdCompletion: true, workflowVersion: 5 });

    // Another command holds the case: a retryable conflict, no write and no audit of a lost update.
    const busy = holdHarness({ assignedManagerId: SM.id, workflowVersion: 4, status: SupportCaseStatus.IN_REVIEW });
    busy.tx.findOne.mockImplementation(async (entity: { name: string }) => {
      if (entity.name === 'ServiceOrder') return { id: 'order-1', status: ServiceOrderStatus.UNDER_REPAIR, completedAt: null };
      throw Object.assign(new Error('could not obtain lock'), { driverError: { code: '55P03' } });
    });
    await expect(busy.service.setHold('case-1', true, SM, 4)).rejects.toBeInstanceOf(ConflictException);
    expect(busy.tx.update).not.toHaveBeenCalled();
    expect(busy.auditLogService.logWithManagerStrict).not.toHaveBeenCalled();
  });

  it('holds and releases completion only for an unresolved, owned case linked to an unfinished order', async () => {
    const owned = { assignedManagerId: SM.id, status: SupportCaseStatus.IN_REVIEW };
    const ok = holdHarness(owned);
    await ok.service.setHold('case-1', true, SM, 0);
    expect(ok.tx.update).toHaveBeenCalledWith(SupportCase, 'case-1', { holdCompletion: true, workflowVersion: 1 });
    expect(ok.auditLogService.logWithManagerStrict).toHaveBeenCalledWith(ok.tx, expect.objectContaining({ action: 'SUPPORT_CASE_HOLD_COMPLETION' }));

    const release = holdHarness({ ...owned, holdCompletion: true });
    await release.service.setHold('case-1', false, SM, 0);
    expect(release.auditLogService.logWithManagerStrict).toHaveBeenLastCalledWith(release.tx,
      expect.objectContaining({ action: 'SUPPORT_CASE_RELEASE_COMPLETION' }));

    const noOrder = holdHarness({ ...owned, serviceOrderId: null });
    await expect(noOrder.service.setHold('case-1', true, SM, 0)).rejects.toBeInstanceOf(BadRequestException);

    for (const refused of [
      holdHarness({ ...owned, status: SupportCaseStatus.RESOLVED }),
      holdHarness({ status: SupportCaseStatus.OPEN, assignedManagerId: null }),
      holdHarness({ ...owned, assignedManagerId: 'sm-2' }),
      holdHarness(owned, { status: ServiceOrderStatus.COMPLETED, completedAt: new Date() }),
      holdHarness(owned, { status: ServiceOrderStatus.CANCELLED }),
    ]) {
      await expect(refused.service.setHold('case-1', true, SM, 0)).rejects.toBeInstanceOf(ConflictException);
      expect(refused.tx.update).not.toHaveBeenCalled();
      expect(refused.auditLogService.logWithManagerStrict).not.toHaveBeenCalled();
    }
    // Releasing a hold on a finished order stays possible: it only lifts the guard.
    const finished = holdHarness({ ...owned, holdCompletion: true }, { status: ServiceOrderStatus.COMPLETED, completedAt: new Date() });
    await finished.service.setHold('case-1', false, SM, 0);
    expect(finished.tx.update).toHaveBeenCalledWith(SupportCase, 'case-1', { holdCompletion: false, workflowVersion: 1 });
  });
});

describe('resolving a case', () => {
  const resolveInput = (overrides = {}) => ({
    finalStatus: SupportCaseStatus.RESOLVED,
    resolutionCode: 'warning_issued',
    reason: 'Đã nhắc nhở kỹ thuật viên và ghi nhận vào hồ sơ.',
    ...overrides,
  });

  it('accepts a standard outcome, records liable party and amount, releases the hold and notifies both parties', async () => {
    const { service, txRepo, notifications } = makeService(makeCase({ holdCompletion: true, status: SupportCaseStatus.IN_REVIEW }));

    await service.resolveCase('case-1', resolveInput({ liableParty: 'technician', amount: 150000 }) as any, SM);

    expect(txRepo.update).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ holdCompletion: false, liableParty: 'technician', amount: 150000, resolutionCode: 'warning_issued' }),
    );
    expect(notifications.createManyNotifications).toHaveBeenCalledWith([
      expect.objectContaining({ userId: 'customer-1', type: 'SUPPORT_CASE_RESOLVED' }),
      expect.objectContaining({ userId: 'tech-1', type: 'SUPPORT_CASE_RESOLVED' }),
    ]);
  });

  it('rejects a free-text outcome for a non-cash case but keeps cash cases on their own codes', async () => {
    const complaint = makeService();
    await expect(complaint.service.resolveCase('case-1', resolveInput({ resolutionCode: 'CUSTOMER_CONFIRMED' }) as any, SM)).rejects.toBeInstanceOf(BadRequestException);
    expect(complaint.txRepo.update).not.toHaveBeenCalled();

    const cash = makeService(makeCase({ caseType: SupportCaseType.CASH_MISMATCH }));
    await expect(cash.service.resolveCase('case-1', resolveInput({ resolutionCode: 'CUSTOMER_CONFIRMED' }) as any, SM)).resolves.toBeDefined();
  });

  it('validates the extra resolve fields', async () => {
    const errors = await validate(
      Object.assign(new ResolveSupportCaseDto(), {
        finalStatus: SupportCaseStatus.RESOLVED,
        resolutionCode: 'no_action',
        reason: 'Đã xem xét đầy đủ bằng chứng.',
        liableParty: 'nobody',
        amount: -5,
      }),
    );
    expect(errors.map((e) => e.property)).toEqual(expect.arrayContaining(['liableParty', 'amount']));
  });
});

describe('stop or replace queue', () => {
  const pipe = new ValidationPipe({
    whitelist: true,
    forbidNonWhitelisted: true,
    transform: true,
    transformOptions: { enableImplicitConversion: false },
  });
  const parse = (query: Record<string, unknown>): Promise<QuerySupportCasesDto> =>
    pipe.transform(query, { type: 'query', metatype: QuerySupportCasesDto });

  it('groups both sources before pagination and keeps other filters and the filtered total', async () => {
    const { service, queryBuilder } = makeService();
    const query = await parse({ stopOrReplace: 'true', status: 'open', page: '2', limit: '1' });
    expect(query.stopOrReplace).toBe(true);
    queryBuilder.getManyAndCount.mockResolvedValueOnce([[makeCase({ caseType: SupportCaseType.TECHNICIAN_REPLACEMENT })], 3]);
    const result = await service.findAll(query);
    expect(queryBuilder.andWhere).toHaveBeenCalledWith(
      '(supportCase.caseType = :replacementType OR supportCase.requestIntent = :stopIntent)',
      { replacementType: SupportCaseType.TECHNICIAN_REPLACEMENT, stopIntent: 'stop_or_replace' },
    );
    expect(queryBuilder.andWhere).toHaveBeenCalledWith('supportCase.status = :status', { status: SupportCaseStatus.OPEN });
    expect(queryBuilder.andWhere).toHaveBeenCalledBefore(queryBuilder.skip);
    expect(queryBuilder.skip).toHaveBeenCalledWith(1);
    expect(queryBuilder.take).toHaveBeenCalledWith(1);
    expect(result.total).toBe(3);
    expect(result.data).toHaveLength(1);
  });

  it.each([{}, { stopOrReplace: 'false' }])('keeps the ordinary case type filter for %j', async input => {
    const { service, queryBuilder } = makeService();
    const query = await parse({ ...input, caseType: SupportCaseType.QUALITY });
    expect(query.stopOrReplace).toBe('stopOrReplace' in input ? false : undefined);
    await service.findAll(query);
    expect(queryBuilder.andWhere).toHaveBeenCalledExactlyOnceWith('supportCase.caseType = :caseType', {
      caseType: SupportCaseType.QUALITY,
    });
  });

  it.each([[''], ['2'], ['yes'], [['true', 'false']]])('refuses invalid or repeated values: %j', async value => {
    await expect(parse({ stopOrReplace: value })).rejects.toBeInstanceOf(BadRequestException);
  });

  it('filters unassigned and overdue on the server including numeric query forms', async () => {
    const { service, queryBuilder } = makeService();
    const filters = await parse({ stopOrReplace: '1', unassigned: 'true', overdue: '1', search: ' door ' });
    await service.findAll(filters);
    expect(filters).toMatchObject({ stopOrReplace: true, unassigned: true, overdue: true });
    expect(queryBuilder.andWhere).toHaveBeenCalledWith('supportCase.assignedManagerId IS NULL');
    expect(queryBuilder.andWhere).toHaveBeenCalledWith(
      '(supportCase.respondBy < CURRENT_TIMESTAMP AND supportCase.status IN (:...activeStatuses))',
      { activeStatuses: [SupportCaseStatus.OPEN, SupportCaseStatus.IN_REVIEW] },
    );
    expect(queryBuilder.andWhere).toHaveBeenCalledWith(expect.stringContaining('ILIKE'), { search: '%door%' });
    expect(queryBuilder.andWhere.mock.invocationCallOrder.at(-1)).toBeLessThan(queryBuilder.skip.mock.invocationCallOrder[0]);
    const off = makeService();
    await off.service.findAll(await parse({ stopOrReplace: '0', unassigned: 'false', overdue: '0' }));
    expect(off.queryBuilder.andWhere).not.toHaveBeenCalled();
    await expect(parse({ unassigned: 'yes' })).rejects.toBeInstanceOf(BadRequestException);
    await expect(parse({ overdue: 'no' })).rejects.toBeInstanceOf(BadRequestException);
  });

  it('A03: looks a case up by its full id, its 8-character code or the exact order code, before pagination', async () => {
    const byOrder = 'EXISTS (SELECT 1 FROM service_orders code_order WHERE code_order.id = supportCase.serviceOrderId'
      + ' AND UPPER(code_order.code) = UPPER(:orderCode))';
    const cases: Array<[string, string | null, Record<string, string>]> = [
      ['#ABCD1234', 'CAST(supportCase.id AS text) LIKE :caseCodePrefix', { caseCodePrefix: 'abcd1234%', orderCode: 'ABCD1234' }],
      ['  abcd1234 ', 'CAST(supportCase.id AS text) LIKE :caseCodePrefix', { caseCodePrefix: 'abcd1234%' }],
      ['ABCD1234-0000-4000-8000-000000000001', '(supportCase.id = :caseCodeId OR supportCase.serviceOrderId = :caseCodeId)',
        { caseCodeId: 'abcd1234-0000-4000-8000-000000000001' }],
      ['SO-0001', null, { orderCode: 'SO-0001' }],
    ];
    for (const [code, byCase, params] of cases) {
      const { service, queryBuilder } = makeService();
      const filters = await parse({ code, status: SupportCaseStatus.OPEN });
      await service.findAll(filters);
      expect(queryBuilder.andWhere).toHaveBeenCalledWith(byCase ? `(${byCase} OR ${byOrder})` : byOrder, expect.objectContaining(params));
      expect(queryBuilder.andWhere).toHaveBeenCalledWith('supportCase.status = :status', { status: SupportCaseStatus.OPEN });
      expect(queryBuilder.andWhere.mock.invocationCallOrder.at(-1)).toBeLessThan(queryBuilder.skip.mock.invocationCallOrder[0]);
    }
    await expect(parse({ code: 'x'.repeat(65) })).rejects.toBeInstanceOf(BadRequestException);
  });

  it('A03: every queue row carries its order code, read in one query for the page', async () => {
    const { service, orderRepository } = makeService();
    const result = await service.findAll(await parse({}));
    expect(result.data[0]).toMatchObject({ serviceOrderId: 'order-1', serviceOrderCode: 'SO-0001' });
    expect(orderRepository.find).toHaveBeenCalledTimes(1);
    expect(orderRepository.find).toHaveBeenCalledWith(expect.objectContaining({ select: { id: true, code: true } }));
  });

  it('intersects stop sources with case type across two pages without double counting', async () => {
    const { service, queryBuilder } = makeService();
    const rows = [
      makeCase({ caseType: SupportCaseType.TECHNICIAN_REPLACEMENT }),
      makeCase({ id: '2', requestIntent: 'stop_or_replace' }),
      makeCase({ id: '3', caseType: SupportCaseType.TECHNICIAN_REPLACEMENT, requestIntent: 'stop_or_replace' }),
      makeCase({ id: '4' }),
    ];
    // Repository double simulates only the two query predicates being exercised.
    queryBuilder.getManyAndCount.mockImplementation(async () => {
      const matches = rows.filter(row => queryBuilder.andWhere.mock.calls.every(([sql, params]) => {
        if (sql === 'supportCase.caseType = :caseType') return row.caseType === params.caseType;
        if (sql === '(supportCase.caseType = :replacementType OR supportCase.requestIntent = :stopIntent)') {
          return row.caseType === params.replacementType || row.requestIntent === params.stopIntent;
        }
        throw new Error('Unexpected filter');
      }));
      const offset = queryBuilder.skip.mock.calls[0][0];
      return [matches.slice(offset, offset + queryBuilder.take.mock.calls[0][0]), matches.length];
    });
    const page = async (page: string, extra = {}) => {
      queryBuilder.andWhere.mockClear();
      queryBuilder.skip.mockClear();
      queryBuilder.take.mockClear();
      return service.findAll(await parse({ page, limit: '2', stopOrReplace: 'true', ...extra }));
    };
    const first = await page('1');
    const second = await page('2');
    expect([first.total, second.total]).toEqual([3, 3]);
    expect([...first.data, ...second.data].map(row => row.id)).toEqual(['case-1', '2', '3']);
    expect((await page('1', { caseType: SupportCaseType.QUALITY })).data.map(row => row.id)).toEqual(['2']);
  });

  it('guards the workbench as a service manager read', () => {
    expect(Reflect.getMetadata(ROLES_KEY, SupportCasesController.prototype.workbench)).toEqual([Role.SERVICE_MANAGER]);
    expect(Reflect.getMetadata(PERMISSION_KEY, SupportCasesController.prototype.workbench)).toEqual(['support:read_all']);
  });

  it('keeps the query whitelist strict', async () => {
    await expect(parse({ stopOrReplace: 'true', unknownFilter: 'true' })).rejects.toBeInstanceOf(BadRequestException);
  });
});

describe('queue ordering and notifications', () => {
  it('sorts the queue by urgency and response deadline when asked, newest first otherwise', async () => {
    const priority = makeService();
    await priority.service.findAll(Object.assign(new QuerySupportCasesDto(), { sort: 'priority' }));
    expect(priority.queryBuilder.orderBy).toHaveBeenCalledWith('supportCase.status', 'ASC');
    expect(priority.queryBuilder.addOrderBy).toHaveBeenCalledWith('supportCase.isUrgent', 'DESC');
    expect(priority.queryBuilder.addOrderBy).toHaveBeenCalledWith('supportCase.respondBy', 'ASC', 'NULLS LAST');

    const newest = makeService();
    await newest.service.findAll(new QuerySupportCasesDto());
    expect(newest.queryBuilder.orderBy).toHaveBeenCalledWith('supportCase.createdAt', 'DESC');
    expect(newest.queryBuilder.addOrderBy).not.toHaveBeenCalled();
  });

  it('alerts every manager when a case opens, urgently when flagged, and never fails the request', async () => {
    const urgent = makeService();
    await urgent.service.openCaseForActor(
      { caseType: SupportCaseType.PROPERTY_DAMAGE, reason: 'Thợ làm vỡ gạch', serviceOrderId: 'order-1', isUrgent: true } as any,
      { id: 'customer-1', role: Role.CUSTOMER },
    );
    expect(urgent.notifications.createManyNotifications).toHaveBeenCalledWith([
      expect.objectContaining({ userId: 'sm-1', type: 'SUPPORT_CASE_URGENT', referenceType: 'SUPPORT_CASE' }),
      expect.objectContaining({ userId: 'sm-2' }),
    ]);
    // The technician on the order hears about the customer's case too.
    expect(urgent.notifications.createManyNotifications).toHaveBeenCalledWith([
      expect.objectContaining({ userId: 'tech-1', type: 'SUPPORT_CASE_COUNTERPARTY' }),
    ]);

    const failing = makeService();
    failing.notifications.createManyNotifications.mockRejectedValueOnce(new Error('down'));
    await expect(
      failing.service.openCaseForActor(
        { caseType: SupportCaseType.QUALITY, reason: 'Chưa đạt yêu cầu', serviceOrderId: 'order-1' } as any,
        { id: 'customer-1', role: Role.CUSTOMER },
      ),
    ).resolves.toBeDefined();

    const silent = makeService(makeCase(), false);
    await expect(
      silent.service.openCaseForActor(
        { caseType: SupportCaseType.QUALITY, reason: 'Chưa đạt yêu cầu', serviceOrderId: 'order-1' } as any,
        { id: 'customer-1', role: Role.CUSTOMER },
      ),
    ).resolves.toBeDefined();
  });
});

describe('completion hold guard and routing', () => {
  it('is held only while an open case asks for it', async () => {
    const count = vi.fn().mockResolvedValueOnce(1).mockResolvedValueOnce(0);
    expect(await isCompletionHeld({ count } as any, 'order-1')).toBe(true);
    expect(await isCompletionHeld({ count } as any, 'order-1')).toBe(false);
    expect(count).toHaveBeenCalledWith(
      SupportCase,
      expect.objectContaining({ where: expect.objectContaining({ serviceOrderId: 'order-1', holdCompletion: true }) }),
    );
  });

  it('limits review and hold to service managers with the resolve permission', () => {
    for (const handler of [SupportCasesController.prototype.startReview, SupportCasesController.prototype.setHold]) {
      expect(Reflect.getMetadata(ROLES_KEY, handler)).toEqual([Role.SERVICE_MANAGER]);
      expect(Reflect.getMetadata(PERMISSION_KEY, handler)).toEqual(['support:resolve']);
    }
  });
});
