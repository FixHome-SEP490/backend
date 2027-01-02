import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { DataSource, type EntityTarget, type ObjectLiteral } from 'typeorm';
import { Role, WalletTransactionType, WarrantyInspectionResult } from '../../shared/enums';
import { AuditLogService } from '../audit-log/audit-log.service';
import { AuditLog } from '../audit-log/entities/audit-log.entity';
import { Booking } from '../bookings/entities/booking.entity';
import { CustomerWalletService } from '../customer-wallet/customer-wallet.service';
import { CustomerWallet } from '../customer-wallet/entities/customer-wallet.entity';
import { CustomerWalletTransaction } from '../customer-wallet/entities/customer-wallet-transaction.entity';
import { ReputationEvent } from '../reputation/entities/reputation-event.entity';
import { ReputationService } from '../reputation/reputation.service';
import { User } from '../users/entities/user.entity';
import { Wallet } from '../wallet/entities/wallet.entity';
import { WalletTransaction } from '../wallet/entities/wallet-transaction.entity';
import { WithdrawalRequest } from '../wallet/entities/withdrawal-request.entity';
import { WalletService } from '../wallet/wallet.service';
import { InvoiceItem } from './entities/invoice-item.entity';
import { ServiceOrder } from './entities/service-order.entity';
import { WarrantyClaim } from './entities/warranty-claim.entity';
import { WarrantyCoverage } from './entities/warranty-coverage.entity';
import { WarrantyVisit } from './entities/warranty-visit.entity';
import { WarrantyClaimDetailService } from './warranty-claim-detail.service';
import { WarrantyClaimReadService } from './warranty-claim-read.service';
import { WarrantyClaimsManagerService } from './warranty-claims-manager.service';
import { WarrantyClaimsTechnicianService } from './warranty-claims-technician.service';
import { WarrantyCostService } from './warranty-cost.service';
import { FORMER_DECLINE_DUE_SQL } from './warranty-former-decline';
import { CLOSED_SQL, FOLLOWING_SQL, NEEDS_ACTION_SQL } from './warranty-needs-action';
import { WarrantySweepService } from './warranty-sweep.service';

/**
 * Who pays whom when a warranty claim is handed over, once or several times, on a real PostgreSQL 16 with every migration and
 * the real manager, technician, cost, wallet and reputation services: only notices and the GPS proof are stubbed. Opt-in: a
 * fresh database on an isolated, throwaway server at loopback, never .env or a shared connection string. Run with
 * WARRANTY_HANDOVER_ISOLATED_PG=1 (and WARRANTY_HANDOVER_PG_PORT when not 5432).
 */
const PG = process.env.WARRANTY_HANDOVER_ISOLATED_PG === '1';
const START = 1_000_000;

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
type Case = { claimId: string; orderId: string; coverageId: string; oldPartId: string; customer: Actor; a: Actor; b: Actor; c: Actor };

describe.skipIf(!PG)('warranty handover money on isolated PostgreSQL', () => {
  const database = `fixhome_warranty_${randomUUID().replaceAll('-', '').slice(0, 20)}`;
  const connection = { type: 'postgres' as const, host: '127.0.0.1', port: Number(process.env.WARRANTY_HANDOVER_PG_PORT ?? 5432),
    username: 'postgres', password: 'postgres', ssl: false, synchronize: false, logging: false };
  let admin: DataSource;
  let db: DataSource;
  let created = false;
  let wallets: WalletService;
  let cost: WarrantyCostService;
  let manager: WarrantyClaimsManagerService;
  let technician: WarrantyClaimsTechnicianService;
  let detail: WarrantyClaimDetailService;
  let sweep: WarrantySweepService;
  let sm: Actor;
  const serviceId = randomUUID();
  const notifier = { toUser: vi.fn(async (..._args: unknown[]) => undefined), toManagers: vi.fn(async (..._args: unknown[]) => undefined) };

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
    EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL; END $$`);
    const src = join(process.cwd(), 'src');
    const migrations = await classesIn(join(src, 'database/migrations'), /^\d+-[\w-]+\.ts$/, false);
    const entities = await classesIn(src, /\.entity\.ts$/, true);
    db = await new DataSource({ ...connection, database, migrations, entities, migrationsTransactionMode: 'each', extra: { max: 12 } }).initialize();
    await db.runMigrations();
    // A migration sets the database time zone, which only new sessions take.
    await db.destroy();
    await db.initialize();

    const repo = <T extends ObjectLiteral>(entity: EntityTarget<T>) => db.getRepository(entity) as never;
    const audit = new AuditLogService(repo(AuditLog));
    wallets = new WalletService(repo(Wallet), repo(WalletTransaction), repo(WithdrawalRequest), repo(User), db, config as never, audit);
    const customerWallets = new CustomerWalletService(repo(CustomerWallet), repo(CustomerWalletTransaction), db);
    cost = new WarrantyCostService(wallets, customerWallets, new ReputationService(repo(ReputationEvent), repo(User), db, config as never), config as never);
    const reader = new WarrantyClaimReadService(repo(ServiceOrder), repo(Booking), repo(User), repo(WarrantyCoverage), repo(WarrantyVisit), repo(InvoiceItem));
    const proof = { enforced: false, assertReadyForProposal: async () => undefined, assertReadyForCompletion: async () => undefined, recordCompletionPosition: async () => undefined };
    manager = new WarrantyClaimsManagerService(repo(WarrantyClaim), repo(WarrantyVisit), repo(User), reader, notifier as never, audit, db, cost);
    technician = new WarrantyClaimsTechnicianService(repo(WarrantyClaim), repo(WarrantyVisit), reader, notifier as never, proof as never, cost);

    detail = new WarrantyClaimDetailService(db, repo(WarrantyClaim), reader);
    sweep = new WarrantySweepService(db, config as never, notifier as never);

    const categoryId = randomUUID();
    await db.query(`INSERT INTO service_categories(id,code,name,is_active) VALUES ($1,$2,'Danh mục thử',true)`, [categoryId, `C${categoryId.slice(0, 8)}`]);
    await db.query(`INSERT INTO services(id,category_id,code,name,pricing_mode,is_active) VALUES ($1,$2,$3,'Sửa thiết bị','inspection_required',true)`,
      [serviceId, categoryId, `S${serviceId.slice(0, 8)}`]);
    sm = await account(Role.SERVICE_MANAGER);
  }, 300000);

  beforeEach(() => {
    for (const key of Object.keys(settings)) delete settings[key];
    notifier.toUser.mockClear();
    notifier.toManagers.mockClear();
  });

  afterAll(async () => {
    if (db?.isInitialized) await db.destroy();
    if (admin?.isInitialized) {
      if (created) await admin.query(`DROP DATABASE "${database}" WITH (FORCE)`);
      await admin.destroy();
    }
  }, 60000);

  /** Setup writes with triggers and FKs off, in one transaction. */
  async function seed(work: (q: (sql: string, params?: unknown[]) => Promise<any>) => Promise<void>) {
    await db.transaction(async (tx) => {
      await tx.query(`SET LOCAL session_replication_role = replica`);
      await work((sql, params) => tx.query(sql, params));
    });
  }

  async function account(role: Role): Promise<Actor> {
    const id = randomUUID();
    await seed(async (q) => {
      await q(`INSERT INTO users(id,email,full_name,phone_number,role,password_hash,status,is_active) VALUES ($1,$2,'Tài khoản thử',$3,$4,'x','active',true)`,
        [id, `u-${id}@example.test`, `09${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`, role]);
    });
    return { id, role };
  }

  /** A verified technician taking jobs for the service, with money put in the wallet by a real entry. */
  async function worker(): Promise<Actor> {
    const actor = await account(Role.TECHNICIAN), profileId = randomUUID();
    await seed(async (q) => {
      await q(`INSERT INTO technician_profiles(id,user_id,verification_status,is_available) VALUES ($1,$2,'verified',true)`, [profileId, actor.id]);
      await q(`INSERT INTO technician_skills(technician_id,service_id,is_active,verification_status) VALUES ($1,$2,true,'verified')`, [profileId, serviceId]);
    });
    const wallet = await wallets.getOrCreateWallet(actor.id);
    await wallets.mutateBalance({ walletId: wallet.id, type: WalletTransactionType.TOP_UP, amount: START, idempotencyKey: `SEED:${actor.id}` });
    return actor;
  }

  /** A paid order A did (labour 300.000, one part of 200.000 installed) and the warranty claim A now holds. */
  async function claimed(): Promise<Case> {
    const customer = await account(Role.CUSTOMER);
    const [a, b, c] = [await worker(), await worker(), await worker()];
    const [bookingId, orderId, invoiceId, itemId, coverageId, oldPartId, claimId] = Array.from({ length: 7 }, () => randomUUID());
    await seed(async (q) => {
      await q(`INSERT INTO bookings(id,customer_id,service_id,address_id,status,description,service_name_snapshot,address_text_snapshot)
               VALUES ($1,$2,$3,$4,'matched','Máy không chạy','Sửa thiết bị','1 Đường Thử, Huyện Thử, Tỉnh Thử')`, [bookingId, customer.id, serviceId, randomUUID()]);
      await q(`INSERT INTO service_orders(id,booking_id,code,status,completed_at) VALUES ($1,$2,$3,'completed',now() - interval '5 days')`, [orderId, bookingId, `FH-${orderId.slice(0, 8)}`]);
      await q(`INSERT INTO technician_assignments(service_order_id,technician_id,is_active,assigned_at) VALUES ($1,$2,true,now() - interval '6 days')`, [orderId, a.id]);
      await q(`INSERT INTO invoices(id,service_order_id,labor_total,parts_total,technician_parts_total,grand_total,commission_amount,payment_status) VALUES ($1,$2,300000,200000,200000,500000,30000,'paid')`, [invoiceId, orderId]);
      await q(`INSERT INTO invoice_items(id,invoice_id,type,description,quantity,unit_price,line_total) VALUES ($1,$2,'labor','Công sửa',1,300000,300000)`, [itemId, invoiceId]);
      await q(`INSERT INTO warranty_coverages(id,service_order_id,invoice_item_id,warranty_days_snapshot,expires_at,status) VALUES ($1,$2,$3,30,now() + interval '25 days','active')`, [coverageId, orderId, itemId]);
      await q(`INSERT INTO order_part_declarations(id,service_order_id,quotation_id,name,quantity,source,reference_price_vnd,billed,status,installed_at) VALUES ($1,$2,$3,'Tụ',1,'technician_bought',200000,true,'installed',now() - interval '5 days')`, [oldPartId, orderId, randomUUID()]);
      await q(`INSERT INTO warranty_claims(id,service_order_id,customer_id,technician_id,description,status) VALUES ($1,$2,$3,$4,'Máy lại không chạy','submitted')`, [claimId, orderId, customer.id, a.id]);
    });
    return { claimId, orderId, coverageId, oldPartId, customer, a, b, c };
  }

  const assign = (claimId: string, to: Actor) => manager.assign(claimId, { technicianId: to.id }, sm);
  /** The technician takes the claim, comes, finds the labour line (and the part, when one is swapped) faulty: a re-service starts. */
  async function startRework(k: Case, who: Actor, faultyPartId?: string) {
    await technician.accept(k.claimId, { scheduledAt: new Date(Date.now() + 3600_000).toISOString() }, who);
    await inspect(k, who, faultyPartId);
  }
  async function inspect(k: Case, who: Actor, faultyPartId?: string) {
    await technician.checkIn(k.claimId, {}, who);
    const installed: Array<{ id: string }> = await db.query(`SELECT id FROM order_part_declarations WHERE service_order_id=$1 AND status='installed'`, [k.orderId]);
    const photo = ['https://img.example.test/a.jpg'];
    await technician.propose(k.claimId, {
      result: faultyPartId ? WarrantyInspectionResult.COVERED_PART : WarrantyInspectionResult.COVERED_WORKMANSHIP,
      coveredCoverageIds: [k.coverageId],
      ...(faultyPartId ? { faultyPartIds: [faultyPartId] } : {}),
      partChecks: installed.map((p) => ({ declarationId: p.id, sealStatus: 'intact', photoRef: photo[0] })),
      lineFindings: [{ kind: 'labor', id: k.coverageId, reason: 'Mối nối bị lỏng', evidenceRefs: photo },
        ...(faultyPartId ? [{ kind: 'part', id: faultyPartId, reason: 'Tụ bị phồng nặng', evidenceRefs: photo }] : [])],
    } as never, who);
  }
  /** The state the part replacement leaves once the new part is recorded and installed. */
  async function swapPart(k: Case, oldId: string, price: number): Promise<string> {
    const id = randomUUID();
    await seed(async (q) => {
      await q(`INSERT INTO order_part_declarations(id,service_order_id,warranty_claim_id,replaces_id,name,quantity,source,reference_price_vnd,status,installed_at) VALUES ($1,$2,$3,$4,'Tụ mới',1,'technician_bought',$5,'installed',now())`,
        [id, k.orderId, k.claimId, oldId, price]);
      await q(`UPDATE order_part_declarations SET status='replaced', replaced_by_id=$2, replaced_at=now() WHERE id=$1`, [oldId, id]);
    });
    return id;
  }
  const finish = (k: Case, who: Actor) => technician.complete(k.claimId, {
    notes: 'Đã làm lại', lineCompletions: [{ id: k.coverageId, notes: 'Đã làm lại mối nối', evidenceRefs: ['https://img.example.test/b.jpg'] }] } as never, who);

  /** Balance change since the seed. */
  const change = async (who: Actor) => Number((await db.query('SELECT balance FROM wallets WHERE technician_id=$1', [who.id]))[0].balance) - START;
  /** The claim's ledger as [key without the claim id, technician, signed amount], oldest first, then by key. */
  async function ledger(k: Case) {
    const names = new Map([[k.a.id, 'A'], [k.b.id, 'B'], [k.c.id, 'C']]);
    const rows = await db.query(`SELECT t.idempotency_key AS key, w.technician_id AS who, t.balance_after - t.balance_before AS signed FROM wallet_transactions t JOIN wallets w ON w.id=t.wallet_id
      WHERE t.reference_type='WARRANTY_CLAIM' AND t.reference_id=$1 ORDER BY t.created_at, t.idempotency_key`, [k.claimId]);
    return rows.map((r: { key: string; who: string; signed: string }) => [r.key.replace(`:${k.claimId}`, ''), names.get(r.who), Number(r.signed)]);
  }
  /** What FixHome bore, per handover in order. */
  const borne = async (k: Case) => (await db.query('SELECT platform_covered_amount AS n FROM warranty_handovers WHERE warranty_claim_id=$1 ORDER BY sequence', [k.claimId])).map((r: { n: string }) => Number(r.n));
  /** The advance charged to A is 100.000 while the work is worth 300.000, as in the handoff example. */
  async function handOverAtAdvance(k: Case, to: Actor, advance = 100_000) {
    settings['warranty.replacement_labor_cap'] = String(advance);
    await assign(k.claimId, to);
    settings['warranty.replacement_labor_cap'] = '500000';
  }

  describe('P1-02 the advance follows the claim, not the last hop', () => {
    it('A to B: the one-hop figures', async () => {
      const k = await claimed();
      await handOverAtAdvance(k, k.b);
      await startRework(k, k.b, k.oldPartId);
      await swapPart(k, k.oldPartId, 250_000);
      await finish(k, k.b);
      expect([await change(k.a), await change(k.b)]).toEqual([-300_000, 550_000]);
      expect(await borne(k)).toEqual([250_000]);
    });

    it('A to B to C: C gets 550.000, A pays 100.000 + 200.000, B nothing, FixHome 250.000', async () => {
      const k = await claimed();
      await handOverAtAdvance(k, k.b);
      await assign(k.claimId, k.c);
      await startRework(k, k.c, k.oldPartId);
      await swapPart(k, k.oldPartId, 250_000);
      await finish(k, k.c);

      expect(await ledger(k)).toEqual([['WARRANTY_HANDOVER:1', 'A', -100_000], ['WARRANTY_PARTS_CHARGE', 'A', -200_000], ['WARRANTY_PAYOUT', 'C', 550_000]]);
      expect([await change(k.a), await change(k.b), await change(k.c)]).toEqual([-300_000, 0, 550_000]);
      expect(await borne(k)).toEqual([0, 250_000]);
    });

    it('A to B to C to D: the first advance still funds the last technician', async () => {
      const k = await claimed(), d = await worker();
      await handOverAtAdvance(k, k.b);
      await assign(k.claimId, k.c);
      await assign(k.claimId, d);
      await startRework(k, d, k.oldPartId);
      await swapPart(k, k.oldPartId, 250_000);
      await finish(k, d);
      expect([await change(k.a), await change(k.b), await change(k.c), await change(d)]).toEqual([-300_000, 0, 0, 550_000]);
      expect(await borne(k)).toEqual([0, 0, 250_000]);
    });

    it('a new part cheaper than the old one costs A only the new price', async () => {
      const k = await claimed();
      await handOverAtAdvance(k, k.b);
      await assign(k.claimId, k.c);
      await startRework(k, k.c, k.oldPartId);
      await swapPart(k, k.oldPartId, 150_000);
      await finish(k, k.c);
      expect([await change(k.a), await change(k.c)]).toEqual([-250_000, 450_000]);
      expect(await borne(k)).toEqual([0, 200_000]);
    });

    it('when C replaces the part B fitted, A owes the price of the part A fitted, not B\'s', async () => {
      const k = await claimed();
      await handOverAtAdvance(k, k.b);
      await startRework(k, k.b, k.oldPartId);
      const ofB = await swapPart(k, k.oldPartId, 260_000);
      await assign(k.claimId, k.c);
      await startRework(k, k.c, ofB);
      await swapPart(k, ofB, 250_000);
      await finish(k, k.c);
      expect([await change(k.a), await change(k.b), await change(k.c)]).toEqual([-300_000, 0, 550_000]);
      expect(await borne(k)).toEqual([0, 250_000]);
    });

    it('an A excused before the handover, or given the advance back, pays nothing and FixHome bears it all', async () => {
      const excused = await claimed();
      await technician.reportUnavailable(excused.claimId, { reason: 'sick', note: 'Ốm sốt cao, có giấy khám', evidenceRefs: ['https://img.example.test/s.jpg'] } as never, excused.a);
      await manager.reviewDecline(excused.claimId, { valid: true, note: 'Có giấy khám hợp lệ' }, sm);
      const refunded = await claimed();
      for (const k of [excused, refunded]) {
        await handOverAtAdvance(k, k.b);
        if (k === refunded) await db.transaction((tx) => cost.refundHandover(tx, k.claimId, k.a.id));
        await assign(k.claimId, k.c);
        await startRework(k, k.c, k.oldPartId);
        await swapPart(k, k.oldPartId, 250_000);
        await finish(k, k.c);
        expect([await change(k.a), await change(k.b), await change(k.c)]).toEqual([0, 0, 550_000]);
        expect(await borne(k)).toEqual([0, 550_000]);
      }
    });

    it('an advance that already paid B\'s visit is not counted again for C', async () => {
      const k = await claimed();
      await handOverAtAdvance(k, k.b);
      const b = await db.getRepository(WarrantyClaim).findOneByOrFail({ id: k.claimId });
      expect(await db.transaction((tx) => cost.payReplacement(tx, b, 'visit'))).toBe(100_000);
      await assign(k.claimId, k.c);
      await startRework(k, k.c, k.oldPartId);
      await swapPart(k, k.oldPartId, 250_000);
      await finish(k, k.c);
      // 650.000 paid out, 300.000 taken from A.
      expect([await change(k.a), await change(k.b), await change(k.c)]).toEqual([-300_000, 100_000, 550_000]);
      expect(await borne(k)).toEqual([0, 350_000]);
    });

    it('settling the same payout again writes nothing new', async () => {
      const k = await claimed();
      await handOverAtAdvance(k, k.b);
      await assign(k.claimId, k.c);
      await startRework(k, k.c, k.oldPartId);
      await swapPart(k, k.oldPartId, 250_000);
      await finish(k, k.c);
      const before = [await ledger(k), await borne(k)];
      const claim = await db.getRepository(WarrantyClaim).findOneByOrFail({ id: k.claimId });
      expect(await db.transaction((tx) => cost.payReplacement(tx, claim, 'work'))).toBe(550_000);
      expect([await ledger(k), await borne(k)]).toEqual(before);
    });
  });

  describe('A-NEW-02 a claim whose one payout already went to B never reports C as paid', () => {
    /** B did the work with a new part, was paid, and the customer disputes it. */
    async function disputedAfterB() {
      const k = await claimed();
      await handOverAtAdvance(k, k.b);
      await startRework(k, k.b, k.oldPartId);
      const ofB = await swapPart(k, k.oldPartId, 250_000);
      await finish(k, k.b);
      await db.query(`UPDATE warranty_claims SET status='disputed', customer_response='disputed', customer_responded_at=now() WHERE id=$1`, [k.claimId]);
      return { k, ofB };
    }
    const told = (mock: { mock: { calls: unknown[][] } }) => mock.mock.calls.map((call) => call.join(' | '));

    it('C finishes the work: no money moves, FixHome\'s share stays B\'s, and C and the managers are told', async () => {
      const { k, ofB } = await disputedAfterB();
      const before = await ledger(k);
      await assign(k.claimId, k.c);
      await startRework(k, k.c, ofB);
      await swapPart(k, ofB, 260_000);
      notifier.toUser.mockClear(); notifier.toManagers.mockClear();
      await finish(k, k.c);

      expect(await ledger(k)).toEqual(before);
      expect([await change(k.a), await change(k.b), await change(k.c)]).toEqual([-300_000, 550_000, 0]);
      expect(await borne(k)).toEqual([250_000, 0]);
      // The claim itself goes on: the customer is asked to confirm the work.
      expect((await db.query('SELECT status::text AS s FROM warranty_claims WHERE id=$1', [k.claimId]))[0].s).toBe('awaiting_customer');
      expect(told(notifier.toUser).filter((text) => text.startsWith(k.c.id))).toEqual([expect.stringMatching(/chưa chi 560\.000 ₫/)]);
      expect(told(notifier.toManagers)).toEqual([expect.stringMatching(/chưa chi 560\.000 ₫/)]);
      expect(await db.query(`SELECT "after" FROM audit_logs WHERE action='WARRANTY_PAYOUT_WITHHELD' AND resource_id=$1`, [k.claimId]))
        .toEqual([{ after: { technicianId: k.c.id, kind: 'work', amount: 560_000, paidToTechnicianId: k.b.id } }]);
    });

    it('answers 0 for C and the amount really posted for B, however often it is asked', async () => {
      const { k } = await disputedAfterB();
      const repo = db.getRepository(WarrantyClaim);
      const pay = async () => db.transaction(async (tx) => cost.payReplacement(tx, await repo.findOneByOrFail({ id: k.claimId }), 'work'));
      expect(await pay()).toBe(550_000);
      await assign(k.claimId, k.c);
      const before = await ledger(k);
      expect([await pay(), await pay()]).toEqual([0, 0]);
      expect(await ledger(k)).toEqual(before);
    });

    it('two visits concluded not covered: the fee paid to B is not reported as paid to C', async () => {
      const k = await claimed();
      const visit = async (who: Actor) => {
        await technician.accept(k.claimId, { scheduledAt: new Date(Date.now() + 3600_000).toISOString() }, who);
        await technician.checkIn(k.claimId, {}, who);
        const photo = 'https://img.example.test/a.jpg';
        await technician.propose(k.claimId, { result: 'not_covered', notCoveredReasonCode: 'customer_misuse', findings: 'Khách tự tháo máy ra', evidenceRefs: [photo],
          partChecks: [{ declarationId: k.oldPartId, sealStatus: 'intact', photoRef: photo }] } as never, who);
        await manager.approve(k.claimId, { customerNote: 'Lỗi do tự tháo máy' }, sm);
      };
      await handOverAtAdvance(k, k.b);
      await visit(k.b);
      await db.query(`UPDATE warranty_claims SET status='disputed', customer_response='disputed' WHERE id=$1`, [k.claimId]);
      await assign(k.claimId, k.c);
      notifier.toUser.mockClear(); notifier.toManagers.mockClear();
      await visit(k.c);
      expect([await change(k.a), await change(k.b), await change(k.c)]).toEqual([-100_000, 100_000, 0]);
      expect(told(notifier.toUser).some((text) => text.startsWith(k.c.id) && /chưa chi 100\.000 ₫/.test(text))).toBe(true);
      expect(told(notifier.toManagers).some((text) => /chưa chi 100\.000 ₫/.test(text))).toBe(true);
    });

    it('C is told before he buys or works, at the handover and again when his conclusion is approved by itself; so are the managers', async () => {
      const { k, ofB } = await disputedAfterB();
      const before = await ledger(k);
      notifier.toUser.mockClear(); notifier.toManagers.mockClear();
      await assign(k.claimId, k.c);
      const toC = () => told(notifier.toUser).filter((text) => text.startsWith(k.c.id));
      expect(toC()).toEqual([expect.stringMatching(/đã chi cho kỹ thuật viên trước.*trước khi mua linh kiện/)]);
      expect(told(notifier.toManagers)).toEqual([expect.stringMatching(/đã chi cho kỹ thuật viên trước/)]);

      notifier.toUser.mockClear(); notifier.toManagers.mockClear();
      await startRework(k, k.c, ofB);
      expect((await db.query('SELECT status::text AS s FROM warranty_claims WHERE id=$1', [k.claimId]))[0].s).toBe('in_progress');
      expect(toC()).toEqual([expect.stringMatching(/đã chi cho kỹ thuật viên trước.*trước khi mua linh kiện/)]);
      expect(told(notifier.toManagers)).toEqual([expect.stringMatching(/tự động duyệt.*đã chi cho kỹ thuật viên trước/)]);
      expect(await ledger(k)).toEqual(before);
    });

    it('a claim whose payout is still free says nothing of the kind', async () => {
      const k = await claimed();
      await assign(k.claimId, k.b);
      await startRework(k, k.b);
      expect(told(notifier.toUser).concat(told(notifier.toManagers)).filter((text) => /đã chi cho/.test(text))).toEqual([]);
    });

    it('a manager who approves the work does not promise C a payout that is already used', async () => {
      const { k } = await disputedAfterB();
      const approve = async () => {
        await db.query(`UPDATE warranty_claims SET status='inspected' WHERE id=$1`, [k.claimId]);
        await seed(async (q) => {
          await q(`INSERT INTO warranty_visits(warranty_claim_id,technician_id,status,scheduled_at,proposed_result) SELECT id, technician_id, 'inspected', now(), 'covered_workmanship' FROM warranty_claims WHERE id=$1`, [k.claimId]);
        });
        notifier.toUser.mockClear();
        await manager.approve(k.claimId, {}, sm);
        return told(notifier.toUser).filter((text) => /đã được duyệt/.test(text));
      };
      await assign(k.claimId, k.c);
      expect(await approve()).toEqual([expect.stringMatching(/đã chi cho kỹ thuật viên trước/)]);
      const fresh = await claimed();
      await handOverAtAdvance(fresh, fresh.b);
      k.claimId = fresh.claimId;
      expect(await approve()).toEqual([expect.stringMatching(/FixHome trả công và linh kiện/)]);
    });
  });

  describe('A-NEW-03 the reason A gave survives the handover and is judged against A, once', () => {
    const sick = { reason: 'on_leave', note: 'Ốm sốt cao, có giấy khám', evidenceRefs: ['https://img.example.test/s.jpg'] } as never;
    const busy = { reason: 'busy', note: 'Đang kẹt một đơn khác', evidenceRefs: ['https://img.example.test/t.jpg'] } as never;
    const verdict = (valid: boolean, technicianId?: string) => ({ valid, note: 'Đã xem giấy tờ kèm theo', ...(technicianId ? { technicianId } : {}) });
    const conflict = { response: { code: 'CONFLICT' } };
    /** A says why he cannot come; the claim goes to B before anyone judges it. */
    async function handedWithReason() {
      const k = await claimed();
      await technician.reportUnavailable(k.claimId, sick, k.a);
      await handOverAtAdvance(k, k.b);
      return k;
    }
    const waiting = async (k: Case) => (await manager.list({ declineReview: 'pending', limit: 100 } as never)).data.some((row) => row.id === k.claimId);

    it('stays in front of the manager with its reason, note and photo, and out of B\'s sight', async () => {
      const k = await handedWithReason();
      const view = await detail.get(k.claimId);
      expect(view).toMatchObject({ declineReview: 'pending', declineReasonCode: 'on_leave', declineNote: 'Ốm sốt cao, có giấy khám', declineEvidenceRefs: ['https://img.example.test/s.jpg'],
        needsAction: true, needsActionReason: 'declined', technician: { id: k.b.id }, detail: { declined: { by: { id: k.a.id }, reasonCode: 'on_leave' } } });
      expect(await waiting(k)).toBe(true);
      expect((await manager.list({ view: 'needs_action', limit: 100 } as never)).data.map((row) => row.id)).toContain(k.claimId);
      expect(await technician.getMine(k.claimId, k.b)).toMatchObject({ declineReview: null, declineReasonCode: null, declineNote: null, declineEvidenceRefs: null });
    });

    it('valid: A gets exactly the advance back, once; B, the claim and the appointment are untouched', async () => {
      const k = await handedWithReason();
      const before = await db.query('SELECT status, technician_id, customer_slot_required, decline_review FROM warranty_claims WHERE id=$1', [k.claimId]);
      await manager.reviewDecline(k.claimId, verdict(true, k.a.id), sm);
      expect(await ledger(k)).toEqual([['WARRANTY_HANDOVER:1', 'A', -100_000], ['WARRANTY_HANDOVER_REFUND:1', 'A', 100_000]]);
      expect([await change(k.a), await change(k.b)]).toEqual([0, 0]);
      expect(await db.query('SELECT status, technician_id, customer_slot_required, decline_review FROM warranty_claims WHERE id=$1', [k.claimId])).toEqual(before);
      await expect(manager.reviewDecline(k.claimId, verdict(true, k.a.id), sm)).rejects.toMatchObject(conflict);
      await expect(manager.reviewDecline(k.claimId, verdict(false), sm)).rejects.toMatchObject(conflict);
      expect(await change(k.a)).toBe(0);
      expect(await waiting(k)).toBe(false);
    });

    it('not valid: no refund, and the penalty is A\'s', async () => {
      const k = await handedWithReason();
      await manager.reviewDecline(k.claimId, verdict(false), sm);
      expect([await change(k.a), await change(k.b)]).toEqual([-100_000, 0]);
      expect(await db.query('SELECT user_id, warranty_cause FROM reputation_events WHERE warranty_claim_id=$1', [k.claimId])).toEqual([{ user_id: k.a.id, warranty_cause: 'decline' }]);
      expect(await waiting(k)).toBe(false);
    });

    it('judged before the handover: A is not charged, and there is nothing left to judge or give back', async () => {
      const k = await claimed();
      await technician.reportUnavailable(k.claimId, sick, k.a);
      await manager.reviewDecline(k.claimId, verdict(true), sm);
      await handOverAtAdvance(k, k.b);
      expect(await ledger(k)).toEqual([]);
      await expect(manager.reviewDecline(k.claimId, verdict(true, k.a.id), sm)).rejects.toMatchObject(conflict);
    });

    it('B gives a reason too: each verdict lands on its own technician', async () => {
      const k = await handedWithReason();
      await technician.reportUnavailable(k.claimId, busy, k.b);
      // The current technician's comes first on the screen; A's is still reachable by name.
      expect(await detail.get(k.claimId)).toMatchObject({ declineReasonCode: 'busy', detail: { declined: { by: { id: k.b.id } } } });
      await manager.reviewDecline(k.claimId, verdict(true, k.a.id), sm);
      expect(await change(k.a)).toBe(0);
      expect((await db.query('SELECT decline_review AS r, declined_by_technician_id AS who FROM warranty_claims WHERE id=$1', [k.claimId]))[0]).toEqual({ r: 'pending', who: k.b.id });

      const other = await handedWithReason();
      await technician.reportUnavailable(other.claimId, busy, other.b);
      await assign(other.claimId, other.c);
      await manager.reviewDecline(other.claimId, verdict(false, other.b.id), sm);
      await manager.reviewDecline(other.claimId, verdict(true, other.a.id), sm);
      expect([await change(other.a), await change(other.b), await change(other.c)]).toEqual([0, 0, 0]);
      expect(await waiting(other)).toBe(false);
    });

    it('judged after C was paid out of the advance, even on a closed claim: A gets it back and FixHome bears it', async () => {
      const k = await handedWithReason();
      await assign(k.claimId, k.c);
      await startRework(k, k.c);
      await finish(k, k.c);
      expect(await borne(k)).toEqual([0, 200_000]);
      await db.query(`UPDATE warranty_claims SET status='resolved', resolved_at=now() WHERE id=$1`, [k.claimId]);
      await manager.reviewDecline(k.claimId, verdict(true, k.a.id), sm);
      expect([await change(k.a), await change(k.b), await change(k.c)]).toEqual([0, 0, 300_000]);
      expect(await borne(k)).toEqual([0, 300_000]);
    });

    it('two managers judge A at the same moment: one verdict, one refund', async () => {
      const k = await handedWithReason();
      const results = await Promise.allSettled([1, 2, 3].map(() => manager.reviewDecline(k.claimId, verdict(true, k.a.id), sm)));
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      for (const r of results) if (r.status === 'rejected') expect(r.reason).toMatchObject(conflict);
      expect(await change(k.a)).toBe(0);
    });

    it('a verdict and a handover at the same moment: whichever wins, a valid A ends up not charged', async () => {
      for (let i = 0; i < 6; i += 1) {
        const k = await claimed();
        settings['warranty.replacement_labor_cap'] = '100000';
        await technician.reportUnavailable(k.claimId, sick, k.a);
        const [judged, assigned] = await Promise.allSettled([manager.reviewDecline(k.claimId, verdict(true, k.a.id), sm), assign(k.claimId, k.b)]);
        for (const r of [judged, assigned]) if (r.status === 'rejected') expect(r.reason).toMatchObject(conflict);
        // The one that lost is asked again, as the message tells the manager to.
        if (assigned.status === 'rejected') await assign(k.claimId, k.b);
        if (judged.status === 'rejected') await manager.reviewDecline(k.claimId, verdict(true, k.a.id), sm);
        expect([await change(k.a), await change(k.b)]).toEqual([0, 0]);
        expect(await waiting(k)).toBe(false);
      }
    });

    it('a verdict meant for A never lands on the reason B gave meanwhile', async () => {
      const k = await claimed();
      await technician.reportUnavailable(k.claimId, sick, k.a);
      const stale = await db.getRepository(WarrantyClaim).findOneOrFail({ where: { id: k.claimId }, relations: ['technician'] });
      await handOverAtAdvance(k, k.b);
      await technician.reportUnavailable(k.claimId, busy, k.b);
      const read = vi.spyOn(db.getRepository(WarrantyClaim), 'findOne').mockResolvedValueOnce(stale);
      await expect(manager.reviewDecline(k.claimId, verdict(true), sm)).rejects.toMatchObject(conflict);
      read.mockRestore();
      expect(await change(k.a)).toBe(-100_000);
    });

    const HOUR = 3_600_000;
    const close = (k: Case) => db.query(`UPDATE warranty_claims SET status='resolved', resolved_at=now() WHERE id=$1`, [k.claimId]);
    const inView = async (k: Case, view: string) => {
      const { data, total, counts } = await manager.list({ view, search: k.claimId } as never);
      expect(counts.all).toBe(counts.needs_action + counts.following + counts.closed);
      expect(counts[view as 'closed']).toBe(total);
      return data.some((row) => row.id === k.claimId);
    };
    const badge = async (k: Case) => (await db.query(
      `SELECT count(*)::int AS n FROM warranty_claims claim LEFT JOIN users technician ON technician.id = claim.technician_id WHERE ${NEEDS_ACTION_SQL} AND claim.id = $1`, [k.claimId]))[0].n;

    it('a closed claim stays in "needs action" and its counts until the reason is judged, waiting since A gave it', async () => {
      const k = await handedWithReason();
      await startRework(k, k.b);
      await finish(k, k.b);
      await close(k);
      const [{ at }] = await db.query(`SELECT "before"->>'declinedAt' AS at FROM audit_logs WHERE resource_type='warranty_claim' AND resource_id=$1 AND action='WARRANTY_DECLINE_CARRIED'`, [k.claimId]);
      expect(await manager.get(k.claimId)).toMatchObject({ status: 'resolved', needsAction: true, needsActionReason: 'declined', needsActionSince: at, declineReview: 'pending', declineReasonCode: 'on_leave' });
      expect([await inView(k, 'needs_action'), await inView(k, 'following'), await inView(k, 'closed'), await badge(k)]).toEqual([true, false, false, 1]);
      await manager.reviewDecline(k.claimId, verdict(true, k.a.id), sm);
      expect(await manager.get(k.claimId)).toMatchObject({ needsAction: false, needsActionReason: null, needsActionSince: null });
      expect([await inView(k, 'needs_action'), await inView(k, 'following'), await inView(k, 'closed'), await badge(k)]).toEqual([false, false, true, 0]);
    });

    it('nobody judged it in time: the managers are reminded once, open or closed, and the claim row is not touched', async () => {
      const [open, closed, judged] = [await handedWithReason(), await handedWithReason(), await handedWithReason()];
      await close(closed);
      await manager.reviewDecline(judged.claimId, verdict(true), sm);
      const rows = () => db.query('SELECT * FROM warranty_claims WHERE id = ANY($1) ORDER BY id', [[open.claimId, closed.claimId]]);
      const before = await rows();
      const reminded = (k: Case) => notifier.toManagers.mock.calls.filter((call) => call[4] === k.claimId).length;
      notifier.toManagers.mockClear();
      await sweep.sweepFormerReviewOverdue(new Date(Date.now() + 11 * HOUR));
      expect([open, closed, judged].map(reminded)).toEqual([0, 0, 0]);
      // Two sweeps at once, then more: one reminder each. (Several batches: other tests leave reasons waiting too.)
      for (let i = 0; i < 3; i += 1) await Promise.all([1, 2].map(() => sweep.sweepFormerReviewOverdue(new Date(Date.now() + 13 * HOUR))));
      expect([open, closed, judged].map(reminded)).toEqual([1, 1, 0]);
      expect(await rows()).toEqual(before);
      // Reminded is not judged.
      expect([await waiting(open), await waiting(closed)]).toEqual([true, true]);
    });

    it('B said he could not come but came and finished: once the claim is past judging B, A\'s reason is the one shown and judged', async () => {
      const k = await handedWithReason();
      await technician.accept(k.claimId, { scheduledAt: new Date(Date.now() + HOUR).toISOString() }, k.b);
      await technician.reportUnavailable(k.claimId, busy, k.b);
      expect(await detail.get(k.claimId)).toMatchObject({ declineReasonCode: 'busy', detail: { declined: { by: { id: k.b.id } } } });
      await inspect(k, k.b);
      await finish(k, k.b);
      const ofA = { declineReview: 'pending', declineReasonCode: 'on_leave', declineNote: 'Ốm sốt cao, có giấy khám', detail: { declined: { by: { id: k.a.id }, reasonCode: 'on_leave' } } };
      expect(await detail.get(k.claimId)).toMatchObject(ofA);
      await close(k);
      expect(await detail.get(k.claimId)).toMatchObject({ ...ofA, needsAction: true });
      await expect(manager.reviewDecline(k.claimId, verdict(true, k.b.id), sm)).rejects.toMatchObject(conflict);
      // An older web names nobody: the verdict lands on the reason it was shown.
      await manager.reviewDecline(k.claimId, verdict(true), sm);
      expect(await ledger(k)).toEqual(expect.arrayContaining([['WARRANTY_HANDOVER_REFUND:1', 'A', 100_000]]));
      expect(await change(k.a)).toBe(0);
      expect(await inView(k, 'needs_action')).toBe(false);
      await expect(manager.reviewDecline(k.claimId, verdict(true), sm)).rejects.toMatchObject(conflict);
    });

    it('B was flagged silent, then accepted and finished: on the closed claim A\'s reason is shown and judged, and B\'s flag alone never keeps it in the queue', async () => {
      const flagB = async (k: Case) => {
        await db.query(`UPDATE warranty_claims SET tech_reminded_at = now() - interval '30 days' WHERE id=$1`, [k.claimId]);
        for (let i = 0; i < 5; i += 1) await sweep.sweepUnresponded(new Date());
        expect((await db.query('SELECT decline_review AS r, decline_reason_code AS c, declined_by_technician_id AS who FROM warranty_claims WHERE id=$1', [k.claimId]))[0])
          .toEqual({ r: 'pending', c: 'no_response', who: k.b.id });
        await startRework(k, k.b);
        await finish(k, k.b);
        await close(k);
      };
      const k = await handedWithReason();
      await flagB(k);
      expect(await detail.get(k.claimId)).toMatchObject({ declineReview: 'pending', declineReasonCode: 'on_leave', needsAction: true, needsActionReason: 'declined', detail: { declined: { by: { id: k.a.id } } } });
      await manager.reviewDecline(k.claimId, verdict(true, k.a.id), sm);
      expect(await change(k.a)).toBe(0);

      const flagOnly = await claimed();
      await assign(flagOnly.claimId, flagOnly.b);
      await flagB(flagOnly);
      for (const each of [k, flagOnly]) {
        expect((await manager.get(each.claimId)).needsAction).toBe(false);
        expect([await inView(each, 'needs_action'), await inView(each, 'closed'), await badge(each)]).toEqual([false, true, 0]);
      }
    });

    it('reads the history through its (resource_type, resource_id) index, whatever the size of the log', async () => {
      await seed(async (q) => {
        await q(`INSERT INTO warranty_claims(id,service_order_id,customer_id,technician_id,description,status,handover_count)
                 SELECT gen_random_uuid(), gen_random_uuid(), $1, $1, 'Nhiều yêu cầu', (ARRAY['resolved','rejected','accepted','in_progress'])[1 + n % 4]::warranty_claim_status_enum, (n % 5 = 0)::int FROM generate_series(1, 3000) n`, [sm.id]);
        await q(`INSERT INTO audit_logs(action,resource_type,resource_id) SELECT 'WARRANTY_CLAIM_ASSIGNED', 'warranty_claim', c.id::text FROM warranty_claims c CROSS JOIN generate_series(1, 10)`);
        await q(`INSERT INTO audit_logs(action,resource_type,resource_id) SELECT 'BOOKING_UPDATED', 'booking', gen_random_uuid()::text FROM generate_series(1, 20000)`);
      });
      await db.query('ANALYZE warranty_claims'); await db.query('ANALYZE audit_logs');
      const from = 'FROM warranty_claims claim LEFT JOIN users technician ON technician.id = claim.technician_id';
      for (const [sql, params] of [
        [`SELECT count(*) ${from} WHERE ${NEEDS_ACTION_SQL}`, []],
        [`SELECT count(*) FILTER (WHERE ${NEEDS_ACTION_SQL}), count(*) FILTER (WHERE ${FOLLOWING_SQL}), count(*) FILTER (WHERE ${CLOSED_SQL}) ${from}`, []],
        [FORMER_DECLINE_DUE_SQL, [new Date(), 20]],
      ] as Array<[string, unknown[]]>) {
        const plan = (await db.query(`EXPLAIN (ANALYZE, COSTS OFF) ${sql}`, params)).map((r: Record<string, string>) => r['QUERY PLAN']).join('\n');
        expect(plan).not.toMatch(/Seq Scan on audit_logs/);
        // Both columns in the index condition: one claim's history at a time, never the whole warranty part of the log.
        const conditions = plan.match(/Index Cond: .*resource_type.*/g) ?? [];
        expect(conditions.length).toBeGreaterThan(0);
        for (const line of conditions) expect(line).toContain('resource_id');
      }
    }, 60000);

    it('a flag the sweep set is not a reason: handing over ends it, as before', async () => {
      const k = await claimed();
      await db.query(`UPDATE warranty_claims SET decline_review='pending', decline_reason_code='no_response', declined_by_technician_id=$2, declined_at=now() WHERE id=$1`, [k.claimId, k.a.id]);
      await handOverAtAdvance(k, k.b);
      expect(await waiting(k)).toBe(false);
    });
  });

  describe('P1-03 who reads the customer\'s phone on a warranty claim', () => {
    const phoneOf = async (who: Actor) => (await db.query('SELECT phone_number AS p FROM users WHERE id=$1', [who.id]))[0].p as string;
    const setStatus = (k: Case, status: string) => db.query('UPDATE warranty_claims SET status=$2 WHERE id=$1', [k.claimId, status]);

    it('active claim: its technician and the managers read it, in the list and the detail', async () => {
      const k = await claimed(), phone = await phoneOf(k.customer);
      expect(phone).toMatch(/^09\d{8}$/);
      for (const status of ['accepted', 'inspected', 'in_progress', 'awaiting_customer', 'disputed']) {
        await setStatus(k, status);
        expect((await technician.getMine(k.claimId, k.a)).order.customerPhone).toBe(phone);
        expect((await technician.listMine(k.a)).items[0].order.customerPhone).toBe(phone);
        expect((await manager.get(k.claimId)).order.customerPhone).toBe(phone);
      }
    });

    it('closed claim: blank for its technician, history kept; the managers still read it', async () => {
      const k = await claimed(), phone = await phoneOf(k.customer);
      for (const status of ['resolved', 'rejected']) {
        await setStatus(k, status);
        for (const view of [await technician.getMine(k.claimId, k.a), (await technician.listMine(k.a)).items[0]]) {
          expect(view.order).toMatchObject({ customerPhone: '', customerName: 'Tài khoản thử', addressSummary: '1 Đường Thử, Huyện Thử, Tỉnh Thử' });
          expect(JSON.stringify(view)).not.toContain(phone);
        }
        expect((await manager.get(k.claimId)).order.customerPhone).toBe(phone);
        expect((await detail.get(k.claimId)).order.customerPhone).toBe(phone);
      }
    });

    it('handed over: the former technician reads the history without the phone at every step, the current one keeps it, a stranger finds nothing', async () => {
      const k = await claimed(), phone = await phoneOf(k.customer);
      await assign(k.claimId, k.b);
      for (const status of ['accepted', 'in_progress', 'awaiting_customer', 'disputed', 'resolved']) {
        await setStatus(k, status);
        const past = await technician.getMine(k.claimId, k.a);
        expect(past).toMatchObject({ reassignedAway: true, status, order: { customerPhone: '', customerName: 'Tài khoản thử' } });
        expect(JSON.stringify(past)).not.toContain(phone);
        expect((await technician.getMine(k.claimId, k.b)).order.customerPhone).toBe(status === 'resolved' ? '' : phone);
      }
      expect((await technician.listMine(k.a)).items).toEqual([]);
      await expect(technician.getMine(k.claimId, k.c)).rejects.toMatchObject({ response: { code: 'NOT_FOUND' } });
    });
  });
});
