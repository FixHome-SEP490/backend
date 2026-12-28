import 'reflect-metadata';
import { describe, expect, it, vi } from 'vitest';
import { AccountStatus, Role } from '../../shared/enums';
import { User } from '../users/entities/user.entity';
import { TechnicianProfile } from '../technicians/entities/technician-profile.entity';
import { banLabel, clampPoints, DEFAULT_PENALTY_RULES, penaltyFor, penaltyRulesProblem, suspensionEnd } from './reputation-rules';
import { ReputationService } from './reputation.service';
import { REPUTATION_STATES, REPUTATION_STATE_WHERE, toReputationStats } from './reputation-stats';

describe('reputation tiers (PO 08/10/2026)', () => {
  it('bans by the score after the change', () => {
    expect(penaltyFor(100)).toEqual({ kind: 'none' });
    expect(penaltyFor(70)).toEqual({ kind: 'none' });
    expect(penaltyFor(60)).toMatchObject({ kind: 'suspend', hours: 72 });
    expect(penaltyFor(40)).toMatchObject({ kind: 'suspend', hours: 72 });
    expect(penaltyFor(30)).toMatchObject({ kind: 'suspend', hours: 7 * 24 });
    expect(penaltyFor(20)).toMatchObject({ kind: 'suspend', hours: 30 * 24 });
    expect(penaltyFor(10)).toMatchObject({ kind: 'suspend', hours: 30 * 24 });
    expect(penaltyFor(0)).toEqual({ kind: 'lock' });
  });

  it('follows the steps the admin set (PO 23/12/2026); 0 always locks', () => {
    const rules = { suspendBelow: 80, suspendHours: 24, longBelow: 50, longHours: 96, maxAtMost: 10, maxHours: 2160 };
    expect(penaltyFor(80, rules)).toEqual({ kind: 'none' });
    expect(penaltyFor(79, rules)).toEqual({ kind: 'suspend', hours: 24, label: '24 giờ' });
    expect(penaltyFor(49, rules)).toEqual({ kind: 'suspend', hours: 96, label: '4 ngày' });
    expect(penaltyFor(10, rules)).toEqual({ kind: 'suspend', hours: 2160, label: '90 ngày' });
    expect(penaltyFor(0, rules)).toEqual({ kind: 'lock' });
    expect(penaltyFor(60, DEFAULT_PENALTY_RULES)).toEqual(penaltyFor(60));
  });

  it('words a ban the way the rules always did', () => {
    expect([72, 168, 720, 48, 100].map(banLabel)).toEqual(['72 giờ', '7 ngày', '30 ngày', '48 giờ', '100 giờ']);
  });

  it('refuses steps out of order: points going down, bans never shorter', () => {
    expect(penaltyRulesProblem(DEFAULT_PENALTY_RULES)).toBeNull();
    expect(penaltyRulesProblem({ ...DEFAULT_PENALTY_RULES, longBelow: 70 })).toContain('giảm dần');
    expect(penaltyRulesProblem({ ...DEFAULT_PENALTY_RULES, maxAtMost: 40 })).toContain('giảm dần');
    expect(penaltyRulesProblem({ ...DEFAULT_PENALTY_RULES, maxAtMost: 0 })).toContain('giảm dần');
    expect(penaltyRulesProblem({ ...DEFAULT_PENALTY_RULES, suspendBelow: 101 })).toContain('giảm dần');
    expect(penaltyRulesProblem({ ...DEFAULT_PENALTY_RULES, longHours: 48 })).toContain('tăng dần');
    expect(penaltyRulesProblem({ ...DEFAULT_PENALTY_RULES, maxHours: 9000 })).toContain('tăng dần');
    expect(penaltyRulesProblem({ ...DEFAULT_PENALTY_RULES, suspendHours: 1.5 })).toContain('số nguyên');
  });

  it('words the refusal in plain Vietnamese the admin page can show (no < > { } symbols)', () => {
    for (const bad of [{ longBelow: 70 }, { longHours: 48 }, { suspendHours: 1.5 }]) {
      expect(penaltyRulesProblem({ ...DEFAULT_PENALTY_RULES, ...bad })).not.toMatch(/[{}[\]<>]/);
    }
  });

  it('keeps the score between 0 and 100', () => {
    expect(clampPoints(-5)).toBe(0);
    expect(clampPoints(130)).toBe(100);
    expect(clampPoints(55.4)).toBe(55);
  });

  it('never shortens a running ban', () => {
    const now = new Date('2026-10-09T00:00:00Z');
    const later = new Date('2026-12-01T00:00:00Z');
    expect(suspensionEnd(later, 72, now)).toBe(later);
    expect(suspensionEnd(null, 72, now).toISOString()).toBe('2026-10-12T00:00:00.000Z');
  });
});

function setup(user: Partial<User>, options: { replacementCase?: boolean; profile?: Partial<TechnicianProfile> } = {}) {
  const updates: Array<[unknown, unknown, Record<string, unknown>]> = [];
  const saved: Array<Record<string, unknown>> = [];
  const inserted: Array<Record<string, unknown>> = [];
  const profile = { id: 'profile-1', userId: user.id, workSuspendedUntil: null, ...options.profile };
  const manager = {
    query: vi.fn(async () => (options.replacementCase ? [{ '?column?': 1 }] : [])),
    findOne: vi.fn(async (entity: unknown) => (entity === User ? { ...user } : entity === TechnicianProfile ? profile : null)),
    update: vi.fn(async (entity: unknown, where: unknown, values: Record<string, unknown>) => { updates.push([entity, where, values]); }),
    create: vi.fn((_entity: unknown, values: Record<string, unknown>) => values),
    save: vi.fn(async (_entity: unknown, values: Record<string, unknown>) => { saved.push(values); return values; }),
    insert: vi.fn(async (_entity: unknown, values: Record<string, unknown>) => { inserted.push(values); }),
  };
  const config = { getInt: vi.fn(async (_key: string, fallback: number) => fallback) };
  const eventRepo = { save: vi.fn(async (v: unknown) => v), create: vi.fn((v: unknown) => v), find: vi.fn() };
  const dataSource = { transaction: (work: (m: typeof manager) => unknown) => work(manager), query: vi.fn() };
  const service = new ReputationService(eventRepo as never, {} as never, dataSource as never, config as never);
  return { service, manager, updates, saved, inserted, dataSource, eventRepo };
}

const pointsOf = (updates: Array<[unknown, unknown, Record<string, unknown>]>) => updates.find(([e, , v]) => e === User && 'reputationPoints' in v)?.[2].reputationPoints;

describe('ReputationService.penalize', () => {
  it('takes 10 points from a customer who cancels, without a ban above 70', async () => {
    const s = setup({ id: 'c1', role: Role.CUSTOMER, reputationPoints: 100 });
    const event = await s.service.penalize(s.manager as never, { userId: 'c1', role: Role.CUSTOMER, reason: 'Huỷ đơn', serviceOrderId: 'o1', cancellationId: 'x1' });
    expect(pointsOf(s.updates)).toBe(90);
    expect(event).toMatchObject({ kind: 'violation', delta: -10, pointsAfter: 90, penalty: null, serviceOrderId: 'o1', cancellationId: 'x1' });
    expect(s.updates.some(([, , v]) => 'bookingSuspendedUntil' in v)).toBe(false);
    expect(s.inserted[0]).toMatchObject({ userId: 'c1', type: 'REPUTATION_CHANGED' });
  });

  it('bans a customer from booking for 72 hours below 70', async () => {
    const s = setup({ id: 'c1', role: Role.CUSTOMER, reputationPoints: 70 });
    const before = Date.now();
    const event = await s.service.penalize(s.manager as never, { userId: 'c1', role: Role.CUSTOMER, reason: 'Huỷ đơn' });
    const until = s.updates.find(([e, , v]) => e === User && 'bookingSuspendedUntil' in v)?.[2].bookingSuspendedUntil as Date;
    expect(until.getTime() - before).toBeGreaterThanOrEqual(72 * 3600_000 - 1000);
    expect(until.getTime() - before).toBeLessThan(73 * 3600_000);
    expect(event?.penalty).toContain('72 giờ');
  });

  it('suspends a technician\'s work, not booking, for 7 days below 40', async () => {
    const s = setup({ id: 't1', role: Role.TECHNICIAN, reputationPoints: 40 });
    await s.service.penalize(s.manager as never, { userId: 't1', role: Role.TECHNICIAN, reason: 'Huỷ nhận đơn', serviceOrderId: 'o1' });
    const until = s.updates.find(([e]) => e === TechnicianProfile)?.[2].workSuspendedUntil as Date;
    expect(Math.round((until.getTime() - Date.now()) / 3600_000)).toBe(7 * 24);
    expect(s.updates.some(([e, , v]) => e === User && 'bookingSuspendedUntil' in v)).toBe(false);
  });

  it('locks the account for good at 0', async () => {
    const s = setup({ id: 'c1', role: Role.CUSTOMER, reputationPoints: 10 });
    await s.service.penalize(s.manager as never, { userId: 'c1', role: Role.CUSTOMER, reason: 'Huỷ đơn' });
    expect(pointsOf(s.updates)).toBe(0);
    expect(s.updates).toContainEqual([User, 'c1', { status: AccountStatus.LOCKED }]);
  });

  it('spares a technician who reported "Cần thay đổi thợ" on that order', async () => {
    const s = setup({ id: 't1', role: Role.TECHNICIAN, reputationPoints: 100 }, { replacementCase: true });
    const event = await s.service.penalize(s.manager as never, { userId: 't1', role: Role.TECHNICIAN, reason: 'Rút', serviceOrderId: 'o1' });
    expect(event).toBeNull();
    expect(s.updates).toHaveLength(0);
    expect(s.saved).toHaveLength(0);
  });

  it('uses the steps from the configuration, and the defaults when they are out of order', async () => {
    const custom: Record<string, number> = { 'reputation.penalty_1_below_points': 95, 'reputation.penalty_1_hours': 24 };
    const s = setup({ id: 'c1', role: Role.CUSTOMER, reputationPoints: 100 });
    (s.service as any).configService.getInt.mockImplementation(async (key: string, fallback: number) => custom[key] ?? fallback);
    await s.service.penalize(s.manager as never, { userId: 'c1', role: Role.CUSTOMER, reason: 'Huỷ' });
    expect(s.saved[0]).toMatchObject({ penalty: 'Tạm khoá đặt lịch 24 giờ.' });
    const bad = setup({ id: 'c1', role: Role.CUSTOMER, reputationPoints: 100 });
    (bad.service as any).configService.getInt.mockImplementation(async (key: string, fallback: number) => (key === 'reputation.penalty_2_below_points' ? 99 : fallback));
    await bad.service.penalize(bad.manager as never, { userId: 'c1', role: Role.CUSTOMER, reason: 'Huỷ' });
    expect(bad.saved[0]).toMatchObject({ penalty: null });
  });

  it('never touches staff', async () => {
    const s = setup({ id: 'sm', role: Role.SERVICE_MANAGER });
    expect(await s.service.penalize(s.manager as never, { userId: 'sm', role: Role.SERVICE_MANAGER, reason: 'x' })).toBeNull();
    expect(s.manager.findOne).not.toHaveBeenCalled();
  });
});

describe('ReputationService.penalizeReviewedCase', () => {
  it('records one manager-attributed case event with the configured deduction', async () => {
    const s = setup({ id: 't1', role: Role.TECHNICIAN, reputationPoints: 75 });
    const event = await s.service.penalizeReviewedCase(s.manager as never, {
      caseId: 'case-1', technicianId: 't1', serviceOrderId: 'order-1', actorId: 'sm-1',
      reason: 'Bằng chứng xác nhận lỗi kỹ thuật viên',
    });
    expect(pointsOf(s.updates)).toBe(65);
    expect(event).toMatchObject({ kind: 'violation', supportCaseId: 'case-1', actorUserId: 'sm-1', delta: -10 });
    expect(s.saved).toHaveLength(1);
  });
});

describe('ReputationService.penalizeWarranty', () => {
  const input = { claimId: 'claim-1', cause: 'unfixed' as const, technicianId: 't1', serviceOrderId: 'order-1', actorId: 'sm-1', reason: 'không khắc phục được trong hạn bảo hành' };

  it('takes the warranty deduction once, attributed to the manager, and says why', async () => {
    const s = setup({ id: 't1', role: Role.TECHNICIAN, reputationPoints: 75 });

    const event = await s.service.penalizeWarranty(s.manager as never, input);

    expect(pointsOf(s.updates)).toBe(70);
    expect(event).toMatchObject({ kind: 'violation', warrantyClaimId: 'claim-1', warrantyCause: 'unfixed', actorUserId: 'sm-1', delta: -5, serviceOrderId: 'order-1' });
    expect(s.inserted[0]).toMatchObject({ userId: 't1', type: 'REPUTATION_CHANGED', referenceType: 'WARRANTY_CLAIM', referenceId: 'claim-1' });
    expect(String(s.inserted[0].message)).toContain('bảo hành');
    expect(String(s.inserted[0].message)).not.toContain('Huỷ đơn');
  });

  it('does nothing the second time for the same claim and cause', async () => {
    const s = setup({ id: 't1', role: Role.TECHNICIAN, reputationPoints: 75 });
    s.manager.findOne.mockResolvedValueOnce({ id: 'earlier-event' } as never);

    expect(await s.service.penalizeWarranty(s.manager as never, input)).toBeNull();
    expect(s.updates).toHaveLength(0);
    expect(s.inserted).toHaveLength(0);
  });

  it('only ever applies to a technician and reads the deduction from the configuration', async () => {
    const customer = setup({ id: 't1', role: Role.CUSTOMER, reputationPoints: 100 });
    expect(await customer.service.penalizeWarranty(customer.manager as never, input)).toBeNull();
    expect(customer.updates).toHaveLength(0);

    const s = setup({ id: 't1', role: Role.TECHNICIAN, reputationPoints: 100 });
    await s.service.penalizeWarranty(s.manager as never, input);
    expect((s as any).service['configService'].getInt).toHaveBeenCalledWith('reputation.warranty_violation_points', 5);
  });

  it('bars new jobs for the configured days after an unjustified decline, in its own column', async () => {
    const s = setup({ id: 't1', role: Role.TECHNICIAN, reputationPoints: 100 });
    const before = Date.now();
    const event = await s.service.penalizeWarranty(s.manager as never, { ...input, cause: 'decline' });
    const profileUpdate = s.updates.find(([e]) => e === TechnicianProfile)?.[2] as { newJobBannedUntil?: Date; workSuspendedUntil?: unknown };
    expect(profileUpdate.newJobBannedUntil!.getTime()).toBeGreaterThanOrEqual(before + 7 * 86_400_000 - 1000);
    expect('workSuspendedUntil' in profileUpdate).toBe(false);
    expect(String((event as { penalty?: string }).penalty ?? '').length).toBeLessThanOrEqual(40); // the column is varchar(40)
    expect(String(s.inserted[0].message)).toContain('7 ngày');
    expect(String(s.inserted[0].message)).toContain('bảo hành vẫn nhận bình thường');
  });

  it('keeps a longer ban, and bars nobody when the config is 0 or the cause is not a decline', async () => {
    const longer = new Date(Date.now() + 30 * 86_400_000);
    const s = setup({ id: 't1', role: Role.TECHNICIAN, reputationPoints: 100 }, { profile: { newJobBannedUntil: longer } });
    await s.service.penalizeWarranty(s.manager as never, { ...input, cause: 'decline' });
    expect((s.updates.find(([e]) => e === TechnicianProfile)?.[2] as { newJobBannedUntil: Date }).newJobBannedUntil).toBe(longer);

    const off = setup({ id: 't1', role: Role.TECHNICIAN, reputationPoints: 100 });
    (off.service as any).configService.getInt.mockImplementation(async (key: string, fallback: number) => (key === 'warranty.decline_ban_days' ? 0 : fallback));
    await off.service.penalizeWarranty(off.manager as never, { ...input, cause: 'decline' });
    expect(off.updates.some(([e]) => e === TechnicianProfile)).toBe(false);

    const noShow = setup({ id: 't1', role: Role.TECHNICIAN, reputationPoints: 100 });
    await noShow.service.penalizeWarranty(noShow.manager as never, { ...input, cause: 'no_show' });
    expect(noShow.updates.some(([e]) => e === TechnicianProfile)).toBe(false);
  });
});

describe('ReputationService.adjust', () => {
  const staff = { id: 'sm-1', role: Role.SERVICE_MANAGER };

  it('needs a whole non-zero number and a reason', async () => {
    const s = setup({ id: 'c1', role: Role.CUSTOMER, reputationPoints: 50 });
    await expect(s.service.adjust(staff, 'c1', 0, 'lý do đủ dài')).rejects.toThrow('khác 0');
    await expect(s.service.adjust(staff, 'c1', 2.5, 'lý do đủ dài')).rejects.toThrow('khác 0');
    await expect(s.service.adjust(staff, 'c1', 10, '  ab ')).rejects.toThrow('lý do');
    expect(s.updates).toHaveLength(0);
  });

  it('refuses staff accounts', async () => {
    const s = setup({ id: 'a1', role: Role.ADMIN, reputationPoints: 100 });
    await expect(s.service.adjust(staff, 'a1', -10, 'lý do đủ dài')).rejects.toThrow('Không tìm thấy');
  });

  it('raising to 70 or more lifts the ban and records who did it', async () => {
    const s = setup({ id: 'c1', role: Role.CUSTOMER, reputationPoints: 60, bookingSuspendedUntil: new Date('2031-01-01') });
    const result = await s.service.adjust(staff, 'c1', 20, 'Khách huỷ vì thợ đến trễ');
    expect(result.points).toBe(80);
    expect(s.updates).toContainEqual([User, 'c1', { bookingSuspendedUntil: null }]);
    expect(s.saved[0]).toMatchObject({ kind: 'adjustment', delta: 20, pointsAfter: 80, actorUserId: 'sm-1' });
  });

  it('caps at 100 and records the real change', async () => {
    const s = setup({ id: 't1', role: Role.TECHNICIAN, reputationPoints: 95 });
    const result = await s.service.adjust(staff, 't1', 50, 'Trả lại điểm bị trừ nhầm');
    expect(result.points).toBe(100);
    expect(s.saved[0]).toMatchObject({ delta: 5 });
    expect(s.updates).toContainEqual([TechnicianProfile, { userId: 't1' }, { workSuspendedUntil: null, newJobBannedUntil: null }]);
  });

  it('lowering applies the ban of the new score', async () => {
    const s = setup({ id: 't1', role: Role.TECHNICIAN, reputationPoints: 75 });
    await s.service.adjust(staff, 't1', -20, 'Bỏ đơn không báo');
    expect(pointsOf(s.updates)).toBe(55);
    expect(s.updates.some(([e, , v]) => e === TechnicianProfile && v.workSuspendedUntil instanceof Date)).toBe(true);
  });
});

describe('ReputationService.resetSweep', () => {
  it('logs a reset only for users whose score actually moved', async () => {
    const s = setup({});
    // What the Postgres driver really returns for UPDATE ... RETURNING: [rows, rowCount].
    s.dataSource.query.mockResolvedValue([[{ id: 'c1', before: 60 }, { id: 'c2', before: 100 }], 2]);
    expect(await s.service.resetSweep()).toBe(1);
    expect(s.eventRepo.save).toHaveBeenCalledTimes(1);
    expect(s.eventRepo.create).toHaveBeenCalledWith(expect.objectContaining({ userId: 'c1', kind: 'reset', delta: 40, pointsAfter: 100 }));
    const [sql, params] = s.dataSource.query.mock.calls[0];
    expect(sql).toContain(`"status" <> 'locked'`);
    expect(params).toEqual([2]);
  });

  it('does nothing and writes nothing when no score is due', async () => {
    const s = setup({});
    s.dataSource.query.mockResolvedValue([[], 0]);
    expect(await s.service.resetSweep()).toBe(0);
    expect(s.eventRepo.save).not.toHaveBeenCalled();
  });

});

describe('ReputationService.mine', () => {
  function mineSetup(user: Partial<User>, workSuspendedUntil: Date | null = null) {
    const events = [{ id: 'e1', kind: 'violation', delta: -10, pointsAfter: 90, reason: 'Huỷ', penalty: null, createdAt: new Date() }];
    const service = new ReputationService(
      { find: vi.fn(async () => events) } as never,
      { findOne: vi.fn(async () => user) } as never,
      { manager: { findOne: vi.fn(async () => ({ workSuspendedUntil })) } } as never,
      { getInt: vi.fn(async (_k: string, fallback: number) => fallback) } as never,
    );
    return service;
  }

  it('shows a customer the score, the next reset and a running booking ban', async () => {
    const until = new Date(Date.now() + 3600_000);
    const result = await mineSetup({ id: 'c1', role: Role.CUSTOMER, status: AccountStatus.ACTIVE, reputationPoints: 60, reputationPeriodStart: new Date('2026-09-01T00:00:00Z'), bookingSuspendedUntil: until }).mine('c1');
    expect(result).toMatchObject({ points: 60, suspendedUntil: until, locked: false });
    expect(result.resetsAt.toISOString()).toBe('2026-11-01T00:00:00.000Z');
    expect(result.events).toHaveLength(1);
    expect(result.rules).toEqual({ violationPoints: 10, resetMonths: 2, steps: [
      { below: 70, hours: 72, label: '72 giờ' }, { below: 40, hours: 168, label: '7 ngày' }, { atMost: 20, hours: 720, label: '30 ngày' },
    ] });
  });

  it('shows a technician the work ban, and nothing once it has passed', async () => {
    const tech = { id: 't1', role: Role.TECHNICIAN, status: AccountStatus.ACTIVE, reputationPoints: 30, reputationPeriodStart: new Date() };
    expect((await mineSetup(tech, new Date(Date.now() + 3600_000)).mine('t1')).suspendedUntil).toBeInstanceOf(Date);
    expect((await mineSetup(tech, new Date(Date.now() - 1000)).mine('t1')).suspendedUntil).toBeNull();
  });

  it('staff have no score', async () => {
    await expect(mineSetup({ id: 'a1', role: Role.ADMIN }).mine('a1')).rejects.toThrow('Chỉ khách hàng');
  });
});

/** Chainable stand-in for TypeORM's SelectQueryBuilder that records what the service builds. */
function recordingQb(raw: Record<string, unknown> | undefined, rows: unknown[] = []) {
  const calls = { selects: [] as Array<[string, string | undefined]>, wheres: [] as string[], params: {} as Record<string, unknown>, count: 0 };
  const qb: Record<string, unknown> = {};
  const chain = (fn: (...args: any[]) => void) => (...args: any[]) => { fn(...args); return qb; };
  Object.assign(qb, {
    leftJoin: chain(() => undefined),
    select: chain((s: string | string[], alias?: string) => { for (const x of [s].flat()) calls.selects.push([x, alias]); }),
    addSelect: chain((s: string, alias?: string) => { calls.selects.push([s, alias]); }),
    where: chain((w: string, p?: Record<string, unknown>) => { calls.wheres.push(w); Object.assign(calls.params, p); }),
    andWhere: chain((w: string, p?: Record<string, unknown>) => { calls.wheres.push(w); Object.assign(calls.params, p); }),
    setParameter: chain((k: string, v: unknown) => { calls.params[k] = v; }),
    orderBy: chain(() => undefined), addOrderBy: chain(() => undefined), offset: chain(() => undefined), limit: chain(() => undefined),
    getRawOne: vi.fn(async () => raw),
    getCount: vi.fn(async () => { calls.count += 1; return rows.length; }),
    getRawMany: vi.fn(async () => rows),
  });
  const userRepo = { createQueryBuilder: vi.fn(() => qb) };
  const config = { getInt: vi.fn(async (_key: string, fallback: number) => fallback) };
  const service = new ReputationService({} as never, userRepo as never, {} as never, config as never);
  return { service, calls, userRepo, config };
}

describe('reputation stat cards (BUG 318)', () => {
  it('turns the bigint strings of one aggregate row into numbers, a missing row into zeros', () => {
    expect(toReputationStats({ all: '12', customer: '7', technician: '5', total: '5', deducted: '3', low: '2', suspended: '1', locked: '1' }))
      .toEqual({ roles: { all: 12, customer: 7, technician: 5 }, total: 5, deducted: 3, low: 2, suspended: 1, locked: 1 });
    expect(toReputationStats(undefined)).toEqual({ roles: { all: 0, customer: 0, technician: 0 }, total: 0, deducted: 0, low: 0, suspended: 0, locked: 0 });
    expect(toReputationStats({ all: 'x', locked: null }).roles.all).toBe(0);
  });

  it('reads the states from the score and ban columns the penalty rules write', () => {
    expect(REPUTATION_STATE_WHERE.deducted).toBe('u.reputationPoints < 100');
    expect(REPUTATION_STATE_WHERE.low).toBe('u.reputationPoints < :lowBelow');
    // A locked account counts as locked, never also as suspended; each role reads its own ban.
    expect(REPUTATION_STATE_WHERE.suspended).toContain(`u.status <> 'locked'`);
    expect(REPUTATION_STATE_WHERE.suspended).toContain(`u.role = 'customer' AND u.bookingSuspendedUntil > now()`);
    expect(REPUTATION_STATE_WHERE.suspended).toContain(`u.role = 'technician' AND tp.workSuspendedUntil > now()`);
    expect(REPUTATION_STATE_WHERE.locked).toBe(`u.status = 'locked'`);
    // penaltyFor bans below 70: the "low" card starts exactly at the first ban.
    expect(penaltyFor(69).kind).toBe('suspend');
    expect(penaltyFor(70).kind).toBe('none');
  });

  it('counts every state in a single query; the cards follow the role, the role counts do not', async () => {
    const s = recordingQb({ all: '9', customer: '6', technician: '3', total: '3', deducted: '2', low: '1', suspended: '1', locked: '0' });
    const stats = await s.service.stats({ role: 'technician' });
    expect(s.userRepo.createQueryBuilder).toHaveBeenCalledTimes(1);
    expect(stats).toEqual({ roles: { all: 9, customer: 6, technician: 3 }, total: 3, deducted: 2, low: 1, suspended: 1, locked: 0, lowBelow: 70, rules: DEFAULT_PENALTY_RULES });
    expect(s.calls.params).toMatchObject({ scope: ['technician'], roles: ['customer', 'technician'], lowBelow: 70 });
    const aliases = s.calls.selects.map(([, alias]) => alias);
    expect(aliases).toEqual(['all', 'customer', 'technician', 'total', ...REPUTATION_STATES]);
    for (const state of REPUTATION_STATES) {
      const expr = s.calls.selects.find(([, alias]) => alias === state)![0];
      expect(expr).toContain('u.role IN (:...scope)');
      expect(expr).toContain(REPUTATION_STATE_WHERE[state]);
    }
    expect(s.calls.selects.find(([, a]) => a === 'customer')![0]).not.toContain('scope');
  });

  it('the "low" card and filter start at the first threshold the admin set', async () => {
    const s = recordingQb({ low: '4' });
    s.config.getInt.mockImplementation(async (key: string, fallback: number) => (key === 'reputation.penalty_1_below_points' ? 80 : fallback));
    expect((await s.service.stats({})).lowBelow).toBe(80);
    expect(s.calls.params.lowBelow).toBe(80);
    const l = recordingQb(undefined, []);
    l.config.getInt.mockImplementation(async (key: string, fallback: number) => (key === 'reputation.penalty_1_below_points' ? 80 : fallback));
    await l.service.list({ state: 'low' });
    expect(l.calls.params.lowBelow).toBe(80);
  });

  it('counts both roles when no role is chosen, or an unknown one is sent', async () => {
    for (const role of [undefined, 'admin']) {
      const s = recordingQb({});
      await s.service.stats({ role });
      expect(s.calls.params.scope).toEqual(['customer', 'technician']);
    }
  });

  it('filters the list by a card state with the same predicate, and ignores an unknown state', async () => {
    const s = recordingQb(undefined, [{ id: 'u1', reputationPoints: '60' }]);
    const page = await s.service.list({ state: 'suspended' });
    expect(s.calls.wheres).toContain(`(${REPUTATION_STATE_WHERE.suspended})`);
    expect(page.data[0].reputationPoints).toBe(60);
    const other = recordingQb(undefined, []);
    await other.service.list({ state: 'bogus' });
    expect(other.calls.wheres.some((w) => w.includes('reputationPoints') || w.includes('locked'))).toBe(false);
  });

  it('D4: a service manager gets phone and email masked and searches by name only; an admin sees and searches them in full', async () => {
    const row = () => [{ id: 'u1', fullName: 'Nguyễn Văn A', email: 'nguyenvana@example.com', phoneNumber: '0912345678', reputationPoints: '60' }];
    const sm = recordingQb(undefined, row());
    const smPage = await sm.service.list({ search: '0912345' }, { forServiceManager: true });
    expect(smPage.data[0]).toMatchObject({ fullName: 'Nguyễn Văn A', email: 'n***@example.com', phoneNumber: '091••••678', reputationPoints: 60 });
    expect(sm.calls.wheres.join(' ')).toContain('u.fullName');
    expect(sm.calls.wheres.join(' ')).not.toMatch(/u\.(email|phoneNumber)/);

    const admin = recordingQb(undefined, row());
    const adminPage = await admin.service.list({ search: '0912345' });
    expect(adminPage.data[0]).toMatchObject({ email: 'nguyenvana@example.com', phoneNumber: '0912345678' });
    expect(admin.calls.wheres.join(' ')).toMatch(/u\.phoneNumber/);
  });
});
