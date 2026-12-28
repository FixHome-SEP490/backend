import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BookingStatus, Role, ServiceOrderStatus } from '../../shared/enums';
import { ErrorCodes } from '../../shared/constants';
import { DEFAULT_PENALTY_RULES, violationOutcome } from '../reputation/reputation-rules';
import { Booking } from '../bookings/entities/booking.entity';
import { VisitGroup } from '../visit-groups/entities/visit-group.entity';
import { VisitGroupItem } from '../visit-groups/entities/visit-group-item.entity';
import { ServiceOrder } from './entities/service-order.entity';
import { TechnicianAssignment } from './entities/technician-assignment.entity';
import { ServiceOrdersService } from './service-orders.service';

vi.mock('./arrival-evidence', () => ({ findArrival: vi.fn(async () => null) }));
vi.mock('./onsite-interruption', async (original) => ({ ...(await original<object>()), hasOnsiteInterruption: vi.fn(async () => false) }));
vi.mock('./overrun-release', async (original) => ({ ...(await original<object>()), checkOverrunRelease: vi.fn(async () => ({ block: null })) }));

import { findArrival } from './arrival-evidence';
import { hasOnsiteInterruption } from './onsite-interruption';
import { checkOverrunRelease } from './overrun-release';
import { PaymentStatus } from '../../shared/enums';
import { assertCancelPreviewFresh, cancelPreviewToken, previewOrderCancel, previewVisitCancel, type CancelPreviewDeps } from './cancel-preview';

// L02 (SM UAT closure 23/12/2026): the preview mirrors cancel -> cancelLocked for each actor, read only.
const terms = { cost: 10, rules: DEFAULT_PENALTY_RULES };
const CUSTOMER = { id: 'cust-1', role: Role.CUSTOMER };
const TECH = { id: 'tech-1', role: Role.TECHNICIAN };
const SM = { id: 'sm-1', role: Role.SERVICE_MANAGER };

function deps(points = 75): CancelPreviewDeps & { reputation: { previewViolation: ReturnType<typeof vi.fn> } } {
  return {
    reputation: { previewViolation: vi.fn(async (_m: unknown, v: { role: Role }) => (v.role === Role.CUSTOMER || v.role === Role.TECHNICIAN
      ? { applies: true, exemption: null, outcome: violationOutcome(points, terms.cost, terms.rules) } : null)) },
    terms,
    delayWindowMinutes: 180,
  };
}

function manager(holder: { id: string; technicianId: string } | null, extraActive = 0) {
  const writes = { update: vi.fn(), save: vi.fn(), insert: vi.fn(), query: vi.fn() };
  const row = (where: Record<string, unknown>) => ({ ...holder!, serviceOrderId: where.serviceOrderId, isActive: true, assignedAt: new Date('2026-12-01T00:00:00Z') });
  return {
    ...writes,
    findOneBy: vi.fn(async (entity: unknown, where: Record<string, unknown>) => {
      if (entity !== TechnicianAssignment || !holder) return null;
      if (where.technicianId && where.technicianId !== holder.technicianId) return null;
      return row(where);
    }),
    find: vi.fn(async (entity: unknown, options: { where: Record<string, unknown> }) => {
      if (entity !== TechnicianAssignment || !holder) return [];
      return [row(options.where), ...Array.from({ length: extraActive }, (_, i) => ({ ...row(options.where), id: `assign-extra-${i}` }))];
    }),
    findOne: vi.fn(async () => null),
  };
}

const order = (status: ServiceOrderStatus, extra: Record<string, unknown> = {}) => ({ id: 'order-1', bookingId: 'booking-1', status, delayNoticedAt: null, delayDecision: null, paymentStatus: PaymentStatus.UNPAID, ...extra }) as unknown as ServiceOrder;
const booking = (visitGroupId: string | null = null) => ({ id: 'booking-1', customerId: 'cust-1', visitGroupId }) as unknown as Booking;
const HOLDER = { id: 'assign-1', technicianId: 'tech-1' };

beforeEach(() => {
  vi.mocked(findArrival).mockResolvedValue(null);
  vi.mocked(hasOnsiteInterruption).mockResolvedValue(false);
  vi.mocked(checkOverrunRelease).mockResolvedValue({ block: null } as never);
});

describe('previewOrderCancel', () => {
  it('customer, technician holds the order: the points of one violation, nothing written', async () => {
    const m = manager(HOLDER);
    const d = deps(75);
    const p = await previewOrderCancel(m as never, order(ServiceOrderStatus.ACCEPTED), booking(), CUSTOMER, d);
    // Which assignment holds the order is staff information: null for the customer (the token still covers it).
    expect(p).toMatchObject({ allowed: true, blockedReason: null, technicianHolds: true, ordersAffected: 1, snapshot: null, priorityBoostIfOnBehalf: null,
      orders: [{ orderId: 'order-1', status: ServiceOrderStatus.ACCEPTED, activeAssignmentId: null }] });
    expect(p.penalty).toEqual({ penaltyKnown: true, applies: true, subject: 'customer', rule: 'CUSTOMER_CANCEL_HELD_ORDER', configuredPoints: 10,
      pointsBefore: 75, delta: -10, pointsAfter: 65, consequence: { kind: 'suspend', hours: 72, label: expect.any(String), target: 'booking' } });
    expect(p.waivers).toEqual([{ code: 'DELAY_NOTICE_CANCEL', available: false, orderId: null }]);
    expect(p.previewToken).toMatch(/^[0-9a-f]{64}$/);
    for (const write of [m.update, m.save, m.insert, m.query]) expect(write).not.toHaveBeenCalled();
  });

  it('customer while the order waits for a replacement: same deduction (rule kept, PO question), told truthfully', async () => {
    const p = await previewOrderCancel(manager(null) as never, order(ServiceOrderStatus.ACCEPTED), booking(), CUSTOMER, deps(100));
    expect(p.technicianHolds).toBe(false);
    expect(p.penalty).toMatchObject({ applies: true, rule: 'CUSTOMER_CANCEL_WAITING_REPLACEMENT', delta: -10, pointsAfter: 90, consequence: { kind: 'none' } });
  });

  it('staff: no points, the snapshot the command requires, and the Boost hint after check-in', async () => {
    vi.mocked(findArrival).mockResolvedValue({ id: 'checkin' } as never);
    const d = deps();
    const p = await previewOrderCancel(manager(HOLDER) as never, order(ServiceOrderStatus.EN_ROUTE), booking(), SM, d);
    expect(p).toMatchObject({ allowed: true, priorityBoostIfOnBehalf: true, snapshot: { expectedStatus: ServiceOrderStatus.EN_ROUTE, expectedAssignmentId: 'assign-1' }, waivers: [],
      orders: [{ orderId: 'order-1', activeAssignmentId: 'assign-1' }] });
    expect(p.penalty).toMatchObject({ applies: false, rule: 'STAFF_CANCEL_NO_POINTS', delta: null });
    expect(d.reputation.previewViolation).not.toHaveBeenCalled();
  });

  it('technician before arrival: the withdrawal costs the technician, suspension on jobs', async () => {
    const p = await previewOrderCancel(manager(HOLDER) as never, order(ServiceOrderStatus.EN_ROUTE), booking(), TECH, deps(45));
    expect(p.allowed).toBe(true);
    expect(p.penalty).toMatchObject({ subject: 'technician', rule: 'TECHNICIAN_WITHDRAWAL', pointsAfter: 35, consequence: { kind: 'suspend', target: 'jobs' } });
  });

  it.each([
    ['grouped booking', SM, ServiceOrderStatus.ACCEPTED, 'g-1', false, false, 'VISIT_GROUP_USE_VISIT_CANCEL'],
    ['already cancelled', CUSTOMER, ServiceOrderStatus.CANCELLED, null, false, false, 'ALREADY_CANCELLED'],
    ['staff during repair', SM, ServiceOrderStatus.UNDER_REPAIR, null, false, false, 'STAFF_UNDER_REPAIR_USE_RESOLVE'],
    ['customer during repair', CUSTOMER, ServiceOrderStatus.UNDER_REPAIR, null, false, false, 'CUSTOMER_UNDER_REPAIR'],
    ['technician after arrival', TECH, ServiceOrderStatus.EN_ROUTE, null, true, false, 'TECHNICIAN_ARRIVED'],
    ['technician, on-site interruption', TECH, ServiceOrderStatus.EN_ROUTE, null, false, true, 'ONSITE_INTERRUPTION'],
    ['customer, on-site interruption (the transition refuses it)', CUSTOMER, ServiceOrderStatus.ACCEPTED, null, false, true, 'ONSITE_INTERRUPTION'],
    ['completed order', CUSTOMER, ServiceOrderStatus.COMPLETED, null, false, false, 'STATE_NOT_CANCELLABLE'],
  ] as const)('blocked: %s', async (_label, actor, status, group, arrived, onsite, reason) => {
    vi.mocked(findArrival).mockResolvedValue(arrived ? ({ id: 'checkin' } as never) : null);
    vi.mocked(hasOnsiteInterruption).mockResolvedValue(onsite);
    const d = deps();
    const p = await previewOrderCancel(manager(HOLDER) as never, order(status), booking(group), actor, d);
    expect(p).toMatchObject({ allowed: false, blockedReason: reason, ordersAffected: 0 });
    expect(p.penalty).toMatchObject({ applies: false, rule: 'NO_POINTS' });
    expect(d.reputation.previewViolation).not.toHaveBeenCalled();
  });

  it('a technician withdrawing while ACCEPTED is not stopped by an interruption record (no transition)', async () => {
    vi.mocked(hasOnsiteInterruption).mockResolvedValue(true);
    const p = await previewOrderCancel(manager(HOLDER) as never, order(ServiceOrderStatus.ACCEPTED), booking(), TECH, deps());
    expect(p.allowed).toBe(true);
  });

  it('L02 review: staff with two active assignments is refused, as the staff cancel always is', async () => {
    const d = deps();
    const p = await previewOrderCancel(manager(HOLDER, 1) as never, order(ServiceOrderStatus.ACCEPTED), booking(), SM, d);
    expect(p).toMatchObject({ allowed: false, blockedReason: 'MULTIPLE_ACTIVE_ASSIGNMENTS', ordersAffected: 0, penalty: { applies: false, rule: 'NO_POINTS' } });
    expect(await previewOrderCancel(manager(HOLDER) as never, order(ServiceOrderStatus.ACCEPTED), booking(), SM, d)).toMatchObject({ allowed: true });
  });

  it('L02 review: a technician withdrawing from a paid order is sent to a manager, never promised a withdrawal', async () => {
    const d = deps();
    const paid = await previewOrderCancel(manager(HOLDER) as never, order(ServiceOrderStatus.ACCEPTED, { paymentStatus: PaymentStatus.PAID }), booking(), TECH, d);
    expect(paid).toMatchObject({ allowed: false, blockedReason: 'MANAGER_REVIEW_REQUIRED', penalty: { applies: false, rule: 'NO_POINTS' } });
    expect(d.reputation.previewViolation).not.toHaveBeenCalled();
    // Arrival still wins (the same order of refusals as the command).
    vi.mocked(findArrival).mockResolvedValue({ id: 'checkin' } as never);
    expect(await previewOrderCancel(manager(HOLDER) as never, order(ServiceOrderStatus.EN_ROUTE, { paymentStatus: PaymentStatus.PAID }), booking(), TECH, d))
      .toMatchObject({ blockedReason: 'TECHNICIAN_ARRIVED' });
  });

  it('L02 review: the delay-notice waiver is offered only when decide-delay would cancel, and names its order', async () => {
    const noticed = { delayNoticedAt: new Date('2026-12-02T00:00:00Z'), delayDecision: null };
    const open = await previewOrderCancel(manager(HOLDER) as never, order(ServiceOrderStatus.ACCEPTED, noticed), booking(), CUSTOMER, deps());
    expect(open.waivers).toEqual([{ code: 'DELAY_NOTICE_CANCEL', available: true, orderId: 'order-1' }]);
    // The notice came from an earlier technician, or was already answered: no waiver.
    const predated = await previewOrderCancel(manager(HOLDER) as never, order(ServiceOrderStatus.ACCEPTED, { ...noticed, delayNoticedAt: new Date('2026-11-30T00:00:00Z') }), booking(), CUSTOMER, deps());
    expect(predated.waivers[0]).toMatchObject({ available: false, orderId: null });
    const answered = await previewOrderCancel(manager(HOLDER) as never, order(ServiceOrderStatus.ACCEPTED, { ...noticed, delayDecision: 'wait' }), booking(), CUSTOMER, deps());
    expect(answered.waivers[0].available).toBe(false);
    // The technician arrived meanwhile, or the cancel itself is refused: no waiver either.
    vi.mocked(checkOverrunRelease).mockResolvedValue({ block: 'ALREADY_ARRIVED' } as never);
    expect((await previewOrderCancel(manager(HOLDER) as never, order(ServiceOrderStatus.ACCEPTED, noticed), booking(), CUSTOMER, deps())).waivers[0].available).toBe(false);
    vi.mocked(checkOverrunRelease).mockResolvedValue({ block: null } as never);
    vi.mocked(hasOnsiteInterruption).mockResolvedValue(true);
    expect((await previewOrderCancel(manager(HOLDER) as never, order(ServiceOrderStatus.ACCEPTED, noticed), booking(), CUSTOMER, deps())).waivers[0].available).toBe(false);
    // An order of a visit: no single-order waiver (the visit preview carries it).
    vi.mocked(hasOnsiteInterruption).mockResolvedValue(false);
    expect((await previewOrderCancel(manager(HOLDER) as never, order(ServiceOrderStatus.ACCEPTED, noticed), booking('g-1'), CUSTOMER, deps())).waivers).toEqual([]);
    // The waiver is part of the token.
    expect(open.previewToken).not.toBe(predated.previewToken);
  });

  it('never shows 0 when the points cannot be computed', async () => {
    const p = await previewOrderCancel(manager(HOLDER) as never, order(ServiceOrderStatus.ACCEPTED), booking(), CUSTOMER, { reputation: null, terms: null, delayWindowMinutes: 180 });
    expect(p.penalty).toMatchObject({ penaltyKnown: false, applies: true, pointsBefore: null, delta: null, pointsAfter: null });
  });
});

describe('preview token', () => {
  it('is stable for the same facts and changes with any shown value, never with the time', async () => {
    const a = await previewOrderCancel(manager(HOLDER) as never, order(ServiceOrderStatus.ACCEPTED), booking(), CUSTOMER, deps(75));
    const b = await previewOrderCancel(manager(HOLDER) as never, order(ServiceOrderStatus.ACCEPTED), booking(), CUSTOMER, deps(75));
    expect(b.previewToken).toBe(a.previewToken);
    // The token covers what staff see; the customer's copy hides the assignment id, so it cannot be recomputed from it.
    const staff = await previewOrderCancel(manager(HOLDER) as never, order(ServiceOrderStatus.ACCEPTED), booking(), SM, deps(75));
    expect(cancelPreviewToken({ ...staff, computedAt: 'x' } as never)).toBe(staff.previewToken);
    expect(cancelPreviewToken({ ...a, computedAt: 'x' } as never)).not.toBe(a.previewToken);
    const points = await previewOrderCancel(manager(HOLDER) as never, order(ServiceOrderStatus.ACCEPTED), booking(), CUSTOMER, deps(74));
    const holder = await previewOrderCancel(manager({ id: 'assign-2', technicianId: 'tech-2' }) as never, order(ServiceOrderStatus.ACCEPTED), booking(), CUSTOMER, deps(75));
    const none = await previewOrderCancel(manager(null) as never, order(ServiceOrderStatus.ACCEPTED), booking(), CUSTOMER, deps(75));
    expect(new Set([a.previewToken, points.previewToken, holder.previewToken, none.previewToken]).size).toBe(4);
  });

  it('refuses a confirm whose preview changed (409, preview again), accepts a match or no token', async () => {
    const fresh = await previewOrderCancel(manager(HOLDER) as never, order(ServiceOrderStatus.ACCEPTED), booking(), CUSTOMER, deps());
    expect(() => assertCancelPreviewFresh(undefined, fresh)).not.toThrow();
    expect(() => assertCancelPreviewFresh(fresh.previewToken, fresh)).not.toThrow();
    let error: unknown;
    try { assertCancelPreviewFresh('0'.repeat(64), fresh); } catch (e) { error = e; }
    expect((error as { getResponse(): Record<string, unknown> }).getResponse()).toMatchObject({ code: ErrorCodes.CANCEL_PREVIEW_STALE });
    expect((error as { getStatus(): number }).getStatus()).toBe(409);
  });

  it('review L02-1: a matching token never carries out a refused preview, except the replay of a cancel already done', async () => {
    const paid = await previewOrderCancel(manager(HOLDER) as never, order(ServiceOrderStatus.ACCEPTED, { paymentStatus: PaymentStatus.PAID }), booking(), TECH, deps());
    expect(paid).toMatchObject({ allowed: false, blockedReason: 'MANAGER_REVIEW_REQUIRED' });
    let error: unknown;
    try { assertCancelPreviewFresh(paid.previewToken, paid); } catch (e) { error = e; }
    expect((error as { getResponse(): Record<string, unknown> }).getResponse()).toMatchObject({ code: ErrorCodes.CANCEL_PREVIEW_STALE });
    expect((error as { getStatus(): number }).getStatus()).toBe(409);
    expect(() => assertCancelPreviewFresh(undefined, paid)).not.toThrow();
    const done = await previewOrderCancel(manager(HOLDER) as never, order(ServiceOrderStatus.CANCELLED), booking(), CUSTOMER, deps());
    expect(done.blockedReason).toBe('ALREADY_CANCELLED');
    expect(() => assertCancelPreviewFresh(done.previewToken, done)).not.toThrow();
  });
});

describe('previewVisitCancel', () => {
  const group = { id: 'g-1', customerId: 'cust-1', status: 'active' };
  const children = [{ id: 'b-lead', status: BookingStatus.MATCHED }, { id: 'b-2', status: BookingStatus.MATCHED }];
  function visitManager(orders: Record<string, { id: string; status: ServiceOrderStatus } | null>, holders = true, g = group) {
    return {
      findOneBy: vi.fn(async (entity: unknown, where: Record<string, string>) => {
        if (entity === VisitGroup) return g;
        if (entity === ServiceOrder) return orders[where.bookingId] ?? null;
        if (entity === TechnicianAssignment) return holders ? { id: 'assign-' + where.serviceOrderId, technicianId: 'tech-1' } : null;
        return null;
      }),
      find: vi.fn(async (entity: unknown) => (entity === Booking ? children : [])),
      findOne: vi.fn(async (entity: unknown) => (entity === VisitGroupItem ? { bookingId: 'b-lead' } : null)),
      update: vi.fn(), save: vi.fn(),
    };
  }

  it('the whole visit costs one cancellation, taken on the lead order (cancelled last)', async () => {
    const d = deps(75);
    const p = await previewVisitCancel(visitManager({ 'b-lead': { id: 'o-lead', status: ServiceOrderStatus.ACCEPTED }, 'b-2': { id: 'o-2', status: ServiceOrderStatus.ACCEPTED } }) as never, 'g-1', CUSTOMER, d);
    expect(p).toMatchObject({ scope: 'visit_group', allowed: true, ordersAffected: 2, technicianHolds: true });
    expect(p.orders.map((o) => o.orderId)).toEqual(['o-2', 'o-lead']);
    expect(d.reputation.previewViolation).toHaveBeenCalledTimes(1);
    expect(d.reputation.previewViolation.mock.calls[0][1]).toMatchObject({ userId: 'cust-1', role: Role.CUSTOMER, serviceOrderId: 'o-lead' });
    expect(p.penalty).toMatchObject({ applies: true, delta: -10, pointsAfter: 65 });
  });

  it('L02 review: a delay notice on one device offers the free whole-visit cancel only when every device still waits', async () => {
    const noticed = { delayNoticedAt: new Date('2026-12-02T00:00:00Z'), delayDecision: null };
    const orders = (extra: Record<string, unknown> = {}, lead: Record<string, unknown> = {}) => ({
      'b-lead': { id: 'o-lead', status: ServiceOrderStatus.ACCEPTED, ...lead },
      'b-2': { id: 'o-2', status: ServiceOrderStatus.ACCEPTED, ...noticed, ...extra },
    }) as never;
    vi.mocked(checkOverrunRelease).mockClear();
    const open = await previewVisitCancel(visitManager(orders()) as never, 'g-1', CUSTOMER, deps());
    expect(open.waivers).toEqual([{ code: 'DELAY_NOTICE_CANCEL', available: true, orderId: 'o-2' }]);
    // The plain visit cancel still costs one cancellation; the waiver is the separate decide-delay answer.
    expect(open.penalty).toMatchObject({ applies: true, rule: 'CUSTOMER_CANCEL_HELD_ORDER' });
    expect(vi.mocked(checkOverrunRelease).mock.calls.map((call) => (call[1] as { id: string }).id)).toEqual(['o-2', 'o-lead']);

    // Another device's technician is already at the door: cancelDelayedVisit refuses, so no waiver.
    vi.mocked(checkOverrunRelease).mockImplementation(async (_m, o) => ({ block: (o as { id: string }).id === 'o-lead' ? 'ALREADY_ARRIVED' : null }) as never);
    expect((await previewVisitCancel(visitManager(orders()) as never, 'g-1', CUSTOMER, deps())).waivers)
      .toEqual([{ code: 'DELAY_NOTICE_CANCEL', available: false, orderId: null }]);
    vi.mocked(checkOverrunRelease).mockResolvedValue({ block: null } as never);
    // Already answered, no notice at all, or no technician on a device: no waiver.
    expect((await previewVisitCancel(visitManager(orders({ delayDecision: 'wait' })) as never, 'g-1', CUSTOMER, deps())).waivers[0].available).toBe(false);
    expect((await previewVisitCancel(visitManager(orders({ delayNoticedAt: null })) as never, 'g-1', CUSTOMER, deps())).waivers[0].available).toBe(false);
    expect((await previewVisitCancel(visitManager(orders(), false) as never, 'g-1', CUSTOMER, deps())).waivers[0].available).toBe(false);
    // The visit cancel itself is refused (a repair under way): no waiver.
    expect((await previewVisitCancel(visitManager(orders({}, { status: ServiceOrderStatus.UNDER_REPAIR })) as never, 'g-1', CUSTOMER, deps())).waivers[0].available).toBe(false);
    // The waiver is part of the token.
    const answered = await previewVisitCancel(visitManager(orders({ delayDecision: 'wait' })) as never, 'g-1', CUSTOMER, deps());
    expect(answered.previewToken).not.toBe(open.previewToken);
    // The customer never reads assignment ids.
    expect(open.orders.every((row) => row.activeAssignmentId === null)).toBe(true);
  });

  it('no technician yet: the booking-only cancel, no points', async () => {
    const d = deps();
    const p = await previewVisitCancel(visitManager({}) as never, 'g-1', CUSTOMER, d);
    expect(p).toMatchObject({ allowed: false, blockedReason: 'STATE_NOT_CANCELLABLE', ordersAffected: 0 });
    const matching = visitManager({});
    matching.find.mockResolvedValue([{ id: 'b-lead', status: BookingStatus.MATCHING }]);
    const q = await previewVisitCancel(matching as never, 'g-1', CUSTOMER, d);
    expect(q).toMatchObject({ allowed: true, penalty: { applies: false, rule: 'NO_TECHNICIAN_YET' } });
    expect(d.reputation.previewViolation).not.toHaveBeenCalled();
  });

  it('a visit already cancelled, a repair under way, someone else\'s visit', async () => {
    expect(await previewVisitCancel(visitManager({}, true, { ...group, status: 'cancelled' }) as never, 'g-1', CUSTOMER, deps()))
      .toMatchObject({ allowed: false, blockedReason: 'VISIT_ALREADY_CANCELLED' });
    expect(await previewVisitCancel(visitManager({ 'b-2': { id: 'o-2', status: ServiceOrderStatus.UNDER_REPAIR } }) as never, 'g-1', CUSTOMER, deps()))
      .toMatchObject({ allowed: false, blockedReason: 'CUSTOMER_UNDER_REPAIR', penalty: { applies: false } });
    await expect(previewVisitCancel(visitManager({}) as never, 'g-1', { id: 'cust-2', role: Role.CUSTOMER }, deps()))
      .rejects.toMatchObject({ response: { code: ErrorCodes.OWNERSHIP_DENIED } });
    await expect(previewVisitCancel(visitManager({}) as never, 'g-1', SM, deps()))
      .rejects.toMatchObject({ response: { code: ErrorCodes.OWNERSHIP_DENIED } });
  });
});

describe('inspection fee line (feature default OFF)', () => {
  const FEE = { enabled: true, amountVnd: 50000, policyVersion: 'IF1-50000', acceptedAt: '2026-12-20T00:00:00.000Z' };
  const withTerms = (t: unknown) => ({ id: 'booking-1', customerId: 'cust-1', visitGroupId: null, inspectionFeeTerms: t }) as unknown as Booking;

  it('no terms: the response keeps its shape (no inspectionFee key) and the token is unchanged', async () => {
    const plain = await previewOrderCancel(manager(HOLDER) as never, order(ServiceOrderStatus.ACCEPTED), booking(), CUSTOMER, deps(75));
    const nullTerms = await previewOrderCancel(manager(HOLDER) as never, order(ServiceOrderStatus.ACCEPTED), withTerms(null), CUSTOMER, deps(75));
    const malformed = await previewOrderCancel(manager(HOLDER) as never, order(ServiceOrderStatus.ACCEPTED), withTerms({ enabled: true, amountVnd: 0 }), CUSTOMER, deps(75));
    for (const p of [plain, nullTerms, malformed]) expect('inspectionFee' in p).toBe(false);
    expect(nullTerms.previewToken).toBe(plain.previewToken);
    expect(malformed.previewToken).toBe(plain.previewToken);
  });

  it('agreed terms: shows the agreed fee, never charged by a cancel, and the token covers it', async () => {
    const plain = await previewOrderCancel(manager(HOLDER) as never, order(ServiceOrderStatus.ACCEPTED), booking(), CUSTOMER, deps(75));
    const p = await previewOrderCancel(manager(HOLDER) as never, order(ServiceOrderStatus.ACCEPTED), withTerms(FEE), CUSTOMER, deps(75));
    expect(p.inspectionFee).toEqual({ label: 'Phí kiểm tra', agreedAmountVnd: 50000, policyVersion: 'IF1-50000', amountVnd: 0,
      appliesOnCancel: false, appliesWhen: 'QUOTATION_REFUSED_AFTER_CHECK_IN' });
    expect(p.previewToken).not.toBe(plain.previewToken);
    const staff = await previewOrderCancel(manager(HOLDER) as never, order(ServiceOrderStatus.ACCEPTED), withTerms(FEE), SM, deps(75));
    expect(cancelPreviewToken({ ...staff, computedAt: 'x' } as never)).toBe(staff.previewToken);
    expect(cancelPreviewToken({ ...staff, inspectionFee: undefined, computedAt: 'x' } as never)).not.toBe(staff.previewToken);
  });

  it('visit: shown from the child booking that carries terms, absent otherwise', async () => {
    const children = [{ id: 'b-lead', status: BookingStatus.SUBMITTED, inspectionFeeTerms: FEE }];
    const m = {
      findOneBy: vi.fn(async (entity: unknown) => (entity === VisitGroup ? { id: 'g-1', customerId: 'cust-1', status: 'active' } : null)),
      find: vi.fn(async (entity: unknown) => (entity === Booking ? children : [])),
      findOne: vi.fn(async (entity: unknown) => (entity === VisitGroupItem ? { bookingId: 'b-lead' } : null)),
    };
    const p = await previewVisitCancel(m as never, 'g-1', CUSTOMER, deps(75));
    expect(p.inspectionFee).toMatchObject({ agreedAmountVnd: 50000, amountVnd: 0 });
    children[0] = { id: 'b-lead', status: BookingStatus.SUBMITTED, inspectionFeeTerms: null as never };
    const q = await previewVisitCancel(m as never, 'g-1', CUSTOMER, deps(75));
    expect('inspectionFee' in q).toBe(false);
  });
});

describe('ServiceOrdersService.cancel with a preview token', () => {
  function harness(points: number) {
    const ord = { id: 'order-1', bookingId: 'booking-1', status: ServiceOrderStatus.ACCEPTED, delayNoticedAt: null };
    const row = { id: 'booking-1', customerId: 'cust-1', visitGroupId: null };
    const tx = {
      findOne: vi.fn(async () => ord), findOneByOrFail: vi.fn(async () => row),
      findOneOrFail: vi.fn(async (entity: unknown) => (entity === Booking ? row : ord)),
      findOneBy: vi.fn(async (entity: unknown) => (entity === Booking ? row : entity === TechnicianAssignment ? { id: 'assign-1', technicianId: 'tech-1', assignedAt: new Date() } : null)),
      queryRunner: { isTransactionActive: true }, query: vi.fn(async () => [{ id: 'cust-1' }]),
      update: vi.fn(), save: vi.fn(), insert: vi.fn(),
    };
    const reputationService = {
      violationTerms: vi.fn(async () => terms),
      previewViolation: vi.fn(async () => ({ applies: true, exemption: null, outcome: violationOutcome(points, 10) })),
    };
    const service = Object.assign(Object.create(ServiceOrdersService.prototype), {
      dataSource: { manager: tx, transaction: async (work: (m: unknown) => unknown) => work(tx) },
      reputationService, configService: { getInt: vi.fn(async (_k: string, f: number) => f) },
      notificationsService: { createNotification: vi.fn() },
    }) as any;
    service.cancelLocked = vi.fn(async () => ord);
    service.publish = vi.fn();
    return { service, tx };
  }

  it('confirms when nothing changed, with the previewed terms passed to the deduction', async () => {
    const h = harness(75);
    const preview = await h.service.cancelPreview('order-1', CUSTOMER);
    await h.service.cancel('order-1', { reason: 'Đổi lịch', previewToken: preview.previewToken }, CUSTOMER);
    expect(h.service.cancelLocked).toHaveBeenCalledOnce();
    expect(h.service.cancelLocked.mock.calls[0][8]).toEqual(terms);
  });

  it('refuses with 409 and writes nothing once the points moved since the preview', async () => {
    const h = harness(75);
    const preview = await h.service.cancelPreview('order-1', CUSTOMER);
    h.service.reputationService.previewViolation.mockResolvedValue({ applies: true, exemption: null, outcome: violationOutcome(65, 10) });
    await expect(h.service.cancel('order-1', { reason: 'Đổi lịch', previewToken: preview.previewToken }, CUSTOMER))
      .rejects.toMatchObject({ response: { code: ErrorCodes.CANCEL_PREVIEW_STALE } });
    expect(h.service.cancelLocked).not.toHaveBeenCalled();
    for (const write of [h.tx.update, h.tx.save, h.tx.insert]) expect(write).not.toHaveBeenCalled();
  });

  it('without a token keeps the old path and lets the deduction read its own terms', async () => {
    const h = harness(75);
    await h.service.cancel('order-1', { reason: 'Đổi lịch' }, CUSTOMER);
    expect(h.service.reputationService.violationTerms).not.toHaveBeenCalled();
    expect(h.service.cancelLocked.mock.calls[0][8]).toBeUndefined();
  });
});

describe('ServiceOrdersService.cancelVisit with a preview token', () => {
  it('is the customer\'s only: a technician sending one is refused before any transaction', async () => {
    const transaction = vi.fn();
    const service = Object.assign(Object.create(ServiceOrdersService.prototype), { dataSource: { transaction } }) as ServiceOrdersService;
    await expect(service.cancelVisit('g-1', { reason: 'Bận', previewToken: 'a'.repeat(64) }, TECH)).rejects.toMatchObject({ response: { code: ErrorCodes.VALIDATION_FAILED } });
    expect(transaction).not.toHaveBeenCalled();
  });

  it('checks the visit preview inside the locked cancel and passes the previewed terms on', async () => {
    const service = Object.assign(Object.create(ServiceOrdersService.prototype), {
      reputationService: { violationTerms: vi.fn(async () => terms), previewViolation: vi.fn() },
      configService: { getInt: vi.fn(async (_k: string, f: number) => f) },
      dataSource: { transaction: async (work: (m: unknown) => unknown) => work({ tx: true }) },
    }) as any;
    service.publish = vi.fn();
    service.cancelVisitLocked = vi.fn(async () => []);
    await service.cancelVisit('g-1', { reason: 'Đổi lịch', previewToken: 'a'.repeat(64) }, CUSTOMER);
    const [, , , , , before, passedTerms] = service.cancelVisitLocked.mock.calls[0];
    expect(typeof before).toBe('function');
    expect(passedTerms).toEqual(terms);
    await service.cancelVisit('g-1', { reason: 'Đổi lịch' }, CUSTOMER);
    expect(service.cancelVisitLocked.mock.calls[1][5]).toBeUndefined();
    expect(service.cancelVisitLocked.mock.calls[1][6]).toBeUndefined();
  });
});
