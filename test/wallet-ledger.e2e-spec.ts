/**
 * L08 (SM UAT closure 23/12/2026) wallet ledger isolated PostgreSQL gate. Real WalletService from dist, real SQL, a
 * throwaway database created on the CI PostgreSQL with EVERY migration applied, two independent connection pools:
 *  1. paging newest first returns every row exactly once, even rows written in one transaction (same created_at);
 *     totals are exact, with and without a type filter; another wallet's rows never appear;
 *  2. opening + credits − debits = closing for a period cut at observed created_at values, and a type filter never
 *     changes the period figures; a legacy wallet that starts above 0 opens at its first balance;
 *  3. the order filter (by id or exact code) follows SERVICE_ORDER and WARRANTY_CLAIM links (a real claim), never
 *     another order's rows; an unresolved claim id links to nothing; without both codes the filter is 403 and no link
 *     shows; a withdrawal row and its refund link to the same request with its current status;
 *  4. a summary on pool A never sees pool B's uncommitted movement and still balances; after commit it does;
 *  5. F8: a row whose balances do not move by its amount is LEDGER_INCONSISTENT with null opening/closing; a wallet
 *     balance set by hand is only a different "balance before the ledger", never an error.
 * Voucher funding links are covered by unit tests (wallet-ledger.spec.ts): their FK chain needs a full voucher payment.
 * Written for CI; never connects to a shared or remote database.
 */
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { Client } from 'pg';
import { DataSource } from 'typeorm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AccountStatus, BookingStatus, PaymentStatus, Role, ServiceOrderStatus, ServicePricingMode, WalletTransactionType } from '../src/shared/enums';

const runtimeRequire = createRequire(resolve('package.json'));
const load = (path: string) => runtimeRequire(`./dist/${path}`);
const enabled = process.env.WALLET_LEDGER_ISOLATED_PG === '1';

type Any = any; // eslint-disable-line @typescript-eslint/no-explicit-any

describe.skipIf(!enabled)('L08 wallet ledger isolated PostgreSQL gate', () => {
  const database = `fixhome_l08_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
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
  const LINK = { canLink: true };
  const NO_LINK = { canLink: false };

  beforeAll(async () => {
    if (!['127.0.0.1', 'localhost'].includes(credentials.host) || process.env.DATABASE_SSL === 'true') {
      throw new Error('Refusing L08 PG gate outside a disposable localhost/CI PostgreSQL');
    }
    if (['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY'].some(key => Boolean(process.env[key]))) {
      throw new Error('Refusing L08 PG gate when external Supabase configuration is present');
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
    const { seedRbac } = load('database/seeds/seed-rbac.js');
    await seedRbac(dbA);

    Object.assign(E, {
      User: load('modules/users/entities/user.entity.js').User,
      Category: load('modules/categories/entities/category.entity.js').ServiceCategory,
      Service: load('modules/services/entities/service.entity.js').Service,
      Address: load('modules/users/entities/address.entity.js').Address,
      Booking: load('modules/bookings/entities/booking.entity.js').Booking,
      ServiceOrder: load('modules/service-orders/entities/service-order.entity.js').ServiceOrder,
      WarrantyClaim: load('modules/service-orders/entities/warranty-claim.entity.js').WarrantyClaim,
      ...load('modules/wallet/entities/index.js'),
    });
    const { WalletService } = load('modules/wallet/wallet.service.js');
    const config = { getBigInt: async (_key: string, fallback: bigint) => fallback };
    for (const [key, db] of [['A', dbA], ['B', dbB]] as const) {
      S[`wallet${key}`] = new WalletService(db.getRepository(E.Wallet), db.getRepository(E.WalletTransaction),
        db.getRepository(E.WithdrawalRequest), db.getRepository(E.User), db, config, {});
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

  async function user(role: Role, name: string): Promise<Any> {
    return dbA.getRepository(E.User).save({ email: `${name}-${randomUUID()}@l08.invalid`, passwordHash: 'synthetic', fullName: `Synthetic ${name}`,
      role, status: AccountStatus.ACTIVE, isActive: true });
  }

  async function wallet(balance = 0): Promise<Any> {
    const technician = await user(Role.TECHNICIAN, 'tech');
    return dbA.getRepository(E.Wallet).save({ technicianId: technician.id, balance });
  }

  let serviceId: string | null = null;
  async function order(customer: Any): Promise<Any> {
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
    return dbA.getRepository(E.ServiceOrder).save({ bookingId: booking.id, code: `L08-${randomUUID().slice(0, 8).toUpperCase()}`,
      status: ServiceOrderStatus.COMPLETED, paymentStatus: PaymentStatus.PAID });
  }

  const move = (walletId: string, type: WalletTransactionType, amount: number, extra: Record<string, unknown> = {}, svc = S.walletA) =>
    svc.mutateBalance({ walletId, type, amount, idempotencyKey: `L08:${randomUUID()}`, allowNegative: true, ...extra });

  async function allIds(walletId: string, query: Record<string, unknown> = {}, viewer = NO_LINK) {
    const ids: string[] = [];
    let total = -1;
    for (let page = 1; page <= 20; page++) {
      const result = await S.walletA.listTransactions(walletId, { ...query, page, limit: 10 }, viewer);
      total = result.total;
      ids.push(...result.data.map((row: Any) => row.id));
      if (result.data.length < 10) break;
    }
    return { ids, total };
  }

  const balanced = (summary: Any) => {
    const p = summary.period;
    expect(p.openingBalance + p.credits - p.debits).toBe(p.closingBalance);
    expect(p.net).toBe(p.credits - p.debits);
  };

  it('pages every row once, keeps totals exact and balances the period from the wallet', async () => {
    const a = await wallet(0);
    const b = await wallet(0);
    for (let i = 0; i < 22; i++) {
      const type = i % 3 === 0 ? WalletTransactionType.PLATFORM_FEE : WalletTransactionType.ONLINE_EARNING;
      await move(a.id, type, 1000 + i * 10, { referenceType: 'SERVICE_ORDER', referenceId: randomUUID() });
    }
    // Two rows in one transaction share created_at (cash confirmation writes a fee and a voucher credit together).
    await dbA.transaction(async (manager) => {
      await move(a.id, WalletTransactionType.PLATFORM_FEE, 700, { manager });
      await move(a.id, WalletTransactionType.ADJUSTMENT, 900, { manager, referenceType: 'ADMIN_ADJUSTMENT', referenceId: randomUUID() });
    });
    for (let i = 0; i < 3; i++) await move(b.id, WalletTransactionType.TOP_UP, 5000);

    // Timestamps as microsecond ISO text: a JS Date would drop the microseconds and move a bound.
    const rows = await dbA.query(`SELECT id, type::text AS type, balance_before::text AS before,
        to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at
      FROM wallet_transactions WHERE wallet_id = $1 ORDER BY created_at, id`, [a.id]);
    expect(rows).toHaveLength(24);
    const tied = rows.filter((row: Any) => row.at === rows[rows.length - 1].at);
    expect(tied).toHaveLength(2);

    const listed = await allIds(a.id);
    expect(listed.total).toBe(24);
    expect(listed.ids).toHaveLength(24);
    expect(new Set(listed.ids)).toEqual(new Set(rows.map((row: Any) => row.id)));
    const fees = await allIds(a.id, { type: WalletTransactionType.PLATFORM_FEE });
    expect(fees.total).toBe(rows.filter((row: Any) => row.type === 'PLATFORM_FEE').length);
    expect(fees.ids).toHaveLength(fees.total);
    const otherIds = (await dbA.query('SELECT id FROM wallet_transactions WHERE wallet_id = $1', [b.id])).map((row: Any) => row.id);
    expect(listed.ids.some((id) => otherIds.includes(id))).toBe(false);

    // Period cut at observed timestamps: opening is the balance before the first row in it, closing the one before `to`.
    const k = rows[5];
    const m = rows[15];
    const query = { dateFrom: k.at, dateTo: m.at };
    const summary = await S.walletA.getLedgerSummary(a.id, a.technicianId, query, NO_LINK);
    expect(summary.integrity).toBe('OK');
    expect(summary.period.openingBalance).toBe(Number(k.before));
    expect(summary.period.closingBalance).toBe(Number(m.before));
    expect(summary.period.count).toBe(10);
    balanced(summary);
    expect((await allIds(a.id, query)).total).toBe(10);
    const typed = await S.walletA.getLedgerSummary(a.id, a.technicianId, { ...query, type: WalletTransactionType.PLATFORM_FEE }, NO_LINK);
    expect(typed.period).toEqual(summary.period);
    expect(typed.filtered.count).toBe(rows.slice(5, 15).filter((row: Any) => row.type === 'PLATFORM_FEE').length);
    expect(typed.filtered.credits).toBe(0);

    // A boundary on the tied timestamp keeps both tied rows on the same side.
    const tieCut = await S.walletA.getLedgerSummary(a.id, a.technicianId, { dateFrom: tied[0].at }, NO_LINK);
    expect(tieCut.period.count).toBe(2);
    balanced(tieCut);
    const whole = await S.walletA.getLedgerSummary(a.id, a.technicianId, {}, NO_LINK);
    expect(whole.period).toMatchObject({ openingBalance: 0, count: 24, closingBalance: whole.currentBalance });
    balanced(whole);
  }, 60000);

  it('opens a legacy wallet at its first balance and an empty wallet at its balance', async () => {
    const legacy = await wallet(200000);
    await move(legacy.id, WalletTransactionType.PLATFORM_FEE, 30000, { referenceType: 'SERVICE_ORDER', referenceId: randomUUID() });
    const summary = await S.walletA.getLedgerSummary(legacy.id, legacy.technicianId, {}, NO_LINK);
    expect(summary).toMatchObject({ balanceBeforeLedger: 200000, integrity: 'OK', currentBalance: 170000 });
    expect(summary.period).toMatchObject({ openingBalance: 200000, debits: 30000, closingBalance: 170000, count: 1 });
    const empty = await wallet(50000);
    const none = await S.walletA.getLedgerSummary(empty.id, empty.technicianId, {}, NO_LINK);
    expect(none.period).toMatchObject({ openingBalance: 50000, closingBalance: 50000, count: 0, credits: 0, debits: 0 });
  }, 60000);

  it('filters and links by the real order, never another order, and only with both codes', async () => {
    const w = await wallet(1000000);
    const customer = await user(Role.CUSTOMER, 'customer');
    const mine = await order(customer);
    const other = await order(customer);
    const claim = await dbA.getRepository(E.WarrantyClaim).save({ serviceOrderId: mine.id, customerId: customer.id, technicianId: w.technicianId,
      description: 'Synthetic L08 claim' });
    const fee = await move(w.id, WalletTransactionType.PLATFORM_FEE, 20000, { referenceType: 'SERVICE_ORDER', referenceId: mine.id });
    const handover = await move(w.id, WalletTransactionType.ADJUSTMENT, 35000, { debit: true, referenceType: 'WARRANTY_CLAIM', referenceId: claim.id });
    await move(w.id, WalletTransactionType.PLATFORM_FEE, 15000, { referenceType: 'SERVICE_ORDER', referenceId: other.id });
    const lost = await move(w.id, WalletTransactionType.ADJUSTMENT, 5000, { referenceType: 'WARRANTY_CLAIM', referenceId: randomUUID() });
    await move(w.id, WalletTransactionType.ADJUSTMENT, 1000, { referenceType: 'WARRANTY_CLAIM', referenceId: 'not-a-uuid' });

    for (const filter of [{ serviceOrderId: mine.id }, { orderCode: ` ${mine.code} ` }, { orderCode: mine.code.toLowerCase() }]) {
      const listed = await S.walletA.listTransactions(w.id, filter, LINK);
      expect(new Set(listed.data.map((row: Any) => row.id))).toEqual(new Set([fee.transaction.id, handover.transaction.id]));
      expect(listed.total).toBe(2);
      const summary = await S.walletA.getLedgerSummary(w.id, w.technicianId, filter, LINK);
      expect(summary.filtered).toMatchObject({ count: 2, credits: 0, debits: 55000, net: -55000 });
    }
    const all = await S.walletA.listTransactions(w.id, { limit: 50 }, LINK);
    const byId = new Map(all.data.map((row: Any) => [row.id, row]));
    expect((byId.get(handover.transaction.id) as Any).link).toMatchObject({ source: 'WARRANTY_CLAIM', serviceOrderId: mine.id, serviceOrderCode: mine.code, warrantyClaimId: claim.id });
    expect((byId.get(handover.transaction.id) as Any)).toMatchObject({ direction: 'debit', signedAmount: -35000 });
    expect((byId.get(lost.transaction.id) as Any).link).toMatchObject({ source: 'WARRANTY_CLAIM', serviceOrderId: null, warrantyClaimId: null });

    const hidden = await S.walletA.listTransactions(w.id, { limit: 50 }, NO_LINK);
    expect(hidden.linksAvailable).toBe(false);
    expect(hidden.data.every((row: Any) => row.link.serviceOrderId === null && row.link.serviceOrderCode === null)).toBe(true);
    await expect(S.walletA.listTransactions(w.id, { serviceOrderId: mine.id }, NO_LINK)).rejects.toMatchObject({ status: 403 });
    // Another wallet sees none of these rows, even filtering by the same order.
    const stranger = await wallet(0);
    expect((await S.walletA.listTransactions(stranger.id, { serviceOrderId: mine.id }, LINK)).total).toBe(0);
  }, 60000);

  it('reads the F7 codes fresh from the database for each role', async () => {
    const sm = await user(Role.SERVICE_MANAGER, 'sm');
    const technician = await user(Role.TECHNICIAN, 'tech-viewer');
    expect(await S.walletA.ledgerViewer(sm.id)).toMatchObject(LINK);
    expect(await S.walletA.ledgerViewer(technician.id)).toMatchObject(LINK);
    // FH-06: one code switched off for this manager is named, so the screen can say why links are missing.
    await dbA.query(`INSERT INTO user_scopes (user_id, permission_overrides) VALUES ($1, '{"invoice:read_related": false}'::jsonb)`, [sm.id]);
    expect(await S.walletA.ledgerViewer(sm.id)).toEqual({ canLink: false, missing: ['invoice:read_related'] });
    await dbA.query('UPDATE users SET is_active = false WHERE id = $1', [sm.id]);
    expect(await S.walletA.ledgerViewer(sm.id)).toEqual(NO_LINK);
  }, 60000);

  it('links a withdrawal and its refund to the same request with the request status', async () => {
    const w = await wallet(500000);
    const [request] = await dbA.query(`INSERT INTO withdrawal_requests (wallet_id, technician_id, amount, status)
      VALUES ($1, $2, 100000, 'PROCESSING') RETURNING id`, [w.id, w.technicianId]);
    const out = await move(w.id, WalletTransactionType.WITHDRAW, 100000, { referenceType: 'WITHDRAWAL_REQUEST', referenceId: request.id });
    let listed = await S.walletA.listTransactions(w.id, {}, NO_LINK);
    expect(listed.data[0].link).toMatchObject({ source: 'WITHDRAWAL_REQUEST', withdrawalRequestId: request.id, withdrawalStatus: 'PROCESSING' });
    await dbA.query(`UPDATE withdrawal_requests SET status = 'FAILED' WHERE id = $1`, [request.id]);
    const back = await move(w.id, WalletTransactionType.WITHDRAW_REFUND, 100000, { referenceType: 'WITHDRAWAL_REQUEST', referenceId: request.id });
    listed = await S.walletA.listTransactions(w.id, { referenceType: 'WITHDRAWAL_REQUEST', referenceId: request.id }, NO_LINK);
    expect(listed.total).toBe(2);
    expect(listed.data.map((row: Any) => [row.id, row.signedAmount, row.link.withdrawalStatus])).toEqual(expect.arrayContaining([
      [out.transaction.id, -100000, 'FAILED'], [back.transaction.id, 100000, 'FAILED'],
    ]));
  }, 60000);

  it('keeps an uncommitted movement on another pool out of the snapshot, then counts it after commit', async () => {
    const w = await wallet(100000);
    await move(w.id, WalletTransactionType.ONLINE_EARNING, 50000, { referenceType: 'SERVICE_ORDER', referenceId: randomUUID() });
    const runner = dbB.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    try {
      await move(w.id, WalletTransactionType.PLATFORM_FEE, 20000, { manager: runner.manager }, S.walletB);
      const during = await S.walletA.getLedgerSummary(w.id, w.technicianId, {}, NO_LINK);
      expect(during).toMatchObject({ currentBalance: 150000, integrity: 'OK' });
      expect(during.period).toMatchObject({ count: 1, credits: 50000, debits: 0 });
      balanced(during);
      await runner.commitTransaction();
    } finally {
      if (runner.isTransactionActive) await runner.rollbackTransaction();
      await runner.release();
    }
    const after = await S.walletA.getLedgerSummary(w.id, w.technicianId, {}, NO_LINK);
    expect(after).toMatchObject({ currentBalance: 130000 });
    expect(after.period).toMatchObject({ count: 2, debits: 20000, openingBalance: 100000, closingBalance: 130000 });
  }, 60000);

  it('F8: a broken row is LEDGER_INCONSISTENT; a balance set by hand is only a different starting balance', async () => {
    const w = await wallet(0);
    const first = await move(w.id, WalletTransactionType.TOP_UP, 80000);
    await move(w.id, WalletTransactionType.PLATFORM_FEE, 10000, { referenceType: 'SERVICE_ORDER', referenceId: randomUUID() });
    await dbA.query('UPDATE wallets SET balance = balance + 5000 WHERE id = $1', [w.id]);
    const handSet = await S.walletA.getLedgerSummary(w.id, w.technicianId, {}, NO_LINK);
    expect(handSet).toMatchObject({ integrity: 'OK', balanceBeforeLedger: 5000, currentBalance: 75000 });
    balanced(handSet);

    await dbA.query('UPDATE wallet_transactions SET balance_after = balance_after + 1 WHERE id = $1', [first.transaction.id]);
    const broken = await S.walletA.getLedgerSummary(w.id, w.technicianId, {}, NO_LINK);
    expect(broken).toMatchObject({ integrity: 'LEDGER_INCONSISTENT', inconsistentRows: 1, balanceBeforeLedger: null });
    expect(broken.period).toMatchObject({ openingBalance: null, closingBalance: null, count: 2 });
    expect(broken.period.credits).toBe(80001);
  }, 60000);
});
