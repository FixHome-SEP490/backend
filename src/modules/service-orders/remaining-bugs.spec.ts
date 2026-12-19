import 'reflect-metadata';
import { describe, expect, it, vi } from 'vitest';
import { of } from 'rxjs';
import { CategoriesService } from '../categories/categories.service';
import { GeoService } from '../geo/geo.service';
import { ServiceOrdersService, isPriorityBoostEligible } from './service-orders.service';
import { CancelActor, CompensationStatus, Role, StrikeStatus } from '../../shared/enums';
import { displayRating, startOfVietnamMonth } from '../technicians/technician-earnings';

describe('#41 public categories', () => {
  it('lists only active services', async () => {
    const repo = { find: vi.fn(async () => [{ id: 'c1', services: [{ id: 's1', isActive: true }, { id: 's2', isActive: false }] }]) };
    const service = new CategoriesService(repo as never);
    const [category] = await service.findAll();
    expect(category.services.map((s: { id: string }) => s.id)).toEqual(['s1']);
  });

  it('keeps disabled services for the admin catalog', async () => {
    const repo = { find: vi.fn(async () => [{ id: 'c1', services: [{ id: 's1', isActive: true }, { id: 's2', isActive: false }] }]) };
    const [category] = await new CategoriesService(repo as never).findAll(false);
    expect(category.services).toHaveLength(2);
  });
});

describe('#42 province cache', () => {
  it('never answers a depth-2 request with a cached depth-1 list', async () => {
    const get = vi.fn((url: string) => of({ data: url.includes('depth=1') ? [{ code: 1 }] : [{ code: 1, districts: [{ code: 10 }] }] }));
    const geo = new GeoService({ get } as never, { get: () => undefined } as never);
    await geo.getProvinces(1);
    const withDistricts = await geo.getProvinces(2);
    expect(withDistricts[0].districts).toHaveLength(1);
    await geo.getProvinces(2);
    expect(get).toHaveBeenCalledTimes(2);
  });
});

describe('#28 violations come from reputation points, not a manual confirmation', () => {
  function setup(actor: CancelActor, activeStrikesAfter: number) {
    const cancellation = { id: 'cancel-1', serviceOrderId: 'order-1', actor, actorUserId: 'user-1', strikeApplied: false, reviewedByUserId: null, technicianAssignmentId: 'assignment-1' as string | null };
    const found: Record<string, unknown> = { Cancellation: cancellation, TechnicianAssignment: { id: 'assignment-1', technicianId: 'tech-1' } };
    const saved: unknown[] = [];
    const updates: Array<[string, unknown, Record<string, unknown>]> = [];
    const manager = {
      create: vi.fn((_e: unknown, v: object) => v),
      save: vi.fn(async (_e: unknown, v: object) => { saved.push(v); return v; }),
      update: vi.fn(async (entity: { name: string }, where: unknown, values: Record<string, unknown>) => { updates.push([entity.name, where, values]); return { affected: 1 }; }),
      findOne: vi.fn(async (entity: { name: string }) => found[entity.name] ?? null),
      findOneBy: vi.fn(async (entity: { name: string }) => found[entity.name] ?? null),
      count: vi.fn(async () => activeStrikesAfter),
    };
    const service = Object.assign(Object.create(ServiceOrdersService.prototype), {
      dataSource: { transaction: (work: (m: typeof manager) => unknown) => work(manager) },
      configService: { getInt: vi.fn(async (_key: string, fallback: number) => fallback) },
      auditLogService: { logWithManager: vi.fn(async () => undefined) },
      logger: { warn: vi.fn() },
    }) as ServiceOrdersService;
    return { service, saved, updates, cancellation, found };
  }
  const manager = { id: 'sm-1', role: Role.SERVICE_MANAGER };

  it('refuses a manual violation: cancelling already cost reputation points (PO 09/10/2026)', async () => {
    for (const actor of [CancelActor.CUSTOMER, CancelActor.TECHNICIAN, CancelActor.SERVICE_MANAGER]) {
      const s = setup(actor, 0);
      await expect(s.service.reviewCancellation('cancel-1', { confirmViolation: true }, manager)).rejects.toThrow('không còn xác nhận vi phạm thủ công');
      expect(s.saved).toHaveLength(0);
      expect(s.updates).toHaveLength(0);
      expect(s.cancellation.strikeApplied).toBe(false);
    }
  });

  it('still waives a strike recorded before, with a reason', async () => {
    const s = setup(CancelActor.CUSTOMER, 0);
    s.cancellation.strikeApplied = true;
    await expect(s.service.reviewCancellation('cancel-1', { waiveStrike: true, waiveReason: '   ' }, manager)).rejects.toThrow('lý do miễn');
    const strike = { id: 'strike-1', status: StrikeStatus.ACTIVE } as Record<string, unknown>;
    s.found.CancellationStrike = strike;
    await s.service.reviewCancellation('cancel-1', { waiveStrike: true, waiveReason: 'Khách huỷ vì thợ đến trễ' }, manager);
    expect(strike).toMatchObject({ status: StrikeStatus.WAIVED, waivedByUserId: 'sm-1', waiveReason: 'Khách huỷ vì thợ đến trễ' });
  });

  it('grants Priority Boost only once, for a customer who cancels after the technician checked in (BRX-034)', async () => {
    for (const [actor, state] of [[CancelActor.TECHNICIAN, 'accepted'], [CancelActor.SERVICE_MANAGER, 'under_repair'], [CancelActor.CUSTOMER, 'en_route']] as const) {
      const s = setup(actor, 0);
      Object.assign(s.cancellation, { stateAtCancel: state });
      await expect(s.service.reviewCancellation('cancel-1', { grantPriorityBoost: true }, manager)).rejects.toThrow('Chỉ cấp Boost');
    }
    const s = setup(CancelActor.CUSTOMER, 0);
    Object.assign(s.cancellation, { stateAtCancel: 'under_repair' });
    await s.service.reviewCancellation('cancel-1', { grantPriorityBoost: true }, manager);
    expect(s.updates).toEqual([['TechnicianProfile', { userId: 'tech-1' }, { priorityBoostUntil: expect.any(Date) }]]);
    await expect(s.service.reviewCancellation('cancel-1', { grantPriorityBoost: true }, manager)).rejects.toThrow('đã được xử lý');
    expect(s.updates).toHaveLength(1);
  });

  it('never writes GRANTED when the cancellation names no assignment', async () => {
    const s = setup(CancelActor.CUSTOMER, 0);
    Object.assign(s.cancellation, { stateAtCancel: 'under_repair', technicianAssignmentId: null });
    await expect(s.service.reviewCancellation('cancel-1', { grantPriorityBoost: true }, manager)).rejects.toThrow('Không xác định được kỹ thuật viên');
    expect(s.updates).toHaveLength(0);
    expect(s.saved).toHaveLength(0);
  });

  it('never offers the Boost for a customer consent to a support rebook proposal (SM R2)', () => {
    expect(isPriorityBoostEligible({ actor: CancelActor.CUSTOMER, stateAtCancel: 'under_repair' })).toBe(true);
    expect(isPriorityBoostEligible({ actor: CancelActor.CUSTOMER, stateAtCancel: 'under_repair', reason: 'SUPPORT_REBOOK_CONSENT' })).toBe(false);
  });

  it('grants the Boost for a manager cancellation made at the customer request after check-in (PO 09/12/2026)', async () => {
    expect(isPriorityBoostEligible({ actor: CancelActor.SERVICE_MANAGER, stateAtCancel: 'en_route', compensationStatus: CompensationStatus.ELIGIBLE })).toBe(true);
    expect(isPriorityBoostEligible({ actor: CancelActor.SERVICE_MANAGER, stateAtCancel: 'en_route', compensationStatus: CompensationStatus.NOT_ELIGIBLE })).toBe(false);
    expect(isPriorityBoostEligible({ actor: CancelActor.SERVICE_MANAGER, stateAtCancel: 'en_route', compensationStatus: CompensationStatus.GRANTED })).toBe(false);
    const s = setup(CancelActor.SERVICE_MANAGER, 0);
    Object.assign(s.cancellation, { stateAtCancel: 'en_route', compensationStatus: CompensationStatus.ELIGIBLE });
    const reviewed = await s.service.reviewCancellation('cancel-1', { grantPriorityBoost: true }, manager);
    expect(s.updates).toEqual([['TechnicianProfile', { userId: 'tech-1' }, { priorityBoostUntil: expect.any(Date) }]]);
    expect(reviewed).toMatchObject({ compensationStatus: CompensationStatus.GRANTED, reviewedByUserId: 'sm-1' });
  });
});

describe('Honest ratings and the Vietnam month', () => {
  it('shows no rating before the first review', () => {
    expect(displayRating(5, 0)).toBeNull();
    expect(displayRating('4.75', 12)).toBe(4.75);
  });

  it('starts the month at 00:00 in Vietnam', () => {
    expect(startOfVietnamMonth(new Date('2026-10-31T18:30:00Z')).toISOString()).toBe('2026-10-31T17:00:00.000Z');
    expect(startOfVietnamMonth(new Date('2026-10-07T12:00:00Z')).toISOString()).toBe('2026-09-30T17:00:00.000Z');
  });
});
