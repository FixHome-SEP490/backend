import 'reflect-metadata';
import { ValidationPipe } from '@nestjs/common';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ErrorCodeHttpStatus, ErrorCodes } from '../../shared/constants';
import { AccountStatus, BookingStatus, InvitationStatus, Role } from '../../shared/enums';
import { AuditLog } from '../audit-log/entities/audit-log.entity';
import { BookingInvitationGroup } from '../bookings/entities/booking-invitation-group.entity';
import { BookingInvitation } from '../bookings/entities/booking-invitation.entity';
import { Booking } from '../bookings/entities/booking.entity';
import { technicianEligibility } from '../bookings/technician-eligibility';
import { ServiceOrder } from '../service-orders/entities/service-order.entity';
import { User } from '../users/entities/user.entity';
import { VisitGroupItem } from '../visit-groups/entities/visit-group-item.entity';
import { VisitGroup } from '../visit-groups/entities/visit-group.entity';
import { CreateProactiveInvitationDto } from './dto/create-proactive-invitation.dto';
import { ServiceManagerMatchingService, SM_PROACTIVE_INVITATION_ACTION } from './service-manager-matching.service';

vi.mock('../bookings/technician-eligibility', () => ({ technicianEligibility: vi.fn(), COOPERATION_EXITED_REASON: 'Technician has stopped cooperating' }));

const SM_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SM_2_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const CUST_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const TECH_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const TECH_2_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const BOOKING_ID = '11111111-1111-4111-8111-111111111111';
const SIBLING_ID = '11111111-1111-4111-8111-111111111112';
const VISIT_GROUP_ID = '22222222-2222-4222-8222-222222222222';
const REQ_ID_1 = '99999999-9999-4999-8999-999999999991';
const REQ_ID_2 = '99999999-9999-4999-8999-999999999992';
const OLD_GROUP_ID = '77777777-7777-4777-8777-777777777771';

interface InMemoryState {
  actors: Map<string, { role: string; isActive: boolean; status: string; permissions: string[]; permissionOverrides: Record<string, boolean> | null }>;
  customer: { id: string; status: AccountStatus; isActive: boolean; isPhoneVerified: boolean; bookingSuspendedUntil: Date | null };
  customerOtherPendingVisits: number;
  visitGroups: Map<string, Pick<VisitGroup, 'id' | 'customerId' | 'status' | 'preferredStartAt' | 'preferredEndAt' | 'bookingMode' | 'slot'>>;
  visitGroupItems: Array<{ groupId: string; sequence: number; bookingId: string }>;
  bookings: Map<string, Booking>;
  groups: Map<string, BookingInvitationGroup>;
  invitations: Map<string, BookingInvitation>;
  orders: Array<{ id: string; bookingId: string; status: string }>;
  audits: Array<{ actorUserId: string | null; actorRole: string | null; action: string; resourceType: string; resourceId: string | null; before: any; after: any; createdAt: Date }>;
  ttlMinutes: number;
  requirePhoneVerified: number;
  techPhoneVerified: boolean;
  failAudit: boolean;
  lockLog: string[];
}

function createHarness(init?: Partial<InMemoryState>) {
  const futureStart = new Date(Date.now() + 30 * 60_000);
  const futureEnd = new Date(Date.now() + 180 * 60_000);
  const solo = {
    id: BOOKING_ID,
    customerId: CUST_ID,
    serviceId: 'svc-1',
    status: BookingStatus.SUBMITTED,
    visitGroupId: null,
    preferredStartAt: futureStart,
    preferredEndAt: futureEnd,
    serviceNameSnapshot: 'Sửa điều hòa',
  } as unknown as Booking;

  const state: InMemoryState = {
    actors: new Map([
      [SM_ID, { role: Role.SERVICE_MANAGER, isActive: true, status: AccountStatus.ACTIVE, permissions: ['booking:read_all', 'assignment:override', 'order:read_related'], permissionOverrides: null }],
      [SM_2_ID, { role: Role.SERVICE_MANAGER, isActive: true, status: AccountStatus.ACTIVE, permissions: ['booking:read_all', 'assignment:override'], permissionOverrides: null }],
    ]),
    customer: { id: CUST_ID, status: AccountStatus.ACTIVE, isActive: true, isPhoneVerified: true, bookingSuspendedUntil: null },
    customerOtherPendingVisits: 0,
    visitGroups: new Map(),
    visitGroupItems: [],
    bookings: new Map([[BOOKING_ID, solo]]),
    groups: new Map(),
    invitations: new Map(),
    orders: [],
    audits: [],
    ttlMinutes: 30,
    requirePhoneVerified: 0,
    techPhoneVerified: true,
    failAudit: false,
    lockLog: [],
    ...init,
  };

  function handleQuery(sql: string, params: unknown[] = [], inTx = false) {
    if (sql.includes('FROM users u LEFT JOIN roles r')) {
      const actor = state.actors.get(String(params[0]));
      return actor ? [{ ...actor }] : [];
    }
    if (sql.includes('SELECT id FROM users WHERE id = $1 FOR UPDATE')) {
      if (inTx) state.lockLog.push(`customer:${params[0]}`);
      return String(params[0]) === state.customer.id ? [{ id: state.customer.id }] : [];
    }
    if (sql.includes('COUNT(DISTINCT COALESCE(b.visit_group_id, b.id))')) {
      return [{ pending: state.customerOtherPendingVisits }];
    }
    if (sql.includes('FROM visit_groups vg WHERE vg.id = $1::uuid')) {
      const vg = state.visitGroups.get(String(params[0]));
      if (!vg) return [];
      const leadItem = state.visitGroupItems
        .filter(i => i.groupId === vg.id)
        .sort((a, b) => (a.sequence !== b.sequence ? a.sequence - b.sequence : a.bookingId.localeCompare(b.bookingId)))[0];
      return [{ unitId: vg.id, customerId: vg.customerId, leadBookingId: leadItem?.bookingId ?? null }];
    }
    if (sql.includes('FROM bookings b WHERE b.id = $1::uuid')) {
      const b = state.bookings.get(String(params[0]));
      return b ? [{ id: b.id, customerId: b.customerId, visitGroupId: b.visitGroupId ?? null }] : [];
    }
    return [];
  }

  let txTail = Promise.resolve();
  const dataSource = {
    query: vi.fn(async (sql: string, params?: unknown[]) => handleQuery(sql, params, false)),
    transaction: vi.fn(async <T>(work: (m: any) => Promise<T>): Promise<T> => {
      // Serialize transactions like PostgreSQL row locks to test concurrent races deterministically.
      const prev = txTail;
      let release!: () => void;
      txTail = new Promise<void>(r => { release = r; });
      await prev;

      // Snapshot state for true atomic rollback on failure!
      const snapBookings = new Map([...state.bookings.entries()].map(([k, v]) => [k, { ...v } as Booking]));
      const snapGroups = new Map([...state.groups.entries()].map(([k, v]) => [k, { ...v } as BookingInvitationGroup]));
      const snapInvitations = new Map([...state.invitations.entries()].map(([k, v]) => [k, { ...v } as BookingInvitation]));
      const snapAudits = state.audits.map(a => ({ ...a }));

      const manager: any = {
        queryRunner: { isTransactionActive: true },
        query: vi.fn(async (sql: string, params?: unknown[]) => handleQuery(sql, params, true)),
        findOne: vi.fn(async (entity: unknown, opts: any) => {
          if (entity === Booking) {
            const b = state.bookings.get(opts.where.id) ?? null;
            if (b && opts.lock) state.lockLog.push(`booking:${b.id}`);
            return b;
          }
          if (entity === VisitGroup) {
            const g = state.visitGroups.get(opts.where.id) ?? null;
            if (g && opts.lock) state.lockLog.push(`visit_group:${g.id}`);
            return g;
          }
          if (entity === BookingInvitationGroup) {
            const g = state.groups.get(opts.where.id) ?? null;
            return g && g.bookingId === opts.where.bookingId ? g : null;
          }
          if (entity === User) {
            if (opts.lock) state.lockLog.push(`user:${opts.where.id}`);
            return { id: opts.where.id, isPhoneVerified: state.techPhoneVerified, status: AccountStatus.ACTIVE, isActive: true };
          }
          if (entity === AuditLog) {
            const matches = state.audits.filter(
              a => a.action === opts.where.action && a.resourceType === opts.where.resourceType && a.resourceId === opts.where.resourceId,
            );
            return matches.at(-1) ?? null;
          }
          return null;
        }),
        findOneBy: vi.fn(async (entity: unknown, where: any) => {
          if (entity === BookingInvitation) return state.invitations.get(where.id) ?? null;
          if (entity === User) {
            if (where.id === state.customer.id) return state.customer;
            return { id: where.id, isPhoneVerified: state.techPhoneVerified, status: AccountStatus.ACTIVE, isActive: true };
          }
          return null;
        }),
        find: vi.fn(async (entity: unknown, opts: any) => {
          if (entity === VisitGroupItem) {
            return state.visitGroupItems
              .filter(i => i.groupId === opts.where.groupId)
              .sort((a, b) => (a.sequence !== b.sequence ? a.sequence - b.sequence : a.bookingId.localeCompare(b.bookingId)));
          }
          if (entity === Booking) {
            const rows = [...state.bookings.values()].filter(b => {
              if (opts.where.visitGroupId && b.visitGroupId !== opts.where.visitGroupId) return false;
              if (opts.where.id?._type === 'not' && b.id === opts.where.id._value) return false;
              if (opts.where.status?._type === 'not' && b.status === opts.where.status._value) return false;
              return true;
            }).sort((a, b) => a.id.localeCompare(b.id));
            if (opts.lock) state.lockLog.push(...rows.map(r => `booking:${r.id}`));
            return rows;
          }
          if (entity === BookingInvitation) {
            return [...state.invitations.values()]
              .filter(i => i.bookingId === opts.where.bookingId)
              .sort((a, b) => a.priorityOrder - b.priorityOrder);
          }
          return [];
        }),
        count: vi.fn(async (entity: unknown, opts: any) => {
          if (entity === ServiceOrder) {
            const ids: string[] = opts.where.bookingId?._value ?? [opts.where.bookingId];
            return state.orders.filter(o => ids.includes(o.bookingId)).length;
          }
          if (entity === BookingInvitation) {
            const ids: string[] = opts.where.bookingId?._value ?? [opts.where.bookingId];
            const statuses: string[] = opts.where.status?._value ?? [opts.where.status];
            return [...state.invitations.values()].filter(i => ids.includes(i.bookingId) && statuses.includes(i.status)).length;
          }
          return 0;
        }),
        create: vi.fn((_entity: unknown, attrs: Record<string, unknown>) => ({ ...attrs })),
        save: vi.fn(async (entity: unknown, value: any) => {
          if (entity === BookingInvitationGroup) {
            state.groups.set(value.id, { ...value });
            return value;
          }
          if (entity === BookingInvitation) throw new Error('New invitations must be insert-only');
          return value;
        }),
        insert: vi.fn(async (entity: unknown, value: BookingInvitation) => {
          if (entity === BookingInvitation) {
            if (state.invitations.has(value.id)) {
              const dup = new Error('duplicate key') as Error & { code: string };
              dup.code = '23505';
              throw dup;
            }
            state.invitations.set(value.id, { ...value });
            return value;
          }
          return value;
        }),
        update: vi.fn(async (entity: unknown, idOrWhere: any, patch: Record<string, unknown>) => {
          if (entity === Booking) {
            const ids: string[] = typeof idOrWhere === 'string' ? [idOrWhere] : (idOrWhere.id?._value ?? []);
            for (const id of ids) {
              const b = state.bookings.get(id);
              if (b) Object.assign(b, patch);
            }
          }
          if (entity === BookingInvitation) {
            const ids: string[] = typeof idOrWhere === 'string' ? [idOrWhere] : (idOrWhere.id?._value ?? []);
            for (const id of ids) {
              const inv = state.invitations.get(id);
              if (inv) Object.assign(inv, patch);
            }
          }
        }),
        createQueryBuilder: vi.fn(() => {
          let setPatch: Record<string, unknown> = {};
          let whereParams: Record<string, unknown> = {};
          const qb: any = {
            update: vi.fn(() => qb),
            set: vi.fn((p: Record<string, unknown>) => { setPatch = p; return qb; }),
            where: vi.fn((_sql: string, p: Record<string, unknown>) => { whereParams = p; return qb; }),
            execute: vi.fn(async () => {
              const statuses = (whereParams.statuses as InvitationStatus[]) ?? [];
              for (const inv of state.invitations.values()) {
                if (inv.bookingId === whereParams.bookingId && inv.manualAcceptOnly !== true && statuses.includes(inv.status)) {
                  Object.assign(inv, setPatch);
                }
              }
              return { affected: 1 };
            }),
          };
          return qb;
        }),
      };

      try {
        return await work(manager);
      } catch (err) {
        state.bookings = snapBookings;
        state.groups = snapGroups;
        state.invitations = snapInvitations;
        state.audits = snapAudits;
        throw err;
      } finally {
        release();
      }
    }),
  };

  const configService = {
    getInt: vi.fn(async (key: string, fallback: number) => {
      if (key === 'matching.invitation_ttl_minutes') return state.ttlMinutes;
      if (key === 'auth.require_phone_verified') return state.requirePhoneVerified;
      return fallback;
    }),
  };
  const auditLogService = {
    logWithManagerStrict: vi.fn(async (_m: unknown, entry: any) => {
      if (state.failAudit) throw new Error('audit_logs write failure');
      state.audits.push({ ...entry, createdAt: new Date() });
    }),
  };
  const messagingService = { ensureConversation: vi.fn(async () => ({ id: 'conv-1' })) };
  const notificationsService = { createNotification: vi.fn(async () => undefined) };

  const service = new ServiceManagerMatchingService(
    dataSource as never,
    { getCandidatesWithDiagnostics: vi.fn() } as never,
    configService as never,
    auditLogService as never,
    messagingService as never,
    notificationsService as never,
  );

  return { state, service, dataSource, auditLogService, messagingService, notificationsService };
}

describe('R4.42 CreateProactiveInvitationDto strict validation', () => {
  const pipe = new ValidationPipe({
    whitelist: true,
    transform: true,
    forbidNonWhitelisted: true,
    transformOptions: { enableImplicitConversion: false },
  });

  it('trims reason and accepts valid UUIDs + 5..500 trimmed reason', async () => {
    const out = await pipe.transform(
      { technicianId: TECH_ID, requestId: REQ_ID_1, reason: '   Khách cần thợ gấp sáng nay   ' },
      { type: 'body', metatype: CreateProactiveInvitationDto },
    );
    expect(out).toEqual({ technicianId: TECH_ID, requestId: REQ_ID_1, reason: 'Khách cần thợ gấp sáng nay' });
  });

  it.each([
    { label: 'short trimmed reason', payload: { technicianId: TECH_ID, requestId: REQ_ID_1, reason: '   abcd   ' } },
    { label: 'too long reason', payload: { technicianId: TECH_ID, requestId: REQ_ID_1, reason: 'x'.repeat(501) } },
    { label: 'invalid technicianId', payload: { technicianId: 'not-a-uuid', requestId: REQ_ID_1, reason: 'Valid reason' } },
    { label: 'invalid requestId', payload: { technicianId: TECH_ID, requestId: 'bad', reason: 'Valid reason' } },
    { label: 'extra client role/bypass field', payload: { technicianId: TECH_ID, requestId: REQ_ID_1, reason: 'Valid reason', role: 'admin', bypass: true } },
  ])('rejects $label with 400 Bad Request', async ({ payload }) => {
    await expect(
      pipe.transform(payload, { type: 'body', metatype: CreateProactiveInvitationDto }),
    ).rejects.toMatchObject({ status: 400 });
  });
});

describe('R4.42 GET /units/:unitId dispatchCapability, source markers, and durable exhaustionEvidence', () => {
  function baseRow(overrides: Record<string, unknown> = {}) {
    return {
      unit_id: BOOKING_ID,
      unit_type: 'booking',
      lead_id: BOOKING_ID,
      customer_id: CUST_ID,
      customer_name: 'Nguyễn An',
      customer_phone: '0901234567',
      booking_status: 'submitted',
      effective_status: 'submitted',
      booking_mode: 'scheduled',
      slot: 'morning',
      preferred_start_at: new Date(Date.now() + 30 * 60_000),
      preferred_end_at: new Date(Date.now() + 180 * 60_000),
      created_at: new Date('2026-12-14T00:00:00Z'),
      device_count: 1,
      service_names: ['Điều hòa'],
      province_name: 'Hà Nội',
      district_name: 'Ba Đình',
      overdue: false,
      invite_count: 0,
      declined_count: 0,
      expired_count: 0,
      cancelled_count: 0,
      pending_count: 0,
      standby_count: 0,
      accepted_count: 0,
      has_expired_pending: false,
      has_live_staff_invite: false,
      current_priority: null,
      current_expires: null,
      latest_group_exhausted_at: null,
      latest_invite_group_id: null,
      latest_group_invite_count: 0,
      latest_group_terminal_customer_count: 0,
      order_id: null,
      order_code: null,
      order_status: null,
      has_group_order: false,
      has_group_status_inconsistency: false,
      has_group_window_invalid: false,
      customer_status: AccountStatus.ACTIVE,
      customer_is_active: true,
      customer_suspended_until: null,
      customer_phone_verified: true,
      customer_other_pending_visits: 0,
      ...overrides,
    };
  }

  function makeDetailService(actor: Record<string, unknown>, row: Record<string, unknown>, invitations: Record<string, unknown>[] = [], groupWindowRows: Array<Record<string, unknown>> = []) {
    const responses: unknown[][] = [[actor], [row], [], invitations, [], [], [actor]];
    // Only a visit_group detail issues the extra canonical window query.
    if (row.unit_type === 'visit_group') responses.splice(6, 0, groupWindowRows);
    const dataSource = { query: vi.fn(async () => responses.shift() ?? []) };
    return new ServiceManagerMatchingService(
      dataSource as never,
      { getCandidatesWithDiagnostics: vi.fn() } as never,
      { getInt: vi.fn(async (_k: string, d: number) => d) } as never,
    );
  }

  function groupWindowRows(
    start: Date | null,
    end: Date | null,
    mode: string | null,
    slot: string | null,
    member: Record<string, unknown> = {},
  ) {
    const base = {
      groupStart: start,
      groupEnd: end,
      groupMode: mode,
      groupSlot: slot,
      memberStart: start,
      memberEnd: end,
      memberMode: mode,
      memberSlot: slot,
    };
    return [0, 1].map(() => ({ ...base, ...member }));
  }

  const windowStart = new Date(Date.now() + 30 * 60_000);
  const windowEnd = new Date(Date.now() + 180 * 60_000);
  const memberRows = (member: Record<string, unknown> = {}) =>
    groupWindowRows(windowStart, windowEnd, 'scheduled', null, member);

  function visitGroupRow(start: Date, end: Date, overrides: Record<string, unknown> = {}) {
    return baseRow({
      unit_id: VISIT_GROUP_ID,
      unit_type: 'visit_group',
      lead_id: BOOKING_ID,
      preferred_start_at: start,
      preferred_end_at: end,
      booking_mode: 'scheduled',
      slot: null,
      device_count: 2,
      service_names: ['Điều hòa', 'Tủ lạnh'],
      has_group_window_invalid: false,
      ...overrides,
    });
  }

  const fullSm = { role: Role.SERVICE_MANAGER, isActive: true, status: 'active', permissions: ['booking:read_all', 'assignment:override', 'order:read_related', 'support:read_all'], permissionOverrides: null };
  const readOnlySm = { ...fullSm, permissions: ['booking:read_all', 'order:read_related', 'support:read_all'] };

  it('returns allowed:true with manualAcceptOnly/source on invitations and never leaks internal reason', async () => {
    const svc = makeDetailService(fullSm, baseRow({ booking_status: 'matching', pending_count: 1 }), [
      { id: REQ_ID_1, groupId: OLD_GROUP_ID, priorityOrder: 1, status: 'declined', invitedAt: new Date(), respondedAt: new Date(), expiresAt: new Date(), manualAcceptOnly: false, technicianId: TECH_ID, fullName: 'Thợ A' },
      { id: REQ_ID_2, groupId: OLD_GROUP_ID, priorityOrder: 2, status: 'pending', invitedAt: new Date(), respondedAt: null, expiresAt: new Date(Date.now() + 600_000), manualAcceptOnly: true, technicianId: TECH_2_ID, fullName: 'Thợ B' },
    ]);
    const detail = await svc.detail(SM_ID, BOOKING_ID);
    expect(detail.dispatchCapability).toEqual({ allowed: true, reasonCode: null });
    expect(detail.invitations[0]).toMatchObject({ manualAcceptOnly: false, source: 'customer_auto' });
    expect(detail.invitations[1]).toMatchObject({ manualAcceptOnly: true, source: 'staff_manual' });
    expect(detail.invitations[1]).not.toHaveProperty('reason');
  });

  it('allows a visit group whose members all carry the exact NULL-slot canonical window', async () => {
    const svc = makeDetailService(fullSm, visitGroupRow(windowStart, windowEnd), [], memberRows());
    const detail = await svc.detail(SM_ID, VISIT_GROUP_ID);
    expect(detail.dispatchCapability).toEqual({ allowed: true, reasonCode: null });
  });

  it.each([
    ['start', { memberStart: new Date(windowStart.getTime() + 60_000) }],
    ['end', { memberEnd: new Date(windowEnd.getTime() + 60_000) }],
    ['mode', { memberMode: 'urgent' }],
    ['slot', { memberSlot: 'morning' }],
  ])('flags has_group_window_invalid when a member %s differs from the locked group', async (_label, member) => {
    const svc = makeDetailService(fullSm, visitGroupRow(windowStart, windowEnd), [], memberRows(member));
    const detail = await svc.detail(SM_ID, VISIT_GROUP_ID);
    expect(detail.dispatchCapability).toEqual({ allowed: false, reasonCode: 'WINDOW_EXPIRED' });
  });

  it('flags has_group_window_invalid when the visit_groups row itself has a NULL or expired window', async () => {
    const nullSvc = makeDetailService(fullSm, visitGroupRow(windowStart, windowEnd), [], memberRows({ groupStart: null, memberStart: null }));
    expect((await nullSvc.detail(SM_ID, VISIT_GROUP_ID)).dispatchCapability)
      .toEqual({ allowed: false, reasonCode: 'WINDOW_EXPIRED' });
    const expiredStart = new Date(Date.now() - 120_000);
    const expiredEnd = new Date(Date.now() - 60_000);
    const expiredSvc = makeDetailService(fullSm, visitGroupRow(windowStart, windowEnd), [], groupWindowRows(expiredStart, expiredEnd, 'scheduled', null));
    expect((await expiredSvc.detail(SM_ID, VISIT_GROUP_ID)).dispatchCapability)
      .toEqual({ allowed: false, reasonCode: 'WINDOW_EXPIRED' });
  });

  it('returns INSUFFICIENT_PERMISSION on 200 GET when actor has booking:read_all but lacks assignment:override', async () => {
    const svc = makeDetailService(readOnlySm, baseRow());
    const detail = await svc.detail(SM_ID, BOOKING_ID);
    expect(detail.dispatchCapability).toEqual({ allowed: false, reasonCode: 'INSUFFICIENT_PERMISSION' });
  });

  it('requires durable latest-group exhaustedAt on CLOSED units and treats legacy CLOSED without exhaustedAt as UNVERIFIED_CLOSED_EXHAUSTION', async () => {
    // Legacy CLOSED without exhaustedAt (even if legacy notice existed):
    const legacySvc = makeDetailService(fullSm, baseRow({
      booking_status: 'closed',
      invite_count: 2,
      declined_count: 2,
      latest_group_exhausted_at: null,
      latest_invite_group_id: OLD_GROUP_ID,
      latest_group_invite_count: 2,
      latest_group_terminal_customer_count: 2,
    }));
    const legacyDetail = await legacySvc.detail(SM_ID, BOOKING_ID);
    expect(legacyDetail.exhaustionEvidence).toMatchObject({ isVerifiedExhausted: false, reasonCode: 'UNKNOWN_CLOSED' });
    expect(legacyDetail.dispatchCapability).toEqual({ allowed: false, reasonCode: 'UNVERIFIED_CLOSED_EXHAUSTION' });

    // Verified CLOSED with durable latest-group exhaustedAt + valid window:
    const verifiedSvc = makeDetailService(fullSm, baseRow({
      booking_status: 'closed',
      invite_count: 2,
      declined_count: 1,
      expired_count: 1,
      latest_group_exhausted_at: new Date(),
      latest_invite_group_id: OLD_GROUP_ID,
      latest_group_invite_count: 2,
      latest_group_terminal_customer_count: 2,
    }));
    const verifiedDetail = await verifiedSvc.detail(SM_ID, BOOKING_ID);
    expect(verifiedDetail.exhaustionEvidence).toMatchObject({ isVerifiedExhausted: true, reasonCode: 'EXHAUSTED_SHORTLIST' });
    expect(verifiedDetail.dispatchCapability).toEqual({ allowed: true, reasonCode: null });
  });

  it.each([
    ['EXISTING_SERVICE_ORDER', { order_id: 'so-1' }],
    ['ACTIVE_STAFF_INVITATION', { booking_status: 'matching', has_live_staff_invite: true }],
    ['INVALID_BOOKING_STATUS', { booking_status: 'cancelled' }],
    ['WINDOW_EXPIRED', { overdue: true, preferred_end_at: new Date(Date.now() - 60_000) }],
    ['CUSTOMER_INELIGIBLE', { customer_suspended_until: new Date(Date.now() + 3600_000) }],
    ['CUSTOMER_INELIGIBLE', { booking_status: 'closed', latest_group_exhausted_at: new Date(), latest_invite_group_id: OLD_GROUP_ID, latest_group_invite_count: 1, latest_group_terminal_customer_count: 1, customer_other_pending_visits: 2 }],
  ] as const)('reports truthful dispatchCapability reasonCode %s', async (expectedCode, rowOverrides) => {
    const svc = makeDetailService(fullSm, baseRow(rowOverrides));
    const detail = await svc.detail(SM_ID, BOOKING_ID);
    expect(detail.dispatchCapability).toEqual({ allowed: false, reasonCode: expectedCode });
  });
});

describe('R4.42 POST /units/:unitId/invitations transactional proactive dispatch', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(technicianEligibility).mockResolvedValue({ eligible: true });
  });

  it('dispatches on SUBMITTED solo booking, opens chat, writes strict audit, sends generic post-commit notice without leaking reason', async () => {
    const h = createHarness();
    const res = await h.service.createProactiveInvitation(SM_ID, BOOKING_ID, {
      technicianId: TECH_ID,
      reason: '  Khách hàng yêu cầu hỗ trợ gấp  ',
      requestId: REQ_ID_1,
    });

    expect(res).toMatchObject({
      invitationId: REQ_ID_1,
      unitId: BOOKING_ID,
      status: InvitationStatus.PENDING,
      technicianId: TECH_ID,
    });
    expect(Object.keys(res).sort()).toEqual(['expiresAt', 'groupId', 'invitationId', 'status', 'technicianId', 'unitId']);
    expect(h.state.bookings.get(BOOKING_ID)?.status).toBe(BookingStatus.MATCHING);
    const savedInvite = h.state.invitations.get(REQ_ID_1);
    expect(savedInvite).toMatchObject({ id: REQ_ID_1, manualAcceptOnly: true, status: InvitationStatus.PENDING, priorityOrder: 1 });
    expect(h.state.groups.get(res.groupId)?.exhaustedAt).toBeNull();
    expect(h.messagingService.ensureConversation).toHaveBeenCalledTimes(1);
    expect(h.auditLogService.logWithManagerStrict).toHaveBeenCalledTimes(1);
    expect(h.state.audits[0]).toMatchObject({
      actorUserId: SM_ID,
      action: SM_PROACTIVE_INVITATION_ACTION,
      resourceId: REQ_ID_1,
      after: expect.objectContaining({ reason: 'Khách hàng yêu cầu hỗ trợ gấp', source: 'staff_manual', unitId: BOOKING_ID }),
    });
    expect(h.notificationsService.createNotification).toHaveBeenCalledTimes(1);
    const noticePayload = JSON.stringify(h.notificationsService.createNotification.mock.calls[0]);
    expect(noticePayload).not.toContain('Khách hàng yêu cầu hỗ trợ gấp');
    // Verify lock order: customer before booking.
    // V3 C02: the technician's User row is locked last, after the booking (Booking → User).
    expect(h.state.lockLog).toEqual([`customer:${CUST_ID}`, `booking:${BOOKING_ID}`, `user:${TECH_ID}`]);
  });

  it('takes over MATCHING booking: cancels ONLY competing customer PENDING/STANDBY, preserves terminal DECLINED/EXPIRED history, monotonic priorityOrder', async () => {
    const h = createHarness();
    h.state.bookings.get(BOOKING_ID)!.status = BookingStatus.MATCHING;
    h.state.invitations.set('inv-declined', { id: 'inv-declined', bookingId: BOOKING_ID, technicianId: 'tech-old', priorityOrder: 1, status: InvitationStatus.DECLINED, manualAcceptOnly: false } as BookingInvitation);
    h.state.invitations.set('inv-pending', { id: 'inv-pending', bookingId: BOOKING_ID, technicianId: 'tech-cust-1', priorityOrder: 2, status: InvitationStatus.PENDING, manualAcceptOnly: false, expiresAt: new Date(Date.now() + 600_000) } as BookingInvitation);
    h.state.invitations.set('inv-standby', { id: 'inv-standby', bookingId: BOOKING_ID, technicianId: 'tech-cust-2', priorityOrder: 3, status: InvitationStatus.STANDBY, manualAcceptOnly: false } as BookingInvitation);
    // Customer already has 2 other pending visits? No, active MATCHING is not double-counted against quota!
    h.state.customerOtherPendingVisits = 2;

    const res = await h.service.createProactiveInvitation(SM_ID, BOOKING_ID, {
      technicianId: TECH_ID,
      reason: 'Điều phối thợ phù hợp hơn',
      requestId: REQ_ID_1,
    });

    expect(res.status).toBe(InvitationStatus.PENDING);
    expect(h.state.invitations.get('inv-declined')?.status).toBe(InvitationStatus.DECLINED);
    expect(h.state.invitations.get('inv-pending')?.status).toBe(InvitationStatus.CANCELLED);
    expect(h.state.invitations.get('inv-standby')?.status).toBe(InvitationStatus.CANCELLED);
    expect(h.state.invitations.get(REQ_ID_1)?.priorityOrder).toBe(4);
  });

  it('reopens verified CLOSED booking with durable latest-group exhaustedAt, and rejects legacy CLOSED (exhaustedAt=null) or quota-exceeded CLOSED with 409', async () => {
    const h = createHarness();
    h.state.bookings.get(BOOKING_ID)!.status = BookingStatus.CLOSED;
    h.state.groups.set(OLD_GROUP_ID, { id: OLD_GROUP_ID, bookingId: BOOKING_ID, exhaustedAt: null } as BookingInvitationGroup);
    h.state.invitations.set('inv-old', { id: 'inv-old', groupId: OLD_GROUP_ID, bookingId: BOOKING_ID, technicianId: TECH_2_ID, priorityOrder: 1, status: InvitationStatus.DECLINED, manualAcceptOnly: false } as BookingInvitation);

    // Legacy CLOSED without exhaustedAt -> 409
    await expect(
      h.service.createProactiveInvitation(SM_ID, BOOKING_ID, { technicianId: TECH_ID, reason: 'Thử mở lại', requestId: REQ_ID_1 }),
    ).rejects.toMatchObject({ status: 409, response: { code: ErrorCodes.CONFLICT } });

    // Stamp durable exhaustedAt, but customer already has 2 active visits -> 409 quota exceeded
    h.state.groups.get(OLD_GROUP_ID)!.exhaustedAt = new Date();
    h.state.customerOtherPendingVisits = 2;
    await expect(
      h.service.createProactiveInvitation(SM_ID, BOOKING_ID, { technicianId: TECH_ID, reason: 'Thử mở lại', requestId: REQ_ID_1 }),
    ).rejects.toMatchObject({ status: 409, response: { code: ErrorCodes.PENDING_VISIT_LIMIT_REACHED } });

    // Within quota -> succeeds and creates fresh group with exhaustedAt: null
    h.state.customerOtherPendingVisits = 1;
    const res = await h.service.createProactiveInvitation(SM_ID, BOOKING_ID, { technicianId: TECH_ID, reason: 'Mở lại điều phối', requestId: REQ_ID_1 });
    expect(res.status).toBe(InvitationStatus.PENDING);
    expect(h.state.bookings.get(BOOKING_ID)?.status).toBe(BookingStatus.MATCHING);
    expect(h.state.groups.get(res.groupId)?.exhaustedAt).toBeNull();
  });

  it('enforces exact idempotent replay returning current actual status without duplicate writes/notices, and rejects mismatched requestId collisions with 409', async () => {
    const h = createHarness();
    const first = await h.service.createProactiveInvitation(SM_ID, BOOKING_ID, {
      technicianId: TECH_ID,
      reason: '  Lý do điều phối hợp lệ  ',
      requestId: REQ_ID_1,
    });

    // Simulate technician accepting the invitation afterward (booking is now MATCHED and has a ServiceOrder!):
    h.state.invitations.get(REQ_ID_1)!.status = InvitationStatus.ACCEPTED;
    h.state.bookings.get(BOOKING_ID)!.status = BookingStatus.MATCHED;
    h.state.orders.push({ id: 'so-1', bookingId: BOOKING_ID, status: 'accepted' });

    // Exact replay (even with surrounding whitespace in reason) returns actual current status 'accepted' without new writes/notices:
    const replay = await h.service.createProactiveInvitation(SM_ID, BOOKING_ID, {
      technicianId: TECH_ID,
      reason: 'Lý do điều phối hợp lệ',
      requestId: REQ_ID_1,
    });
    expect(replay).toEqual({ ...first, status: InvitationStatus.ACCEPTED });
    expect(h.auditLogService.logWithManagerStrict).toHaveBeenCalledTimes(1);
    expect(h.notificationsService.createNotification).toHaveBeenCalledTimes(1);

    // Collision with different technician, reason, or actor -> 409 Conflict!
    await expect(
      h.service.createProactiveInvitation(SM_ID, BOOKING_ID, { technicianId: TECH_2_ID, reason: 'Lý do điều phối hợp lệ', requestId: REQ_ID_1 }),
    ).rejects.toMatchObject({ status: 409, response: { code: ErrorCodes.CONFLICT } });
    await expect(
      h.service.createProactiveInvitation(SM_ID, BOOKING_ID, { technicianId: TECH_ID, reason: 'Lý do khác đi rồi', requestId: REQ_ID_1 }),
    ).rejects.toMatchObject({ status: 409, response: { code: ErrorCodes.CONFLICT } });
    await expect(
      h.service.createProactiveInvitation(SM_2_ID, BOOKING_ID, { technicianId: TECH_ID, reason: 'Lý do điều phối hợp lệ', requestId: REQ_ID_1 }),
    ).rejects.toMatchObject({ status: 409, response: { code: ErrorCodes.CONFLICT } });
  });

  it('rejects 403 when missing assignment:override or revoked booking:read_all via permission_overrides (including revocation under lock)', async () => {
    const h = createHarness();
    h.state.actors.set(SM_ID, { role: Role.SERVICE_MANAGER, isActive: true, status: AccountStatus.ACTIVE, permissions: ['booking:read_all'], permissionOverrides: null });
    await expect(
      h.service.createProactiveInvitation(SM_ID, BOOKING_ID, { technicianId: TECH_ID, reason: 'Thiếu quyền override', requestId: REQ_ID_1 }),
    ).rejects.toMatchObject({ status: 403, response: { code: ErrorCodes.RBAC_FORBIDDEN } });

    // Revoked booking:read_all in permission_overrides -> 403
    h.state.actors.set(SM_ID, { role: Role.SERVICE_MANAGER, isActive: true, status: AccountStatus.ACTIVE, permissions: ['booking:read_all', 'assignment:override'], permissionOverrides: { 'booking:read_all': false } });
    await expect(
      h.service.createProactiveInvitation(SM_ID, BOOKING_ID, { technicianId: TECH_ID, reason: 'Bị thu hồi quyền đọc', requestId: REQ_ID_1 }),
    ).rejects.toMatchObject({ status: 403, response: { code: ErrorCodes.RBAC_FORBIDDEN } });

    // Revoked BETWEEN pre-lock check and under-lock recheck -> 403 and zero writes!
    h.state.actors.set(SM_ID, { role: Role.SERVICE_MANAGER, isActive: true, status: AccountStatus.ACTIVE, permissions: ['booking:read_all', 'assignment:override'], permissionOverrides: null });
    let actorReads = 0;
    const origQuery = h.dataSource.query.getMockImplementation()!;
    h.dataSource.query.mockImplementation(async (sql: string, params?: unknown[]) => {
      const res = await origQuery(sql, params);
      if (sql.includes('FROM users u LEFT JOIN roles r')) {
        actorReads++;
        if (actorReads === 1) {
          // Revoke immediately after pre-lock read so in-transaction recheck fails!
          h.state.actors.get(SM_ID)!.permissionOverrides = { 'booking:read_all': false };
        }
      }
      return res;
    });
    await expect(
      h.service.createProactiveInvitation(SM_ID, BOOKING_ID, { technicianId: TECH_ID, reason: 'Thu hồi giữa giao dịch', requestId: REQ_ID_1 }),
    ).rejects.toMatchObject({ status: 403, response: { code: ErrorCodes.RBAC_FORBIDDEN } });
    expect(h.state.invitations.size).toBe(0);
    expect(h.notificationsService.createNotification).not.toHaveBeenCalled();
  });

  it('V3 C02: locks the technician (Booking then User) before eligibility and refuses one who stopped cooperating with 409', async () => {
    const h = createHarness();
    vi.mocked(technicianEligibility).mockResolvedValueOnce({ eligible: false, reason: 'Technician has stopped cooperating' });
    const err = await h.service
      .createProactiveInvitation(SM_ID, BOOKING_ID, { technicianId: TECH_ID, reason: 'Mời thợ đã dừng hợp tác', requestId: REQ_ID_1 })
      .catch(e => e);
    expect(err.getResponse()).toMatchObject({ code: ErrorCodes.TECHNICIAN_COOPERATION_EXITED });
    expect(err.getStatus()).toBe(409);
    const userLock = h.state.lockLog.indexOf(`user:${TECH_ID}`);
    expect(userLock).toBeGreaterThan(h.state.lockLog.indexOf(`booking:${BOOKING_ID}`));
    expect(h.state.invitations.size).toBe(0);
  });

  it('rejects existing service_orders (even cancelled), ineligible/suspended technician with 409 (never 403), and rolls back everything if strict audit fails', async () => {
    const h = createHarness();
    h.state.orders.push({ id: 'so-cancelled', bookingId: BOOKING_ID, status: 'cancelled' });
    await expect(
      h.service.createProactiveInvitation(SM_ID, BOOKING_ID, { technicianId: TECH_ID, reason: 'Đã có đơn hủy trước đó', requestId: REQ_ID_1 }),
    ).rejects.toMatchObject({ status: 409, response: { code: ErrorCodes.CONFLICT } });

    h.state.orders = [];
    vi.mocked(technicianEligibility).mockResolvedValueOnce({ eligible: false, reason: 'Technician is unavailable or suspended' });
    const err = await h.service
      .createProactiveInvitation(SM_ID, BOOKING_ID, { technicianId: TECH_ID, reason: 'Thợ đang bị đình chỉ', requestId: REQ_ID_1 })
      .catch(e => e);
    expect(err.getResponse()).toMatchObject({ code: ErrorCodes.TECHNICIAN_NOT_ELIGIBLE });
    expect(err.getStatus()).toBe(409);
    expect(ErrorCodeHttpStatus[ErrorCodes.TECHNICIAN_NOT_ELIGIBLE]).toBe(409);

    // Audit failure rolls back booking status, group, invitation, and suppresses post-commit notification!
    h.state.failAudit = true;
    await expect(
      h.service.createProactiveInvitation(SM_ID, BOOKING_ID, { technicianId: TECH_ID, reason: 'Lỗi ghi audit phải rollback', requestId: REQ_ID_1 }),
    ).rejects.toThrow(/audit_logs write failure/);
    expect(h.state.bookings.get(BOOKING_ID)?.status).toBe(BookingStatus.SUBMITTED);
    expect(h.state.groups.size).toBe(0);
    expect(h.state.invitations.size).toBe(0);
    expect(h.notificationsService.createNotification).not.toHaveBeenCalled();
  });

  function visitHarness() {
    const window = {
      preferredStartAt: new Date(Date.now() + 30 * 60_000),
      preferredEndAt: new Date(Date.now() + 180 * 60_000),
      bookingMode: 'scheduled' as const,
      slot: 'morning' as const,
    };
    const lead = { id: BOOKING_ID, customerId: CUST_ID, serviceId: 'svc-1', status: BookingStatus.SUBMITTED, visitGroupId: VISIT_GROUP_ID, ...window } as Booking;
    const sibling = { ...lead, id: SIBLING_ID, serviceId: 'svc-2' } as Booking;
    return createHarness({
      visitGroups: new Map([[VISIT_GROUP_ID, { id: VISIT_GROUP_ID, customerId: CUST_ID, status: 'submitted', ...window }]]),
      visitGroupItems: [
        { groupId: VISIT_GROUP_ID, sequence: 1, bookingId: BOOKING_ID },
        { groupId: VISIT_GROUP_ID, sequence: 2, bookingId: SIBLING_ID },
      ],
      bookings: new Map([[BOOKING_ID, lead], [SIBLING_ID, sibling]]),
    });
  }

  it.each(['start', 'end', 'mode', 'slot', 'group'])('rejects a mismatched VisitGroup %s before dispatch', async mismatch => {
    const h = visitHarness();
    const child = h.state.bookings.get(SIBLING_ID)!;
    const group = h.state.visitGroups.get(VISIT_GROUP_ID)!;
    if (mismatch === 'start') child.preferredStartAt = new Date(group.preferredStartAt.getTime() + 60_000);
    if (mismatch === 'end') child.preferredEndAt = new Date(group.preferredEndAt.getTime() - 60_000);
    if (mismatch === 'mode') child.bookingMode = 'urgent';
    if (mismatch === 'slot') child.slot = 'afternoon';
    if (mismatch === 'group') group.preferredStartAt = new Date(group.preferredStartAt.getTime() + 60_000);

    await expect(h.service.createProactiveInvitation(SM_ID, VISIT_GROUP_ID, {
      technicianId: TECH_ID, reason: 'Điều phối cả nhóm', requestId: REQ_ID_1,
    })).rejects.toMatchObject({ status: 409, response: { code: ErrorCodes.CONFLICT } });
    expect(h.state.invitations.size).toBe(0);
    expect(h.auditLogService.logWithManagerStrict).not.toHaveBeenCalled();
    expect(h.notificationsService.createNotification).not.toHaveBeenCalled();
  });

  it('supports whole VisitGroup atomically ("all or none") and refuses targeting a lone child booking ID', async () => {
    const h = visitHarness();
    // Targeting a lone child booking ID is ALWAYS refused with 409!
    await expect(
      h.service.createProactiveInvitation(SM_ID, SIBLING_ID, { technicianId: TECH_ID, reason: 'Cố mời riêng máy phụ', requestId: REQ_ID_1 }),
    ).rejects.toMatchObject({ status: 409, response: { code: ErrorCodes.CONFLICT } });

    // If ANY member of the group has a service order, the whole VisitGroup is refused with 409!
    h.state.orders.push({ id: 'so-child', bookingId: SIBLING_ID, status: 'cancelled' });
    await expect(
      h.service.createProactiveInvitation(SM_ID, VISIT_GROUP_ID, { technicianId: TECH_ID, reason: 'Máy phụ đã có đơn', requestId: REQ_ID_1 }),
    ).rejects.toMatchObject({ status: 409, response: { code: ErrorCodes.CONFLICT } });
    h.state.orders = [];
    h.state.lockLog.length = 0;

    // Valid whole VisitGroup dispatch updates lead + sibling to MATCHING atomically in deterministic lock order!
    const res = await h.service.createProactiveInvitation(SM_ID, VISIT_GROUP_ID, {
      technicianId: TECH_ID,
      reason: 'Điều phối thợ đủ kỹ năng cho cả nhóm',
      requestId: REQ_ID_1,
    });
    expect(res).toMatchObject({ invitationId: REQ_ID_1, unitId: VISIT_GROUP_ID, status: InvitationStatus.PENDING });
    expect(h.state.bookings.get(BOOKING_ID)?.status).toBe(BookingStatus.MATCHING);
    expect(h.state.bookings.get(SIBLING_ID)?.status).toBe(BookingStatus.MATCHING);
    expect(h.state.invitations.get(REQ_ID_1)?.bookingId).toBe(BOOKING_ID);
    expect(h.state.lockLog).toEqual([
      `customer:${CUST_ID}`,
      `booking:${BOOKING_ID}`,
      `visit_group:${VISIT_GROUP_ID}`,
      `booking:${BOOKING_ID}`,
      `booking:${SIBLING_ID}`,
      `user:${TECH_ID}`,
    ]);
  });

  it('serializes concurrent two-SM sends (same requestId replays cleanly; different requestId returns 409 conflict)', async () => {
    const hSame = createHarness();
    const [a, b] = await Promise.all([
      hSame.service.createProactiveInvitation(SM_ID, BOOKING_ID, { technicianId: TECH_ID, reason: 'Gửi song song cùng mã', requestId: REQ_ID_1 }),
      hSame.service.createProactiveInvitation(SM_ID, BOOKING_ID, { technicianId: TECH_ID, reason: 'Gửi song song cùng mã', requestId: REQ_ID_1 }),
    ]);
    expect(a).toEqual(b);
    expect(hSame.state.invitations.size).toBe(1);
    expect(hSame.auditLogService.logWithManagerStrict).toHaveBeenCalledTimes(1);
    expect(hSame.notificationsService.createNotification).toHaveBeenCalledTimes(1);

    const hDiff = createHarness();
    const outcomes = await Promise.allSettled([
      hDiff.service.createProactiveInvitation(SM_ID, BOOKING_ID, { technicianId: TECH_ID, reason: 'SM một gửi trước', requestId: REQ_ID_1 }),
      hDiff.service.createProactiveInvitation(SM_2_ID, BOOKING_ID, { technicianId: TECH_2_ID, reason: 'SM hai gửi cùng lúc', requestId: REQ_ID_2 }),
    ]);
    expect(outcomes.filter(o => o.status === 'fulfilled')).toHaveLength(1);
    expect(outcomes.find(o => o.status === 'rejected')).toMatchObject({
      status: 'rejected', reason: { status: 409, response: { code: ErrorCodes.CONFLICT } },
    });
    expect(hDiff.state.invitations.size).toBe(1);
    expect(hDiff.notificationsService.createNotification).toHaveBeenCalledTimes(1);
  });

  it('handles customer cancel/reschedule race and tech ACCEPT race safely under serialized transaction locks', async () => {
    // 1. Customer cancels booking while SM tries to dispatch -> SM sees CANCELLED under lock and throws 409 without creating an invitation.
    const hCancel = createHarness();
    const cancelRace = hCancel.dataSource.transaction(async () => {
      hCancel.state.bookings.get(BOOKING_ID)!.status = BookingStatus.CANCELLED;
    });
    const smDispatchAfterCancel = hCancel.service.createProactiveInvitation(SM_ID, BOOKING_ID, {
      technicianId: TECH_ID,
      reason: 'Khách vừa hủy trước khi điều phối',
      requestId: REQ_ID_1,
    });
    await cancelRace;
    await expect(smDispatchAfterCancel).rejects.toMatchObject({ status: 409, response: { code: ErrorCodes.CONFLICT } });
    expect(hCancel.state.invitations.size).toBe(0);
    expect(hCancel.notificationsService.createNotification).not.toHaveBeenCalled();

    // 2. Technician ACCEPT commits on customer invite right before SM takeover -> SM sees MATCHED/order under lock and throws 409.
    const hAccept = createHarness();
    hAccept.state.bookings.get(BOOKING_ID)!.status = BookingStatus.MATCHING;
    const acceptRace = hAccept.dataSource.transaction(async () => {
      hAccept.state.bookings.get(BOOKING_ID)!.status = BookingStatus.MATCHED;
      hAccept.state.orders.push({ id: 'so-won', bookingId: BOOKING_ID, status: 'accepted' });
    });
    const smDispatchAfterAccept = hAccept.service.createProactiveInvitation(SM_ID, BOOKING_ID, {
      technicianId: TECH_2_ID,
      reason: 'Thợ khác vừa nhận đơn',
      requestId: REQ_ID_2,
    });
    await acceptRace;
    await expect(smDispatchAfterAccept).rejects.toMatchObject({ status: 409, response: { code: ErrorCodes.CONFLICT } });
    expect(hAccept.state.invitations.size).toBe(0);
  });
});
