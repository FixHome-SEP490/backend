/**
 * SM R2 isolated PostgreSQL gate (gói SM-R2-1812: 01 "Cổng backend", 04 §3). Runs the real services on two independent
 * connection pools against a throwaway database created on the CI PostgreSQL (or a local disposable one) with EVERY
 * migration applied, then proves the R2 races with real row locks:
 *  1. BE-02: two concurrent intakes of one order and type make exactly one case, each with its receipt.
 *  2. B01: customer acceptance against the manager withdrawing (one side wins, nothing half-written); acceptance
 *     against a technician chat message (no message lands once the thread is technician_replaced).
 *  3. D01: safety pause against completion in both orders for the online, cash and zero-charge paths; pause replay;
 *     a finished order is UNAVAILABLE.
 *  4. C06: two concurrent follow-ups make one case (uq_support_cases_open_follow_up backs the parent lock).
 * Only money bookkeeping that is not part of these races (financial dues, cash payment row) and the CLOSE_FOR_REBOOK
 * eligibility rules (covered by their own specs) are stubbed. Never connects to a shared or remote database.
 */
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { Client } from 'pg';
import { DataSource } from 'typeorm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AccountStatus, BookingStatus, PaymentStatus, Role, ServiceOrderStatus, ServicePricingMode, SupportCaseStatus, SupportCaseType } from '../src/shared/enums';

const runtimeRequire = createRequire(resolve('package.json'));
const load = (path: string) => runtimeRequire(`./dist/${path}`);
const enabled = process.env.SM_R2_ISOLATED_PG === '1';

type Any = any; // eslint-disable-line @typescript-eslint/no-explicit-any
type Code = { response?: { code?: string } };
const codeOf = (error: unknown) => (error as Code)?.response?.code ?? (error as { message?: string })?.message;

describe.skipIf(!enabled)('SM R2 isolated PostgreSQL gate', () => {
  const database = `fixhome_smr2_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
  let admin: Client;
  let dbA: DataSource;
  let dbB: DataSource;
  let probe: Client;
  const E: Record<string, Any> = {};
  const S: Record<string, Any> = {};
  const credentials = {
    host: process.env.DATABASE_HOST || '127.0.0.1',
    port: Number(process.env.DATABASE_PORT || 5432),
    user: process.env.DATABASE_USER || 'postgres',
    password: process.env.DATABASE_PASSWORD || 'postgres',
  };

  beforeAll(async () => {
    if (!['127.0.0.1', 'localhost'].includes(credentials.host) || process.env.DATABASE_SSL === 'true') {
      throw new Error('Refusing SM R2 PG gate outside a disposable localhost/CI PostgreSQL');
    }
    if (['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY'].some(key => Boolean(process.env[key]))) {
      throw new Error('Refusing SM R2 PG gate when external Supabase configuration is present');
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
    for (const name of ['SupportCaseIntakeReceipts1797800000000', 'SupportCaseRebookProposals1797900000000',
      'SupportCaseParent1798300000000', 'SupportCaseSafetyPauses1798400000000', 'SupportCaseAdminResponses1798500000000']) {
      expect(await dbA.query('SELECT 1 FROM migrations WHERE name = $1', [name])).toHaveLength(1);
    }
    dbB = await new DataSource(options).initialize();
    probe = new Client({ ...credentials, database });
    await probe.connect();

    Object.assign(E, {
      User: load('modules/users/entities/user.entity.js').User,
      Category: load('modules/categories/entities/category.entity.js').ServiceCategory,
      Service: load('modules/services/entities/service.entity.js').Service,
      Address: load('modules/users/entities/address.entity.js').Address,
      Booking: load('modules/bookings/entities/booking.entity.js').Booking,
      ServiceOrder: load('modules/service-orders/entities/service-order.entity.js').ServiceOrder,
      Assignment: load('modules/service-orders/entities/technician-assignment.entity.js').TechnicianAssignment,
      Invoice: load('modules/service-orders/entities/invoice.entity.js').Invoice,
      History: load('modules/service-orders/entities/order-status-history.entity.js').OrderStatusHistory,
      AuditLog: load('modules/audit-log/entities/audit-log.entity.js').AuditLog,
      ...load('modules/support-cases/entities/index.js'),
    });
    const { AuditLogService } = load('modules/audit-log/audit-log.service.js');
    const rbac = { hasPermission: async () => true };
    const moduleRef = { get: () => rbac };
    // CLOSE_FOR_REBOOK eligibility has its own specs; here the race and the real writes are what is under test.
    const assignments = { interruptionOptions: async () => ({ actions: { CLOSE_FOR_REBOOK: { allowed: true } } }) };
    for (const [key, db] of [['A', dbA], ['B', dbB]] as const) {
      const audit = new AuditLogService(db.getRepository(E.AuditLog));
      S[`rebook${key}`] = new (load('modules/technician-assignment/rebook-proposal.service.js').RebookProposalService)(db, audit, assignments, moduleRef);
      S[`chat${key}`] = new (load('modules/support-cases/chat/support-case-chat.service.js').SupportCaseChatService)(db);
      S[`pause${key}`] = new (load('modules/support-cases/safety-pause.service.js').SafetyPauseService)(db, audit, moduleRef);
      S[`cases${key}`] = new (load('modules/support-cases/support-cases.service.js').SupportCasesService)(
        db.getRepository(E.SupportCase), db.getRepository(E.Booking), db.getRepository(E.ServiceOrder), db.getRepository(E.Invoice),
        null, db.getRepository(E.Assignment), audit, moduleRef);
      S[`audit${key}`] = audit;
      // The real completion gates; only the dues and the cash payment row (bookkeeping outside this race) are stubbed.
      const finance = Object.create(load('modules/finance/finance.service.js').FinanceService.prototype);
      Object.assign(finance, { dataSource: db, auditLogService: audit, configService: { getInt: async () => 0 },
        ensureFinancialDues: async () => undefined, ensureCashPayment: async () => undefined });
      S[`finance${key}`] = finance;
    }
    S.openCaseFromOrder = load('modules/support-cases/manager-intake.js').openCaseFromOrder;
  }, 300000);

  afterAll(async () => {
    await probe?.end().catch(() => undefined);
    if (dbB?.isInitialized) await dbB.destroy();
    if (dbA?.isInitialized) await dbA.destroy();
    if (admin) {
      await admin.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`).catch(() => undefined);
      await admin.end().catch(() => undefined);
    }
  }, 60000);

  /** Resolves once `count` sessions of this database wait on a row lock. */
  async function lockWaiters(count: number): Promise<void> {
    for (let i = 0; i < 200; i++) {
      const [{ n }] = (await probe.query(
        "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = $1 AND wait_event_type = 'Lock'", [database])).rows;
      if (n >= count) return;
      await new Promise(done => setTimeout(done, 25));
    }
    throw new Error(`Expected ${count} lock waiter(s)`);
  }

  /** Holds a row lock on a third connection until release() — the doorway that fixes who queues first. */
  async function hold(table: string, id: string) {
    const client = new Client({ ...credentials, database });
    await client.connect();
    await client.query('BEGIN');
    await client.query(`SELECT 1 FROM ${table} WHERE id = $1 FOR UPDATE`, [id]);
    return { release: async () => { await client.query('COMMIT'); await client.end(); } };
  }

  async function user(role: Role, name: string): Promise<Any> {
    return dbA.getRepository(E.User).save({ email: `${name}-${randomUUID()}@smr2.invalid`, passwordHash: 'synthetic', fullName: `Synthetic ${name}`,
      role, status: AccountStatus.ACTIVE, isActive: true });
  }

  /** One customer, one technician on an order, one manager owning an in-review case on it. */
  async function scenario(options: { orderStatus?: ServiceOrderStatus; caseType?: SupportCaseType; withCase?: boolean;
    grandTotal?: number } = {}) {
    const [customer, technician, manager, manager2] = await Promise.all([
      user(Role.CUSTOMER, 'customer'), user(Role.TECHNICIAN, 'technician'), user(Role.SERVICE_MANAGER, 'sm'), user(Role.SERVICE_MANAGER, 'sm2')]);
    const category = await dbA.getRepository(E.Category).save({ name: 'Synthetic', code: `CAT-${randomUUID()}`, isActive: true });
    const service = await dbA.getRepository(E.Service).save({ name: 'Synthetic repair', code: `SVC-${randomUUID()}`, categoryId: category.id,
      isActive: true, pricingMode: ServicePricingMode.FIXED_PRICE, fixedPrice: 0 });
    const address = await dbA.getRepository(E.Address).save({ userId: customer.id, line1: 'Synthetic', province: 'Hà Nội', district: 'Ba Đình',
      lat: 21.03, lng: 105.85 });
    const booking = await dbA.getRepository(E.Booking).save({ customerId: customer.id, serviceId: service.id, addressId: address.id,
      serviceNameSnapshot: service.name, description: 'Synthetic', status: BookingStatus.MATCHED, bookingMode: 'scheduled', slot: 'morning',
      latitudeSnapshot: 21.03, longitudeSnapshot: 105.85, preferredStartAt: new Date('2030-10-15T01:00:00Z'),
      preferredEndAt: new Date('2030-10-15T05:00:00Z'), pricingModeSnapshot: ServicePricingMode.FIXED_PRICE, fixedUnitPriceSnapshot: 0 });
    const status = options.orderStatus ?? ServiceOrderStatus.UNDER_REPAIR;
    const order = await dbA.getRepository(E.ServiceOrder).save({ bookingId: booking.id, code: `SMR2-${randomUUID().slice(0, 8)}`, status,
      paymentStatus: PaymentStatus.UNPAID, completionRequestedAt: status === ServiceOrderStatus.UNDER_REPAIR ? new Date() : null });
    const assignment = await dbA.getRepository(E.Assignment).save({ serviceOrderId: order.id, technicianId: technician.id, isActive: true });
    const total = options.grandTotal ?? 300000;
    const invoice = await dbA.getRepository(E.Invoice).save({ serviceOrderId: order.id, laborTotal: total, partsTotal: 0, fixHomePartsTotal: 0,
      technicianPartsTotal: 0, technicianPartWarrantyFeeTotal: 0, shippingFee: 0, grandTotal: total, commissionBase: 'labor',
      commissionRateSnapshot: 0, commissionAmount: 0, paymentStatus: PaymentStatus.UNPAID, issuedAt: new Date() });
    const supportCase = options.withCase === false ? null : await dbA.getRepository(E.SupportCase).save({
      caseType: options.caseType ?? SupportCaseType.TECHNICIAN_REPLACEMENT, status: SupportCaseStatus.IN_REVIEW,
      bookingId: booking.id, serviceOrderId: order.id, customerId: customer.id, technicianId: technician.id,
      createdByUserId: customer.id, assignedManagerId: manager.id, reason: 'Synthetic case reason', workflowVersion: 0,
      holdCompletion: false, isUrgent: false });
    return { customer, technician, manager, manager2, booking, order, assignment, invoice, supportCase };
  }

  const smActor = (s: { manager: { id: string } }) => ({ id: s.manager.id, role: Role.SERVICE_MANAGER });
  const reread = (entity: Any, id: string) => dbA.getRepository(entity).findOneByOrFail({ id });

  // ---------------------------------------------------------------- 1. BE-02
  it('BE-02: two concurrent intakes of one order and type make exactly one case, and both get its receipt', async () => {
    const s = await scenario({ withCase: false });
    const dto = (requestId: string) => ({ serviceOrderId: s.order.id, caseType: SupportCaseType.QUALITY, contactSource: 'customer_call',
      reason: 'Khách gọi báo chất lượng sửa chưa đạt', requestId });
    const [one, two] = [randomUUID(), randomUUID()];
    const blocker = await hold('bookings', s.booking.id);
    const first = S.openCaseFromOrder(dbA.manager, S.auditA, dto(one), smActor(s));
    await lockWaiters(1);
    const second = S.openCaseFromOrder(dbB.manager, S.auditB, dto(two), { id: s.manager2.id, role: Role.SERVICE_MANAGER });
    await lockWaiters(2);
    await blocker.release();
    const [a, b] = await Promise.all([first, second]);
    expect(a).toEqual({ caseId: a.caseId, reusedReason: null });
    expect(b).toEqual({ caseId: a.caseId, reusedReason: 'open_case' });
    expect(await dbA.getRepository(E.SupportCase).countBy({ serviceOrderId: s.order.id, caseType: SupportCaseType.QUALITY })).toBe(1);
    expect((await dbA.getRepository(E.SupportCaseIntakeReceipt).find({ where: [{ requestId: one }, { requestId: two }] }))
      .map((r: Any) => [r.caseId, r.outcome]).sort()).toEqual([[a.caseId, 'created'], [a.caseId, 'open_case']]);
    // The same request id, concurrently, answers the same receipt and creates nothing.
    const same = await Promise.all([S.openCaseFromOrder(dbA.manager, S.auditA, dto(one), smActor(s)),
      S.openCaseFromOrder(dbB.manager, S.auditB, dto(one), smActor(s))]);
    expect(same).toEqual([{ caseId: a.caseId, reusedReason: 'request_replay' }, { caseId: a.caseId, reusedReason: 'request_replay' }]);
    expect(await dbA.getRepository(E.SupportCaseIntakeReceipt).countBy({ caseId: a.caseId })).toBe(2);
  }, 60000);

  // ---------------------------------------------------------------- 2. B01
  async function proposed() {
    const s = await scenario({ orderStatus: ServiceOrderStatus.ACCEPTED });
    const proposal = (await S.rebookA.propose(s.supportCase!.id, { commandId: randomUUID(), expectedVersion: 0,
      publicReason: 'Đổi kỹ thuật viên khác cho khách' }, smActor(s))).receipt;
    return { ...s, proposalId: proposal.proposalId as string };
  }
  const accept = (svc: Any, s: Any) => svc.accept(s.supportCase.id, s.proposalId, { commandId: randomUUID(), expectedVersion: 1 },
    { id: s.customer.id, role: Role.CUSTOMER });
  const withdraw = (svc: Any, s: Any) => svc.withdraw(s.supportCase.id, s.proposalId, { commandId: randomUUID(), expectedVersion: 1 }, smActor(s));

  it('B01: acceptance queued before a withdrawal wins; the withdrawal is told to reload and writes nothing', async () => {
    const s = await proposed();
    const blocker = await hold('support_cases', s.supportCase!.id);
    const accepted = accept(S.rebookA, s);
    await lockWaiters(1);
    const withdrawn = withdraw(S.rebookB, s).catch((error: unknown) => error);
    await lockWaiters(2);
    await blocker.release();
    expect((await accepted).receipt).toMatchObject({ kind: 'REBOOK_ACCEPTED' });
    // The acceptance moved the case version, so the manager's withdrawal is a stale read: reload, never a half write.
    expect(codeOf(await withdrawn)).toBe('SUPPORT_CASE_VERSION_CHANGED');
    expect(await reread(E.SupportCaseRebookProposal, s.proposalId)).toMatchObject({ status: 'ACCEPTED', version: 2 });
    expect(await reread(E.ServiceOrder, s.order.id)).toMatchObject({ status: ServiceOrderStatus.CANCELLED });
    expect(await reread(E.Assignment, s.assignment.id)).toMatchObject({ isActive: false });
    expect(await reread(E.SupportCase, s.supportCase!.id)).toMatchObject({ status: SupportCaseStatus.IN_REVIEW, workflowVersion: 2 });
  }, 60000);

  it('B01: a withdrawal queued before an acceptance wins; the acceptance is unavailable and the order is untouched', async () => {
    const s = await proposed();
    const blocker = await hold('support_cases', s.supportCase!.id);
    const withdrawn = withdraw(S.rebookB, s);
    await lockWaiters(1);
    const accepted = accept(S.rebookA, s).catch((error: unknown) => error);
    await lockWaiters(2);
    await blocker.release();
    expect((await withdrawn).receipt).toMatchObject({ kind: 'REBOOK_WITHDRAWN' });
    expect(codeOf(await accepted)).toBe('SUPPORT_ACTION_UNAVAILABLE');
    expect(await reread(E.SupportCaseRebookProposal, s.proposalId)).toMatchObject({ status: 'INVALIDATED', invalidatedReason: 'MANAGER_WITHDREW' });
    expect(await reread(E.ServiceOrder, s.order.id)).toMatchObject({ status: ServiceOrderStatus.ACCEPTED });
    expect(await reread(E.Assignment, s.assignment.id)).toMatchObject({ isActive: true });
    expect(await dbA.getRepository(E.History).countBy({ serviceOrderId: s.order.id })).toBe(0);
  }, 60000);

  const techSend = (svc: Any, s: Any, text: string) => svc.send(s.supportCase.id, 'technician', { id: s.technician.id, role: Role.TECHNICIAN },
    { content: text, clientMessageId: randomUUID() });

  it('B01: acceptance before a technician message leaves the thread technician_replaced; nothing lands after it', async () => {
    const s = await proposed();
    const blocker = await hold('support_cases', s.supportCase!.id);
    const accepted = accept(S.rebookA, s);
    await lockWaiters(1);
    const sent = techSend(S.chatB, s, 'Tôi vẫn đang trên đường').catch((error: unknown) => error);
    await lockWaiters(2);
    await blocker.release();
    await accepted;
    const refused = await sent as Any;
    expect(refused?.response?.code).toBe('SUPPORT_CHAT_READ_ONLY');
    expect(JSON.stringify(refused.response)).toContain('technician_replaced');
    expect(await dbA.getRepository(E.SupportCaseMessage).countBy({ caseId: s.supportCase!.id, channel: 'technician' })).toBe(0);
  }, 60000);

  it('B01: a technician message before acceptance is kept and dated before it; the next one is refused', async () => {
    const s = await proposed();
    const blocker = await hold('support_cases', s.supportCase!.id);
    const sent = techSend(S.chatB, s, 'Tôi vẫn đang trên đường');
    await lockWaiters(1);
    const accepted = accept(S.rebookA, s);
    await lockWaiters(2);
    await blocker.release();
    await sent;
    await accepted;
    const [message] = await dbA.getRepository(E.SupportCaseMessage).findBy({ caseId: s.supportCase!.id, channel: 'technician' });
    const proposal = await reread(E.SupportCaseRebookProposal, s.proposalId);
    expect(message.createdAt.getTime()).toBeLessThanOrEqual(proposal.decidedAt.getTime());
    expect(codeOf(await techSend(S.chatA, s, 'Tin sau khi khách đồng ý').catch((e: unknown) => e))).toBe('SUPPORT_CHAT_READ_ONLY');
    expect(await dbA.getRepository(E.SupportCaseMessage).countBy({ caseId: s.supportCase!.id, channel: 'technician' })).toBe(1);
  }, 60000);

  // ---------------------------------------------------------------- 3. D01
  type Path = 'online' | 'cash' | 'zero';
  /** One real completion gate per payment kind, each in its own transaction on the given pool. */
  async function complete(path: Path, key: 'A' | 'B', s: Any) {
    const finance = S[`finance${key}`];
    const db = key === 'A' ? dbA : dbB;
    if (path === 'zero') return finance.confirmNoChargeInvoice(s.invoice.id, { id: s.customer.id, role: Role.CUSTOMER });
    return db.transaction(async (manager: Any) => {
      const invoice = await manager.findOneByOrFail(E.Invoice, { id: s.invoice.id });
      if (path === 'online') return finance.markInvoicePaidOnline(manager, invoice, s.customer.id, new Date());
      // The cash command locks the order before applying the confirmed cash.
      const order = await manager.findOneOrFail(E.ServiceOrder, { where: { id: s.order.id }, lock: { mode: 'pessimistic_write' } });
      return finance.applyConfirmedCash(manager, { order, invoice, settlement: {}, actor: { id: s.technician.id, role: Role.TECHNICIAN }, now: new Date() });
    });
  }
  const pause = (key: 'A' | 'B', s: Any, commandId = randomUUID()) => S[`pause${key}`].pause(s.supportCase.id,
    { commandId, expectedVersion: 0, reason: 'Khách báo mùi khét, chờ kiểm tra an toàn' }, smActor(s));

  for (const path of ['online', 'cash', 'zero'] as const) {
    const total = path === 'zero' ? 0 : 300000;

    it(`D01 ${path}: pause first (completion queued behind it) — money recorded, completion held`, async () => {
      const s = await scenario({ grandTotal: total });
      // The pause takes the order lock, then waits on the case; the completion queues on the order behind it.
      const blocker = await hold('support_cases', s.supportCase!.id);
      const paused = pause('A', s);
      await lockWaiters(1);
      const completed = complete(path, 'B', s);
      await lockWaiters(2);
      await blocker.release();
      expect((await paused).receipt).toMatchObject({ kind: 'SAFETY_PAUSED' });
      await completed;
      expect(await reread(E.ServiceOrder, s.order.id)).toMatchObject({ status: ServiceOrderStatus.UNDER_REPAIR, paymentStatus: PaymentStatus.PAID, completedAt: null });
      expect(await reread(E.Invoice, s.invoice.id)).toMatchObject({ paymentStatus: PaymentStatus.PAID });
      expect(await dbA.getRepository(E.History).countBy({ serviceOrderId: s.order.id, toStatus: ServiceOrderStatus.COMPLETED })).toBe(0);
    }, 60000);

    it(`D01 ${path}: completion first (pause queued behind it) — order completed, pause UNAVAILABLE and not recorded`, async () => {
      const s = await scenario({ grandTotal: total });
      const blocker = await hold('service_orders', s.order.id);
      const completed = complete(path, 'B', s);
      await lockWaiters(1);
      const paused = pause('A', s).catch((error: unknown) => error);
      await lockWaiters(2);
      await blocker.release();
      await completed;
      expect(codeOf(await paused)).toBe('SUPPORT_ACTION_UNAVAILABLE');
      expect(await reread(E.ServiceOrder, s.order.id)).toMatchObject({ status: ServiceOrderStatus.COMPLETED });
      expect(await dbA.getRepository(E.SupportCaseSafetyPause).countBy({ caseId: s.supportCase!.id })).toBe(0);
      expect(await reread(E.SupportCase, s.supportCase!.id)).toMatchObject({ workflowVersion: 0 });
    }, 60000);
  }

  it('D01: concurrent replays of one pause record one pause; a finished order is UNAVAILABLE', async () => {
    const s = await scenario();
    const commandId = randomUUID();
    const [a, b] = await Promise.all([pause('A', s, commandId), pause('B', s, commandId)]);
    expect([a.replayed, b.replayed].sort()).toEqual([false, true]);
    expect(a.receipt.pauseId).toBe(b.receipt.pauseId);
    expect(await dbA.getRepository(E.SupportCaseSafetyPause).countBy({ caseId: s.supportCase!.id })).toBe(1);
    for (const status of [ServiceOrderStatus.COMPLETED, ServiceOrderStatus.CANCELLED]) {
      const done = await scenario();
      await dbA.getRepository(E.ServiceOrder).update(done.order.id, { status, ...(status === ServiceOrderStatus.COMPLETED ? { completedAt: new Date() } : {}) });
      expect(codeOf(await pause('A', done).catch((e: unknown) => e))).toBe('SUPPORT_ACTION_UNAVAILABLE');
      expect(await dbA.getRepository(E.SupportCaseSafetyPause).countBy({ caseId: done.supportCase!.id })).toBe(0);
    }
  }, 60000);

  // ---------------------------------------------------------------- 4. C06
  it('C06: two concurrent follow-ups of one closed case make one case', async () => {
    const s = await scenario({ orderStatus: ServiceOrderStatus.COMPLETED, caseType: SupportCaseType.QUALITY });
    await dbA.getRepository(E.ServiceOrder).update(s.order.id, { completedAt: new Date() });
    await dbA.getRepository(E.SupportCase).update(s.supportCase!.id, { status: SupportCaseStatus.RESOLVED, resolvedAt: new Date(),
      resolutionCode: 'no_action', resolutionReason: 'Đã xử lý xong cho khách' });
    const actor = { id: s.customer.id, role: Role.CUSTOMER };
    const dto = (commandId: string) => ({ commandId, caseType: SupportCaseType.QUALITY, reason: 'Sau khi sửa vẫn còn lỗi cũ' });
    const blocker = await hold('support_cases', s.supportCase!.id);
    const first = S.casesA.openFollowUp(s.supportCase!.id, dto(randomUUID()), actor);
    await lockWaiters(1);
    const second = S.casesB.openFollowUp(s.supportCase!.id, dto(randomUUID()), actor);
    await lockWaiters(2);
    await blocker.release();
    const [a, b] = await Promise.all([first, second]);
    expect(a.case.id).toBe(b.case.id);
    expect([a.case.reused, b.case.reused].sort()).toEqual([false, true]);
    expect(await dbA.getRepository(E.SupportCase).countBy({ parentCaseId: s.supportCase!.id })).toBe(1);
    // Without the parent lock the partial unique index still refuses a second open follow-up.
    const raw = (status: string) => dbA.query(`INSERT INTO support_cases (case_type, status, reason, parent_case_id, created_by_user_id, customer_id)
      VALUES ('quality', $1, 'Thêm một yêu cầu', $2, $3, $3)`, [status, s.supportCase!.id, s.customer.id]);
    await expect(raw('open')).rejects.toMatchObject({ driverError: { code: '23505', constraint: 'uq_support_cases_open_follow_up' } });
  }, 60000);
});
