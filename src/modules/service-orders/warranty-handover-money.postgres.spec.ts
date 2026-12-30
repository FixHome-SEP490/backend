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
import { WarrantyClaimReadService } from './warranty-claim-read.service';
import { WarrantyClaimsManagerService } from './warranty-claims-manager.service';
import { WarrantyClaimsTechnicianService } from './warranty-claims-technician.service';
import { WarrantyCostService } from './warranty-cost.service';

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
});
