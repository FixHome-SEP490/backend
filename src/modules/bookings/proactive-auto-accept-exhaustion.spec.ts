import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ErrorCodes } from '../../shared/constants';
import { BookingStatus, InvitationStatus, Role, ServiceOrderStatus } from '../../shared/enums';
import { activateNextInvitation } from './activate-next-invitation';
import { BookingInvitationGroup } from './entities/booking-invitation-group.entity';
import { BookingInvitation } from './entities/booking-invitation.entity';
import { Booking } from './entities/booking.entity';
import { InvitationsService } from './invitations.service';
import { technicianEligibility } from './technician-eligibility';

vi.mock('./technician-eligibility', () => ({ technicianEligibility: vi.fn() }));

describe('R4.42 auto-accept exclusions and durable exhaustion', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(technicianEligibility).mockResolvedValue({ eligible: true });
  });

  it('excludes manual_accept_only invitations in BOTH sweepMatching and autoAcceptPending SQL queries', async () => {
    const query = vi.fn(async (_sql: string, _params?: unknown[]) => []);
    const service = Object.assign(Object.create(InvitationsService.prototype), {
      dataSource: { query },
      logger: { warn: vi.fn(), log: vi.fn() },
    }) as InvitationsService;

    await service.sweepMatching();
    await service.autoAcceptPending('11111111-1111-4111-8111-111111111111');

    const autoQueries = query.mock.calls
      .map(([sql]) => String(sql))
      .filter(sql => sql.includes('auto_accept_invitations'));
    expect(autoQueries).toHaveLength(2);
    for (const sql of autoQueries) {
      expect(sql).toContain('i.manual_accept_only IS FALSE');
    }
  });

  it('rejects respond({ auto: true }) on a manualAcceptOnly invitation under lock BEFORE ACCEPTED replay check', async () => {
    const booking = { id: 'b-1', customerId: 'c-1', status: BookingStatus.MATCHED, preferredStartAt: new Date(Date.now() + 3600_000) };
    const invitation = {
      id: 'inv-manual-1',
      bookingId: booking.id,
      technicianId: 'tech-1',
      priorityOrder: 1,
      status: InvitationStatus.ACCEPTED,
      manualAcceptOnly: true,
      expiresAt: new Date(Date.now() + 30 * 60_000),
      respondedAt: new Date(),
    };
    const lockOrder: string[] = [];
    const manager = {
      findOne: vi.fn(async (entity: { name?: string }) => {
        lockOrder.push(`lock:${entity.name}`);
        return booking;
      }),
      findOneByOrFail: vi.fn(async () => {
        lockOrder.push('read:BookingInvitation');
        return invitation;
      }),
      findOneBy: vi.fn(async () => {
        lockOrder.push('replay:ServiceOrder');
        return { id: 'so-1', status: ServiceOrderStatus.ACCEPTED };
      }),
    };
    const service = new InvitationsService(
      { findOneBy: vi.fn(async () => invitation) } as never,
      {} as never,
      { query: async () => [], transaction: async (fn: (m: typeof manager) => unknown) => fn(manager) } as never,
      { getInt: vi.fn(async () => 0) } as never,
      { logWithManager: vi.fn(async () => undefined) } as never,
      { ensureConversation: vi.fn(async () => undefined), attachToServiceOrder: vi.fn(async () => undefined) } as never,
    );

    await expect(
      service.respond(invitation.id, 'ACCEPT', { id: 'tech-1', role: Role.TECHNICIAN }, { auto: true }),
    ).rejects.toMatchObject({
      status: 409,
      response: { code: ErrorCodes.CONFLICT },
      message: 'This invitation requires the technician to respond manually',
    });
    // Must lock Booking first and reject BEFORE hitting ServiceOrder ACCEPTED replay check.
    expect(lockOrder).toEqual(['lock:Booking', 'read:BookingInvitation']);
  });

  it('allows manual technician ACCEPT on a manualAcceptOnly invitation and creates one ServiceOrder', async () => {
    const booking = {
      id: 'b-1',
      customerId: 'c-1',
      serviceId: 'svc-1',
      status: BookingStatus.MATCHING,
      preferredStartAt: new Date(Date.now() + 3600_000),
      preferredEndAt: new Date(Date.now() + 7200_000),
      visitGroupId: null,
    };
    const invitation = {
      id: 'inv-manual-1',
      bookingId: booking.id,
      technicianId: 'tech-1',
      priorityOrder: 1,
      status: InvitationStatus.PENDING,
      manualAcceptOnly: true,
      expiresAt: new Date(Date.now() + 30 * 60_000),
      respondedAt: null as Date | null,
    };
    let createdOrders = 0;
    const manager = {
      findOne: vi.fn(async (entity: { name?: string }) => (entity.name === 'Booking' ? booking : { id: 'tech-1' })),
      findOneByOrFail: vi.fn(async () => invitation),
      findOneBy: vi.fn(async () => null),
      count: vi.fn(async () => 0),
      create: vi.fn((entity: { name?: string }, attrs: object) => (entity.name === 'ServiceOrder' ? { id: 'so-1', ...attrs } : attrs)),
      save: vi.fn(async (_entityOrVal: any, maybeVal?: any) => {
        const value = maybeVal ?? _entityOrVal;
        if ('code' in value && 'bookingId' in value) createdOrders++;
        return value;
      }),
      update: vi.fn(async (entity: { name?: string }, _id: any, patch: Record<string, unknown>) => {
        if (entity.name === 'Booking') Object.assign(booking, patch);
      }),
      insert: vi.fn(async () => undefined),
      createQueryBuilder: vi.fn(() => ({
        update: vi.fn().mockReturnThis(),
        set: vi.fn().mockReturnThis(),
        where: vi.fn().mockReturnThis(),
        execute: vi.fn(async () => ({ affected: 0 })),
      })),
    };
    const service = new InvitationsService(
      { findOneBy: vi.fn(async () => invitation) } as never,
      {} as never,
      { query: async () => [], transaction: async (fn: (m: typeof manager) => unknown) => fn(manager) } as never,
      { getInt: vi.fn(async () => 0) } as never,
      { logWithManager: vi.fn(async () => undefined) } as never,
      { ensureConversation: vi.fn(async () => undefined), attachToServiceOrder: vi.fn(async () => undefined) } as never,
    );

    const res = await service.respond(invitation.id, 'ACCEPT', { id: 'tech-1', role: Role.TECHNICIAN });
    expect(res.serviceOrder?.id).toBe('so-1');
    expect(createdOrders).toBe(1);
    expect(booking.status).toBe(BookingStatus.MATCHED);
    expect(invitation.status).toBe(InvitationStatus.ACCEPTED);
  });

  function manualAcceptHarness(commit = true) {
    const booking = {
      id: 'b-1',
      customerId: 'c-1',
      serviceId: 'svc-1',
      status: BookingStatus.MATCHING,
      preferredStartAt: new Date(Date.now() + 3600_000),
      preferredEndAt: new Date(Date.now() + 7200_000),
      visitGroupId: null as string | null,
    };
    const invitation = {
      id: 'inv-manual-1',
      bookingId: booking.id,
      technicianId: 'tech-1',
      priorityOrder: 1,
      status: InvitationStatus.PENDING,
      manualAcceptOnly: true,
      expiresAt: new Date(Date.now() + 30 * 60_000),
      respondedAt: null as Date | null,
    };
    const manager = {
      findOne: vi.fn(async (entity: { name?: string }) => (entity.name === 'Booking' ? booking : { id: 'tech-1' })),
      findOneByOrFail: vi.fn(async () => invitation),
      findOneBy: vi.fn(async () => null),
      count: vi.fn(async () => 0),
      create: vi.fn((entity: { name?: string }, attrs: object) => (entity.name === 'ServiceOrder' ? { id: 'so-1', ...attrs } : attrs)),
      save: vi.fn(async (_entityOrVal: any, maybeVal?: any) => maybeVal ?? _entityOrVal),
      update: vi.fn(async (entity: { name?: string }, _id: any, patch: Record<string, unknown>) => {
        if (entity.name === 'Booking') Object.assign(booking, patch);
      }),
      insert: vi.fn(async () => undefined),
      createQueryBuilder: vi.fn(() => ({
        update: vi.fn().mockReturnThis(),
        set: vi.fn().mockReturnThis(),
        where: vi.fn().mockReturnThis(),
        execute: vi.fn(async () => ({ affected: 0 })),
      })),
    };
    const events: string[] = [];
    const notifier = {
      createNotification: vi.fn(async () => {
        events.push('notify');
      }),
    };
    const transaction = async (fn: (m: typeof manager) => unknown) => {
      const result = await fn(manager);
      expect(notifier.createNotification).not.toHaveBeenCalled();
      if (!commit) {
        events.push('rollback');
        throw new Error('commit failed');
      }
      events.push('commit');
      return result;
    };
    const service = new InvitationsService(
      { findOneBy: vi.fn(async () => invitation) } as never,
      {} as never,
      { query: async () => [], transaction } as never,
      { getInt: vi.fn(async () => 0) } as never,
      { logWithManager: vi.fn(async () => undefined) } as never,
      { ensureConversation: vi.fn(async () => undefined), attachToServiceOrder: vi.fn(async () => undefined) } as never,
      notifier as never,
    );
    return { booking, invitation, notifier, events, service };
  }

  it('does not publish TECHNICIAN_ASSIGNED when a manual ACCEPT transaction rolls back', async () => {
    const { invitation, notifier, events, service } = manualAcceptHarness(false);
    await expect(service.respond(invitation.id, 'ACCEPT', { id: 'tech-1', role: Role.TECHNICIAN }))
      .rejects.toThrow('commit failed');
    expect(notifier.createNotification).not.toHaveBeenCalled();
    expect(events).toEqual(['rollback']);
  });

  it('publishes TECHNICIAN_ASSIGNED exactly once after a manual ACCEPT commits', async () => {
    const { invitation, notifier, events, service } = manualAcceptHarness();
    await service.respond(invitation.id, 'ACCEPT', { id: 'tech-1', role: Role.TECHNICIAN });
    expect(notifier.createNotification).toHaveBeenCalledTimes(1);
    expect(notifier.createNotification).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'c-1', type: 'TECHNICIAN_ASSIGNED', referenceId: 'so-1', referenceType: 'SERVICE_ORDER' }),
    );
    expect(events).toEqual(['commit', 'notify']);
  });

  it.each(['decline', 'expired', 'expired after lock', 'rollback'])('manual %s only notifies after commit', async scenario => {
    const booking = {
      id: 'b-1',
      customerId: 'c-1',
      status: BookingStatus.MATCHING,
      preferredStartAt: new Date(Date.now() + 3600_000),
      preferredEndAt: new Date(Date.now() + 7200_000),
      visitGroupId: null,
    };
    const invitation = {
      id: 'inv-manual-1',
      groupId: 'grp-manual-1',
      bookingId: booking.id,
      technicianId: 'tech-1',
      priorityOrder: 2,
      status: InvitationStatus.PENDING,
      manualAcceptOnly: true,
      expiresAt: new Date(Date.now() + 30 * 60_000),
      respondedAt: null as Date | null,
    };
    if (scenario === 'expired') invitation.expiresAt = new Date(0);
    const groupUpdates: Array<Record<string, unknown>> = [];
    const manager = {
      findOne: vi.fn(async (entity: unknown) => {
        if (entity !== Booking && scenario === 'expired after lock') invitation.expiresAt = new Date(0);
        return booking;
      }),
      findOneByOrFail: vi.fn(async () => invitation),
      findOneBy: vi.fn(async (entity: { name?: string }, where: { status?: InvitationStatus }) => {
        if (entity === Booking || entity.name === 'Booking') return booking;
        return invitation.status === where.status ? invitation : null;
      }),
      find: vi.fn(async () => []),
      save: vi.fn(async (val: unknown) => val),
      update: vi.fn(async (entity: unknown, _id: unknown, patch: Record<string, unknown>) => {
        if (entity === Booking) Object.assign(booking, patch);
        if (entity === BookingInvitation) Object.assign(invitation, patch);
        if (entity === BookingInvitationGroup) groupUpdates.push(patch);
      }),
      query: vi.fn(async () => [{
        latestGroupId: 'grp-manual-1',
        latestManualAcceptOnly: true,
        hasAnyOrder: false,
        hasOpenOrAccepted: false,
        latestGroupCount: 1,
        latestGroupTerminalCustomerCount: 0,
        latestGroupBound: true,
      }]),
    };
    const notifier = { createNotification: vi.fn(async () => undefined) };
    const transaction = async (fn: (m: typeof manager) => unknown) => {
      const result = await fn(manager);
      expect(notifier.createNotification).not.toHaveBeenCalled();
      if (scenario === 'rollback') throw new Error('commit failed');
      return result;
    };
    const service = new InvitationsService(
      { findOneBy: vi.fn(async () => invitation) } as never,
      {} as never,
      { query: async () => [], transaction } as never,
      { getInt: vi.fn(async () => 30) } as never,
      { logWithManager: vi.fn(async () => undefined) } as never,
      { ensureConversation: vi.fn(async () => undefined) } as never,
      notifier as never,
    );

    const expired = scenario.startsWith('expired');
    const response = service.respond(invitation.id, expired ? 'ACCEPT' : 'DECLINE', { id: 'tech-1', role: Role.TECHNICIAN });
    if (scenario === 'rollback') {
      await expect(response).rejects.toThrow('commit failed');
      expect(notifier.createNotification).not.toHaveBeenCalled();
      return;
    }
    if (expired) await expect(response).rejects.toMatchObject({ response: { code: ErrorCodes.INVITATION_EXPIRED } });
    else expect((await response).serviceOrder).toBeUndefined();
    expect(notifier.createNotification).toHaveBeenCalledTimes(1);
    expect(invitation.status).toBe(expired ? InvitationStatus.EXPIRED : InvitationStatus.DECLINED);
    expect(booking.status).toBe(BookingStatus.SUBMITTED);
    expect(groupUpdates).toHaveLength(0);
    // Customer receives a truthful generic update, NOT BOOKING_MATCHING_EXHAUSTED or INVITATION_DECLINED.
    expect(notifier.createNotification).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'c-1', type: 'BOOKING_MATCHING_UPDATE' }),
    );
    expect(notifier.createNotification).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'BOOKING_MATCHING_EXHAUSTED' }),
    );
    expect(notifier.createNotification).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'INVITATION_DECLINED' }),
    );
  });

  it('stamps exhaustedAt atomically with CLOSED only when a customer shortlist genuinely runs out of candidates with valid future window and zero orders', async () => {
    const groupUpdates: Array<{ where: unknown; patch: Record<string, unknown> }> = [];
    const booking = {
      id: 'b-1',
      status: BookingStatus.MATCHING,
      preferredEndAt: new Date(Date.now() + 3600_000),
      visitGroupId: null,
    } as Booking;
    const makeManager = (ctx: Record<string, unknown>) => ({
      findOneBy: vi.fn(async () => null),
      find: vi.fn(async () => []),
      update: vi.fn(async (entity: unknown, where: unknown, patch: Record<string, unknown>) => {
        if (entity === Booking) Object.assign(booking, patch);
        if (entity === BookingInvitationGroup) groupUpdates.push({ where, patch });
      }),
      query: vi.fn(async () => [ctx]),
    });

    // 1. Genuine customer exhaustion -> CLOSED + exhaustedAt stamped.
    const m1 = makeManager({
      latestGroupId: 'grp-1',
      latestManualAcceptOnly: false,
      hasAnyOrder: false,
      hasOpenOrAccepted: false,
      latestGroupCount: 2,
      latestGroupTerminalCustomerCount: 2,
      latestGroupBound: true,
    });
    const r1 = await activateNextInvitation(m1 as never, booking, 30);
    expect(r1).toMatchObject({ outcome: 'closed', manualRound: false, exhaustedGroupId: 'grp-1' });
    expect(booking.status).toBe(BookingStatus.CLOSED);
    expect(groupUpdates).toHaveLength(1);
    expect(groupUpdates[0].where).toEqual({ id: 'grp-1', bookingId: 'b-1' });
    expect(groupUpdates[0].patch.exhaustedAt).toBeInstanceOf(Date);

    // 2. Withdrawal rematch (hasAnyOrder: true) -> CLOSED, NEVER stamps exhaustedAt!
    groupUpdates.length = 0;
    booking.status = BookingStatus.MATCHING;
    const m2 = makeManager({
      latestGroupId: 'grp-2',
      latestManualAcceptOnly: false,
      hasAnyOrder: true,
      hasOpenOrAccepted: false,
      latestGroupCount: 1,
      latestGroupTerminalCustomerCount: 1,
      latestGroupBound: true,
    });
    const r2 = await activateNextInvitation(m2 as never, booking, 30);
    expect(r2.exhaustedGroupId).toBeNull();
    expect(groupUpdates).toHaveLength(0);

    // 3. Stale/expired window -> CLOSED, NEVER stamps exhaustedAt!
    groupUpdates.length = 0;
    booking.status = BookingStatus.MATCHING;
    booking.preferredEndAt = new Date(Date.now() - 60_000);
    const m3 = makeManager({
      latestGroupId: 'grp-3',
      latestManualAcceptOnly: false,
      hasAnyOrder: false,
      hasOpenOrAccepted: false,
      latestGroupCount: 1,
      latestGroupTerminalCustomerCount: 1,
      latestGroupBound: true,
    });
    const r3 = await activateNextInvitation(m3 as never, booking, 30);
    expect(r3.exhaustedGroupId).toBeNull();
    expect(groupUpdates).toHaveLength(0);
  });

  it('manual invitation expiry in refreshMatching returns booking to SUBMITTED if window valid, or CLOSED without exhaustedAt if window expired', async () => {
    const booking = {
      id: 'b-1',
      customerId: 'c-1',
      status: BookingStatus.MATCHING,
      preferredEndAt: new Date(Date.now() + 3600_000),
      visitGroupId: null,
    };
    const inv = {
      id: 'inv-m',
      groupId: 'grp-m',
      bookingId: 'b-1',
      status: InvitationStatus.PENDING,
      manualAcceptOnly: true,
      expiresAt: new Date(Date.now() - 1000),
    };
    const manager = {
      findOne: vi.fn(async () => booking),
      find: vi.fn(async (_e: unknown, q: { where: { status: InvitationStatus } }) =>
        q.where.status === InvitationStatus.PENDING && inv.status === InvitationStatus.PENDING ? [inv] : [],
      ),
      findOneBy: vi.fn(async (entity: unknown, q?: { status?: InvitationStatus }) => {
        if (entity === Booking) return booking;
        return q?.status === inv.status ? inv : null;
      }),
      update: vi.fn(async (entity: unknown, _id: unknown, patch: Record<string, unknown>) => {
        if (entity === Booking) Object.assign(booking, patch);
        if (entity === BookingInvitation) Object.assign(inv, patch);
      }),
      query: vi.fn(async () => [{
        latestGroupId: 'grp-m',
        latestManualAcceptOnly: true,
        hasAnyOrder: false,
        hasOpenOrAccepted: false,
        latestGroupCount: 1,
        latestGroupTerminalCustomerCount: 0,
        latestGroupBound: true,
      }]),
    };
    const notifier = { createNotification: vi.fn(async () => undefined) };
    let failCommit = false;
    const transaction = async (fn: (m: typeof manager) => unknown) => {
      const result = await fn(manager);
      expect(notifier.createNotification).not.toHaveBeenCalled();
      if (failCommit) throw new Error('commit failed');
      return result;
    };
    const service = new InvitationsService(
      {} as never,
      {} as never,
      { query: async () => [], transaction } as never,
      { getInt: vi.fn(async () => 30) } as never,
      {} as never,
      { ensureConversation: vi.fn(async () => undefined) } as never,
      notifier as never,
    );

    await service.refreshMatching('b-1');
    expect(inv.status).toBe(InvitationStatus.EXPIRED);
    expect(booking.status).toBe(BookingStatus.SUBMITTED);
    expect(notifier.createNotification).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'c-1', type: 'BOOKING_MATCHING_UPDATE' }),
    );

    // If arrival window has already passed, manual expiry transitions to CLOSED without exhaustedAt
    // and notifies customer with BOOKING_CLOSED (never BOOKING_MATCHING_EXHAUSTED).
    notifier.createNotification.mockClear();
    booking.status = BookingStatus.MATCHING;
    booking.preferredEndAt = new Date(Date.now() - 5000);
    inv.status = InvitationStatus.PENDING;
    await service.refreshMatching('b-1');
    expect(booking.status).toBe(BookingStatus.CLOSED);
    expect(notifier.createNotification).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'c-1', type: 'BOOKING_CLOSED' }),
    );
    expect(notifier.createNotification).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'BOOKING_MATCHING_EXHAUSTED' }),
    );

    notifier.createNotification.mockClear();
    booking.status = BookingStatus.MATCHING;
    inv.status = InvitationStatus.PENDING;
    failCommit = true;
    await expect(service.refreshMatching('b-1')).rejects.toThrow('commit failed');
    expect(notifier.createNotification).not.toHaveBeenCalled();
  });
});
