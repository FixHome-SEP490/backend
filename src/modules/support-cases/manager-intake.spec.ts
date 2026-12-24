import 'reflect-metadata';
import { ConflictException, ForbiddenException, NotFoundException, ValidationPipe } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import { ROLES_KEY } from '../../common/decorators/roles.decorator';
import { PERMISSION_KEY } from '../../common/decorators/require-permission.decorator';
import { Booking } from '../bookings/entities/booking.entity';
import { ServiceOrder } from '../service-orders/entities/service-order.entity';
import { TechnicianAssignment } from '../service-orders/entities/technician-assignment.entity';
import { Role, ServiceOrderStatus, SupportCaseStatus, SupportCaseType } from '../../shared/enums';
import { OpenCaseFromOrderDto } from './dto/open-case-from-order.dto';
import { SupportCase } from './entities/support-case.entity';
import { SupportCaseIntakeReceipt } from './entities/support-case-intake-receipt.entity';
import { openCaseFromOrder } from './manager-intake';
import { SupportCasesController } from './support-cases.controller';

const SM = { id: 'manager-1', role: Role.SERVICE_MANAGER };
const ORDER_ID = '11111111-1111-4111-8111-111111111111';
const REQUEST_ID = '22222222-2222-4222-8222-222222222222';
const body = (overrides: Partial<OpenCaseFromOrderDto> = {}) => ({
  requestId: REQUEST_ID, serviceOrderId: ORDER_ID, caseType: SupportCaseType.QUALITY,
  contactSource: 'customer_call', reason: '  Khách gọi báo máy vẫn chảy nước  ', ...overrides,
}) as OpenCaseFromOrderDto;

type Store = { cases: Partial<SupportCase>[]; receipts?: Partial<SupportCaseIntakeReceipt>[]; order?: Partial<ServiceOrder> | null; booking?: Partial<Booking> | null; assignment?: Partial<TechnicianAssignment> | null };

function fakeManager(store: Store) {
  const writes: Array<{ entity: unknown; data: unknown }> = [];
  const match = (row: Record<string, unknown>, where: Record<string, unknown>) => Object.entries(where).every(([key, value]) => {
    const operator = value as { _type?: string; _value?: unknown[] };
    if (operator?._type === 'isNull') return row[key] == null;
    return operator?._type === 'in' ? operator._value!.includes(row[key]) : row[key] === value;
  });
  const findOneBy = vi.fn(async (entity: unknown, where: Record<string, unknown>) => {
    if (entity === SupportCase) return (store.cases.find(row => match(row as Record<string, unknown>, where)) ?? null);
    if (entity === SupportCaseIntakeReceipt) return ((store.receipts ??= []).find(row => match(row as Record<string, unknown>, where)) ?? null);
    if (entity === ServiceOrder) return store.order && store.order.id === where.id ? store.order : null;
    if (entity === TechnicianAssignment) return store.assignment ?? null;
    return null;
  });
  const manager: any = {
    findOneBy,
    findOne: vi.fn(async (entity: unknown, options: { where: Record<string, unknown> }) => {
      if (entity === Booking) return store.booking && store.booking.id === options.where.id ? store.booking : null;
      return findOneBy(entity, options.where);
    }),
    create: vi.fn((_entity: unknown, data: Record<string, unknown>) => ({ ...data })),
    save: vi.fn(async (entity: unknown, data: Record<string, unknown>) => {
      writes.push({ entity, data });
      const saved = { ...data, id: 'case-new' };
      store.cases.push(saved as Partial<SupportCase>);
      return saved;
    }),
    update: vi.fn(async (entity: unknown, _where: unknown, data: unknown) => { writes.push({ entity, data }); return { affected: 1 }; }),
    insert: vi.fn(async (entity: unknown, data: unknown) => {
      writes.push({ entity, data });
      if (entity === SupportCaseIntakeReceipt) (store.receipts ??= []).push(data as Partial<SupportCaseIntakeReceipt>);
    }),
  };
  manager.transaction = vi.fn(async (work: (tx: unknown) => unknown) => work(manager));
  return { manager, writes };
}

const audit = () => ({ logWithManagerStrict: vi.fn(async () => undefined) });
const orderStore = (overrides: Partial<Store> = {}): Store => ({
  cases: [],
  order: { id: ORDER_ID, bookingId: 'booking-1', status: ServiceOrderStatus.UNDER_REPAIR },
  booking: { id: 'booking-1', customerId: 'customer-1' },
  assignment: { technicianId: 'technician-1', isActive: true },
  ...overrides,
});

describe('a service manager opens a case from an order (QD-01)', () => {
  it('creates an open, unclaimed case for the order and writes nothing to the order, booking or assignment', async () => {
    const { manager, writes } = fakeManager(orderStore());
    const log = audit();
    await expect(openCaseFromOrder(manager, log, body(), SM)).resolves.toEqual({ caseId: 'case-new', reusedReason: null });
    expect(writes).toHaveLength(2);
    expect(writes[0].entity).toBe(SupportCase);
    expect(writes[0].data).toMatchObject({
      caseType: SupportCaseType.QUALITY, status: SupportCaseStatus.OPEN, serviceOrderId: ORDER_ID, bookingId: 'booking-1',
      customerId: 'customer-1', technicianId: 'technician-1', createdByUserId: SM.id, assignedManagerId: null,
      reason: 'Khách gọi báo máy vẫn chảy nước', contactSource: 'customer_call', requestId: REQUEST_ID,
      holdCompletion: false, requestIntent: null,
    });
    // The booking is locked to serialize two managers, and only read.
    expect(manager.findOne).toHaveBeenCalledWith(Booking, { where: { id: 'booking-1' }, lock: { mode: 'pessimistic_write' } });
    // A01: the receipt of this command is written in the same transaction as the case.
    expect(writes[1]).toEqual({ entity: SupportCaseIntakeReceipt, data: { requestId: REQUEST_ID, caseId: 'case-new', actorUserId: SM.id,
      serviceOrderId: ORDER_ID, caseType: SupportCaseType.QUALITY, contactSource: 'customer_call', outcome: 'created' } });
    expect(manager.update).not.toHaveBeenCalled();
    expect(log.logWithManagerStrict).toHaveBeenCalledWith(manager, expect.objectContaining({
      action: 'SUPPORT_CASE_OPENED_BY_MANAGER', resourceId: 'case-new', actorUserId: SM.id }));
  });

  it('leaves the technician empty when nobody holds the order yet', async () => {
    const { manager, writes } = fakeManager(orderStore({ assignment: null }));
    await openCaseFromOrder(manager, audit(), body(), SM);
    expect(writes[0].data).toMatchObject({ technicianId: null });
  });

  it('returns the case a retry of the same command already created, without writing again', async () => {
    const store = orderStore({ cases: [{ id: 'case-old', requestId: REQUEST_ID, createdByUserId: SM.id, serviceOrderId: ORDER_ID,
      caseType: SupportCaseType.QUALITY, status: SupportCaseStatus.IN_REVIEW }] });
    const { manager, writes } = fakeManager(store);
    await expect(openCaseFromOrder(manager, audit(), body(), SM)).resolves.toEqual({ caseId: 'case-old', reusedReason: 'request_replay' });
    expect(writes).toHaveLength(0);
    expect(manager.transaction).not.toHaveBeenCalled();
  });

  it('refuses a command id already used for another order, type or manager', async () => {
    for (const prior of [{ serviceOrderId: 'other-order' }, { caseType: SupportCaseType.CONDUCT }, { createdByUserId: 'manager-2' }]) {
      const { manager } = fakeManager(orderStore({ cases: [{ id: 'case-old', requestId: REQUEST_ID, createdByUserId: SM.id,
        serviceOrderId: ORDER_ID, caseType: SupportCaseType.QUALITY, ...prior }] }));
      await expect(openCaseFromOrder(manager, audit(), body(), SM)).rejects.toBeInstanceOf(ConflictException);
    }
  });

  it('reuses the case already open for the same order and type, whoever opened it', async () => {
    const store = orderStore({ cases: [{ id: 'case-customer', requestId: null, createdByUserId: 'customer-1', serviceOrderId: ORDER_ID,
      caseType: SupportCaseType.QUALITY, status: SupportCaseStatus.OPEN }] });
    const { manager, writes } = fakeManager(store);
    await expect(openCaseFromOrder(manager, audit(), body(), SM)).resolves.toEqual({ caseId: 'case-customer', reusedReason: 'open_case' });
    // A01: the reused case gets a receipt too; the case itself is not written.
    expect(writes).toEqual([{ entity: SupportCaseIntakeReceipt, data: expect.objectContaining({
      requestId: REQUEST_ID, caseId: 'case-customer', actorUserId: SM.id, outcome: 'open_case' }) }]);
  });

  it('A01: replaying a command that reused an open case returns that case, even after it closed', async () => {
    const store = orderStore({ cases: [{ id: 'case-customer', requestId: null, createdByUserId: 'customer-1', serviceOrderId: ORDER_ID,
      caseType: SupportCaseType.QUALITY, status: SupportCaseStatus.OPEN }] });
    const { manager, writes } = fakeManager(store);
    await openCaseFromOrder(manager, audit(), body(), SM);
    store.cases[0].status = SupportCaseStatus.RESOLVED;
    writes.length = 0;
    await expect(openCaseFromOrder(manager, audit(), body(), SM)).resolves.toEqual({ caseId: 'case-customer', reusedReason: 'request_replay' });
    expect(writes).toHaveLength(0);
    // A new request id after the close is a deliberate new intake and gets a new case.
    await expect(openCaseFromOrder(manager, audit(), body({ requestId: '33333333-3333-4333-8333-333333333333' }), SM))
      .resolves.toEqual({ caseId: 'case-new', reusedReason: null });
  });

  it('A01: replaying a created case answers the same id after it closed, without writing', async () => {
    const store = orderStore();
    const { manager, writes } = fakeManager(store);
    await openCaseFromOrder(manager, audit(), body(), SM);
    store.cases[0].status = SupportCaseStatus.REJECTED;
    writes.length = 0;
    await expect(openCaseFromOrder(manager, audit(), body(), SM)).resolves.toEqual({ caseId: 'case-new', reusedReason: 'request_replay' });
    expect(writes).toHaveLength(0);
  });

  it('A01: the same request id with another intent is a conflict and opens nothing', async () => {
    for (const changed of [{ serviceOrderId: '44444444-4444-4444-8444-444444444444' }, { caseType: SupportCaseType.CONDUCT },
      { contactSource: 'technician_call' }] as Partial<OpenCaseFromOrderDto>[]) {
      const store = orderStore({ cases: [{ id: 'case-customer', serviceOrderId: ORDER_ID, caseType: SupportCaseType.QUALITY,
        status: SupportCaseStatus.OPEN, createdByUserId: 'customer-1' }] });
      const { manager, writes } = fakeManager(store);
      await openCaseFromOrder(manager, audit(), body(), SM);
      writes.length = 0;
      await expect(openCaseFromOrder(manager, audit(), body(changed), SM)).rejects.toBeInstanceOf(ConflictException);
      expect(writes).toHaveLength(0);
    }
    const { manager } = fakeManager(orderStore({ receipts: [{ requestId: REQUEST_ID, caseId: 'case-x', actorUserId: 'manager-2',
      serviceOrderId: ORDER_ID, caseType: SupportCaseType.QUALITY, contactSource: 'customer_call', outcome: 'created' }] }));
    await expect(openCaseFromOrder(manager, audit(), body(), SM)).rejects.toBeInstanceOf(ConflictException);
  });

  it('opens a new case when the only case of that type is closed, or the open one is of another type', async () => {
    const store = orderStore({ cases: [
      { id: 'case-closed', serviceOrderId: ORDER_ID, caseType: SupportCaseType.QUALITY, status: SupportCaseStatus.RESOLVED },
      { id: 'case-other', serviceOrderId: ORDER_ID, caseType: SupportCaseType.CONDUCT, status: SupportCaseStatus.OPEN },
    ] });
    const { manager } = fakeManager(store);
    await expect(openCaseFromOrder(manager, audit(), body(), SM)).resolves.toEqual({ caseId: 'case-new', reusedReason: null });
  });

  it('answers 404 for an unknown order and 403 for anyone but a service manager', async () => {
    const { manager } = fakeManager(orderStore({ order: null }));
    await expect(openCaseFromOrder(manager, audit(), body(), SM)).rejects.toBeInstanceOf(NotFoundException);
    for (const role of [Role.ADMIN, Role.CUSTOMER, Role.TECHNICIAN]) {
      await expect(openCaseFromOrder(fakeManager(orderStore()).manager, audit(), body(), { id: 'x', role })).rejects.toBeInstanceOf(ForbiddenException);
    }
  });

  it('A01: returns the winner when two retries race on the receipt key', async () => {
    const store = orderStore();
    const { manager } = fakeManager(store);
    manager.transaction = vi.fn(async () => {
      store.receipts = [{ requestId: REQUEST_ID, caseId: 'case-open', actorUserId: SM.id, serviceOrderId: ORDER_ID,
        caseType: SupportCaseType.QUALITY, contactSource: 'customer_call', outcome: 'open_case' }];
      throw Object.assign(new Error('duplicate key'), { driverError: { code: '23505', constraint: 'pk_support_case_intake_receipts' } });
    });
    await expect(openCaseFromOrder(manager, audit(), body(), SM)).resolves.toEqual({ caseId: 'case-open', reusedReason: 'request_replay' });
  });

  it('returns the winner when two retries of one command race to insert', async () => {
    const store = orderStore();
    const { manager } = fakeManager(store);
    manager.transaction = vi.fn(async () => {
      store.cases.push({ id: 'case-winner', requestId: REQUEST_ID, createdByUserId: SM.id, serviceOrderId: ORDER_ID, caseType: SupportCaseType.QUALITY });
      throw Object.assign(new Error('duplicate key'), { driverError: { code: '23505', constraint: 'uq_support_cases_request_id' } });
    });
    await expect(openCaseFromOrder(manager, audit(), body(), SM)).resolves.toEqual({ caseId: 'case-winner', reusedReason: 'request_replay' });
  });
});

describe('open-from-order request body', () => {
  const pipe = new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: true, transformOptions: { enableImplicitConversion: false } });
  const validate = (value: object) => pipe.transform(value, { type: 'body', metatype: OpenCaseFromOrderDto });

  it('accepts a complete body and trims the reason', async () => {
    await expect(validate({ ...body(), isUrgent: true })).resolves.toMatchObject({ reason: 'Khách gọi báo máy vẫn chảy nước', isUrgent: true });
    await expect(validate(body({ caseType: SupportCaseType.TECHNICIAN_REPLACEMENT })))
      .resolves.toMatchObject({ caseType: SupportCaseType.TECHNICIAN_REPLACEMENT });
  });

  it('refuses case types with their own workflow, unknown sources, short reasons and a missing command id', async () => {
    for (const caseType of [SupportCaseType.MID_JOB_INTERRUPTION, SupportCaseType.TECHNICIAN_DELAY,
      SupportCaseType.MATCHING_EXHAUSTED, SupportCaseType.CASH_MISMATCH, SupportCaseType.CASH_NON_RESPONSE]) {
      await expect(validate({ ...body(), caseType })).rejects.toBeDefined();
    }
    await expect(validate({ ...body(), contactSource: 'walk_in' })).rejects.toBeDefined();
    await expect(validate({ ...body(), reason: '   ngắn    ' })).rejects.toBeDefined();
    const { requestId: _omit, ...withoutId } = body();
    await expect(validate(withoutId)).rejects.toBeDefined();
    await expect(validate({ ...body(), status: 'resolved' })).rejects.toBeDefined();
  });
});

describe('open-from-order route', () => {
  it('is for service managers with the resolve permission only', () => {
    const handler = SupportCasesController.prototype.openFromOrder;
    expect(Reflect.getMetadata(ROLES_KEY, handler)).toEqual([Role.SERVICE_MANAGER]);
    expect(Reflect.getMetadata(PERMISSION_KEY, handler)).toEqual(['support:resolve']);
  });
});
