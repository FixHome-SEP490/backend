/**
 * V3 C isolated PostgreSQL gate (technician stops cooperating, asks to come back). Runs the real services on two
 * independent connection pools against a throwaway database created on the CI PostgreSQL with EVERY migration applied:
 *  1. migrations: five tables with RLS, three config keys (exit off, reserve 0, no real hold), two permissions, and the
 *     migration's own grant replayed once the seeded roles exist (as on DEV): exactly three role/permission pairs;
 *  2. exit first, work after: a work-handing transaction that locks the User row and asks technicianEligibility is refused;
 *     the warranty hand-over list leaves the technician out;
 *  3. work first, exit after: a job taken while the exit waits on the User lock makes the preview stale; the next preview
 *     counts it and the confirmation succeeds with it as an old obligation;
 *  4. receipt replay, and two concurrent confirmations with different request ids (one exit only);
 *  5. two managers deciding the same return request at once: one wins, the other gets COOPERATION_VERSION_CHANGED.
 * Written for CI; never connects to a shared or remote database.
 */
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { Client } from 'pg';
import { DataSource } from 'typeorm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AccountStatus, BookingStatus, PaymentStatus, Role, ServiceOrderStatus, ServicePricingMode, VerificationStatus } from '../src/shared/enums';

const runtimeRequire = createRequire(resolve('package.json'));
const load = (path: string) => runtimeRequire(`./dist/${path}`);
const enabled = process.env.TECHNICIAN_COOPERATION_ISOLATED_PG === '1';

type Any = any; // eslint-disable-line @typescript-eslint/no-explicit-any
const codeOf = (error: unknown) => (error as { response?: { code?: string } })?.response?.code ?? (error as { message?: string })?.message;

describe.skipIf(!enabled)('V3 C technician cooperation isolated PostgreSQL gate', () => {
  const database = `fixhome_coop_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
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
      throw new Error('Refusing technician cooperation PG gate outside a disposable localhost/CI PostgreSQL');
    }
    if (['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY'].some(key => Boolean(process.env[key]))) {
      throw new Error('Refusing technician cooperation PG gate when external Supabase configuration is present');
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
      AuditLog: load('modules/audit-log/entities/audit-log.entity.js').AuditLog,
      WarrantyClaim: load('modules/service-orders/entities/warranty-claim.entity.js').WarrantyClaim,
      WarrantyVisit: load('modules/service-orders/entities/warranty-visit.entity.js').WarrantyVisit,
      Cooperation: load('modules/technician-cooperation/entities/technician-cooperation.entity.js').TechnicianCooperation,
      Episode: load('modules/technician-cooperation/entities/technician-exit-episode.entity.js').TechnicianExitEpisode,
      Reserve: load('modules/technician-cooperation/entities/technician-security-reserve.entity.js').TechnicianSecurityReserve,
      Wallet: load('modules/wallet/entities/wallet.entity.js').Wallet,
      Coverage: load('modules/service-orders/entities/warranty-coverage.entity.js').WarrantyCoverage,
    });
    const { AuditLogService } = load('modules/audit-log/audit-log.service.js');
    const { TechnicianCooperationService } = load('modules/technician-cooperation/technician-cooperation.service.js');
    for (const [key, db] of [['A', dbA], ['B', dbB]] as const) {
      S[`coop${key}`] = new TechnicianCooperationService(db, new AuditLogService(db.getRepository(E.AuditLog)));
    }
    S.eligibility = load('modules/bookings/technician-eligibility.js');
    const { WarrantyClaimsManagerService } = load('modules/service-orders/warranty-claims-manager.service.js');
    S.warranty = new WarrantyClaimsManagerService(dbA.getRepository(E.WarrantyClaim), dbA.getRepository(E.WarrantyVisit),
      dbA.getRepository(E.User), null, null, null, dbA, null);
    await dbA.query(`UPDATE system_configs SET value = 'on' WHERE key = 'technician.cooperation_exit_enabled'`);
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

  async function lockWaiters(count: number): Promise<void> {
    for (let i = 0; i < 200; i++) {
      const [{ n }] = (await probe.query(
        "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = $1 AND wait_event_type = 'Lock'", [database])).rows;
      if (n >= count) return;
      await new Promise(done => setTimeout(done, 25));
    }
    throw new Error(`Expected ${count} lock waiter(s)`);
  }

  async function user(role: Role, name: string): Promise<Any> {
    return dbA.getRepository(E.User).save({ email: `${name}-${randomUUID()}@coop.invalid`, passwordHash: 'synthetic', fullName: `Synthetic ${name}`,
      role, status: AccountStatus.ACTIVE, isActive: true });
  }

  /** An accepted order of a new customer, not yet assigned. */
  async function order(): Promise<Any> {
    const customer = await user(Role.CUSTOMER, 'customer');
    const category = await dbA.getRepository(E.Category).save({ name: 'Synthetic', code: `CAT-${randomUUID()}`, isActive: true });
    const service = await dbA.getRepository(E.Service).save({ name: 'Synthetic repair', code: `SVC-${randomUUID()}`, categoryId: category.id,
      isActive: true, pricingMode: ServicePricingMode.FIXED_PRICE, fixedPrice: 0 });
    const address = await dbA.getRepository(E.Address).save({ userId: customer.id, line1: 'Synthetic', province: 'Hà Nội', district: 'Ba Đình',
      lat: 21.03, lng: 105.85 });
    const booking = await dbA.getRepository(E.Booking).save({ customerId: customer.id, serviceId: service.id, addressId: address.id,
      serviceNameSnapshot: service.name, description: 'Synthetic', status: BookingStatus.MATCHED, bookingMode: 'scheduled', slot: 'morning',
      latitudeSnapshot: 21.03, longitudeSnapshot: 105.85, preferredStartAt: new Date('2030-10-15T01:00:00Z'),
      preferredEndAt: new Date('2030-10-15T05:00:00Z'), pricingModeSnapshot: ServicePricingMode.FIXED_PRICE, fixedUnitPriceSnapshot: 0 });
    return dbA.getRepository(E.ServiceOrder).save({ bookingId: booking.id, code: `COOP-${randomUUID().slice(0, 8)}`,
      status: ServiceOrderStatus.ACCEPTED, paymentStatus: PaymentStatus.UNPAID });
  }

  const exitNow = async (technicianId: string, svc = S.coopA, requestId = randomUUID()) => {
    const preview = await svc.preview(technicianId, { reasonCode: 'TEMPORARY_BREAK' });
    return svc.confirm(technicianId, { previewId: preview.previewId, acceptedPolicyVersion: preview.policyVersion, requestId });
  };

  it('migrations: five tables with RLS, safe config defaults and the two permissions', async () => {
    const [row] = await dbA.query(`SELECT
      (SELECT count(*)::int FROM pg_class WHERE relrowsecurity AND relname IN ('technician_cooperations','technician_exit_previews',
         'technician_exit_episodes','technician_security_reserves','technician_return_requests')) AS rls,
      (SELECT value FROM system_configs WHERE key = 'wallet.technician_cooperation_security_reserve_vnd') AS amount,
      (SELECT value FROM system_configs WHERE key = 'technician.cooperation_reserve_live') AS live,
      (SELECT count(*)::int FROM role_permissions rp JOIN roles r ON r.id = rp.role_id JOIN permissions p ON p.id = rp.permission_id
         WHERE p.code LIKE 'technician_cooperation:%') AS grants,
      (SELECT count(*)::int FROM permissions WHERE code LIKE 'technician_cooperation:%') AS permissions`);
    // Roles come from seed-rbac, not from migrations: a fresh database has none yet, so the grant finds no role here.
    expect(row).toEqual({ rls: 5, amount: '0', live: 'off', grants: 0, permissions: 2 });

    // DEV already holds the seeded system roles. Recreate that state, then replay the migration itself (idempotent)
    // so the assertion covers the migration's own grant and not the seed's.
    await dbA.query(`INSERT INTO roles (code, name, is_system) VALUES ('service_manager', 'Service Manager', true), ('admin', 'Admin', true)
      ON CONFLICT (code) DO NOTHING`);
    const migration = dbA.migrations.find((m: Any) => m.name === 'TechnicianCooperationPermissions1798800000002');
    expect(migration).toBeDefined();
    const runner = dbA.createQueryRunner();
    try {
      await migration!.up(runner);
      await migration!.up(runner);
    } finally {
      await runner.release();
    }
    const pairs = await dbA.query(`SELECT r.code AS role, p.code AS permission FROM role_permissions rp
      JOIN roles r ON r.id = rp.role_id JOIN permissions p ON p.id = rp.permission_id
      WHERE p.code LIKE 'technician_cooperation:%' ORDER BY 1, 2`);
    expect(pairs).toEqual([
      { role: 'admin', permission: 'technician_cooperation:read' },
      { role: 'service_manager', permission: 'technician_cooperation:decide' },
      { role: 'service_manager', permission: 'technician_cooperation:read' },
    ]);
  });

  it('exit first, work after: eligibility under the User lock refuses, and the warranty hand-over list leaves the technician out', async () => {
    const technician = await user(Role.TECHNICIAN, 'tech-exit-first');
    const { receipt, replayed } = await exitNow(technician.id);
    expect(replayed).toBe(false);
    expect(receipt.receiptNo).toMatch(/^EXIT-\d{4}-\d{6}$/);
    expect(receipt.reserve).toMatchObject({ state: 'NONE', amountVnd: 0, live: false, quoteStatus: 'NOT_APPLIED' });
    const result = await dbB.transaction(async (manager: Any) => {
      await manager.findOne(E.User, { where: { id: technician.id }, lock: { mode: 'pessimistic_read' } });
      return S.eligibility.technicianEligibility(manager, technician.id, { id: randomUUID(), visitGroupId: null });
    });
    expect(result).toEqual({ eligible: false, reason: S.eligibility.COOPERATION_EXITED_REASON });
    expect((await S.warranty.eligibleTechnicians()).data.map((r: Any) => r.id)).not.toContain(technician.id);
  }, 60000);

  it('work first, exit after: the job taken during the exit makes the preview stale, then counts as an old obligation', async () => {
    const technician = await user(Role.TECHNICIAN, 'tech-work-first');
    const work = await order();
    const preview = await S.coopA.preview(technician.id, { reasonCode: 'CHANGE_JOB' });
    expect(preview.obligations).toMatchObject({ activeOrders: 0 });
    // A work-handing transaction holds the User row (shared), as accept/assign do, and takes the job.
    const taker = new Client({ ...credentials, database });
    await taker.connect();
    await taker.query('BEGIN');
    await taker.query('SELECT 1 FROM users WHERE id = $1 FOR SHARE', [technician.id]);
    const confirming = S.coopB.confirm(technician.id, { previewId: preview.previewId, acceptedPolicyVersion: preview.policyVersion, requestId: randomUUID() })
      .catch((error: unknown) => error);
    await lockWaiters(1);
    await taker.query('INSERT INTO technician_assignments (service_order_id, technician_id, is_active) VALUES ($1, $2, true)', [work.id, technician.id]);
    await taker.query('COMMIT');
    await taker.end();
    expect(codeOf(await confirming)).toBe('COOPERATION_PREVIEW_STALE');
    expect(await dbA.getRepository(E.Episode).countBy({ technicianId: technician.id })).toBe(0);
    const { receipt } = await exitNow(technician.id, S.coopB);
    expect(receipt.obligationsAtConfirm).toMatchObject({ activeOrders: 1 });
    // The old job is untouched: still assigned and accepted.
    expect(await dbA.getRepository(E.Assignment).countBy({ serviceOrderId: work.id, technicianId: technician.id, isActive: true })).toBe(1);
  }, 60000);

  it('one requestId is one receipt; two different confirmations at once make one exit', async () => {
    const technician = await user(Role.TECHNICIAN, 'tech-replay');
    const preview = await S.coopA.preview(technician.id, { reasonCode: 'TEMPORARY_BREAK' });
    const requestId = randomUUID();
    const dto = (id: string) => ({ previewId: preview.previewId, acceptedPolicyVersion: preview.policyVersion, requestId: id });
    const [a, b] = await Promise.all([S.coopA.confirm(technician.id, dto(requestId)), S.coopB.confirm(technician.id, dto(requestId))]
      .map((p: Promise<Any>) => p.catch((error: unknown) => error)));
    // The second waits on the User lock, then finds the first's receipt: same receipt, nothing new.
    expect(a.receipt.receiptNo).toBe(b.receipt.receiptNo);
    expect([a.replayed, b.replayed].sort()).toEqual([false, true]);
    expect((await S.coopA.confirm(technician.id, dto(requestId))).replayed).toBe(true);

    const other = await user(Role.TECHNICIAN, 'tech-double');
    const p1 = await S.coopA.preview(other.id, { reasonCode: 'TEMPORARY_BREAK' });
    const results = await Promise.all([
      S.coopA.confirm(other.id, { previewId: p1.previewId, acceptedPolicyVersion: p1.policyVersion, requestId: randomUUID() }),
      S.coopB.confirm(other.id, { previewId: p1.previewId, acceptedPolicyVersion: p1.policyVersion, requestId: randomUUID() }),
    ].map((p: Promise<Any>) => p.catch((error: unknown) => error)));
    expect(results.filter((r: Any) => r?.receipt)).toHaveLength(1);
    expect(results.map(codeOf).filter(Boolean)).toEqual(['COOPERATION_ALREADY_EXITED']);
    expect(await dbA.getRepository(E.Episode).countBy({ technicianId: other.id })).toBe(1);
  }, 60000);

  it('two managers decide one return request at once: one wins, the other reloads', async () => {
    const technician = await user(Role.TECHNICIAN, 'tech-return');
    const [sm1, sm2] = await Promise.all([user(Role.SERVICE_MANAGER, 'sm1'), user(Role.SERVICE_MANAGER, 'sm2')]);
    await exitNow(technician.id);
    const { request } = await S.coopA.requestReturn(technician.id, { reason: 'Tôi đã sắp xếp được thời gian, muốn quay lại.', requestId: randomUUID() });
    const decide = (svc: Any, sm: Any, decision: string) => svc.decide(request.id,
      { decision, publicNote: decision === 'APPROVE' ? undefined : 'Cần bổ sung giấy tờ.', expectedVersion: request.version, commandId: randomUUID() },
      { id: sm.id, role: Role.SERVICE_MANAGER }).catch((error: unknown) => error);
    const [one, two] = await Promise.all([decide(S.coopA, sm1, 'APPROVE'), decide(S.coopB, sm2, 'REJECT')]);
    const winners = [one, two].filter((r: Any) => r?.request);
    expect(winners).toHaveLength(1);
    expect([one, two].map(codeOf).filter(Boolean)).toEqual(['COOPERATION_VERSION_CHANGED']);
    const cooperation = await dbA.getRepository(E.Cooperation).findOneByOrFail({ technicianId: technician.id });
    expect(cooperation.state).toBe(winners[0].request.status === 'APPROVED' ? 'ACTIVE' : 'EXITED');
  }, 60000);

  it('L06 (b): an answer to NEEDS_INFO races a rejection: one wins, and a guarded answer never becomes a new request', async () => {
    const technician = await user(Role.TECHNICIAN, 'tech-answer');
    const sm = await user(Role.SERVICE_MANAGER, 'sm-answer');
    const manager = { id: sm.id, role: Role.SERVICE_MANAGER };
    const { receipt } = await exitNow(technician.id);
    const { request } = await S.coopA.requestReturn(technician.id, { reason: 'Tôi đã sắp xếp được thời gian, muốn quay lại.', requestId: randomUUID() });
    const asked = await S.coopA.decide(request.id, { decision: 'NEEDS_INFO', publicNote: 'Cần bổ sung giấy tờ.', expectedVersion: 0, commandId: randomUUID() }, manager);
    expect(asked.request).toMatchObject({ status: 'NEEDS_INFO', version: 1 });
    const answer = { reason: 'Đã bổ sung giấy tờ theo yêu cầu của FixHome.', requestId: randomUUID(), episodeId: receipt.episodeId, expectedVersion: 1 };
    const [sent, rejected] = await Promise.all([
      S.coopA.requestReturn(technician.id, answer).catch((error: unknown) => error),
      S.coopB.decide(request.id, { decision: 'REJECT', publicNote: 'Chưa đạt yêu cầu.', expectedVersion: 1, commandId: randomUUID() }, manager)
        .catch((error: unknown) => error),
    ]);
    const rows = async () => dbA.query('SELECT id, status, version FROM technician_return_requests WHERE episode_id = $1', [receipt.episodeId]);
    const [row, ...more] = await rows();
    expect(more).toEqual([]);
    if ((sent as Any)?.request) {
      // The answer came first: the rejection was against the version before it and reloads.
      expect(codeOf(rejected)).toBe('COOPERATION_VERSION_CHANGED');
      expect(row).toMatchObject({ id: request.id, status: 'REQUESTED', version: 2 });
    } else {
      expect(codeOf(sent)).toBe('COOPERATION_VERSION_CHANGED');
      expect(row).toMatchObject({ id: request.id, status: 'REJECTED', version: 2 });
    }
    // Another exit is refused and writes nothing.
    const wrongExit = await S.coopA.requestReturn(technician.id, { ...answer, requestId: randomUUID(), episodeId: randomUUID(), expectedVersion: 2 })
      .catch((error: unknown) => error);
    expect(codeOf(wrongExit)).toBe('COOPERATION_VERSION_CHANGED');
    expect(await rows()).toHaveLength(1);
  }, 60000);

  it('L06 (b) review: an answer racing an approval lands first or gets a 409, and never reopens the exit', async () => {
    const technician = await user(Role.TECHNICIAN, 'tech-approve-race');
    const sm = await user(Role.SERVICE_MANAGER, 'sm-approve-race');
    const manager = { id: sm.id, role: Role.SERVICE_MANAGER };
    const { receipt } = await exitNow(technician.id);
    const { request } = await S.coopA.requestReturn(technician.id, { reason: 'Tôi đã sắp xếp được thời gian, muốn quay lại.', requestId: randomUUID() });
    await S.coopA.decide(request.id, { decision: 'NEEDS_INFO', publicNote: 'Cần bổ sung giấy tờ.', expectedVersion: 0, commandId: randomUUID() }, manager);
    const answer = {
      reason: 'Đã bổ sung giấy tờ theo yêu cầu của FixHome.', requestId: randomUUID(),
      episodeId: receipt.episodeId, returnRequestId: request.id, expectedVersion: 1,
    };
    const [sent, approved] = await Promise.all([
      S.coopA.requestReturn(technician.id, answer).catch((error: unknown) => error),
      S.coopB.decide(request.id, { decision: 'APPROVE', expectedVersion: 1, commandId: randomUUID() }, manager).catch((error: unknown) => error),
    ]);
    const rows = await dbA.query('SELECT id, status, version FROM technician_return_requests WHERE episode_id = $1', [receipt.episodeId]);
    expect(rows).toHaveLength(1);
    const [cooperation] = await dbA.query(
      'SELECT state, current_episode_id AS "currentEpisodeId" FROM technician_cooperations WHERE technician_id = $1', [technician.id]);
    if ((sent as Any)?.request) {
      expect(codeOf(approved)).toBe('COOPERATION_VERSION_CHANGED');
      expect(rows[0]).toMatchObject({ id: request.id, status: 'REQUESTED', version: 2 });
      expect(cooperation).toMatchObject({ state: 'EXITED', currentEpisodeId: receipt.episodeId });
    } else {
      expect(codeOf(sent)).toBe('COOPERATION_VERSION_CHANGED');
      expect(rows[0]).toMatchObject({ id: request.id, status: 'APPROVED', version: 2 });
      expect(cooperation).toMatchObject({ state: 'ACTIVE', currentEpisodeId: null });
      // Resending after the approval stays a 409 for the guarded app; nothing is written.
      const late = await S.coopA.requestReturn(technician.id, { ...answer, requestId: randomUUID() }).catch((error: unknown) => error);
      expect(codeOf(late)).toBe('COOPERATION_VERSION_CHANGED');
      expect(await dbA.query('SELECT id FROM technician_return_requests WHERE technician_id = $1', [technician.id])).toHaveLength(1);
    }
  }, 60000);

  it('L06 (b) review: the shown request id keeps an answer off a newer request that reached the same version', async () => {
    const technician = await user(Role.TECHNICIAN, 'tech-other-request');
    const sm = await user(Role.SERVICE_MANAGER, 'sm-other-request');
    const manager = { id: sm.id, role: Role.SERVICE_MANAGER };
    const { receipt } = await exitNow(technician.id);
    const a = (await S.coopA.requestReturn(technician.id, { reason: 'Tôi đã sắp xếp được thời gian, muốn quay lại.', requestId: randomUUID() })).request;
    await S.coopA.decide(a.id, { decision: 'NEEDS_INFO', publicNote: 'Cần bổ sung giấy tờ.', expectedVersion: 0, commandId: randomUUID() }, manager);
    await S.coopA.decide(a.id, { decision: 'REJECT', publicNote: 'Chưa đạt yêu cầu.', expectedVersion: 1, commandId: randomUUID() }, manager);
    const b = (await S.coopA.requestReturn(technician.id, { reason: 'Tôi gửi lại từ ứng dụng cũ, muốn quay lại.', requestId: randomUUID() })).request;
    await S.coopA.decide(b.id, { decision: 'NEEDS_INFO', publicNote: 'Cần bổ sung giấy tờ mới.', expectedVersion: 0, commandId: randomUUID() }, manager);
    const answerForA = {
      reason: 'Đã bổ sung giấy tờ theo yêu cầu của FixHome.', requestId: randomUUID(),
      episodeId: receipt.episodeId, returnRequestId: a.id, expectedVersion: 1,
    };
    const refused = await S.coopA.requestReturn(technician.id, answerForA).catch((error: unknown) => error);
    expect(codeOf(refused)).toBe('COOPERATION_VERSION_CHANGED');
    const byId = async () => Object.fromEntries((await dbA.query(
      'SELECT id, status, version FROM technician_return_requests WHERE episode_id = $1', [receipt.episodeId])).map((r: Any) => [r.id, r]));
    expect(await byId()).toMatchObject({ [a.id]: { status: 'REJECTED', version: 2 }, [b.id]: { status: 'NEEDS_INFO', version: 1 } });
    const [{ count }] = await dbA.query(
      "SELECT count(*)::int AS count FROM audit_logs WHERE action = 'TECHNICIAN_RETURN_REQUESTED' AND actor_user_id = $1", [technician.id]);
    expect(count).toBe(2);
    const answered = await S.coopA.requestReturn(technician.id, { ...answerForA, requestId: randomUUID(), returnRequestId: b.id });
    expect(answered.request).toMatchObject({ id: b.id, status: 'REQUESTED', version: 2 });
  }, 60000);

  it('review L06-1: two devices sending a first request with episodeId only: one wins, the other never reopens or overwrites it', async () => {
    const technician = await user(Role.TECHNICIAN, 'tech-episode-only');
    const sm = await user(Role.SERVICE_MANAGER, 'sm-episode-only');
    const { receipt } = await exitNow(technician.id);
    const send = (svc: Any, reason: string) => svc.requestReturn(technician.id, { reason, requestId: randomUUID(), episodeId: receipt.episodeId })
      .then((r: Any) => ({ ok: r }), (error: unknown) => ({ code: codeOf(error) }));
    const [one, two] = await Promise.all([
      send(S.coopA, 'Gửi từ điện thoại, tôi muốn quay lại hợp tác.'),
      send(S.coopB, 'Gửi từ máy tính bảng, tôi muốn quay lại hợp tác.'),
    ]);
    const outcomes = [one, two].map((o: Any) => o.ok ? 'ok' : o.code).sort();
    expect(outcomes).toEqual(['COOPERATION_VERSION_CHANGED', 'ok']);
    const rows = await dbA.query('SELECT id, status, version, reason FROM technician_return_requests WHERE episode_id = $1', [receipt.episodeId]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: 'REQUESTED', version: 0, reason: ((one as Any).ok ?? (two as Any).ok).request.reason });
    // Asked for more information, the open request is still never overwritten by a screen that showed none.
    await S.coopA.decide(rows[0].id, { decision: 'NEEDS_INFO', publicNote: 'Cần bổ sung giấy tờ.', expectedVersion: 0, commandId: randomUUID() },
      { id: sm.id, role: Role.SERVICE_MANAGER });
    expect((await send(S.coopA, 'Màn hình cũ, chưa thấy yêu cầu nào trước đó.') as Any).code).toBe('COOPERATION_VERSION_CHANGED');
    expect((await dbA.query('SELECT status, version FROM technician_return_requests WHERE episode_id = $1', [receipt.episodeId])))
      .toEqual([{ status: 'NEEDS_INFO', version: 1 }]);
  }, 60000);

  it('V6 COOP-03/02: an exit counts only its own orders (and late claims on them), never work taken after a return', async () => {
    const { readObligations } = load('modules/technician-cooperation/cooperation-reads.js');
    const technician = await user(Role.TECHNICIAN, 'tech-scope');
    const sm = await user(Role.SERVICE_MANAGER, 'sm-scope');
    const customerOf = async (orderId: string) => (await dbA.query(
      'SELECT b.customer_id AS id FROM service_orders o JOIN bookings b ON b.id = o.booking_id WHERE o.id = $1', [orderId]))[0].id;
    const before = await order();
    await dbA.query('INSERT INTO technician_assignments (service_order_id, technician_id, is_active) VALUES ($1, $2, true)', [before.id, technician.id]);
    const { receipt } = await exitNow(technician.id);
    const { request } = await S.coopA.requestReturn(technician.id, { reason: 'Tôi đã sắp xếp được thời gian, muốn quay lại.', requestId: randomUUID() });
    await S.coopA.decide(request.id, { decision: 'APPROVE', expectedVersion: request.version, commandId: randomUUID() }, { id: sm.id, role: Role.SERVICE_MANAGER });
    // Back at work: a new order after the return.
    const after = await order();
    await dbA.query('INSERT INTO technician_assignments (service_order_id, technician_id, is_active) VALUES ($1, $2, true)', [after.id, technician.id]);
    // A claim opened late on the old order counts for the old exit; one on the new order does not.
    for (const o of [before, after]) {
      await dbA.getRepository(E.WarrantyClaim).save({ serviceOrderId: o.id, customerId: await customerOf(o.id), technicianId: technician.id,
        description: 'Synthetic late claim' });
    }
    const confirmedAt = new Date(receipt.confirmedAt);
    expect(await readObligations(dbA.manager, technician.id, new Date(), confirmedAt)).toMatchObject({ activeOrders: 1, openClaims: 1 });
    expect(await readObligations(dbA.manager, technician.id)).toMatchObject({ activeOrders: 2, openClaims: 2 });
    // The old exit stays pending (its own order is not done), and a second run changes nothing.
    await S.coopA.reconcile(50);
    await S.coopA.reconcile(50);
    const [episode] = await dbA.query('SELECT obligations_cleared_at FROM technician_exit_episodes WHERE id = $1', [receipt.episodeId]);
    expect(episode.obligations_cleared_at).toBeNull();
  }, 60000);

  it('SM-07: the list of obligations always agrees with the counts, scoped to the exit, one row per warranty order', async () => {
    const technician = await user(Role.TECHNICIAN, 'tech-obligations');
    const other = await user(Role.TECHNICIAN, 'tech-other');
    const sm = await user(Role.SERVICE_MANAGER, 'sm-obligations');
    const customerOf = async (orderId: string) => (await dbA.query(
      'SELECT b.customer_id AS id FROM service_orders o JOIN bookings b ON b.id = o.booking_id WHERE o.id = $1', [orderId]))[0].id;
    const assign = (orderId: string, technicianId: string, active = true) => dbA.query(
      'INSERT INTO technician_assignments (service_order_id, technician_id, is_active) VALUES ($1, $2, $3)', [orderId, technicianId, active]);
    const claimOn = async (orderId: string, holder: string | null) => dbA.getRepository(E.WarrantyClaim).save({ serviceOrderId: orderId,
      customerId: await customerOf(orderId), technicianId: holder, description: 'Synthetic claim' });
    const cover = (orderId: string, days: number, status: string) => dbA.getRepository(E.Coverage).save({ serviceOrderId: orderId,
      warrantyDaysSnapshot: 30, expiresAt: new Date(Date.now() + days * 86_400_000), status });

    const working = await order();
    await assign(working.id, technician.id);
    const done = await order();
    await assign(done.id, technician.id, false);
    await dbA.query(`UPDATE service_orders SET status = 'completed' WHERE id = $1`, [done.id]);
    // Two running coverages on one order are one warranty; an expired one is not counted.
    await cover(done.id, 10, 'active');
    await cover(done.id, 30, 'pending');
    await cover(done.id, -1, 'active');
    const own = await claimOn(done.id, technician.id);
    const handed = await claimOn(working.id, other.id);
    await dbA.query('INSERT INTO warranty_handovers (warranty_claim_id, sequence, from_technician_id, to_technician_id, manager_id) VALUES ($1, 1, $2, $3, $4)',
      [handed.id, technician.id, other.id, sm.id]);
    const unassigned = await order();
    await assign(unassigned.id, technician.id, false);
    await dbA.query(`UPDATE service_orders SET status = 'completed' WHERE id = $1`, [unassigned.id]);
    const waiting = await claimOn(unassigned.id, null);

    const { receipt } = await exitNow(technician.id);
    // Work taken after the confirmation never enters this exit.
    const later = await order();
    await assign(later.id, technician.id);
    await dbA.query(`UPDATE technician_assignments SET assigned_at = $1 WHERE service_order_id = $2`,
      [new Date(new Date(receipt.confirmedAt).getTime() + 60_000), later.id]);
    // A claim opened late on an old order still counts.
    const all = await S.coopB.obligations(technician.id, { limit: 50 });
    expect(all.meta.obligations).toMatchObject({ activeOrders: 1, activeWarranties: 1, openClaims: 3 });
    expect(all.meta).toMatchObject({ total: 5, episodeId: receipt.episodeId, obligationsClearedAt: null });
    expect(all.data).toHaveLength(5);
    expect(all.data.map((i: Any) => i.kind)).toEqual(['ORDER', 'CLAIM', 'CLAIM', 'CLAIM', 'WARRANTY']);
    for (const [kind, key] of [['ORDER', 'activeOrders'], ['WARRANTY', 'activeWarranties'], ['CLAIM', 'openClaims']] as const) {
      const one = await S.coopB.obligations(technician.id, { kind, limit: 50 });
      expect(one.data).toHaveLength(one.meta.obligations[key]);
      expect(one.meta.total).toBe(one.meta.obligations[key]);
    }
    expect(all.data[0]).toMatchObject({ orderId: working.id, orderCode: working.code, status: 'accepted', canOpen: true, readOnly: false });
    const warranty = all.data[4];
    expect(warranty).toMatchObject({ orderId: done.id, orderCode: done.code, status: 'active', canOpen: true });
    expect(warranty.coverages.map((c: Any) => c.status)).toEqual(['active', 'pending']);
    expect(warranty.dueAt).toBe(warranty.coverages[1].expiresAt);
    const claims = Object.fromEntries(all.data.filter((i: Any) => i.kind === 'CLAIM').map((i: Any) => [i.claimId, i]));
    expect(claims[own.id]).toMatchObject({ canOpen: true, readOnly: false, blockedReason: null });
    expect(claims[handed.id]).toMatchObject({ canOpen: true, readOnly: true });
    expect(claims[waiting.id]).toMatchObject({ canOpen: false, readOnly: true });
    // Pages neither repeat nor lose a row.
    const paged = [];
    for (let page = 1; page <= 3; page++) paged.push(...(await S.coopB.obligations(technician.id, { page, limit: 2 })).data);
    expect(paged.map((i: Any) => `${i.kind}:${i.claimId ?? i.orderId}`)).toEqual(all.data.map((i: Any) => `${i.kind}:${i.claimId ?? i.orderId}`));

    // Approved return: the later order is an obligation again, no exit scope any more.
    const { request } = await S.coopA.requestReturn(technician.id, { reason: 'Tôi đã sắp xếp được thời gian, muốn quay lại.', requestId: randomUUID() });
    await S.coopA.decide(request.id, { decision: 'APPROVE', expectedVersion: request.version, commandId: randomUUID() }, { id: sm.id, role: Role.SERVICE_MANAGER });
    await dbA.query(`UPDATE technician_assignments SET assigned_at = now() WHERE service_order_id = $1`, [later.id]);
    const back = await S.coopB.obligations(technician.id, { kind: 'ORDER' });
    expect(back.meta).toMatchObject({ total: 2, episodeId: null });
    expect(back.data.map((i: Any) => i.orderId).sort()).toEqual([working.id, later.id].sort());
  }, 60000);

  describe('PO 26/12/2026: the wallet after an exit, with no security reserve', () => {
    const setConfig = (key: string, value: string) => dbA.query('UPDATE system_configs SET value = $2 WHERE key = $1', [key, value]);
    /** Real wallet and withdrawal services on pool B; only the bank transfer itself is a stub. */
    const money = () => {
      const { WalletService } = load('modules/wallet/wallet.service.js');
      const { WithdrawalPayoutService } = load('modules/wallet/withdrawal-payout.service.js');
      const { AuditLogService } = load('modules/audit-log/audit-log.service.js');
      const W = load('modules/wallet/entities/index.js');
      const audit = new AuditLogService(dbB.getRepository(E.AuditLog));
      const wallets = new WalletService(dbB.getRepository(W.Wallet), dbB.getRepository(W.WalletTransaction), dbB.getRepository(W.WithdrawalRequest),
        dbB.getRepository(E.User), dbB, { getBigInt: async (_key: string, fallback: bigint) => fallback }, audit);
      const provider = { name: 'payos', estimateCredit: async (i: Any) => i.amount, getSourceBalance: async () => null,
        createPayout: async () => ({ outcome: 'SUCCEEDED', payoutId: randomUUID(), providerState: 'SUCCEEDED', bankReference: null, failureReason: null }) };
      const payouts = new WithdrawalPayoutService(dbB.getRepository(W.WithdrawalRequest), dbB.getRepository(W.TechnicianBankAccount), dbB, wallets, audit,
        { get: () => undefined }, provider);
      return { W, wallets, payouts };
    };

    it('old reserve rows left on hold nothing; an exit takes no job and keeps only the minimum; once in force everything can be withdrawn', async () => {
      // The state DEV was left in before the reserve was retired: live on, 100.000 ₫. It must change nothing now.
      await setConfig('technician.cooperation_reserve_live', 'on');
      await setConfig('wallet.technician_cooperation_security_reserve_vnd', '100000');
      try {
        const { W, wallets, payouts } = money();
        const technician = await user(Role.TECHNICIAN, 'tech-exit-wallet');
        const wallet = await dbA.getRepository(E.Wallet).save({ technicianId: technician.id, balance: 900000 });
        await dbB.getRepository(W.TechnicianBankAccount).save({ technicianId: technician.id, bankBin: '970000', bankCode: 'TEST', bankName: 'Synthetic',
          accountNumber: '0000000000', accountName: 'SYNTHETIC' });
        const job = await order();
        await dbA.query('INSERT INTO technician_assignments (service_order_id, technician_id, is_active) VALUES ($1, $2, true)', [job.id, technician.id]);
        expect(await wallets.getWalletSummary(technician.id)).toMatchObject({ withdrawableBalance: 700000, eligibleForJobs: true });

        const exited = await exitNow(technician.id);
        expect(exited.receipt.reserve).toMatchObject({ state: 'NONE', amountVnd: 0, live: false });
        expect((await dbA.query('SELECT count(*)::int AS n FROM technician_security_holds WHERE technician_id = $1', [technician.id]))[0].n).toBe(0);
        // Exit confirmed, an order still open: no new job, the minimum stays, the amount above it can still be withdrawn.
        expect(await wallets.getWalletSummary(technician.id)).toMatchObject({ withdrawableBalance: 700000, eligibleForJobs: false, securityHold: null });
        await expect(payouts.withdraw(technician.id, 700001)).rejects.toMatchObject({ response: { code: 'VALIDATION_FAILED' } });
        await expect(payouts.withdraw(technician.id, 100000)).resolves.toMatchObject({ status: 'SUCCESS' });

        // The old order ends: the exit is in force and the minimum is released.
        await dbA.getRepository(E.ServiceOrder).update({ id: job.id }, { status: ServiceOrderStatus.COMPLETED });
        await S.coopA.reconcile(50);
        expect(await wallets.getWalletSummary(technician.id)).toMatchObject({ balance: 800000, withdrawableBalance: 800000, eligibleForJobs: false });
        await expect(payouts.withdraw(technician.id, 800000)).resolves.toMatchObject({ status: 'SUCCESS' });
        expect((await dbA.query('SELECT balance::int AS b FROM wallets WHERE id = $1', [wallet.id]))[0].b).toBe(0);
      } finally {
        await setConfig('technician.cooperation_reserve_live', 'off');
        await setConfig('wallet.technician_cooperation_security_reserve_vnd', '0');
      }
    }, 60000);
  });

  it('UAT25 activation: sets every value once with a readback, keeps later admin edits, refuses a missing key and touches nothing else', async () => {
    const { applyUat25Activation } = load('database/uat25-activation-dev-gate.js');
    const all = async () => Object.fromEntries((await dbA.query('SELECT key, value FROM system_configs')).map((r: Any) => [r.key, r.value]));
    const before = await all();
    try {
      await expect(dbA.transaction(async (m: Any) => {
        await m.query(`DELETE FROM system_configs WHERE key = 'invitation_contact.enabled'`);
        return applyUat25Activation(m);
      })).rejects.toThrow('missing config keys invitation_contact.enabled');
      expect(await all()).toEqual(before);

      expect(await dbA.transaction((m: Any) => applyUat25Activation(m))).toMatchObject({ applied: true });
      const expected = { 'booking_guarantee.enabled': 'true', 'booking_guarantee.cohort': 'all', 'booking_guarantee.amount_vnd': '50000', 'invitation_contact.enabled': 'true',
        'technician.cooperation_exit_enabled': 'on' }; // PO 26/12/2026: the retired exit reserve is left as it was
      expect(await all()).toEqual({ ...before, ...expected });
      await dbA.query(`UPDATE system_configs SET value = 'false' WHERE key = 'booking_guarantee.enabled'`);
      expect(await dbB.transaction((m: Any) => applyUat25Activation(m))).toMatchObject({ applied: false, values: { 'booking_guarantee.enabled': 'false' } });
    } finally {
      for (const [key, value] of Object.entries(before)) await dbA.query('UPDATE system_configs SET value = $2 WHERE key = $1', [key, value]);
    }
  }, 60000);

  it('FINAL F04: one rule for the hand-over list and the re-check, searchable and paged past 200 technicians', async () => {
    const tag = randomUUID().slice(0, 8);
    const ids: string[] = (await dbA.query(`INSERT INTO users (email, password_hash, full_name, role, status, is_active)
      SELECT 'f04-' || g || '-' || $1 || '@coop.invalid', 'synthetic', 'F04 ' || $1 || ' ' || lpad(g::text, 3, '0'), $2, $3, true
      FROM generate_series(1, 205) g RETURNING id`, [tag, Role.TECHNICIAN, AccountStatus.ACTIVE])).map((r: Any) => r.id);
    await dbA.query(`INSERT INTO technician_profiles (user_id, verification_status, is_available) SELECT unnest($1::uuid[]), $2, true`, [ids, VerificationStatus.VERIFIED]);
    await dbA.query(`INSERT INTO wallets (technician_id, balance) SELECT unnest($1::uuid[]), 1000000`, [ids]);
    const poor = ids[0];
    await dbA.query('UPDATE wallets SET balance = 0 WHERE technician_id = $1', [poor]);

    const first = await S.warranty.eligibleTechnicians(undefined, { search: `F04 ${tag}`, limit: 200, offset: 0 });
    expect(first).toMatchObject({ total: 204, limit: 200, offset: 0 });
    expect(first.data).toHaveLength(200);
    const second = await S.warranty.eligibleTechnicians(undefined, { search: `F04 ${tag}`, limit: 200, offset: 200 });
    expect(second.data).toHaveLength(4);
    const listed = new Set([...first.data, ...second.data].map((r: Any) => r.id));
    expect(listed.size).toBe(204);
    expect(listed.has(poor)).toBe(false);
    // The same rule, re-read for one technician, names the criterion the list applied.
    const { warrantyIneligibility } = load('modules/service-orders/warranty-technician-eligibility.js');
    const ctx = { serviceId: null, holderId: null, declinedById: null, serviceOrderId: null, claimId: null };
    expect(await warrantyIneligibility(dbA.manager, ctx, ids[1])).toBeNull();
    expect(await warrantyIneligibility(dbA.manager, ctx, poor)).toMatchObject({ criterion: 'funded' });
    await dbA.query(`UPDATE technician_profiles SET is_available = false WHERE user_id = $1`, [ids[2]]);
    expect(await warrantyIneligibility(dbA.manager, ctx, ids[2])).toMatchObject({ criterion: 'available' });
    expect((await S.warranty.eligibleTechnicians(undefined, { search: `F04 ${tag}` })).total).toBe(203);
  }, 60000);
});

