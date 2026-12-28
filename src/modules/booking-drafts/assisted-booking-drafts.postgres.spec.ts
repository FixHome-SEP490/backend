import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DataSource, type EntityTarget, type ObjectLiteral } from 'typeorm';
import { seedRbac } from '../../database/seeds/seed-rbac';
import { Role } from '../../shared/enums';
import { AuditLogService } from '../audit-log/audit-log.service';
import { AuditLog } from '../audit-log/entities/audit-log.entity';
import { vnDate } from '../bookings/booking-slots';
import { BookingsService } from '../bookings/bookings.service';
import { Booking } from '../bookings/entities/booking.entity';
import { BookingMedia } from '../bookings/entities/booking-media.entity';
import { CustomerWalletService } from '../customer-wallet/customer-wallet.service';
import { CustomerWallet } from '../customer-wallet/entities/customer-wallet.entity';
import { CustomerWalletTransaction } from '../customer-wallet/entities/customer-wallet-transaction.entity';
import { Service } from '../services/entities/service.entity';
import { SupportCaseChatService } from '../support-cases/chat/support-case-chat.service';
import { TechnicianProfile } from '../technicians/entities/technician-profile.entity';
import { TechnicianSkill } from '../technicians/entities/technician-skill.entity';
import { Address } from '../users/entities/address.entity';
import { User } from '../users/entities/user.entity';
import { VisitGroup } from '../visit-groups/entities/visit-group.entity';
import { VisitGroupItem } from '../visit-groups/entities/visit-group-item.entity';
import { VisitGroupsService } from '../visit-groups/visit-groups.service';
import { AssistedBookingDraftsService } from './assisted-booking-drafts.service';

/**
 * The inspection fee consent of a booking a service manager prepared (28/12/2026, A02 to A06), on a real PostgreSQL 16 with
 * the real draft, chat, booking, visit and wallet services. Opt-in only: a fresh database on an isolated, throwaway server at
 * loopback. Never reads .env, DATABASE_* or a shared connection string. Run with ASSISTED_DRAFT_FEE_ISOLATED_PG=1 (and
 * ASSISTED_DRAFT_FEE_PG_PORT when not 5432). Accounts, addresses, services and support cases are written directly.
 */
const PG = process.env.ASSISTED_DRAFT_FEE_ISOLATED_PG === '1';

async function classesIn(folder: string, pattern: RegExp, recursive: boolean): Promise<Function[]> {
  const out: Function[] = [];
  for (const entry of readdirSync(folder, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const path = join(folder, entry.name);
    if (entry.isDirectory() && recursive) out.push(...await classesIn(path, pattern, true));
    else if (entry.isFile() && pattern.test(entry.name)) {
      out.push(...Object.values(await import(path)).filter((value): value is Function => typeof value === 'function'));
    }
  }
  return out;
}

type Actor = { id: string; role: Role };
type Request = { kind: 'booking' | 'visit_group'; data: Record<string, unknown> };
type Stored = { serviceId: string; terms: { enabled: boolean; amountVnd: number; policyVersion: string; acceptedAt: string } | null };

const FEE = { inspectionFeeConsent: { policyVersion: 'IF1-50000' } };
const GUARANTEE = { guaranteeConsent: { policyVersion: 'BG1-50000-9000' } };
const code = (value: string) => ({ response: { code: value } });
const refusal = (value: string, amountVnd = 50000) => ({ response: { code: value, details: { policy: { enabled: true, amountVnd, policyVersion: `IF1-${amountVnd}` } } } });

describe.skipIf(!PG)('inspection fee consent of an assisted draft on isolated PostgreSQL', () => {
  const database = `fixhome_assisted_fee_${randomUUID().replaceAll('-', '').slice(0, 20)}`;
  const connection = { type: 'postgres' as const, host: '127.0.0.1', port: Number(process.env.ASSISTED_DRAFT_FEE_PG_PORT ?? 5432),
    username: 'postgres', password: 'postgres', ssl: false, synchronize: false, logging: false };
  let admin: DataSource;
  let db: DataSource;
  let created = false;
  let drafts: AssistedBookingDraftsService;
  let wallets: CustomerWalletService;
  let seededFlag: string;
  /** Two devices to be inspected on site and one firm price. */
  const inspected = randomUUID(), inspectedToo = randomUUID(), firm = randomUUID();

  /** What the services read; keys left out use each caller's own default. */
  const settings: Record<string, string> = {};
  const config = {
    get: async (key: string) => settings[key] ?? null,
    getInt: async (key: string, fallback: number) => (settings[key] === undefined ? fallback : Number(settings[key])),
    getString: async (key: string, fallback: string) => settings[key] ?? fallback,
    getBigInt: async (key: string, fallback: bigint) => (settings[key] === undefined ? fallback : BigInt(settings[key])),
  };

  beforeAll(async () => {
    admin = await new DataSource({ ...connection, database: 'postgres' }).initialize();
    await admin.query(`CREATE DATABASE "${database}"`);
    created = true;
    await admin.query(`DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='anon') THEN CREATE ROLE anon NOLOGIN; END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='service_role') THEN CREATE ROLE service_role NOLOGIN; END IF;
    END $$`);
    const src = join(process.cwd(), 'src');
    const migrations = await classesIn(join(src, 'database/migrations'), /^\d+-[\w-]+\.ts$/, false);
    const entities = await classesIn(src, /\.entity\.ts$/, true);
    db = await new DataSource({ ...connection, database, migrations, entities, migrationsTransactionMode: 'each', extra: { max: 12 } }).initialize();
    await db.runMigrations();
    await seedRbac(db);
    seededFlag = (await db.query(`SELECT value FROM system_configs WHERE key='inspection_fee.enabled'`))[0]?.value;

    const repo = <T extends ObjectLiteral>(entity: EntityTarget<T>) => db.getRepository(entity) as never;
    const audit = new AuditLogService(repo(AuditLog));
    wallets = new CustomerWalletService(repo(CustomerWallet), repo(CustomerWalletTransaction), db);
    const bookings = new BookingsService(repo(Booking), repo(BookingMedia), repo(User), repo(Service), repo(Address), repo(TechnicianProfile), repo(TechnicianSkill),
      audit, db, {} as never, config as never);
    // Creating and reading a visit uses neither its cases, invitations nor orders.
    const visits = new VisitGroupsService(db, repo(VisitGroup), repo(VisitGroupItem), bookings, config as never, {} as never, audit, {} as never, {} as never);
    drafts = new AssistedBookingDraftsService(db, bookings, visits, audit, new SupportCaseChatService(db));

    const categoryId = randomUUID();
    await db.query(`INSERT INTO service_categories(id,code,name,is_active) VALUES ($1,$2,'Danh mục thử',true)`, [categoryId, `C${categoryId.slice(0, 8)}`]);
    for (const [id, mode, price] of [[inspected, 'inspection_required', null], [inspectedToo, 'inspection_required', null], [firm, 'fixed_price', 150000]]) {
      await db.query(`INSERT INTO services(id,category_id,code,name,pricing_mode,fixed_price,is_active) VALUES ($1,$2,$3,'Sửa thiết bị',$4,$5,true)`,
        [id, categoryId, `S${String(id).slice(0, 8)}`, mode, price]);
    }
  }, 300000);

  beforeEach(() => {
    for (const key of Object.keys(settings)) delete settings[key];
    Object.assign(settings, { 'visit_group.enabled': 'true', 'inspection_fee.enabled': 'true', 'inspection_fee.amount_vnd': '50000' });
  });

  afterAll(async () => {
    if (db?.isInitialized) await db.destroy();
    if (admin?.isInitialized) {
      if (created) await admin.query(`DROP DATABASE "${database}" WITH (FORCE)`);
      await admin.destroy();
    }
  }, 60000);

  async function account(role: Role): Promise<Actor> {
    const id = randomUUID();
    await db.query(`INSERT INTO users(id,email,full_name,role,password_hash,status,is_active) VALUES ($1,$2,'Tài khoản thử',$3,'x','active',true)`,
      [id, `u-${id}@example.test`, role]);
    return { id, role };
  }

  const at = (urgent: boolean) => (urgent ? { mode: 'urgent' } : { mode: 'scheduled', date: vnDate(new Date(Date.now() + 3 * 86400_000)), slot: 'morning' });
  const one = (serviceId: string, urgent = false) => (addressId: string): Request => ({ kind: 'booking',
    data: { serviceId, addressId, ...at(urgent), description: 'Máy không chạy', quantity: 1 } });
  const visit = (...services: string[]) => (addressId: string): Request => ({ kind: 'visit_group',
    data: { addressId, ...at(false), items: services.map((serviceId) => ({ serviceId, description: 'Máy không chạy' })) } });

  /** A customer with a case, the manager in charge of it, and the draft that manager sent through the real propose. */
  async function waiting(build: (addressId: string) => Request, balance = 0) {
    const customer = await account(Role.CUSTOMER), manager = await account(Role.SERVICE_MANAGER), addressId = randomUUID(), caseId = randomUUID();
    await db.query(`INSERT INTO addresses(id,user_id,line1,district,province,lat,lng) VALUES ($1,$2,'1 Đường Thử','Huyện Thử','Tỉnh Thử',10.7,106.6)`, [addressId, customer.id]);
    if (balance) await wallets.applyStandalone({ userId: customer.id, type: 'top_up', amount: balance, idempotencyKey: `T:${randomUUID()}` });
    await db.query(`INSERT INTO support_cases(id,case_type,status,customer_id,created_by_user_id,assigned_manager_id,reason,case_scope,support_category,request_id,request_fingerprint)
      VALUES ($1,'other','in_review',$2,$2,$3,'Nhờ đặt lịch','general','booking_help',$4,$5)`, [caseId, customer.id, manager.id, randomUUID(), 'a'.repeat(64)]);
    const request = build(addressId) as unknown as Record<string, unknown>;
    const { quote } = await drafts.preview({ caseId, request }, manager);
    const { receipt } = await drafts.propose({ caseId, request, commandId: randomUUID(), expectedQuoteFingerprint: quote.fingerprint }, manager);
    const body = { operationKey: randomUUID(), expectedVersion: 1, quoteFingerprint: quote.fingerprint };
    return { customer, manager, id: receipt.draftId, body,
      accept: (extra: Record<string, unknown> = {}) => drafts.accept(receipt.draftId, { ...body, ...extra }, customer) };
  }

  const storedOf = async (customer: Actor): Promise<Stored[]> =>
    db.query('SELECT service_id AS "serviceId", inspection_fee_terms AS terms FROM bookings WHERE customer_id=$1', [customer.id]);
  const draftOf = async (id: string) => (await db.query(`SELECT status, version, booking_id AS "bookingId", visit_group_id AS "visitGroupId",
    decision_operation_key AS "operationKey", request::text AS request FROM assisted_booking_drafts WHERE id=$1`, [id]))[0];
  /** Everything an accept could have left for this customer, money first. */
  const tracesOf = async (customer: Actor) => (await db.query(`SELECT
      (SELECT count(*)::int FROM invoices i JOIN service_orders o ON o.id=i.service_order_id JOIN bookings b ON b.id=o.booking_id WHERE b.customer_id=$1) AS invoices,
      (SELECT count(*)::int FROM customer_wallet_transactions t JOIN customer_wallets w ON w.id=t.wallet_id WHERE w.user_id=$1) AS "walletEntries",
      (SELECT count(*)::int FROM booking_guarantees WHERE customer_id=$1) AS guarantees,
      (SELECT count(*)::int FROM bookings WHERE customer_id=$1) AS bookings,
      (SELECT count(*)::int FROM visit_groups WHERE customer_id=$1) AS visits`, [customer.id]))[0];
  const NOTHING = { invoices: 0, walletEntries: 0, guarantees: 0, bookings: 0, visits: 0 };
  const TERMS = { enabled: true, amountVnd: 50000, policyVersion: 'IF1-50000', acceptedAt: expect.any(String) };
  const untouched = { status: 'PENDING', version: 1, bookingId: null, visitGroupId: null, operationKey: null };

  it.each([['scheduled', false], ['urgent', true]])('A02: the fee is seeded OFF; while it is OFF a %s draft books as before, without fee terms', async (_name, urgent) => {
    expect(seededFlag).toBe('false');
    settings['inspection_fee.enabled'] = 'false';
    const { customer, id, accept } = await waiting(one(inspected, urgent));
    const { receipt } = await accept();
    expect(await storedOf(customer)).toEqual([{ serviceId: inspected, terms: null }]);
    expect(await draftOf(id)).toMatchObject({ status: 'ACCEPTED', version: 2, bookingId: receipt.bookingId });
    expect(await tracesOf(customer)).toEqual({ ...NOTHING, bookings: 1 });
  });

  it('A02: with the fee ON a firm price needs no consent and gets no fee terms', async () => {
    const { customer, accept } = await waiting(one(firm));
    await accept();
    expect(await storedOf(customer)).toEqual([{ serviceId: firm, terms: null }]);
  });

  it('A03: without a consent, or with an old version, nothing is booked and the draft waits unchanged; the current version books once', async () => {
    const { customer, id, accept } = await waiting(one(inspected));
    await expect(accept()).rejects.toMatchObject({ status: 422, ...refusal('INSPECTION_FEE_CONSENT_REQUIRED') });
    expect(await draftOf(id)).toMatchObject(untouched);
    // The amount changes after the customer read the terms.
    settings['inspection_fee.amount_vnd'] = '60000';
    await expect(accept(FEE)).rejects.toMatchObject({ status: 409, ...refusal('INSPECTION_FEE_POLICY_CHANGED', 60000) });
    expect(await draftOf(id)).toMatchObject(untouched);
    expect(await tracesOf(customer)).toEqual(NOTHING);

    const before = Date.now();
    await accept({ inspectionFeeConsent: { policyVersion: 'IF1-60000' } });
    const [booking] = await storedOf(customer);
    expect(booking.terms).toEqual({ ...TERMS, amountVnd: 60000, policyVersion: 'IF1-60000' });
    expect(Math.abs(Date.parse(booking.terms!.acceptedAt) - before)).toBeLessThan(60_000);
    // Agreeing charges nothing: no invoice and no wallet entry.
    expect(await tracesOf(customer)).toEqual({ ...NOTHING, bookings: 1 });
    expect((await draftOf(id)).request).not.toContain('IF1-');
  });

  it('A04: a guarantee replaces the fee, also when both consents are sent; only the guarantee is held', async () => {
    Object.assign(settings, { 'booking_guarantee.enabled': 'true', 'booking_guarantee.cohort': 'all', 'booking_guarantee.amount_vnd': '50000', 'booking_guarantee.technician_share_bps': '9000' });
    for (const [build, visits] of [[one(inspected), 0], [visit(inspected, firm), 1]] as const) {
      const { customer, id, accept } = await waiting(build, 50000);
      // The money cannot be held on old guarantee terms, so the booking goes too.
      await expect(accept({ guaranteeConsent: { policyVersion: 'BG1-40000-9000' }, ...FEE })).rejects.toMatchObject(code('GUARANTEE_POLICY_CHANGED'));
      expect(await draftOf(id)).toMatchObject(untouched);
      expect(await tracesOf(customer)).toEqual({ ...NOTHING, walletEntries: 1 });
      await accept({ ...GUARANTEE, ...FEE });
      const stored = await storedOf(customer);
      expect(stored.map((row) => row.terms)).toEqual(stored.map(() => null));
      expect(await tracesOf(customer)).toEqual({ invoices: 0, walletEntries: 2, guarantees: 1, bookings: visits ? 2 : 1, visits });
      expect(await wallets.balanceOf(customer.id)).toBe(0);
    }
  });

  it('A05: one consent for the visit, frozen on every device to be inspected and on no firm price', async () => {
    const { customer, id, accept } = await waiting(visit(inspected, firm, inspectedToo));
    await expect(accept()).rejects.toMatchObject(refusal('INSPECTION_FEE_CONSENT_REQUIRED'));
    expect(await draftOf(id)).toMatchObject(untouched);
    expect(await tracesOf(customer)).toEqual(NOTHING);
    const { receipt } = await accept(FEE);
    const terms = Object.fromEntries((await storedOf(customer)).map((row) => [row.serviceId, row.terms]));
    expect(terms).toEqual({ [inspected]: TERMS, [firm]: null, [inspectedToo]: TERMS });
    expect(await draftOf(id)).toMatchObject({ status: 'ACCEPTED', version: 2, bookingId: null, visitGroupId: receipt.visitGroupId });
    expect(await tracesOf(customer)).toEqual({ ...NOTHING, bookings: 3, visits: 1 });
  });

  it('A05: a device that cannot be booked takes the whole visit back; the same command works once it can', async () => {
    const { customer, id, accept } = await waiting(visit(inspected, inspectedToo));
    await db.query('UPDATE services SET is_active=false WHERE id=$1', [inspectedToo]);
    try {
      await expect(accept(FEE)).rejects.toMatchObject(code('NOT_FOUND'));
    } finally {
      await db.query('UPDATE services SET is_active=true WHERE id=$1', [inspectedToo]);
    }
    expect(await draftOf(id)).toMatchObject(untouched);
    expect(await tracesOf(customer)).toEqual(NOTHING);
    await accept(FEE);
    expect(await tracesOf(customer)).toEqual({ ...NOTHING, bookings: 2, visits: 1 });
  });

  it.each([
    ['one device', one(inspected), { ...NOTHING, bookings: 1 }],
    ['a visit', visit(inspected, firm), { ...NOTHING, bookings: 2, visits: 1 }],
  ])('A06: two identical accepts at once for %s book once and return one receipt', async (_name, build, once) => {
    const { customer, accept } = await waiting(build);
    const results = await Promise.all([accept(FEE), accept(FEE)]);
    expect(results.map((result) => result.replayed).sort()).toEqual([false, true]);
    expect(results[1].receipt).toEqual(results[0].receipt);
    expect(await tracesOf(customer)).toEqual(once);
    // The same key with another consent, or without it, is another command.
    for (const extra of [{}, { inspectionFeeConsent: { policyVersion: 'IF1-60000' } }]) {
      await expect(accept(extra)).rejects.toMatchObject(code('SUPPORT_COMMAND_REUSED'));
    }
    expect(await tracesOf(customer)).toEqual(once);
  });

  it('A06: two accepts at once with different keys: one books, the other is told the draft has been used', async () => {
    const { customer, accept } = await waiting(one(inspected));
    const results = await Promise.allSettled([accept(FEE), accept({ ...FEE, operationKey: randomUUID() })]);
    expect(results.map((result) => result.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect((results.find((result) => result.status === 'rejected') as PromiseRejectedResult).reason).toMatchObject(code('SUPPORT_ACTION_UNAVAILABLE'));
    expect(await tracesOf(customer)).toEqual({ ...NOTHING, bookings: 1 });
  });

  it('A06: a draft the manager withdrew cannot be accepted, with or without a consent', async () => {
    const { customer, manager, id, accept } = await waiting(one(inspected));
    await drafts.withdraw(id, { commandId: randomUUID() }, manager);
    await expect(accept(FEE)).rejects.toMatchObject(code('SUPPORT_ACTION_UNAVAILABLE'));
    expect(await tracesOf(customer)).toEqual(NOTHING);
  });
});
