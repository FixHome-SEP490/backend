import 'reflect-metadata';
import { describe, expect, it, vi } from 'vitest';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { Role, ServiceOrderStatus, SupportCaseStatus, SupportCaseType } from '../../shared/enums';
import { ServiceOrder } from '../service-orders/entities/service-order.entity';
import { TechnicianAssignment } from '../service-orders/entities/technician-assignment.entity';
import { SupportCase, SupportCaseMessage } from './entities';
import { CreateGeneralSupportCaseDto, CreateHistoricalAppealDto, QueryMySupportThreadsDto } from './dto/scoped-support-case.dto';
import { ScopedSupportCasesService } from './scoped-support-cases.service';
import { isFollowUpParent } from './follow-up';
import { RbacService } from '../rbac/rbac.service';

const CUSTOMER = { id: '11111111-1111-4111-8111-111111111111', role: Role.CUSTOMER };
const TECH = { id: '22222222-2222-4222-8222-222222222222', role: Role.TECHNICIAN };
const ORDER = '33333333-3333-4333-8333-333333333333';
const REQ = '44444444-4444-4444-8444-444444444444';

type Row = Record<string, unknown>;
type Store = { cases: Row[]; messages: Row[]; order?: Row | null; assignments?: Row[]; managers?: Row[]; readAll?: boolean };

const matches = (row: Row, where: Row) => Object.entries(where).every(([key, value]) => {
  const op = value as { _type?: string; _value?: unknown[] };
  return op?._type === 'in' ? op._value!.includes(row[key]) : row[key] === value;
});

function harness(store: Store, options: { failSave?: unknown } = {}) {
  const calls: string[] = [];
  const audits: Row[] = [];
  let seq = 0;
  const manager = {
    query: vi.fn(async (sql: string) => { calls.push(sql.includes('advisory') ? 'lock' : 'query'); return []; }),
    count: vi.fn(async (_entity: unknown, { where }: { where: Row }) => store.cases.filter((row) => matches(row, where)).length),
    find: vi.fn(async (entity: unknown, { where }: { where: Row }) =>
      entity === TechnicianAssignment ? (store.assignments ?? []).filter((row) => matches(row, where)) : []),
    findOne: vi.fn(async (entity: unknown, { where }: { where: Row }) => {
      if (entity === ServiceOrder) return store.order && store.order.id === where.id ? store.order : null;
      if (entity === SupportCase) return store.cases.find((row) => matches(row, where)) ?? null;
      if (entity === SupportCaseMessage) return store.messages.find((row) => matches(row, where)) ?? null;
      return null;
    }),
    create: vi.fn((_entity: unknown, data: Row) => ({ ...data })),
    save: vi.fn(async (entity: unknown, data: Row) => {
      if (options.failSave && entity === SupportCase) throw options.failSave;
      const row = { id: `${entity === SupportCase ? 'case' : 'msg'}-${++seq}`, ...data };
      calls.push(entity === SupportCase ? 'case' : 'message');
      (entity === SupportCase ? store.cases : store.messages).push(row);
      return row;
    }),
  };
  const dataSource = {
    manager,
    transaction: vi.fn(async (work: (tx: typeof manager) => Promise<unknown>) => work(manager)),
    query: vi.fn(async () => store.managers ?? []),
  };
  const audit = { logWithManagerStrict: vi.fn(async (_tx: unknown, entry: Row) => { calls.push('audit'); audits.push(entry); }) };
  const notifications = { createManyNotifications: vi.fn(async () => undefined) };
  const rbac = { hasPermission: vi.fn(async () => store.readAll ?? true) };
  const moduleRef = { get: vi.fn((token: unknown) => (token === RbacService ? rbac : undefined)) };
  const service = new ScopedSupportCasesService(dataSource as never, audit as never, moduleRef as never, notifications as never);
  return { service, calls, audits, notifications, rbac, dataSource };
}

const general = (message = 'Tôi không đăng nhập được bằng số mới', category = 'account_login') =>
  ({ requestId: REQ, category, message }) as CreateGeneralSupportCaseDto;
const appeal = (reason = 'Tôi bị hủy đơn nhưng đã đến đúng giờ') => ({ requestId: REQ, serviceOrderId: ORDER, reason }) as CreateHistoricalAppealDto;

describe('N01 general support case', () => {
  it('writes the case and its first message in one transaction, under the per-account lock, then audits without the text', async () => {
    const store: Store = { cases: [], messages: [], managers: [{ id: 'sm-1', role: 'service_manager' }] };
    const h = harness(store);
    const outcome = await h.service.openGeneral(general(), CUSTOMER);
    expect(outcome).toMatchObject({ replayed: false, reused: false });
    expect(h.calls).toEqual(['lock', 'case', 'message', 'audit']);
    expect(store.cases[0]).toMatchObject({
      caseType: SupportCaseType.OTHER, caseScope: 'general', supportCategory: 'account_login', customerId: CUSTOMER.id,
      technicianId: null, bookingId: null, serviceOrderId: null, createdByUserId: CUSTOMER.id, requestId: REQ, status: SupportCaseStatus.OPEN,
    });
    expect(String(store.cases[0].requestFingerprint)).toMatch(/^[0-9a-f]{64}$/);
    expect(store.messages[0]).toMatchObject({ channel: 'customer', senderRole: 'customer', clientMessageId: REQ, content: general().message });
    expect(JSON.stringify(h.audits[0])).not.toContain('đăng nhập');
    expect(h.audits[0]).toMatchObject({ action: 'SUPPORT_CASE_GENERAL_OPENED' });
    expect(h.notifications.createManyNotifications).toHaveBeenCalledTimes(1);
  });

  it('D10: a technician cannot open a "booking_help" case (400, nothing written); a customer can', async () => {
    const store: Store = { cases: [], messages: [] };
    await expect(harness(store).service.openGeneral(general(undefined, 'booking_help'), TECH)).rejects.toMatchObject({ status: 400 });
    expect(store.cases).toHaveLength(0);
    expect(store.messages).toHaveLength(0);
    await harness(store).service.openGeneral(general(undefined, 'booking_help'), CUSTOMER);
    expect(store.cases[0]).toMatchObject({ supportCategory: 'booking_help', customerId: CUSTOMER.id });
  });

  it('a technician case has only the technician party and thread', async () => {
    const store: Store = { cases: [], messages: [] };
    await harness(store).service.openGeneral(general(), TECH);
    expect(store.cases[0]).toMatchObject({ customerId: null, technicianId: TECH.id });
    expect(store.messages[0]).toMatchObject({ channel: 'technician', senderRole: 'technician' });
  });

  it('E5: the same request replays the stored case; another account, scope or content is 409 SUPPORT_COMMAND_REUSED', async () => {
    const store: Store = { cases: [], messages: [] };
    const first = harness(store);
    const created = await first.service.openGeneral(general(), CUSTOMER);
    const again = harness(store);
    await expect(again.service.openGeneral(general(), CUSTOMER)).resolves.toMatchObject({ caseId: created.caseId, replayed: true,
      firstMessageId: created.firstMessageId });
    expect(again.notifications.createManyNotifications).not.toHaveBeenCalled();
    await expect(again.service.openGeneral(general('Một nội dung khác hẳn ban đầu'), CUSTOMER)).rejects.toMatchObject({ status: 409 });
    await expect(again.service.openGeneral(general(), { ...CUSTOMER, id: 'someone-else' })).rejects.toMatchObject({ status: 409 });
    store.cases[0].caseScope = null;
    await expect(again.service.openGeneral(general(), CUSTOMER)).rejects.toMatchObject({ status: 409 });
    expect(store.cases).toHaveLength(1);
  });

  it('E4: a fourth open general case is 409 SUPPORT_OPEN_CASE_LIMIT; a replay at the cap still returns its case', async () => {
    const open = (status: SupportCaseStatus) => ({ createdByUserId: CUSTOMER.id, caseScope: 'general', status });
    const store: Store = { cases: [open(SupportCaseStatus.OPEN), open(SupportCaseStatus.IN_REVIEW), open(SupportCaseStatus.RESOLVED)], messages: [] };
    const created = await harness(store).service.openGeneral(general(), CUSTOMER);
    const blocked = harness(store);
    await expect(blocked.service.openGeneral({ ...general(), requestId: '55555555-5555-4555-8555-555555555555' }, CUSTOMER))
      .rejects.toMatchObject({ response: expect.objectContaining({ code: 'SUPPORT_OPEN_CASE_LIMIT' }) });
    await expect(blocked.service.openGeneral(general(), CUSTOMER)).resolves.toMatchObject({ caseId: created.caseId, replayed: true });
  });

  it('a race on the request id answers with the stored case; any other unique violation is rethrown', async () => {
    const store: Store = { cases: [], messages: [] };
    const race = Object.assign(new Error('dup'), { driverError: { code: '23505', constraint: 'uq_support_cases_request_id' } });
    const h = harness(store, { failSave: race });
    // The winner's fingerprint is the same request's: compute it by opening once in a throwaway store.
    const probe: Store = { cases: [], messages: [] };
    await harness(probe).service.openGeneral(general(), CUSTOMER);
    store.cases.length = 0;
    h.dataSource.transaction.mockImplementationOnce(async () => {
      store.cases.push({ ...probe.cases[0], id: 'winner' });
      throw race;
    });
    await expect(h.service.openGeneral(general(), CUSTOMER)).resolves.toMatchObject({ caseId: 'winner', replayed: true });
    const other = harness({ cases: [], messages: [] }, { failSave: Object.assign(new Error('x'), { driverError: { code: '23505', constraint: 'other' } }) });
    await expect(other.service.openGeneral(general(), CUSTOMER)).rejects.toThrow('x');
  });

  it('only customers and technicians open one; stored notifications go only to managers who can read the queue', async () => {
    await expect(harness({ cases: [], messages: [] }).service.openGeneral(general(), { id: 'sm', role: Role.SERVICE_MANAGER })).rejects.toMatchObject({ status: 403 });
    const store: Store = { cases: [], messages: [], managers: [{ id: 'sm-1', role: 'service_manager' }], readAll: false };
    const h = harness(store);
    await h.service.openGeneral(general(), CUSTOMER);
    expect(h.notifications.createManyNotifications).not.toHaveBeenCalled();
    expect(String((h.dataSource.query.mock.calls as unknown[][])[0]?.[0])).toContain("status = 'active' AND is_active = true");
  });

  it('the body takes no order or booking field and needs a v4 request id, a known category and 10–2000 characters', () => {
    const errors = (plain: Row) => validateSync(plainToInstance(CreateGeneralSupportCaseDto, plain), { whitelist: true, forbidNonWhitelisted: true })
      .map((error) => error.property);
    expect(errors({ requestId: REQ, category: 'app_issue', message: '  Ứng dụng bị treo khi mở  ' })).toEqual([]);
    expect(errors({ requestId: REQ, category: 'app_issue', message: 'ngắn' })).toEqual(['message']);
    expect(errors({ requestId: REQ, category: 'refund', message: 'Ứng dụng bị treo khi mở' })).toEqual(['category']);
    expect(errors({ requestId: REQ, category: 'app_issue', message: 'Ứng dụng bị treo khi mở', serviceOrderId: ORDER })).toEqual(['serviceOrderId']);
    expect(validateSync(plainToInstance(QueryMySupportThreadsDto, { scope: 'GENERAL' }))).toEqual([]);
    expect(validateSync(plainToInstance(QueryMySupportThreadsDto, { scope: 'general' }))).not.toEqual([]);
  });
});

describe('L03 historical appeal', () => {
  const cancelled = { id: ORDER, status: ServiceOrderStatus.CANCELLED };
  const held = (isActive = false) => ({ id: 'asg-1', serviceOrderId: ORDER, technicianId: TECH.id, isActive });

  it('a technician who no longer holds a cancelled order opens an appeal with no customer and no booking', async () => {
    const store: Store = { cases: [], messages: [], order: cancelled, assignments: [held()] };
    const h = harness(store);
    await expect(h.service.openHistoricalAppeal(appeal(), TECH)).resolves.toMatchObject({ replayed: false, reused: false });
    expect(store.cases[0]).toMatchObject({ caseType: SupportCaseType.CANCELLATION_REVIEW, caseScope: 'historical_appeal', customerId: null,
      bookingId: null, technicianId: TECH.id, serviceOrderId: ORDER, supportCategory: null });
    expect(store.messages[0]).toMatchObject({ channel: 'technician' });
    expect(h.audits[0]).toMatchObject({ action: 'SUPPORT_HISTORICAL_APPEAL_OPENED', after: expect.objectContaining({ assignmentId: 'asg-1' }) });
    expect(h.calls).not.toContain('lock');
  });

  it('a missing order and an order never held answer the same 404; a live or still-held order is 409', async () => {
    await expect(harness({ cases: [], messages: [], order: null }).service.openHistoricalAppeal(appeal(), TECH)).rejects.toMatchObject({ status: 404 });
    await expect(harness({ cases: [], messages: [], order: cancelled, assignments: [] }).service.openHistoricalAppeal(appeal(), TECH))
      .rejects.toMatchObject({ status: 404 });
    await expect(harness({ cases: [], messages: [], order: { ...cancelled, status: ServiceOrderStatus.UNDER_REPAIR }, assignments: [held()] })
      .service.openHistoricalAppeal(appeal(), TECH)).rejects.toMatchObject({ status: 409 });
    await expect(harness({ cases: [], messages: [], order: cancelled, assignments: [held(true)] }).service.openHistoricalAppeal(appeal(), TECH))
      .rejects.toMatchObject({ status: 409 });
    await expect(harness({ cases: [], messages: [] }).service.openHistoricalAppeal(appeal(), CUSTOMER)).rejects.toMatchObject({ status: 403 });
  });

  const PHOTO = (n: number) => `https://res.cloudinary.com/demo/image/upload/v17/fixhome/media/photo-${n}.jpg`;

  it('keeps the photos on the case, and they are part of the request id\'s content; without photos nothing changes', async () => {
    const held = { id: 'as-1', serviceOrderId: ORDER, technicianId: TECH.id, isActive: false, assignedAt: new Date() };
    const store: Store = { cases: [], messages: [], order: { id: ORDER, status: ServiceOrderStatus.CANCELLED }, assignments: [held] };
    const h = harness(store);
    const sent = { ...appeal(), evidenceRefs: [PHOTO(1), PHOTO(2)] };
    const created = await h.service.openHistoricalAppeal(sent, TECH);
    expect(store.cases[0].evidenceRefs).toEqual([PHOTO(1), PHOTO(2)]);
    expect(h.audits[0]).toMatchObject({ after: { photoCount: 2 } });
    expect(JSON.stringify(h.audits[0])).not.toContain('cloudinary');
    await expect(h.service.openHistoricalAppeal(sent, TECH)).resolves.toMatchObject({ caseId: created.caseId, replayed: true });
    for (const evidenceRefs of [[PHOTO(1)], [PHOTO(1), PHOTO(3)], undefined]) {
      await expect(h.service.openHistoricalAppeal({ ...appeal(), evidenceRefs }, TECH)).rejects.toMatchObject({ status: 409 });
    }
    const plain: Store = { ...store, cases: [], messages: [] };
    await harness(plain).service.openHistoricalAppeal(appeal(), TECH);
    expect(plain.cases[0].evidenceRefs).toBeNull();
    // An empty list is the same request as no list.
    await expect(harness(plain).service.openHistoricalAppeal({ ...appeal(), evidenceRefs: [] }, TECH)).resolves.toMatchObject({ replayed: true });
  });

  it('takes 0 to 3 distinct photos uploaded to FixHome, nothing else', () => {
    const errors = (evidenceRefs: unknown) => validateSync(plainToInstance(CreateHistoricalAppealDto, { ...appeal(), evidenceRefs })).length;
    for (const good of [undefined, null, [], [PHOTO(1)], [PHOTO(1), PHOTO(2), PHOTO(3)]]) expect(errors(good)).toBe(0);
    for (const bad of [PHOTO(1), [PHOTO(1), PHOTO(1)], [1, 2, 3, 4].map(PHOTO), ['file:///a.jpg'], [''], ['https://evil.test/fixhome/media/a.jpg'],
      ['https://evil.test/?u=https://res.cloudinary.com/demo/image/upload/fixhome/media/a.jpg'], [`${PHOTO(1)}?x=1`], [ORDER], [7]]) {
      expect(errors(bad), JSON.stringify(bad)).toBe(1);
    }
  });

  it('one open appeal per order and technician: a new request gets the open one (reused), also after losing the race', async () => {
    const existing = { id: 'open-appeal', serviceOrderId: ORDER, technicianId: TECH.id, caseScope: 'historical_appeal', status: SupportCaseStatus.IN_REVIEW };
    const h = harness({ cases: [existing], messages: [], order: cancelled, assignments: [held()] });
    await expect(h.service.openHistoricalAppeal(appeal(), TECH)).resolves.toMatchObject({ caseId: 'open-appeal', reused: true });
    expect(h.notifications.createManyNotifications).not.toHaveBeenCalled();

    const store: Store = { cases: [], messages: [], order: cancelled, assignments: [held()] };
    const raced = harness(store);
    raced.dataSource.transaction.mockImplementationOnce(async () => {
      store.cases.push(existing);
      throw Object.assign(new Error('dup'), { driverError: { code: '23505', constraint: 'uq_support_cases_open_historical_appeal' } });
    });
    await expect(raced.service.openHistoricalAppeal(appeal(), TECH)).resolves.toMatchObject({ caseId: 'open-appeal', reused: true });
  });

  it('the body is request id, order id and a 10–2000 character reason only', () => {
    const errors = (plain: Row) => validateSync(plainToInstance(CreateHistoricalAppealDto, plain), { whitelist: true, forbidNonWhitelisted: true })
      .map((error) => error.property);
    expect(errors({ requestId: REQ, serviceOrderId: ORDER, reason: 'Tôi đã đến đúng giờ hẹn' })).toEqual([]);
    expect(errors({ requestId: REQ, serviceOrderId: ORDER, reason: 'Tôi đã đến đúng giờ hẹn', customerId: CUSTOMER.id })).toEqual(['customerId']);
  });
});

describe('E2: scoped cases have no follow-up', () => {
  it('a closed general case or appeal is never a follow-up parent', () => {
    const closed = { status: SupportCaseStatus.RESOLVED, caseType: SupportCaseType.OTHER, customerId: CUSTOMER.id, technicianId: null };
    expect(isFollowUpParent(closed, CUSTOMER)).toBe(true);
    expect(isFollowUpParent({ ...closed, caseScope: 'general' }, CUSTOMER)).toBe(false);
    expect(isFollowUpParent({ ...closed, caseType: SupportCaseType.CANCELLATION_REVIEW, customerId: null, technicianId: TECH.id,
      caseScope: 'historical_appeal' }, TECH)).toBe(false);
  });
});
