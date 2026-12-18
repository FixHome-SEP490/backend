import 'reflect-metadata';
import { describe, expect, it, vi } from 'vitest';
import { Role, ServiceOrderStatus, SupportCaseStatus, SupportCaseType } from '../../shared/enums';
import { followUpCaseTypes, followUpFlags } from './follow-up';
import { SupportCasesService } from './support-cases.service';

const CUSTOMER = { id: 'customer-1', role: Role.CUSTOMER };
const OLD_TECH = { id: 'tech-1', role: Role.TECHNICIAN };
const COMMAND = '6a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
const OTHER_COMMAND = '7b2c3d4e-5f6a-4b7c-9d8e-0f1a2b3c4d5e';
const REASON = 'Máy lạnh lại chảy nước sau khi hồ sơ trước đã đóng';

type Row = Record<string, unknown>;
const parentCase = (overrides: Row = {}): Row => ({ id: 'parent-1', status: SupportCaseStatus.RESOLVED, caseType: SupportCaseType.QUALITY,
  customerId: CUSTOMER.id, technicianId: OLD_TECH.id, bookingId: 'booking-1', serviceOrderId: 'order-1', createdByUserId: CUSTOMER.id,
  reason: 'Hồ sơ gốc', createdAt: new Date('2026-12-10T00:00:00Z'), ...overrides });

describe('who may follow up which case (C06)', () => {
  const completed = { status: ServiceOrderStatus.COMPLETED };
  it('needs a closed case, not a delay report, a party of it, and types for the role at the order status now', () => {
    expect(followUpCaseTypes(parentCase() as never, CUSTOMER, completed)).toContain(SupportCaseType.QUALITY);
    expect(followUpCaseTypes(parentCase({ status: SupportCaseStatus.IN_REVIEW }) as never, CUSTOMER, completed)).toEqual([]);
    expect(followUpCaseTypes(parentCase({ caseType: SupportCaseType.TECHNICIAN_DELAY }) as never, CUSTOMER, completed)).toEqual([]);
    expect(followUpCaseTypes(parentCase() as never, { id: 'customer-2', role: Role.CUSTOMER }, completed)).toEqual([]);
    expect(followUpCaseTypes(parentCase() as never, { id: 'manager-1', role: Role.SERVICE_MANAGER }, completed)).toEqual([]);
    // An order that cannot be read gives nothing rather than the types of a case without an order.
    expect(followUpCaseTypes(parentCase() as never, CUSTOMER, undefined)).toEqual([]);
  });

  it('lets a replaced technician follow up with the technician types of the current order status only', () => {
    expect(followUpCaseTypes(parentCase() as never, OLD_TECH, { status: ServiceOrderStatus.CANCELLED }))
      .toEqual([SupportCaseType.CANCELLATION_REVIEW, SupportCaseType.OTHER]);
  });

  it('flags a case only while its reader has no open follow-up of it', async () => {
    const manager = { find: vi.fn(async (entity: { name: string }) => entity.name === 'ServiceOrder'
      ? [{ id: 'order-1', status: ServiceOrderStatus.COMPLETED }] : [{ id: 'follow-1', parentCaseId: 'parent-2' }]) };
    const flags = await followUpFlags(manager as never, [parentCase(), parentCase({ id: 'parent-2' }),
      parentCase({ id: 'open-1', status: SupportCaseStatus.OPEN })] as never, CUSTOMER);
    expect([...flags]).toEqual(['parent-1']);
    expect(await followUpFlags({ find: vi.fn() } as never, [parentCase({ status: SupportCaseStatus.OPEN })] as never, CUSTOMER)).toEqual(new Set());
  });
});

describe('opening a follow-up (C06)', () => {
  function setup(parentOverrides: Row = {}, orderStatus = ServiceOrderStatus.COMPLETED) {
    const parent = parentCase(parentOverrides);
    const cases: Row[] = [parent];
    const writes: string[] = [];
    const matches = (row: Row, where: Row) => Object.entries(where).every(([k, v]) =>
      v && typeof v === 'object' && '_value' in (v as Row) ? ((v as { _value: unknown[] })._value).includes(row[k]) : row[k] === v);
    const manager: Row = {
      findOne: vi.fn(async (entity: { name: string }, query: { where: Row }) =>
        entity.name === 'SupportCase' ? cases.find(row => matches(row, query.where)) ?? null : null),
      findOneBy: vi.fn(async (entity: { name: string }, where: Row) => {
        if (entity.name === 'SupportCase') return cases.find(row => matches(row, where)) ?? null;
        if (entity.name === 'ServiceOrder') return { id: 'order-1', bookingId: 'booking-1', status: orderStatus };
        if (entity.name === 'Booking') return { id: 'booking-1', customerId: CUSTOMER.id };
        return null;
      }),
      find: vi.fn(async () => []),
      create: vi.fn((_entity: unknown, values: Row) => values),
      save: vi.fn(async (_entity: unknown, values: Row) => {
        const row = { id: `case-${cases.length + 1}`, createdAt: new Date(), updatedAt: new Date(), ...values };
        cases.push(row); writes.push('save'); return row;
      }),
      update: vi.fn(async () => { writes.push('update'); }),
      query: vi.fn(async () => []),
    };
    manager.transaction = (fn: (m: unknown) => unknown) => fn(manager);
    const repository = { manager, findOneBy: vi.fn(async (where: Row) => cases.find(row => matches(row, where)) ?? null) };
    const service = new SupportCasesService(repository as never, {} as never, {} as never, {} as never, {} as never, {} as never,
      {} as never, { get: vi.fn() } as never);
    const notify = vi.spyOn(service as never as { notifyManagers: () => Promise<void> }, 'notifyManagers').mockResolvedValue(undefined);
    return { service, cases, writes, parent, notify };
  }
  const dto = (overrides: Row = {}) => ({ commandId: COMMAND, caseType: SupportCaseType.QUALITY, reason: REASON, ...overrides }) as never;

  it('opens one case on the closed one, leaves the parent untouched, and replays the same command', async () => {
    const h = setup();
    const first = await h.service.openFollowUp('parent-1', dto(), CUSTOMER);
    expect(first.replayed).toBe(false);
    expect(first.case).toMatchObject({ parentCaseId: 'parent-1', status: SupportCaseStatus.OPEN, reused: false, canFollowUp: false });
    expect(h.cases.at(-1)).toMatchObject({ parentCaseId: 'parent-1', requestId: COMMAND, customerId: CUSTOMER.id, technicianId: OLD_TECH.id,
      createdByUserId: CUSTOMER.id, assignedManagerId: null, bookingId: 'booking-1', serviceOrderId: 'order-1' });
    expect(h.writes).toEqual(['save']);
    expect(h.parent.status).toBe(SupportCaseStatus.RESOLVED);
    expect(h.notify).toHaveBeenCalledTimes(1);
    const again = await h.service.openFollowUp('parent-1', dto(), CUSTOMER);
    expect(again).toMatchObject({ replayed: true, case: { id: first.case.id } });
    await expect(h.service.openFollowUp('parent-1', dto({ reason: `${REASON} nữa` }), CUSTOMER))
      .rejects.toMatchObject({ response: { code: 'SUPPORT_COMMAND_REUSED' } });
    expect(h.writes).toEqual(['save']);
  });

  it('returns the open follow-up with reused: true instead of a second one', async () => {
    const h = setup();
    const first = await h.service.openFollowUp('parent-1', dto(), CUSTOMER);
    const second = await h.service.openFollowUp('parent-1', dto({ commandId: OTHER_COMMAND }), CUSTOMER);
    expect(second.case).toMatchObject({ id: first.case.id, reused: true });
    expect(h.writes).toEqual(['save']);
    expect(h.notify).toHaveBeenCalledTimes(1);
  });

  it('opens the replaced technician\'s follow-up on their own thread, with a type valid for the role', async () => {
    const h = setup({}, ServiceOrderStatus.CANCELLED);
    await expect(h.service.openFollowUp('parent-1', dto(), OLD_TECH)).rejects.toThrow('Loại khiếu nại này không áp dụng');
    const opened = await h.service.openFollowUp('parent-1', dto({ caseType: SupportCaseType.CANCELLATION_REVIEW }), OLD_TECH);
    expect(h.cases.at(-1)).toMatchObject({ id: opened.case.id, technicianId: OLD_TECH.id, createdByUserId: OLD_TECH.id });
  });

  it('refuses an open parent, and hides a case of someone else behind 404', async () => {
    const open = setup({ status: SupportCaseStatus.IN_REVIEW });
    await expect(open.service.openFollowUp('parent-1', dto(), CUSTOMER)).rejects.toMatchObject({ response: { code: 'SUPPORT_ACTION_UNAVAILABLE' } });
    const foreign = setup({ customerId: 'customer-2' });
    await expect(foreign.service.openFollowUp('parent-1', dto(), CUSTOMER)).rejects.toThrow('not found');
    expect([...open.writes, ...foreign.writes]).toEqual([]);
  });
});
