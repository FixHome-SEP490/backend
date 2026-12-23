import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CHAT_EVENTS } from './messaging.gateway';
import {
  groupChanges,
  parseNotice,
  REALTIME_CHANNEL,
  REALTIME_FLUSH_MS,
  REALTIME_HEARTBEAT_MS,
  REALTIME_RESYNC_GAP_MS,
  RealtimeChangeListener,
} from './realtime-change.listener';

const ORDER = '11111111-1111-4111-8111-111111111111';
const BOOKING = '22222222-2222-4222-8222-222222222222';
const CUSTOMER = 'c0000000-0000-4000-8000-000000000001';
const TECH = 't0000000-0000-4000-8000-000000000001';
const OLD_TECH = 't0000000-0000-4000-8000-000000000002';

class FakeClient {
  handlers: Record<string, (...args: any[]) => void> = {};
  connect = vi.fn(async () => undefined);
  query = vi.fn(async (_sql: string) => undefined);
  end = vi.fn(async () => undefined);
  on(event: string, handler: (...args: any[]) => void) {
    this.handlers[event] = handler;
  }
  removeAllListeners() {
    this.handlers = {};
  }
  notify(payload: object | string) {
    this.handlers.notification?.({ channel: REALTIME_CHANNEL, payload: typeof payload === 'string' ? payload : JSON.stringify(payload) });
  }
}

function setup(rows: Record<string, unknown[]> = {}) {
  const emitToUsers = vi.fn();
  const emitToEveryone = vi.fn();
  const emitConversationTouched = vi.fn();
  const emitToStaff = vi.fn();
  const gateway = { server: {}, emitToUsers, emitToEveryone, emitConversationTouched, emitToStaff } as any;
  const query = vi.fn(async (sql: string, _params?: unknown[]) => {
    const key = Object.keys(rows).find((fragment) => sql.includes(fragment));
    return key ? rows[key] : [];
  });
  const dataSource = { options: { type: 'postgres', host: 'db', port: 5432, username: 'u', password: 'p', database: 'd', ssl: false }, query } as any;
  const listener = new RealtimeChangeListener(dataSource, gateway);
  const clients: FakeClient[] = [];
  const configs: Record<string, unknown>[] = [];
  listener.useClientFactory((config) => {
    configs.push(config);
    const client = new FakeClient();
    clients.push(client);
    return client;
  });
  return { listener, gateway, query, clients, configs, emitToUsers, emitToEveryone, emitConversationTouched, emitToStaff };
}

const ORDER_ROW = { id: ORDER, status: 'en_route', booking_id: BOOKING, customer_id: CUSTOMER, technician_ids: [TECH] };

describe('groupChanges', () => {
  it('coalesces case-only changes separately from orders and notifications', () => {
    const batch = groupChanges([{ t: 'support_cases', id: 'case-1' }, { t: 'support_cases', id: 'case-1' }]);
    expect([...batch.supportCases]).toEqual(['case-1']);
    expect(batch.orders.size).toBe(0);
    expect(batch.notifications.size).toBe(0);
  });

  it('sends only a case identifier/version to permitted readers, excluding parties on internal delay cases', async () => {
    const gateway = { server: {}, emitToUsers: vi.fn() };
    const dataSource = { query: vi.fn(async (sql: string) => sql.includes('FROM support_cases')
      ? [
        { id: 'public-case', customer_id: 'customer', technician_id: 'old-technician', case_type: 'other', workflow_version: 2 },
        { id: 'internal-case', customer_id: 'customer', technician_id: 'old-technician', case_type: 'technician_delay', workflow_version: 3 },
      ] : [{ id: 'allowed', role: 'service_manager' }, { id: 'denied', role: 'service_manager' }]) };
    const rbac = { hasPermission: vi.fn(async (_role: string, _permission: string, id: string) => id === 'allowed') };
    const listener = new RealtimeChangeListener(dataSource as never, gateway as never, undefined, rbac as never);
    await listener.publish(groupChanges([{ t: 'support_cases', id: 'public-case' }, { t: 'support_cases', id: 'internal-case' }]));
    expect(gateway.emitToUsers).toHaveBeenCalledTimes(2);
    const [publicCall, internalCall] = gateway.emitToUsers.mock.calls;
    expect([...publicCall[0]]).toEqual(['allowed', 'customer', 'old-technician']);
    expect([...internalCall[0]]).toEqual(['allowed']);
    expect(publicCall[1]).toBe(CHAT_EVENTS.SUPPORT_CASE_UPDATED);
    expect(Object.keys(publicCall[2]).sort()).toEqual(['at', 'caseId', 'version']);
  });

  it('reaches every permitted staff reader on a case nobody has taken yet (first chat message before claim, V3 A03)', async () => {
    const gateway = { server: {}, emitToUsers: vi.fn() };
    const query = vi.fn(async (sql: string) => sql.includes('FROM support_cases')
      ? [{ id: 'unowned-case', customer_id: 'customer', technician_id: null, case_type: 'quality', workflow_version: 0, assigned_manager_id: null }]
      : [{ id: 'sm-a', role: 'service_manager' }, { id: 'sm-b', role: 'service_manager' }, { id: 'admin-1', role: 'admin' }]);
    const rbac = { hasPermission: vi.fn(async () => true) };
    const listener = new RealtimeChangeListener({ query } as never, gateway as never, undefined, rbac as never);
    // The message trigger sends the case id (NEW.case_id), the same notice as a change of the case row.
    await listener.publish(groupChanges([{ t: 'support_cases', id: 'unowned-case' }]));
    expect(gateway.emitToUsers).toHaveBeenCalledTimes(1);
    const [recipients, event, payload] = gateway.emitToUsers.mock.calls[0];
    expect([...recipients]).toEqual(['sm-a', 'sm-b', 'admin-1', 'customer']);
    expect(event).toBe(CHAT_EVENTS.SUPPORT_CASE_UPDATED);
    expect(payload).toMatchObject({ caseId: 'unowned-case', version: 0 });
    // Recipients never depend on the case owner: the case query does not read the assigned manager at all.
    const caseSql = query.mock.calls.map(([sql]) => sql).find((sql) => sql.includes('FROM support_cases'))!;
    expect(caseSql).not.toContain('assigned_manager');
  });

  it('turns rows into one entry per order with the kinds of change, and keeps a position move apart', () => {
    const batch = groupChanges([
      { t: 'order_status_history', op: 'insert', id: 'h1', so: ORDER },
      { t: 'quotations', op: 'update', id: 'q1', so: ORDER },
      { t: 'quotations', op: 'update', id: 'q1', so: ORDER },
      { t: 'service_orders', op: 'update', id: ORDER, b: BOOKING, loc: true },
      { t: 'technician_assignments', op: 'update', id: 'a1', so: ORDER, tech: OLD_TECH },
    ]);
    expect([...batch.orders.keys()]).toEqual([ORDER]);
    expect([...batch.orders.get(ORDER)!].sort()).toEqual(['assignment', 'quotation', 'status']);
    expect([...batch.locations]).toEqual([ORDER]);
    expect([...batch.orderTechnicians.get(ORDER)!]).toEqual([OLD_TECH]);
  });

  it('follows a warranty visit like an order: its changes refresh the claim page, its position move only the map', () => {
    const batch = groupChanges([
      { t: 'warranty_visits', op: 'update', id: 'visit', so: ORDER, wc: 'claim', tech: TECH },
      { t: 'warranty_visit_evidences', op: 'insert', id: 'photo', so: ORDER, wc: 'claim' },
      { t: 'warranty_visits', op: 'update', id: 'visit2', so: ORDER, wc: 'claim', loc: true },
    ]);
    expect([...batch.orders.get(ORDER)!]).toEqual(['warranty']);
    expect([...batch.orderWarrantyClaims.get(ORDER)!]).toEqual(['claim']);
    expect([...batch.orderTechnicians.get(ORDER)!]).toEqual([TECH]);
    expect([...batch.warrantyLocations]).toEqual(['visit2']);
  });

  it('routes bookings, invitations, notifications and both kinds of wallet', () => {
    const batch = groupChanges([
      { t: 'service_orders', op: 'insert', id: ORDER, b: BOOKING },
      { t: 'booking_invitations', op: 'update', id: 'i1', b: BOOKING, tech: TECH },
      { t: 'notifications', op: 'insert', id: 'n1', u: CUSTOMER },
      { t: 'notifications', op: 'update', id: 'n2', u: CUSTOMER },
      { t: 'wallet_transactions', op: 'insert', id: 'wt1', w: 'w1' },
      { t: 'wallets', op: 'update', id: 'w2', tech: TECH },
      { t: 'customer_wallet_transactions', op: 'insert', id: 'ct1', w: 'cw1' },
      { t: 'unknown_table', op: 'insert', id: 'x', so: ORDER },
      { t: 'invoices', op: 'update', id: 'inv' },
    ]);
    expect([...batch.orders.get(ORDER)!]).toEqual(['status']);
    expect([...batch.bookings]).toEqual([BOOKING]);
    expect([...batch.invitations]).toEqual(['i1']);
    // Only a new notification is announced; marking one read is not news.
    expect([...batch.notifications]).toEqual(['n1']);
    expect([...batch.technicianWallets].sort()).toEqual(['w1', 'w2']);
    expect([...batch.customerWallets]).toEqual(['cw1']);
  });
});

describe('parseNotice', () => {
  it('accepts the trigger payload and ignores anything else', () => {
    expect(parseNotice('{"t":"bookings","op":"update","id":"b"}')).toEqual({ t: 'bookings', op: 'update', id: 'b' });
    for (const bad of [undefined, '', 'not json', '42', 'null', '{"op":"update"}']) expect(parseNotice(bad)).toBeNull();
  });
});

describe('RealtimeChangeListener', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('listens with the database settings, groups a burst and sends one event per order to the customer and technicians', async () => {
    const { listener, clients, configs, emitToUsers, emitConversationTouched } = setup({
      'FROM service_orders so': [ORDER_ROW],
      'FROM conversations': [{ id: 'conv', customer_id: CUSTOMER, technician_id: TECH }],
    });
    await listener.connect();
    expect(configs[0]).toMatchObject({ host: 'db', port: 5432, user: 'u', password: 'p', database: 'd', keepAlive: true });
    expect(clients[0].query).toHaveBeenCalledWith(`LISTEN ${REALTIME_CHANNEL}`);
    expect(listener.listening).toBe(true);

    clients[0].notify({ t: 'order_status_history', op: 'insert', id: 'h1', so: ORDER });
    clients[0].notify({ t: 'service_orders', op: 'update', id: ORDER, b: BOOKING });
    clients[0].notify('garbage');
    expect(emitToUsers).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(REALTIME_FLUSH_MS);

    expect(emitToUsers).toHaveBeenCalledTimes(1);
    const [recipients, event, payload] = emitToUsers.mock.calls[0];
    expect(recipients).toEqual([CUSTOMER, TECH]);
    expect(event).toBe(CHAT_EVENTS.ORDER_UPDATED);
    expect(payload).toMatchObject({ serviceOrderId: ORDER, bookingId: BOOKING, status: 'en_route', kinds: ['order', 'status'] });
    // The chat's open/closed state follows the order.
    expect(emitConversationTouched).toHaveBeenCalledWith([CUSTOMER, TECH], 'conv');
  });

  it('does not touch the chat for a change that cannot open or close it', async () => {
    const { listener, emitToUsers, emitConversationTouched, query } = setup({ 'FROM service_orders so': [ORDER_ROW] });
    await listener.publish(groupChanges([{ t: 'repair_evidences', op: 'insert', id: 'e1', so: ORDER }]));
    expect(emitToUsers.mock.calls[0][2]).toMatchObject({ kinds: ['evidence'] });
    expect(emitConversationTouched).not.toHaveBeenCalled();
    expect(query.mock.calls.some(([sql]) => String(sql).includes('FROM conversations'))).toBe(false);
  });

  it('also tells a technician taken off the order', async () => {
    const { listener, emitToUsers } = setup({ 'FROM service_orders so': [ORDER_ROW] });
    await listener.publish(groupChanges([{ t: 'technician_assignments', op: 'update', id: 'a1', so: ORDER, tech: OLD_TECH }]));
    expect(emitToUsers.mock.calls[0][0]).toEqual([CUSTOMER, TECH, OLD_TECH]);
  });

  it('sends only the position to the customer while the technician is on the way', async () => {
    const { listener, emitToUsers } = setup({
      'technician_last_lat AS lat': [
        { id: ORDER, customer_id: CUSTOMER, lat: '10.7712', lng: '106.7001', updated_at: new Date('2026-10-18T01:00:00Z') },
        { id: 'other', customer_id: CUSTOMER, lat: null, lng: null, updated_at: null },
      ],
    });
    await listener.publish(groupChanges([{ t: 'service_orders', op: 'update', id: ORDER, loc: true }]));
    expect(emitToUsers).toHaveBeenCalledTimes(1);
    expect(emitToUsers).toHaveBeenCalledWith([CUSTOMER], CHAT_EVENTS.ORDER_LOCATION, {
      serviceOrderId: ORDER, lat: 10.7712, lng: 106.7001, updatedAt: '2026-10-18T01:00:00.000Z',
    });
  });

  it('sends the warranty visit position only to the customer, on its own event', async () => {
    const { listener, emitToUsers } = setup({
      'FROM warranty_visits v': [
        { claim_id: 'claim', service_order_id: ORDER, customer_id: CUSTOMER, lat: '10.5', lng: '106.5', updated_at: new Date('2026-11-29T01:00:00Z') },
        { claim_id: 'other', service_order_id: ORDER, customer_id: CUSTOMER, lat: null, lng: null, updated_at: null },
      ],
    });
    await listener.publish(groupChanges([{ t: 'warranty_visits', op: 'update', id: 'visit', so: ORDER, wc: 'claim', loc: true }]));
    expect(emitToUsers).toHaveBeenCalledTimes(1);
    expect(emitToUsers).toHaveBeenCalledWith([CUSTOMER], CHAT_EVENTS.WARRANTY_LOCATION, {
      warrantyClaimId: 'claim', serviceOrderId: ORDER, lat: 10.5, lng: 106.5, updatedAt: '2026-11-29T01:00:00.000Z',
    });
  });

  it('sends booking, invitation, notification and wallet events to their owners, wallet moves also to staff', async () => {
    const { listener, emitToUsers, emitToStaff } = setup({
      'FROM bookings b': [{ id: BOOKING, status: 'matched', customer_id: CUSTOMER, service_order_id: ORDER }],
      'FROM booking_invitations': [{ id: 'i1', booking_id: BOOKING, status: 'accepted', technician_id: TECH }],
      'FROM notifications': [{ id: 'n1', user_id: TECH, title: 'T', message: 'M', type: 'INFO', reference_id: null, reference_type: null, is_read: false, created_at: new Date('2026-10-18T00:00:00Z') }],
      'FROM wallets': [{ technician_id: TECH }],
      'FROM customer_wallets': [{ user_id: CUSTOMER }],
    });
    await listener.publish(groupChanges([
      { t: 'bookings', op: 'update', id: BOOKING },
      { t: 'booking_invitations', op: 'update', id: 'i1', b: BOOKING },
      { t: 'notifications', op: 'insert', id: 'n1', u: TECH },
      { t: 'wallet_transactions', op: 'insert', id: 'wt', w: 'w1' },
      { t: 'customer_wallet_transactions', op: 'insert', id: 'ct', w: 'cw1' },
    ]));
    const sent = emitToUsers.mock.calls.map(([users, event, payload]) => ({ users, event, payload }));
    expect(sent).toContainEqual({ users: [CUSTOMER], event: CHAT_EVENTS.BOOKING_UPDATED, payload: expect.objectContaining({ bookingId: BOOKING, status: 'matched', serviceOrderId: ORDER }) });
    expect(sent).toContainEqual({ users: [TECH], event: CHAT_EVENTS.INVITATION_UPDATED, payload: expect.objectContaining({ invitationId: 'i1', bookingId: BOOKING, status: 'accepted' }) });
    expect(sent).toContainEqual({ users: [TECH], event: CHAT_EVENTS.NOTIFICATION_NEW, payload: { id: 'n1', title: 'T', message: 'M', type: 'INFO', referenceId: null, referenceType: null, isRead: false, createdAt: '2026-10-18T00:00:00.000Z' } });
    expect(sent).toContainEqual({ users: [TECH], event: CHAT_EVENTS.WALLET_UPDATED, payload: expect.objectContaining({ scope: 'technician' }) });
    expect(sent).toContainEqual({ users: [CUSTOMER], event: CHAT_EVENTS.WALLET_UPDATED, payload: expect.objectContaining({ scope: 'customer' }) });
    // Admin finance screens follow wallet moves too (PO 23/12/2026).
    expect(emitToStaff).toHaveBeenCalledWith(CHAT_EVENTS.WALLET_UPDATED, expect.objectContaining({ scope: 'technician' }));
    expect(emitToStaff).toHaveBeenCalledWith(CHAT_EVENTS.WALLET_UPDATED, expect.objectContaining({ scope: 'customer' }));
    // Booking moves never go to the whole staff room (L01 sends them to permitted readers only).
    expect(emitToStaff).not.toHaveBeenCalledWith(CHAT_EVENTS.BOOKING_UPDATED, expect.anything());
  });

  it('L01: a booking move reaches the customer and every active staff reader of bookings, ids and status only', async () => {
    const gateway = { server: {}, emitToUsers: vi.fn(), emitToStaff: vi.fn() };
    const query = vi.fn(async (sql: string) => sql.includes('FROM bookings b')
      ? [{ id: BOOKING, status: 'matching', customer_id: CUSTOMER, service_order_id: null }]
      : sql.includes('FROM booking_invitations') ? [{ id: 'i1', booking_id: BOOKING, status: 'pending', technician_id: TECH }]
        : sql.includes('FROM users') ? [{ id: 'sm-reader', role: 'service_manager' }, { id: 'sm-revoked', role: 'service_manager' }, { id: 'admin-1', role: 'admin' }] : []);
    const rbac = { hasPermission: vi.fn(async (_role: string, permission: string, id: string) => permission === 'booking:read_all' && id !== 'sm-revoked') };
    const listener = new RealtimeChangeListener({ query } as never, gateway as never, undefined, rbac as never);
    await listener.publish(groupChanges([{ t: 'booking_invitations', op: 'insert', id: 'i1', b: BOOKING, tech: TECH } as any]));
    const calls = gateway.emitToUsers.mock.calls.filter(([, event]) => event === CHAT_EVENTS.BOOKING_UPDATED);
    expect(calls).toHaveLength(2);
    const [customerCall, staffCall] = calls;
    expect(customerCall[0]).toEqual([CUSTOMER]);
    expect([...staffCall[0]]).toEqual(['sm-reader', 'admin-1']);
    expect(Object.keys(staffCall[2]).sort()).toEqual(['at', 'bookingId', 'status']);
    expect(staffCall[2]).toMatchObject({ bookingId: BOOKING, status: 'matching' });
    expect(gateway.emitToUsers).toHaveBeenCalledWith([TECH], CHAT_EVENTS.INVITATION_UPDATED, expect.objectContaining({ status: 'pending' }));
    expect(gateway.emitToStaff).not.toHaveBeenCalled();
  });

  it('L01: a visit group sends one staff event per child booking; none without readers, rbac or a readable booking', async () => {
    const make = (bookings: unknown[], staff: unknown[], allow: boolean | null) => {
      const gateway = { server: {}, emitToUsers: vi.fn(), emitToStaff: vi.fn() };
      const query = vi.fn(async (sql: string) => sql.includes('FROM bookings b') ? bookings : sql.includes('FROM users') ? staff : []);
      const rbac = allow === null ? undefined : { hasPermission: vi.fn(async () => allow) };
      return { gateway, query, listener: new RealtimeChangeListener({ query } as never, gateway as never, undefined, rbac as never) };
    };
    const two = [
      { id: BOOKING, status: 'matched', customer_id: CUSTOMER, service_order_id: ORDER },
      { id: 'b2', status: 'matched', customer_id: CUSTOMER, service_order_id: 'o2' },
    ];
    const changes = groupChanges([{ t: 'bookings', op: 'update', id: BOOKING }, { t: 'bookings', op: 'update', id: 'b2' }]);
    const group = make(two, [{ id: 'sm-reader', role: 'service_manager' }], true);
    await group.listener.publish(changes);
    const staffCalls = group.gateway.emitToUsers.mock.calls.filter(([users]) => [...users].includes('sm-reader'));
    expect(staffCalls.map(([, , payload]) => payload.bookingId)).toEqual([BOOKING, 'b2']);
    expect(staffCalls.every(([, , payload]) => !('serviceOrderId' in payload))).toBe(true);
    for (const [bookings, staff, allow] of [[two, [{ id: 'sm', role: 'service_manager' }], false], [two, [], true], [two, [{ id: 'sm', role: 'service_manager' }], null], [[], [{ id: 'sm', role: 'service_manager' }], true]] as const) {
      const quiet = make([...bookings], [...staff], allow);
      await quiet.listener.publish(changes);
      expect(quiet.gateway.emitToUsers.mock.calls.filter(([users]) => [...users].includes('sm'))).toHaveLength(0);
      expect(quiet.gateway.emitToStaff).not.toHaveBeenCalled();
    }
  });

  it('tells staff only, once per burst, that payment attempts changed, with no id or amount (PO 23/12/2026)', async () => {
    const { listener, emitToUsers, emitToStaff, query } = setup({});
    const batch = groupChanges([{ t: 'payments', op: 'update', id: 'p1' }, { t: 'payments', op: 'insert', id: 'p2' }]);
    expect([...batch.payments]).toEqual(['p1', 'p2']);
    await listener.publish(batch);
    expect(emitToStaff).toHaveBeenCalledTimes(1);
    expect(emitToStaff).toHaveBeenCalledWith(CHAT_EVENTS.PAYMENT_UPDATED, { at: expect.any(String) });
    expect(emitToUsers).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
  });

  it('keeps going when one kind of record cannot be read', async () => {
    const { listener, emitToUsers, query } = setup({ 'FROM bookings b': [{ id: BOOKING, status: 'matching', customer_id: CUSTOMER, service_order_id: null }] });
    query.mockImplementationOnce(async () => { throw new Error('db down'); });
    await expect(listener.publish(groupChanges([
      { t: 'order_status_history', op: 'insert', id: 'h', so: ORDER },
      { t: 'bookings', op: 'update', id: BOOKING },
    ]))).resolves.toBeUndefined();
    expect(emitToUsers).toHaveBeenCalledWith([CUSTOMER], CHAT_EVENTS.BOOKING_UPDATED, expect.anything());
  });

  it('reconnects with growing pauses, then tells every screen to read again once', async () => {
    const { listener, clients, emitToEveryone } = setup();
    await listener.connect();
    expect(emitToEveryone).not.toHaveBeenCalled();

    clients[0].handlers.error(new Error('terminated'));
    expect(listener.listening).toBe(false);
    expect(clients[0].end).toHaveBeenCalled();

    // The first retry fails too, so the next waits longer.
    (listener as any).createClient = ((original) => (config: Record<string, unknown>) => {
      const client = original(config);
      if (clients.length === 2) client.connect.mockRejectedValueOnce(new Error('refused'));
      return client;
    })((listener as any).createClient);
    await vi.advanceTimersByTimeAsync(1000);
    expect(clients).toHaveLength(2);
    expect(listener.listening).toBe(false);

    await vi.advanceTimersByTimeAsync(1000);
    expect(clients).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1000);
    expect(clients).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(0);
    expect(listener.listening).toBe(true);
    expect(emitToEveryone).toHaveBeenCalledTimes(1);
    expect(emitToEveryone).toHaveBeenCalledWith(CHAT_EVENTS.REALTIME_RESYNC, expect.objectContaining({ at: expect.any(String) }));
  });

  it('stops for good on shutdown and never sends to nobody', async () => {
    const { listener, clients, emitToUsers } = setup({ 'FROM service_orders so': [ORDER_ROW] });
    await listener.connect();
    await listener.onModuleDestroy();
    expect(clients[0].end).toHaveBeenCalled();
    expect(listener.listening).toBe(false);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(clients).toHaveLength(1);
    // Without a socket server nothing is read or sent.
    const idle = setup();
    idle.gateway.server = undefined;
    await idle.listener.publish(groupChanges([{ t: 'order_status_history', op: 'insert', id: 'h', so: ORDER }]));
    expect(idle.query).not.toHaveBeenCalled();
    expect(emitToUsers).not.toHaveBeenCalled();
  });

  // Review 18/10/2026: a LISTEN that hears nothing (transaction pooler, dropped NAT) must not look healthy.
  it('pings itself and reconnects when its own ping never comes back', async () => {
    const { listener, clients, configs, query } = setup();
    await listener.connect();
    expect(configs[0]).toMatchObject({ keepAliveInitialDelayMillis: 10_000 });
    const pings = () => query.mock.calls.filter(([sql]) => String(sql).includes('pg_notify'));

    await vi.advanceTimersByTimeAsync(REALTIME_HEARTBEAT_MS);
    expect(pings()).toHaveLength(1);
    const [channel, payload] = pings()[0][1] as [string, string];
    expect(channel).toBe(REALTIME_CHANNEL);
    // Someone else's ping is not ours; ours coming back keeps the connection.
    clients[0].notify({ t: '_ping', id: 'another-instance' });
    clients[0].notify(JSON.parse(payload));
    await vi.advanceTimersByTimeAsync(REALTIME_HEARTBEAT_MS);
    expect(listener.listening).toBe(true);
    expect(pings()).toHaveLength(2);

    // The second ping is never heard: the connection is dropped and opened again.
    await vi.advanceTimersByTimeAsync(REALTIME_HEARTBEAT_MS);
    expect(listener.listening).toBe(false);
    expect(clients[0].end).toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1000);
    expect(clients).toHaveLength(2);
    expect(listener.listening).toBe(true);
    await listener.onModuleDestroy();
  });

  it('a ping is never announced to anyone, and a database outage during a ping is not blamed on the connection', async () => {
    const { listener, clients, query, emitToUsers } = setup();
    await listener.connect();
    query.mockImplementationOnce(async () => { throw new Error('db down'); });
    await vi.advanceTimersByTimeAsync(REALTIME_HEARTBEAT_MS);
    await vi.advanceTimersByTimeAsync(REALTIME_HEARTBEAT_MS);
    expect(listener.listening).toBe(true);
    clients[0].notify({ t: '_ping', id: 'x' });
    await vi.advanceTimersByTimeAsync(REALTIME_FLUSH_MS);
    expect(emitToUsers).not.toHaveBeenCalled();
    await listener.onModuleDestroy();
  });

  it('a connection that keeps dropping backs off and tells screens to read again at most every 30 seconds', async () => {
    const { listener, clients, emitToEveryone } = setup();
    await listener.connect();
    clients[0].handlers.error(new Error('reset'));
    await vi.advanceTimersByTimeAsync(1000);
    expect(clients).toHaveLength(2);
    expect(emitToEveryone).toHaveBeenCalledTimes(1);

    // It drops again at once: the pause grows instead of starting over at one second.
    clients[1].handlers.error(new Error('reset'));
    await vi.advanceTimersByTimeAsync(1000);
    expect(clients).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1000);
    expect(clients).toHaveLength(3);
    // The second resync waits for the gap, and is not lost.
    expect(emitToEveryone).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(REALTIME_RESYNC_GAP_MS);
    expect(emitToEveryone).toHaveBeenCalledTimes(2);
    await listener.onModuleDestroy();
  });

  it('also tells the technician named on a warranty claim', () => {
    const batch = groupChanges([{ t: 'warranty_claims', op: 'update', id: 'w1', so: ORDER, tech: OLD_TECH }]);
    expect([...batch.orders.get(ORDER)!]).toEqual(['warranty']);
    expect([...batch.orderTechnicians.get(ORDER)!]).toEqual([OLD_TECH]);
  });

  it('does nothing on a database that is not Postgres', async () => {
    const { listener, clients, gateway } = setup();
    (listener as any).dataSource = { options: { type: 'sqlite' } };
    await listener.connect();
    expect(clients).toHaveLength(0);
    expect(gateway.emitToEveryone).not.toHaveBeenCalled();
  });
});

describe('RealtimeChangeListener phone push (PO 28/11/2026)', () => {
  const NOTICE = { id: 'n1', user_id: TECH, title: 'Lời mời mới', message: 'Bạn có lời mời nhận việc', type: 'BOOKING_INVITATION', reference_id: BOOKING, reference_type: 'BOOKING', is_read: false, created_at: new Date('2026-11-28T10:00:00Z') };

  function withPush(rows: unknown[], dispatchNotifications = vi.fn()) {
    const query = vi.fn(async () => rows);
    const gateway = { server: {}, emitToUsers: vi.fn(), emitToEveryone: vi.fn(), emitConversationTouched: vi.fn(), emitToStaff: vi.fn() } as any;
    const listener = new RealtimeChangeListener({ options: {}, query } as any, gateway, { dispatchNotifications } as any);
    return { listener, query, gateway, dispatchNotifications };
  }

  it('hands the committed notices it already read to the push, with no extra query', async () => {
    const { listener, query, gateway, dispatchNotifications } = withPush([NOTICE]);
    await listener.publish(groupChanges([{ t: 'notifications', op: 'insert', id: 'n1', u: TECH }]));
    expect(query).toHaveBeenCalledTimes(1);
    expect(gateway.emitToUsers).toHaveBeenCalledWith([TECH], CHAT_EVENTS.NOTIFICATION_NEW, expect.objectContaining({ id: 'n1' }));
    expect(dispatchNotifications).toHaveBeenCalledWith([NOTICE]);
  });

  it('pushes nothing for a notice marked read', async () => {
    const { listener, query, dispatchNotifications } = withPush([NOTICE]);
    await listener.publish(groupChanges([{ t: 'notifications', op: 'update', id: 'n1', u: TECH }]));
    expect(query).not.toHaveBeenCalled();
    expect(dispatchNotifications).not.toHaveBeenCalled();
  });

  it('a push that throws never stops the other live updates', async () => {
    const { listener } = withPush([NOTICE], vi.fn(() => { throw new Error('push down'); }));
    await expect(listener.publish(groupChanges([{ t: 'notifications', op: 'insert', id: 'n1', u: TECH }]))).resolves.toBeUndefined();
  });

  it('still works without a push service', async () => {
    const query = vi.fn(async () => [NOTICE]);
    const gateway = { server: {}, emitToUsers: vi.fn() } as any;
    const listener = new RealtimeChangeListener({ options: {}, query } as any, gateway);
    await listener.publish(groupChanges([{ t: 'notifications', op: 'insert', id: 'n1', u: TECH }]));
    expect(gateway.emitToUsers).toHaveBeenCalledTimes(1);
  });
});
