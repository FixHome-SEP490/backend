import 'reflect-metadata';
import { describe, expect, it, vi } from 'vitest';
import { Role, ServiceOrderStatus, SupportCaseStatus } from '../../shared/enums';
import { assertNoSafetyPauseOnCase, isSafetyPaused } from './safety-pause';
import { SafetyPauseService } from './safety-pause.service';

const OWNER = { id: 'manager-1', role: Role.SERVICE_MANAGER };
const PAUSE = '8c3d4e5f-6a7b-4c8d-9e0f-1a2b3c4d5e6f';
const RELEASE = '9d4e5f6a-7b8c-4d9e-8f0a-2b3c4d5e6f7a';
const REASON = 'Khách báo mùi khét ở ổ điện, chờ kiểm tra an toàn';

type Row = Record<string, unknown>;
const matches = (row: Row, where: Row = {}) => Object.entries(where).every(([k, v]) =>
  v && typeof v === 'object' && (v as { _type?: string })._type === 'isNull' ? row[k] == null : row[k] === v);

function setup(options: { orderStatus?: ServiceOrderStatus; owner?: string; caseStatus?: SupportCaseStatus } = {}) {
  const order: Row = { id: 'order-1', status: options.orderStatus ?? ServiceOrderStatus.UNDER_REPAIR, completedAt: null };
  const supportCase: Row = { id: 'case-1', serviceOrderId: 'order-1', status: options.caseStatus ?? SupportCaseStatus.IN_REVIEW,
    assignedManagerId: options.owner ?? OWNER.id, workflowVersion: 2 };
  const pauses: Row[] = [];
  const writes: string[] = [];
  const locks: string[] = [];
  const manager = {
    findOneBy: vi.fn(async (entity: { name: string }, where: Row) => entity.name === 'SupportCase' ? supportCase
      : entity.name === 'ServiceOrder' ? order : pauses.find(row => matches(row, where)) ?? null),
    findOne: vi.fn(async (entity: { name: string }, query: { where: Row; lock?: unknown }) => {
      if (query.lock) locks.push(entity.name);
      if (entity.name === 'ServiceOrder') return order;
      if (entity.name === 'SupportCase') return supportCase;
      if (entity.name === 'User') return { id: OWNER.id, fullName: 'Quản lý A' };
      return pauses.find(row => matches(row, query.where)) ?? null;
    }),
    count: vi.fn(async (_entity: unknown, query: { where: Row }) => pauses.filter(row => matches(row, query.where)).length),
    create: vi.fn((_entity: unknown, values: Row) => values),
    save: vi.fn(async (_entity: unknown, values: Row) => { const row = { id: `pause-${pauses.length + 1}`, ...values }; pauses.push(row); writes.push('save'); return row; }),
    update: vi.fn(async (entity: { name: string }, id: unknown, values: Row) => {
      writes.push(`update:${entity.name}`);
      if (entity.name === 'SupportCase') Object.assign(supportCase, values);
      else Object.assign(pauses.find(row => row.id === id)!, values);
    }),
  };
  const audit = { logWithManagerStrict: vi.fn(async () => { writes.push('audit'); }) };
  const service = new SafetyPauseService({ transaction: (fn: (m: typeof manager) => unknown) => fn(manager) } as never,
    audit as never, { get: () => ({ hasPermission: vi.fn(async () => true) }) } as never);
  return { service, manager, order, supportCase, pauses, writes, locks };
}
const pause = (h: ReturnType<typeof setup>, version = 2, reason = REASON) =>
  h.service.pause('case-1', { commandId: PAUSE, expectedVersion: version, reason }, OWNER);
const release = (h: ReturnType<typeof setup>, version = 3) =>
  h.service.release('case-1', { commandId: RELEASE, expectedVersion: version, reason: 'Đã kiểm tra, ổ điện an toàn' }, OWNER);

describe('safety pause commands (D01)', () => {
  it('locks the order before the case, records one pause, and replays without writing', async () => {
    const h = setup();
    const first = await pause(h);
    expect(first).toMatchObject({ replayed: false, receipt: { kind: 'SAFETY_PAUSED', outcome: 'PAUSED', caseVersion: 3, pauseId: 'pause-1' } });
    expect(h.locks.slice(0, 2)).toEqual(['ServiceOrder', 'SupportCase']);
    expect(h.writes).toEqual(['save', 'update:SupportCase', 'audit']);
    expect(h.order.status).toBe(ServiceOrderStatus.UNDER_REPAIR);
    expect(await isSafetyPaused(h.manager as never, 'order-1')).toBe(true);
    expect(await pause(h, 3)).toEqual({ ...first, replayed: true });
    await expect(pause(h, 3, `${REASON} khác`)).rejects.toMatchObject({ response: { code: 'SUPPORT_COMMAND_REUSED' } });
    expect(h.writes).toHaveLength(3);
  });

  it('completion first: a finished order cannot be paused, and nothing claims it was', async () => {
    for (const orderStatus of [ServiceOrderStatus.COMPLETED, ServiceOrderStatus.CANCELLED]) {
      const h = setup({ orderStatus });
      await expect(pause(h)).rejects.toMatchObject({ response: { code: 'SUPPORT_ACTION_UNAVAILABLE' } });
      expect(h.writes).toEqual([]);
    }
  });

  it('refuses a stale version, another owner, a closed case or a second pause on the order', async () => {
    for (const [h, version, code] of [
      [setup(), 1, 'SUPPORT_CASE_VERSION_CHANGED'],
      [setup({ owner: 'manager-2' }), 2, 'SUPPORT_CASE_NOT_OWNER'],
      [setup({ caseStatus: SupportCaseStatus.RESOLVED }), 2, 'SUPPORT_ACTION_UNAVAILABLE'],
    ] as const) {
      await expect(pause(h, version)).rejects.toMatchObject({ response: { code } });
      expect(h.writes).toEqual([]);
    }
    const twice = setup();
    await pause(twice);
    await expect(twice.service.pause('case-1', { commandId: RELEASE, expectedVersion: 3, reason: REASON }, OWNER))
      .rejects.toMatchObject({ response: { code: 'SUPPORT_ACTION_UNAVAILABLE' } });
  });

  it('releases once, never completes the order by itself, and lets the case close only after release', async () => {
    const h = setup();
    await pause(h);
    await expect(assertNoSafetyPauseOnCase(h.manager as never, 'case-1')).rejects.toMatchObject({ response: { code: 'SUPPORT_ACTION_UNAVAILABLE' } });
    const released = await release(h);
    expect(released.receipt).toMatchObject({ kind: 'SAFETY_RELEASED', outcome: 'RELEASED', caseVersion: 4, pauseId: 'pause-1' });
    expect(h.order.status).toBe(ServiceOrderStatus.UNDER_REPAIR);
    expect(await isSafetyPaused(h.manager as never, 'order-1')).toBe(false);
    await expect(assertNoSafetyPauseOnCase(h.manager as never, 'case-1')).resolves.toBeUndefined();
    expect((await release(h)).replayed).toBe(true);
    await expect(h.service.release('case-1', { commandId: PAUSE, expectedVersion: 4, reason: 'Đã kiểm tra, ổ điện an toàn' }, OWNER))
      .rejects.toMatchObject({ response: { code: 'SUPPORT_COMMAND_REUSED' } });
  });

  it('shows the owner the pause and the matching capability only', async () => {
    const h = setup();
    const view = () => h.service.workbenchView(h.manager as never, h.supportCase as never, OWNER, true);
    expect(await view()).toEqual({ safetyPause: null, canSafetyPause: true, canReleaseSafetyPause: false });
    await pause(h);
    expect(await view()).toMatchObject({ safetyPause: { id: 'pause-1', reason: REASON, pausedByName: 'Quản lý A' },
      canSafetyPause: false, canReleaseSafetyPause: true });
    expect(await h.service.workbenchView(h.manager as never, h.supportCase as never, { id: 'manager-2', role: Role.SERVICE_MANAGER }, true))
      .toMatchObject({ canSafetyPause: false, canReleaseSafetyPause: false });
  });
});
