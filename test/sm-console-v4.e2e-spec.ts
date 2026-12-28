/**
 * V4 SM Console isolated PostgreSQL gate. Real services, real SQL, a throwaway database created on the CI PostgreSQL with
 * EVERY migration applied, two independent connection pools:
 *  1. inbox: one row per (case, channel) with a message, no empty thread, stable order on equal timestamps, paging with no
 *     duplicate or gap, unread from the other side only, listing never moves a read cursor;
 *  2. work summary: unread threads across every page; actionable cases exclude other managers', terminal and admin-waiting cases;
 *  3. exact phone lookup: 0 / +84 / 84 forms, customer of the order's booking, current technician only (never one who stepped
 *     off), one row per order before paging;
 *  4. taking a case: two managers at once with expectedVersion 0, one wins and the other gets 409; a stale version is 409;
 *  5. V4b "Đến lượt bạn": the counter, its items and GET /support/cases?actionable=true agree case by case; cases only
 *     waiting on a customer decision, a new schedule/technician or an admin never count; a callback counts from the
 *     latest call per side and only for the manager who asked for it; REBOOKED needs a real new order.
 *  6. L07 (SM UAT closure 23/12): the directory's exact contact lookup finds a number stored as 0 / 84 / +84 from any
 *     written form and an email whatever its case, never a partial number or another role; every lookup is audited
 *     without the text searched, an audit failure is a 503 with no rows, and a permission revoked before the reply
 *     withholds it. Support and warranty refs name their order or booking, 'general' only with neither, 'restricted'
 *     when the viewer may not read the parent.
 * Written for CI; never connects to a shared or remote database.
 */
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { Client } from 'pg';
import { DataSource } from 'typeorm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ErrorCodes } from '../src/shared/constants';
import { AccountStatus, BookingStatus, DocumentType, EvidenceType, PaymentStatus, Role, ServiceOrderStatus, ServicePricingMode, SupportCaseStatus,
  SupportCaseType, VerificationStatus } from '../src/shared/enums';

const runtimeRequire = createRequire(resolve('package.json'));
const load = (path: string) => runtimeRequire(`./dist/${path}`);
const enabled = process.env.SM_CONSOLE_V4_ISOLATED_PG === '1';

type Any = any; // eslint-disable-line @typescript-eslint/no-explicit-any

describe.skipIf(!enabled)('V4 SM Console isolated PostgreSQL gate', () => {
  const database = `fixhome_v4_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
  let admin: Client;
  let dbA: DataSource;
  let dbB: DataSource;
  const E: Record<string, Any> = {};
  const S: Record<string, Any> = {};
  const credentials = {
    host: process.env.DATABASE_HOST || '127.0.0.1',
    port: Number(process.env.DATABASE_PORT || 5432),
    user: process.env.DATABASE_USER || 'postgres',
    password: process.env.DATABASE_PASSWORD || 'postgres',
  };
  const allow = { hasPermission: async () => true };

  beforeAll(async () => {
    if (!['127.0.0.1', 'localhost'].includes(credentials.host) || process.env.DATABASE_SSL === 'true') {
      throw new Error('Refusing V4 PG gate outside a disposable localhost/CI PostgreSQL');
    }
    if (['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY'].some(key => Boolean(process.env[key]))) {
      throw new Error('Refusing V4 PG gate when external Supabase configuration is present');
    }
    admin = new Client({ ...credentials, database: process.env.DATABASE_NAME || 'fixhome' });
    await admin.connect();
    await admin.query(`CREATE DATABASE "${database}"`);
    const options = {
      type: 'postgres' as const, ...credentials, username: credentials.user, database, synchronize: false, logging: false,
      entities: [resolve('dist/**/*.entity.js')],
    };
    dbA = await new DataSource({ ...options, migrations: [resolve('dist/database/migrations/*.js')], migrationsTransactionMode: 'each' })
      .initialize();
    await dbA.runMigrations();
    dbB = await new DataSource(options).initialize();

    Object.assign(E, {
      User: load('modules/users/entities/user.entity.js').User,
      Category: load('modules/categories/entities/category.entity.js').ServiceCategory,
      Service: load('modules/services/entities/service.entity.js').Service,
      Address: load('modules/users/entities/address.entity.js').Address,
      Booking: load('modules/bookings/entities/booking.entity.js').Booking,
      ServiceOrder: load('modules/service-orders/entities/service-order.entity.js').ServiceOrder,
      Assignment: load('modules/service-orders/entities/technician-assignment.entity.js').TechnicianAssignment,
      AuditLog: load('modules/audit-log/entities/audit-log.entity.js').AuditLog,
      SupportCase: load('modules/support-cases/entities/support-case.entity.js').SupportCase,
      Message: load('modules/support-cases/entities/support-case-message.entity.js').SupportCaseMessage,
    });
    const { RbacService } = load('modules/rbac/rbac.service.js');
    const { ProfileReviewService } = load('modules/technician-office-visits/profile-review.service.js');
    const moduleRef = { get: (token: unknown) => (token === RbacService ? allow : token === ProfileReviewService ? { list: async () => [], scanAll: async () => [] } : null) };
    const { SupportInboxService } = load('modules/support-cases/support-inbox.service.js');
    S.inbox = new SupportInboxService(dbA, moduleRef);
    const { ServiceOrdersService } = load('modules/service-orders/service-orders.service.js');
    S.orders = Object.assign(Object.create(ServiceOrdersService.prototype), {
      orderRepo: dbA.getRepository(E.ServiceOrder), dataSource: dbA,
    });
    const { SupportCasesService } = load('modules/support-cases/support-cases.service.js');
    const { AuditLogService } = load('modules/audit-log/audit-log.service.js');
    for (const [key, db] of [['A', dbA], ['B', dbB]] as const) {
      const svc = Object.assign(Object.create(SupportCasesService.prototype), {
        supportCaseRepository: db.getRepository(E.SupportCase), auditLogService: new AuditLogService(db.getRepository(E.AuditLog)),
        serviceOrderRepository: db.getRepository(E.ServiceOrder), moduleRef,
      });
      svc.findById = async (id: string) => ({ id });
      S[`cases${key}`] = svc;
    }
  }, 300000);

  afterAll(async () => {
    if (dbB?.isInitialized) await dbB.destroy();
    if (dbA?.isInitialized) await dbA.destroy();
    if (admin) {
      await admin.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`).catch(() => undefined);
      await admin.end().catch(() => undefined);
    }
  }, 60000);

  async function user(role: Role, name: string, phoneNumber: string | null = null): Promise<Any> {
    return dbA.getRepository(E.User).save({ email: `${name}-${randomUUID()}@v4.invalid`, passwordHash: 'synthetic', fullName: `Synthetic ${name}`,
      role, status: AccountStatus.ACTIVE, isActive: true, phoneNumber });
  }

  let serviceId: string | null = null;
  async function order(customer: Any, createdAt: Date): Promise<Any> {
    if (!serviceId) {
      const category = await dbA.getRepository(E.Category).save({ name: 'Synthetic', code: `CAT-${randomUUID()}`, isActive: true });
      serviceId = (await dbA.getRepository(E.Service).save({ name: 'Synthetic repair', code: `SVC-${randomUUID()}`, categoryId: category.id,
        isActive: true, pricingMode: ServicePricingMode.FIXED_PRICE, fixedPrice: 0 })).id;
    }
    const address = await dbA.getRepository(E.Address).save({ userId: customer.id, line1: 'Synthetic', province: 'Hà Nội', district: 'Ba Đình',
      lat: 21.03, lng: 105.85 });
    const booking = await dbA.getRepository(E.Booking).save({ customerId: customer.id, serviceId, addressId: address.id,
      serviceNameSnapshot: 'Synthetic repair', description: 'Synthetic', status: BookingStatus.MATCHED, bookingMode: 'scheduled', slot: 'morning',
      latitudeSnapshot: 21.03, longitudeSnapshot: 105.85, preferredStartAt: new Date('2030-10-15T01:00:00Z'),
      preferredEndAt: new Date('2030-10-15T05:00:00Z'), pricingModeSnapshot: ServicePricingMode.FIXED_PRICE, fixedUnitPriceSnapshot: 0 });
    const saved = await dbA.getRepository(E.ServiceOrder).save({ bookingId: booking.id, code: `V4-${randomUUID().slice(0, 8)}`,
      status: ServiceOrderStatus.ACCEPTED, paymentStatus: PaymentStatus.UNPAID });
    await dbA.query('UPDATE service_orders SET created_at = $2 WHERE id = $1', [saved.id, createdAt]);
    return { ...saved, booking };
  }

  async function supportCase(over: Record<string, unknown>): Promise<Any> {
    return dbA.getRepository(E.SupportCase).save({ caseType: SupportCaseType.QUALITY, status: SupportCaseStatus.OPEN,
      reason: 'Synthetic V4 case', ...over });
  }

  async function message(caseId: string, channel: 'customer' | 'technician', senderId: string, senderRole: string, at: Date, id?: string) {
    await dbA.query(`INSERT INTO support_case_messages (id, case_id, channel, sender_id, sender_role, content, client_message_id, created_at)
      VALUES (COALESCE($1::uuid, gen_random_uuid()), $2, $3, $4, $5, $6, $7, $8)`,
    [id ?? null, caseId, channel, senderId, senderRole, `Synthetic message ${randomUUID()}`, randomUUID(), at]);
  }

  it('inbox, summary, phone lookup and taking a case on real SQL', async () => {
    const smA = await user(Role.SERVICE_MANAGER, 'sm-a');
    const smB = await user(Role.SERVICE_MANAGER, 'sm-b');
    const customer = await user(Role.CUSTOMER, 'customer', '+84 90 111 2233');
    const oldTech = await user(Role.TECHNICIAN, 'old-tech', '0902223344');
    const newTech = await user(Role.TECHNICIAN, 'new-tech', '84903334455');
    const first = await order(customer, new Date('2026-12-20T01:00:00Z'));
    const second = await order(customer, new Date('2026-12-21T01:00:00Z'));
    await dbA.getRepository(E.Assignment).save({ serviceOrderId: first.id, technicianId: oldTech.id, isActive: false,
      assignedAt: new Date('2026-12-20T01:00:00Z') });
    await dbA.getRepository(E.Assignment).save({ serviceOrderId: first.id, technicianId: newTech.id, isActive: true,
      assignedAt: new Date('2026-12-20T02:00:00Z') });

    // ---------------------------------------------------------------- phone lookup
    for (const phone of ['0901112233', '+84 901 112 233', '84901112233']) {
      const found = await S.orders.phoneLookup({ phone, match: 'CUSTOMER', limit: 1, page: 2 });
      expect(found.total).toBe(2);
      expect(found.data.map((row: Any) => row.id)).toEqual([first.id]);
      expect(found.data[0].matchedRoles).toEqual(['CUSTOMER']);
      expect(JSON.stringify(found)).not.toContain('901112233');
    }
    const current = await S.orders.phoneLookup({ phone: '0903334455' });
    expect(current.data.map((row: Any) => row.id)).toEqual([first.id]);
    expect(current.data[0]).toMatchObject({ currentTechnicianName: 'Synthetic new-tech', matchedRoles: ['CURRENT_TECHNICIAN'] });
    expect((await S.orders.phoneLookup({ phone: '0902223344' })).total).toBe(0); // stepped off: never a match
    expect((await S.orders.phoneLookup({ phone: '0901112233', match: 'CURRENT_TECHNICIAN' })).total).toBe(0);

    // ---------------------------------------------------------------- inbox
    const both = await supportCase({ customerId: customer.id, technicianId: newTech.id, serviceOrderId: first.id, bookingId: first.booking.id,
      assignedManagerId: smA.id, status: SupportCaseStatus.IN_REVIEW });
    const customerOnly = await supportCase({ customerId: customer.id, serviceOrderId: second.id, bookingId: second.booking.id });
    // FH-02: cases nobody has written on: opened by the customer (new), and by the technician (taken).
    const empty = await supportCase({ customerId: customer.id, technicianId: newTech.id, createdByUserId: customer.id });
    const emptyTech = await supportCase({ customerId: customer.id, technicianId: newTech.id, createdByUserId: newTech.id,
      assignedManagerId: smB.id, status: SupportCaseStatus.IN_REVIEW });
    const delay = await supportCase({ customerId: customer.id, technicianId: newTech.id, caseType: SupportCaseType.TECHNICIAN_DELAY });
    const tie = new Date('2026-12-21T07:00:00Z');
    await message(both.id, 'customer', customer.id, 'customer', new Date('2026-12-21T06:00:00Z'));
    await message(both.id, 'customer', smA.id, 'manager', tie);
    await message(both.id, 'technician', newTech.id, 'technician', tie);
    await message(customerOnly.id, 'customer', customer.id, 'customer', tie);
    await message(delay.id, 'customer', customer.id, 'customer', tie);
    const all = await S.inbox.inbox({ page: 1, limit: 50 }, { id: smA.id, role: Role.SERVICE_MANAGER });
    expect(all.meta.total).toBe(5);
    const keys = all.data.map((row: Any) => `${row.caseId}:${row.channel}`);
    expect(new Set(keys)).toEqual(new Set([`${both.id}:customer`, `${both.id}:technician`, `${customerOnly.id}:customer`,
      `${empty.id}:customer`, `${emptyTech.id}:technician`]));
    expect(keys.some((key: string) => key.startsWith(delay.id))).toBe(false);
    const byKey = new Map(all.data.map((row: Any) => [`${row.caseId}:${row.channel}`, row]));
    expect(byKey.get(`${empty.id}:customer`)).toMatchObject({ lastMessage: null, isNew: true, unreadCount: 0, openedAt: expect.any(String) });
    expect(byKey.get(`${emptyTech.id}:technician`)).toMatchObject({ lastMessage: null, isNew: false, unreadCount: 0 });
    // The manager's own reply is newer than the customer's message, but only the other side counts as unread.
    expect((byKey.get(`${both.id}:customer`) as Any).unreadCount).toBe(1);
    expect((byKey.get(`${both.id}:customer`) as Any).lastMessage.senderRole).toBe('manager');
    expect((byKey.get(`${both.id}:customer`) as Any).assignment).toEqual({ isMine: true, displayName: 'Synthetic sm-a' });
    // SM-04: who must act and the reporter's own words, without needing a message; nothing is made up for a case the system opened.
    expect(byKey.get(`${empty.id}:customer`)).toMatchObject({ needs: 'CLAIM', subject: { reasonSnippet: 'Synthetic V4 case', target: null } });
    expect(byKey.get(`${emptyTech.id}:technician`)).toMatchObject({ needs: 'SM', subject: { reasonSnippet: 'Synthetic V4 case' } });
    expect(byKey.get(`${both.id}:customer`)).toMatchObject({ needs: 'SM', subject: { reasonSnippet: null } });
    // A photo message is complete or it is not stored, and it is never a video.
    for (const [kind, ref, mime, size] of [['video', 'cloudinary://x', 'video/mp4', 10], ['image', null, 'image/jpeg', 10], ['image', 'cloudinary://x', 'image/jpeg', null]]) {
      await expect(dbA.query(`INSERT INTO support_case_messages (case_id, channel, sender_id, sender_role, content, client_message_id,
          attachment_kind, attachment_ref, attachment_mime, attachment_size) VALUES ($1, 'customer', $2, 'customer', 'x', $3, $4, $5, $6, $7)`,
      [both.id, customer.id, randomUUID(), kind, ref, mime, size])).rejects.toThrow(/ck_support_case_messages_attachment/);
    }
    // Three threads share one timestamp: paging one at a time returns each exactly once, in the same order.
    const paged: string[] = [];
    for (let page = 1; page <= 5; page++) {
      const one = await S.inbox.inbox({ page, limit: 1 }, { id: smA.id, role: Role.SERVICE_MANAGER });
      paged.push(...one.data.map((row: Any) => `${row.caseId}:${row.channel}`));
    }
    expect(paged).toEqual(keys);
    // Listing never marks anything read.
    expect(Number((await dbA.query('SELECT count(*)::int AS n FROM support_case_chat_reads'))[0].n)).toBe(0);
    expect((await S.inbox.inbox({ page: 1, limit: 50, assignee: 'MINE' }, { id: smA.id, role: Role.SERVICE_MANAGER })).meta.total).toBe(2);
    expect((await S.inbox.inbox({ page: 1, limit: 50, channel: 'TECHNICIAN' }, { id: smA.id, role: Role.SERVICE_MANAGER })).meta.total).toBe(2);
    expect((await S.inbox.inbox({ page: 1, limit: 50, q: first.code }, { id: smA.id, role: Role.SERVICE_MANAGER })).meta.total).toBe(2);

    // ---------------------------------------------------------------- summary
    let summary = await S.inbox.workSummary({ id: smA.id, role: Role.SERVICE_MANAGER });
    expect(summary.counters.unreadThreads).toEqual({ state: 'ok', count: 4 }); // three unread threads and the new case
    await dbA.query(`INSERT INTO support_case_chat_reads (case_id, channel, user_id, last_read_at) VALUES ($1, 'customer', $2, now())`,
      [both.id, smA.id]);
    summary = await S.inbox.workSummary({ id: smA.id, role: Role.SERVICE_MANAGER });
    expect(summary.counters.unreadThreads).toEqual({ state: 'ok', count: 3 });
    expect((await S.inbox.inbox({ page: 1, limit: 50, unreadOnly: true }, { id: smA.id, role: Role.SERVICE_MANAGER })).meta.total).toBe(3);
    // Another manager's cursor is theirs alone.
    expect((await S.inbox.workSummary({ id: smB.id, role: Role.SERVICE_MANAGER })).counters.unreadThreads).toEqual({ state: 'ok', count: 4 });
    await supportCase({ customerId: customer.id, assignedManagerId: smB.id, status: SupportCaseStatus.IN_REVIEW });
    // A closed case carries its resolution time (chk_support_cases_terminal_resolution).
    await supportCase({ customerId: customer.id, status: SupportCaseStatus.RESOLVED, resolvedAt: new Date('2026-12-21T05:00:00Z'),
      resolutionCode: 'resolved_by_manager', resolutionReason: 'Synthetic closed case' });
    await supportCase({ customerId: customer.id, assignedManagerId: smA.id, status: SupportCaseStatus.IN_REVIEW, resolutionCode: 'escalate_admin' });
    const before = (await S.inbox.workSummary({ id: smA.id, role: Role.SERVICE_MANAGER })).counters.actionableCases;
    // Mine (both), and the unclaimed open ones: customerOnly, empty, delay. Not B's, not resolved, not waiting on admin.
    expect(before).toEqual({ state: 'ok', count: 4 });

    // ---------------------------------------------------------------- taking a case
    const race = await supportCase({ customerId: customer.id });
    const results = await Promise.allSettled([
      S.casesA.startReview(race.id, { id: smA.id, role: Role.SERVICE_MANAGER }, 0),
      S.casesB.startReview(race.id, { id: smB.id, role: Role.SERVICE_MANAGER }, 0),
    ]);
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    const lost = results.find(r => r.status === 'rejected') as PromiseRejectedResult;
    expect(lost.reason?.status ?? lost.reason?.getStatus?.()).toBe(409);
    const [row] = await dbA.query('SELECT status::text AS status, workflow_version FROM support_cases WHERE id = $1', [race.id]);
    expect(row).toEqual({ status: 'in_review', workflow_version: 1 });
    const stale = await supportCase({ customerId: customer.id, workflowVersion: 2 });
    await expect(S.casesA.startReview(stale.id, { id: smA.id, role: Role.SERVICE_MANAGER }, 1)).rejects.toMatchObject({ status: 409 });
    await S.casesA.startReview(stale.id, { id: smA.id, role: Role.SERVICE_MANAGER }, 2);
  }, 120000);

  it('V4b: one actionable predicate for the counter, the 12 items and the actionable list', async () => {
    const smC = await user(Role.SERVICE_MANAGER, 'sm-c');
    const smD = await user(Role.SERVICE_MANAGER, 'sm-d');
    const customer = await user(Role.CUSTOMER, 'customer-c');
    const tech = await user(Role.TECHNICIAN, 'tech-c');
    const source = await order(customer, new Date('2026-12-21T02:00:00Z'));
    const fresh = await order(customer, new Date('2026-12-21T03:00:00Z'));
    const C = { id: smC.id, role: Role.SERVICE_MANAGER };
    const now = Date.now();
    const at = (minutes: number) => new Date(now + minutes * 60000);

    const mine = (over: Record<string, unknown> = {}) => supportCase({ customerId: customer.id, technicianId: tech.id,
      serviceOrderId: source.id, bookingId: source.booking.id, assignedManagerId: smC.id, status: SupportCaseStatus.IN_REVIEW, ...over });
    const proposal = (caseId: string, status: string, proposedAt: Date, extra: Record<string, unknown> = {}) => dbA.query(
      `INSERT INTO support_case_rebook_proposals (case_id, service_order_id, booking_id, customer_id, previous_technician_id, status,
         public_reason, proposed_by, proposed_at, propose_command_id, propose_fingerprint, invalidated_reason)
       VALUES ($1, $2, $3, $4, $5, $6, 'Synthetic proposal', $7, $8, gen_random_uuid(), repeat('a', 64), $9)`,
      [caseId, source.id, source.booking.id, customer.id, tech.id, status, smC.id, proposedAt, extra.invalidatedReason ?? null]);
    const call = (caseId: string, party: string, outcome: string, recordedAt: Date, by: string, callbackAt: Date | null = null) => dbA.query(
      `INSERT INTO support_case_contact_attempts (case_id, party, outcome, callback_at, recorded_by, recorded_at, command_id, command_fingerprint)
       VALUES ($1, $2, $3, $4, $5, $6, gen_random_uuid(), repeat('b', 64))`, [caseId, party, outcome, callbackAt, by, recordedAt]);

    // Counted for C.
    const rebooked = await mine({ rebookServiceOrderId: fresh.id });
    await proposal(rebooked.id, 'ACCEPTED', at(-60));
    const declined = await mine();
    await proposal(declined.id, 'DECLINED', at(-60));
    const withdrawn = await mine();
    await proposal(withdrawn.id, 'DECLINED', at(-120));
    await proposal(withdrawn.id, 'INVALIDATED', at(-60), { invalidatedReason: 'MANAGER_WITHDREW' });
    const adminDueCallback = await mine({ resolutionCode: 'escalate_admin' });
    await call(adminDueCallback.id, 'customer', 'CALLBACK_REQUESTED', at(-90), smC.id, at(-5));
    // An admin answer is "chờ bạn chốt" only when the case can really be closed (an interruption on record); otherwise a result to read.
    const adminAnswered = await mine({ resolutionCode: 'admin_responded', interruptionCommandId: randomUUID(), interruptionFingerprint: 'c'.repeat(64) });
    const adminResult = await mine({ resolutionCode: 'admin_responded' });
    const pendingDueCallback = await mine();
    await proposal(pendingDueCallback.id, 'PENDING', at(-60));
    await call(pendingDueCallback.id, 'technician', 'CALLBACK_REQUESTED', at(-90), smC.id, at(-1));
    const assignedOpen = await mine({ status: SupportCaseStatus.OPEN });
    const counted = new Map<string, string>([
      [rebooked.id, 'Đã có đơn mới, xác nhận và đóng hồ sơ'], [declined.id, 'Khách chưa đồng ý phương án, liên hệ lại khách'],
      [withdrawn.id, 'Bạn đang phụ trách'], [adminDueCallback.id, 'Đến hạn gọi lại'],
      [adminAnswered.id, 'Quản trị viên đã trả lời, chờ bạn chốt'], [adminResult.id, 'Quản trị viên đã trả lời, xem kết quả'],
      [pendingDueCallback.id, 'Đến hạn gọi lại'],
      [assignedOpen.id, 'Được giao cho bạn, chưa bắt đầu xử lý'],
    ]);

    // Not counted for C: only waiting on someone else, another manager's, closed, or a callback that is not due/not C's.
    const pending = await mine();
    await proposal(pending.id, 'PENDING', at(-60));
    const acceptedNoOrder = await mine();
    await proposal(acceptedNoOrder.id, 'ACCEPTED', at(-60));
    const adminWaiting = await mine({ resolutionCode: 'escalate_admin' });
    const replaced = await mine();
    await proposal(replaced.id, 'PENDING', at(-60));
    await call(replaced.id, 'customer', 'CALLBACK_REQUESTED', at(-90), smC.id, at(-10));
    await call(replaced.id, 'customer', 'REACHED', at(-30), smC.id);
    const future = await mine();
    await proposal(future.id, 'PENDING', at(-60));
    await call(future.id, 'customer', 'CALLBACK_REQUESTED', at(-30), smC.id, at(120));
    const othersCallback = await mine();
    await proposal(othersCallback.id, 'PENDING', at(-60));
    await call(othersCallback.id, 'customer', 'CALLBACK_REQUESTED', at(-30), smD.id, at(-5));
    const ofD = await mine({ assignedManagerId: smD.id });
    const closed = await mine({ status: SupportCaseStatus.RESOLVED, resolvedAt: at(-10), resolutionCode: 'resolved_by_manager',
      resolutionReason: 'Synthetic closed case' });
    const excluded = [pending, acceptedNoOrder, adminWaiting, replaced, future, othersCallback, ofD, closed].map(item => item.id);

    const summary = await S.inbox.workSummary(C);
    const list = await S.casesA.findAll({ actionable: true, page: 1, limit: 100 }, C);
    expect(list.appliedScope).toBe('actionable');
    // Same predicate, same set: the counter equals the list's total over every page.
    expect(summary.counters.actionableCases).toEqual({ state: 'ok', count: list.total });
    const listed = new Set(list.data.map((row: Any) => row.id));
    for (const id of counted.keys()) expect(listed.has(id)).toBe(true);
    for (const id of excluded) expect(listed.has(id)).toBe(false);
    // Everything else listed is an unclaimed open case, which any manager may take.
    const others = [...listed].filter(id => !counted.has(id as string));
    const unclaimed = await dbA.query(`SELECT id FROM support_cases WHERE id = ANY($1::uuid[])
      AND assigned_manager_id IS NULL AND status::text = 'open'`, [others]);
    expect(unclaimed).toHaveLength(others.length);
    // The items explain each case with its own reason; a due callback carries the callback time, not respond_by.
    const reasons = new Map(summary.items.filter((i: Any) => i.kind === 'SUPPORT_CASE').map((i: Any) => [i.refs.caseId, i]));
    for (const [id, reason] of counted) if (reasons.has(id)) expect((reasons.get(id) as Any).reason).toBe(reason);
    if (reasons.has(adminDueCallback.id)) expect((reasons.get(adminDueCallback.id) as Any).dueAt).toBe(at(-5).toISOString());
    // Paging never changes the total; "false" keeps the old list without the echo.
    const page2 = await S.casesA.findAll({ actionable: true, page: 2, limit: 2 }, C);
    expect(page2.total).toBe(list.total);
    const full = await S.casesA.findAll({ actionable: false, page: 1, limit: 1 }, C);
    expect(full.appliedScope).toBeUndefined();
    expect(full.total).toBeGreaterThan(list.total);
    // D sees its own case and none of C's.
    const ofDList = await S.casesA.findAll({ actionable: true, page: 1, limit: 100 }, { id: smD.id, role: Role.SERVICE_MANAGER });
    const dIds = new Set(ofDList.data.map((row: Any) => row.id));
    expect(dIds.has(ofD.id)).toBe(true);
    for (const id of counted.keys()) expect(dIds.has(id)).toBe(false);
    expect(Number((await dbA.query('SELECT count(*)::int AS n FROM support_case_chat_reads WHERE user_id = $1', [smC.id]))[0].n)).toBe(0);
  }, 120000);

  it('V6 CHAT-01: two messages at the same microsecond stay apart in the read cursor; it never moves back', async () => {
    const { MOVE_READ_CURSOR_SQL, unreadAfterCursor } = load('modules/support-cases/chat/read-cursor.js');
    const customer = await user(Role.CUSTOMER, 'chat-tie-customer');
    const smE = await user(Role.SERVICE_MANAGER, 'chat-tie-sm');
    const kase = await supportCase({ customerId: customer.id, assignedManagerId: smE.id, status: SupportCaseStatus.IN_REVIEW });
    const [a, b] = ['00000000-0000-4000-8000-0000000000a1', '00000000-0000-4000-8000-0000000000b2'];
    for (const id of [a, b]) {
      await dbA.query(`INSERT INTO support_case_messages (id, case_id, channel, sender_id, sender_role, content, client_message_id, created_at)
        VALUES ($1, $2, 'customer', $3, 'customer', 'Synthetic tie', $4, '2026-12-22 03:00:00.123456+00')`, [id, kase.id, customer.id, randomUUID()]);
    }
    const unread = async () => Number((await dbA.query(`SELECT count(*)::int AS n FROM support_case_messages m
      LEFT JOIN support_case_chat_reads r ON r.case_id = m.case_id AND r.channel = m.channel AND r.user_id = $2
      WHERE m.case_id = $1 AND m.sender_role <> 'manager' AND ${unreadAfterCursor('m', 'r')}`, [kase.id, smE.id]))[0].n);
    const move = (through: string | null, at = new Date('2026-12-22T02:00:00Z')) =>
      dbA.query(MOVE_READ_CURSOR_SQL, [kase.id, 'customer', smE.id, at, through]);
    expect(await unread()).toBe(2);
    // Through the first: it is read (microseconds kept), its twin is not.
    const [row] = await move(a);
    expect(row.last_read_message_id).toBe(a);
    expect(await unread()).toBe(1);
    // An older clock without a message does not move the cursor back.
    await move(null);
    expect(await unread()).toBe(1);
    await move(b);
    expect(await unread()).toBe(0);
    await move(a);
    expect(await unread()).toBe(0);
    const [stored] = await dbA.query('SELECT last_read_message_id FROM support_case_chat_reads WHERE case_id = $1 AND user_id = $2', [kase.id, smE.id]);
    expect(stored.last_read_message_id).toBe(b);
    // An older app (no message id, the server clock) reads the whole instant.
    const later = '00000000-0000-4000-8000-0000000000c3';
    await dbA.query(`INSERT INTO support_case_messages (id, case_id, channel, sender_id, sender_role, content, client_message_id, created_at)
      VALUES ($1, $2, 'customer', $3, 'customer', 'Synthetic later', $4, '2026-12-22 04:00:00+00')`, [later, kase.id, customer.id, randomUUID()]);
    expect(await unread()).toBe(1);
    await move(null, new Date('2026-12-22T05:00:00Z'));
    expect(await unread()).toBe(0);
  }, 60000);

  it('FINAL F03: a check-in face is approved only with its own check-in photo and the registered face it was compared with', async () => {
    const { CheckinFaceReviewService } = load('modules/service-orders/checkin-face-review.service.js');
    const { CheckinFaceReview } = load('modules/service-orders/entities/checkin-face-review.entity.js');
    const { VerificationDocument } = load('modules/technician-verifications/entities/verification-document.entity.js');
    const sent: unknown[] = [];
    const faces = new CheckinFaceReviewService(dbA.getRepository(CheckinFaceReview), dbA.getRepository(VerificationDocument), dbA,
      { createNotification: async (n: unknown) => { sent.push(n); }, createManyNotifications: async () => undefined },
      { getInt: async () => 10 }, { signedUrl: async () => 'https://storage.invalid/checkin' },
      { createSignedAccess: async () => ({ signedUrl: 'https://storage.invalid/registered' }) });
    const manager = await user(Role.SERVICE_MANAGER, 'f03-sm');
    const customer = await user(Role.CUSTOMER, 'f03-customer');
    const tech = await user(Role.TECHNICIAN, 'f03-tech');
    const late = await user(Role.TECHNICIAN, 'f03-late');
    const [mine, other] = [await order(customer, new Date()), await order(customer, new Date())];
    const registered = async (technicianId: string, at: Date) => {
      const [v] = await dbA.query(`INSERT INTO technician_verifications (technician_id, status) VALUES ($1, $2) RETURNING id`,
        [technicianId, VerificationStatus.VERIFIED]);
      await dbA.query(`INSERT INTO verification_documents (verification_id, document_type, storage_object_path, file_name, file_size, mime_type, created_at)
        VALUES ($1, $2, 'kyc/synthetic/face.jpg', 'face.jpg', 1, 'image/jpeg', $3)`, [v.id, DocumentType.FACE_PHOTO, at]);
    };
    const evidence = async (orderId: string, uploaderId: string) => (await dbA.query(`INSERT INTO repair_evidences (service_order_id, uploader_id, type, media_url)
      VALUES ($1, $2, $3, 'storage://synthetic/checkin') RETURNING id`, [orderId, uploaderId, EvidenceType.CHECKIN_FACE]))[0].id as string;
    const review = async (orderId: string, technicianId: string, evidenceId: string | null) => (await dbA.query(`INSERT INTO checkin_face_reviews
      (group_id, service_order_id, technician_id, evidence_id, similarity, status, created_at) VALUES (gen_random_uuid(), $1, $2, $3, 60, 'pending', now())
      RETURNING id`, [orderId, technicianId, evidenceId]))[0].id as string;
    const statusOf = async (id: string) => (await dbA.query('SELECT status FROM checkin_face_reviews WHERE id = $1', [id]))[0].status;
    const refused = async (id: string) => {
      await expect(faces.review(id, manager.id, { approve: true })).rejects.toMatchObject({ response: { code: 'CHECKIN_FACE_EVIDENCE_INCOMPLETE' } });
      expect(await statusOf(id)).toBe('pending');
    };

    await registered(tech.id, new Date(Date.now() - 60_000));
    // Complete: approved.
    const ok = await review(mine.id, tech.id, await evidence(mine.id, tech.id));
    expect(await faces.list({ page: 1, limit: 20 })).toMatchObject({ total: 1, counts: { pending: 1, approved: 0, rejected: 0 } });
    expect(await faces.detail(ok)).toMatchObject({ canApprove: true, missing: [], checkinPhotoState: 'ready', registeredPhotoState: 'ready' });
    await faces.review(ok, manager.id, { approve: true });
    expect(await statusOf(ok)).toBe('approved');
    // An older row with no evidence reference is not matched to any photo: it cannot be approved, it can be sent back.
    const legacy = await review(mine.id, tech.id, null);
    expect(await faces.detail(legacy)).toMatchObject({ canApprove: false, missing: ['checkin_photo_missing'], checkinPhotoState: 'missing', checkinPhotoUrl: null });
    await refused(legacy);
    await faces.review(legacy, manager.id, { approve: false, note: 'Thiếu ảnh check-in, chụp lại giúp' });
    expect(await statusOf(legacy)).toBe('rejected');
    // A photo of another order is not this order's evidence.
    await refused(await review(mine.id, tech.id, await evidence(other.id, tech.id)));
    // A registered face stored after the check-in is not the one it was compared with.
    await registered(late.id, new Date(Date.now() + 60_000));
    const early = await review(mine.id, late.id, await evidence(mine.id, late.id));
    expect(await faces.detail(early)).toMatchObject({ canApprove: false, missing: ['registered_photo_missing'], registeredPhotoUrl: null });
    await refused(early);
  });

  it('FH-12: account help reads the right person, sends one code per request and corrects an unverified name on real SQL', async () => {
    const { seedRbac } = load('database/seeds/seed-rbac.js');
    await seedRbac(dbA);
    const { AccountHelpService } = load('modules/support-cases/account-help.service.js');
    const { AuditLogService } = load('modules/audit-log/audit-log.service.js');
    const sent: string[] = [];
    const auth = { forgotPassword: async ({ email }: { email: string }) => { sent.push(email); return { message: 'ok' }; } };
    const help = new AccountHelpService(dbA, auth, new AuditLogService(dbA.getRepository(E.AuditLog)));
    const sm = await user(Role.SERVICE_MANAGER, 'fh12-sm');
    const otherSm = await user(Role.SERVICE_MANAGER, 'fh12-other');
    const phone = `09${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`;
    const customer = await user(Role.CUSTOMER, 'fh12-customer', phone);
    const tech = await user(Role.TECHNICIAN, 'fh12-tech');
    const actor = { id: sm.id, role: Role.SERVICE_MANAGER };
    const mine = await supportCase({ caseType: SupportCaseType.OTHER, caseScope: 'general', supportCategory: 'account_login', customerId: customer.id,
      createdByUserId: customer.id, assignedManagerId: sm.id, status: SupportCaseStatus.IN_REVIEW, requestId: randomUUID(), requestFingerprint: 'a'.repeat(64) });
    const view = await help.read(mine.id, actor);
    expect(view).toMatchObject({ person: { userId: customer.id, role: 'customer', signInMethods: ['password'], phoneVerified: false },
      actions: { passwordReset: { available: true, lastRequestedAt: null }, profileUpdate: { available: true, fields: ['fullName'] } }, history: [] });
    expect(JSON.stringify(view)).not.toContain(phone);
    expect(JSON.stringify(view)).not.toContain(customer.email);
    await expect(help.read(mine.id, { id: otherSm.id, role: Role.SERVICE_MANAGER })).rejects.toMatchObject({ response: { code: ErrorCodes.SUPPORT_CASE_NOT_OWNER } });

    // Two retries at once: the case row makes the second wait and answer with the first result.
    const requestId = randomUUID();
    const [first, second] = await Promise.all([1, 2].map(() => help.sendPasswordReset(mine.id, { requestId }, actor, '10.12.0.1')));
    expect(second).toEqual(first);
    expect(sent).toEqual([customer.email]);
    const dto = { requestId: randomUUID(), fullName: 'Nguyễn Văn An', reason: 'Khách báo gõ sai tên khi đăng ký' };
    const updated = await help.updateProfile(mine.id, dto, actor);
    expect(updated.person.fullName).toBe('Nguyễn Văn An');
    expect(updated.history.map((item: Any) => item.action)).toEqual(['PROFILE_UPDATED', 'PASSWORD_RESET_SENT']);
    expect(await help.updateProfile(mine.id, dto, actor)).toEqual(updated);
    expect(Number((await dbA.query(`SELECT count(*) AS n FROM notifications WHERE user_id = $1 AND reference_id::text = $2`, [customer.id, mine.id]))[0].n)).toBe(1);

    await dbA.query(`INSERT INTO technician_verifications (technician_id, status) VALUES ($1, 'verified')`, [tech.id]);
    const techCase = await supportCase({ caseType: SupportCaseType.OTHER, caseScope: 'general', supportCategory: 'profile_kyc', technicianId: tech.id,
      createdByUserId: tech.id, assignedManagerId: sm.id, status: SupportCaseStatus.IN_REVIEW, requestId: randomUUID(), requestFingerprint: 'b'.repeat(64) });
    expect((await help.read(techCase.id, actor)).actions.profileUpdate).toMatchObject({ available: false, reason: expect.any(String), fields: [] });
    await expect(help.updateProfile(techCase.id, { ...dto, requestId: randomUUID() }, actor)).rejects.toMatchObject({ response: { code: ErrorCodes.SUPPORT_ACTION_UNAVAILABLE } });

    // UAT 27/12: an admin acts on the account only while the case waits for the admin, not on any case.
    const admin = await user(Role.ADMIN, 'fh12-admin');
    const adminActor = { id: admin.id, role: Role.ADMIN };
    await expect(help.read(mine.id, adminActor)).rejects.toMatchObject({ response: { code: ErrorCodes.SUPPORT_CASE_NOT_OWNER } });
    await dbA.query(`UPDATE support_cases SET resolution_code = 'escalate_admin' WHERE id = $1`, [mine.id]);
    const adminView = await help.read(mine.id, adminActor);
    expect(adminView).toMatchObject({ person: { userId: customer.id, fullName: 'Nguyễn Văn An' }, actions: { passwordReset: { available: true } } });
    expect(JSON.stringify(adminView)).not.toContain(customer.email);
    const adminSend = await help.sendPasswordReset(mine.id, { requestId: randomUUID() }, adminActor, '10.12.0.2');
    expect(adminSend.sentTo).toEqual(expect.stringContaining('*'));
    expect(sent).toEqual([customer.email, customer.email]);
    const [adminAudit] = await dbA.query(
      `SELECT actor_role, after FROM audit_logs WHERE action = 'SUPPORT_ACCOUNT_PASSWORD_RESET_SENT' AND actor_user_id = $1`, [admin.id]);
    expect(adminAudit).toMatchObject({ actor_role: Role.ADMIN, after: { userId: customer.id } });
    // A locked account is the admin's to open first; the refusal says where, not "hand it to the admin".
    await dbA.query(`UPDATE users SET is_active = false WHERE id = $1`, [customer.id]);
    const lockedView = await help.read(mine.id, adminActor);
    expect(lockedView.actions.passwordReset).toMatchObject({ available: false, reason: expect.stringContaining('mở khóa') });
    expect(lockedView.actions.passwordReset.reason).not.toContain('chuyển quản trị viên');
    await dbA.query(`UPDATE users SET is_active = true WHERE id = $1`, [customer.id]);
    // Once answered (or closed by its manager) the admin is out again.
    await dbA.query(`UPDATE support_cases SET resolution_code = 'admin_responded' WHERE id = $1`, [mine.id]);
    await expect(help.sendPasswordReset(mine.id, { requestId: randomUUID() }, adminActor, '10.12.0.2'))
      .rejects.toMatchObject({ response: { code: ErrorCodes.SUPPORT_CASE_NOT_OWNER } });
    // A service manager who is not the owner still cannot use the admin door.
    await dbA.query(`UPDATE support_cases SET resolution_code = 'escalate_admin' WHERE id = $1`, [mine.id]);
    await expect(help.read(mine.id, { id: otherSm.id, role: Role.SERVICE_MANAGER })).rejects.toMatchObject({ response: { code: ErrorCodes.SUPPORT_CASE_NOT_OWNER } });
  }, 120000);

  it('L07: exact contact lookup, its audit, and the parent of support and warranty refs on real SQL', async () => {
    const { seedRbac } = load('database/seeds/seed-rbac.js');
    await seedRbac(dbA);
    const { ServiceManagerDirectoryService, SM_DIRECTORY_CONTACT_LOOKUP_ACTION } = load('modules/technicians/service-manager-directory.service.js');
    const { AuditLogService } = load('modules/audit-log/audit-log.service.js');
    const audit = new AuditLogService(dbA.getRepository(E.AuditLog));
    const directory = new ServiceManagerDirectoryService(dbA, audit);
    const digits = () => String(Math.floor(Math.random() * 1e8)).padStart(8, '0');
    const [a, b, c, t] = [digits(), digits(), digits(), digits()];
    const sm = await user(Role.SERVICE_MANAGER, 'l07-sm');
    const stored0 = await user(Role.CUSTOMER, 'l07-zero', `09${a}`);
    const stored84 = await user(Role.CUSTOMER, 'l07-84', `849${b}`);
    const storedPlus = await user(Role.CUSTOMER, 'l07-plus', `+849${c}`);
    const tech = await user(Role.TECHNICIAN, 'l07-tech', `09${t}`);
    await dbA.query('INSERT INTO technician_profiles (user_id) VALUES ($1)', [tech.id]); // the schedule needs a profile
    const auditRows = async (actorId: string) => (await dbA.query(
      'SELECT after FROM audit_logs WHERE action = $1 AND actor_user_id = $2 ORDER BY created_at, id', [SM_DIRECTORY_CONTACT_LOOKUP_ACTION, actorId])) as Any[];
    const ids = (result: Any) => result.data.map((row: Any) => row.id);

    // ---------------------------------------------------------------- exact phone, every stored form
    for (const phone of [`09${a}`, `+84 9${a.slice(0, 2)} ${a.slice(2, 5)} ${a.slice(5)}`, `849${a}`, `09${a.slice(0, 2)}.${a.slice(2, 5)}.${a.slice(5)}`]) {
      const found = await directory.contactLookup(sm.id, 'customer', { phone });
      expect(ids(found)).toEqual([stored0.id]);
      expect(found.meta).toMatchObject({ total: 1, match: 'phone' });
      expect(JSON.stringify(found)).not.toContain(`9${a}`);
    }
    expect(ids(await directory.contactLookup(sm.id, 'customer', { phone: `09${b}` }))).toEqual([stored84.id]);
    expect(ids(await directory.contactLookup(sm.id, 'customer', { phone: `+84 9${c}` }))).toEqual([storedPlus.id]);
    // The role is part of the lookup: a customer's number finds no technician, and the other way round.
    expect((await directory.contactLookup(sm.id, 'technician', { phone: `09${a}` })).meta.total).toBe(0);
    expect(ids(await directory.contactLookup(sm.id, 'technician', { phone: `09${t}` }))).toEqual([tech.id]);
    expect((await directory.contactLookup(sm.id, 'customer', { phone: `09${t}` })).meta.total).toBe(0);
    // A partial number is refused before anything is read or audited.
    const auditedSoFar = (await auditRows(sm.id)).length;
    for (const phone of [`09${a.slice(0, 4)}`, a.slice(-6), '0']) {
      await expect(directory.contactLookup(sm.id, 'customer', { phone })).rejects.toMatchObject({ status: 400 });
    }
    await expect(directory.contactLookup(sm.id, 'customer', { phone: `09${a}`, email: stored0.email })).rejects.toMatchObject({ status: 400 });
    expect((await auditRows(sm.id)).length).toBe(auditedSoFar);

    // ---------------------------------------------------------------- exact email, any case
    const byEmail = await directory.contactLookup(sm.id, 'customer', { email: `  ${String(stored0.email).toUpperCase()} ` });
    expect(ids(byEmail)).toEqual([stored0.id]);
    expect(byEmail.meta.match).toBe('email');
    expect(JSON.stringify(byEmail)).not.toContain(stored0.email);
    expect((await directory.contactLookup(sm.id, 'customer', { email: `x${stored0.email}` })).meta.total).toBe(0);

    // ---------------------------------------------------------------- audit: who, how, which, never the text searched
    const rows = await auditRows(sm.id);
    expect(rows.length).toBe(auditedSoFar + 2);
    expect(rows.at(-2).after).toEqual({ method: 'email', targetRole: 'customer', resultCount: 1, matchedIds: [stored0.id] });
    expect(rows.at(-1).after).toEqual({ method: 'email', targetRole: 'customer', resultCount: 0, matchedIds: [] });
    const auditText = JSON.stringify(rows);
    for (const secret of [a, b, c, t, String(stored0.email), String(stored0.email).split('@')[0]]) expect(auditText).not.toContain(secret);

    // ---------------------------------------------------------------- audit failure: 503, no rows, no audit row
    await dbA.query(`CREATE FUNCTION l07_fail_lookup_audit() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.action = 'SM_DIRECTORY_CONTACT_LOOKUP' THEN RAISE EXCEPTION 'synthetic audit failure'; END IF; RETURN NEW; END $$`);
    await dbA.query('CREATE TRIGGER l07_fail_lookup_audit BEFORE INSERT ON audit_logs FOR EACH ROW EXECUTE FUNCTION l07_fail_lookup_audit()');
    try {
      await expect(directory.contactLookup(sm.id, 'customer', { phone: `09${a}` })).rejects.toMatchObject({ status: 503 });
      expect((await auditRows(sm.id)).length).toBe(auditedSoFar + 2);
    } finally {
      await dbA.query('DROP TRIGGER IF EXISTS l07_fail_lookup_audit ON audit_logs');
      await dbA.query('DROP FUNCTION IF EXISTS l07_fail_lookup_audit()');
    }

    // ---------------------------------------------------------------- revoked while the lookup is recorded: withheld
    const late = await user(Role.SERVICE_MANAGER, 'l07-late');
    const revoking = {
      logWithManagerStrict: async (manager: Any, entry: Any) => {
        await audit.logWithManagerStrict(manager, entry);
        await dbB.query(`INSERT INTO user_scopes (user_id, permission_overrides) VALUES ($1, '{"user:read_all": false}'::jsonb)
          ON CONFLICT (user_id) DO UPDATE SET permission_overrides = EXCLUDED.permission_overrides`, [late.id]);
      },
    };
    await expect(new ServiceManagerDirectoryService(dbA, revoking).contactLookup(late.id, 'customer', { phone: `09${a}` }))
      .rejects.toMatchObject({ response: { code: ErrorCodes.RBAC_FORBIDDEN } });
    expect((await auditRows(late.id)).map((row: Any) => row.after.resultCount)).toEqual([1]);
    await expect(directory.contactLookup(late.id, 'customer', { phone: `09${a}` })).rejects.toMatchObject({ response: { code: ErrorCodes.RBAC_FORBIDDEN } });
    expect((await auditRows(late.id)).length).toBe(1);

    // ---------------------------------------------------------------- parent context of support and warranty refs
    const held = await order(stored0, new Date('2026-12-22T01:00:00Z'));
    const bookingOnly = await order(stored0, new Date('2026-12-22T02:00:00Z'));
    const reasonText = `Synthetic L07 free text ${randomUUID()}`;
    const orderCase = await supportCase({ customerId: stored0.id, serviceOrderId: held.id, bookingId: held.booking.id, reason: reasonText });
    const bookingCase = await supportCase({ customerId: stored0.id, bookingId: bookingOnly.booking.id, reason: reasonText });
    const generalCase = await supportCase({ customerId: stored0.id, reason: reasonText });
    const detail = await directory.customerDetail(sm.id, stored0.id);
    const refOf = (view: Any, id: string) => view.supportCases.find((ref: Any) => ref.id === id);
    expect(refOf(detail, orderCase.id)).toMatchObject({ code: null, reasonCode: null, context: {
      kind: 'order', orderMissing: false, bookingMissing: false,
      order: { id: held.id, code: held.code, status: 'accepted', serviceName: 'Synthetic repair' },
      booking: { id: held.booking.id, status: 'matched', serviceName: 'Synthetic repair' } } });
    expect(refOf(detail, bookingCase.id).context).toMatchObject({ kind: 'booking', order: null, booking: { id: bookingOnly.booking.id } });
    expect(refOf(detail, generalCase.id).context).toEqual({ kind: 'general', order: null, booking: null, orderMissing: false, bookingMissing: false });
    expect(JSON.stringify(detail)).not.toContain(reasonText);
    expect(detail.warrantyClaims).toEqual([]);
    // Without booking:read_all the booking parent is restricted and named nowhere; the order parent stays.
    const narrow = await user(Role.SERVICE_MANAGER, 'l07-narrow');
    await dbA.query(`INSERT INTO user_scopes (user_id, permission_overrides) VALUES ($1, '{"booking:read_all": false}'::jsonb)`, [narrow.id]);
    const narrowed = await directory.customerDetail(narrow.id, stored0.id);
    expect(refOf(narrowed, bookingCase.id).context).toEqual({ kind: 'restricted', order: null, booking: null, orderMissing: false, bookingMissing: false });
    expect(refOf(narrowed, orderCase.id).context).toMatchObject({ kind: 'order', order: { id: held.id }, booking: null });
    expect(refOf(narrowed, generalCase.id).context.kind).toBe('general');
    expect(JSON.stringify(narrowed.supportCases)).not.toContain(bookingOnly.booking.id);
    // The technician views read their warranty refs through the same parent joins.
    const techView = await directory.technicianDetail(sm.id, tech.id);
    expect(techView.warrantyClaims).toEqual([]);
    const schedule = await directory.technicianSchedule(sm.id, tech.id, { fromDate: '2026-12-21', days: 7 });
    expect(schedule.warrantyVisits).toEqual([]);
  });
});
