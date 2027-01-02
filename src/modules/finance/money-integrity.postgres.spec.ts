import 'reflect-metadata';
import { createHmac, randomUUID } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DataSource, type EntityManager, type EntityTarget, type ObjectLiteral } from 'typeorm';
import { CostItemType, Role } from '../../shared/enums';
import { AuditLogService } from '../audit-log/audit-log.service';
import { AuditLog } from '../audit-log/entities/audit-log.entity';
import { BookingsService } from '../bookings/bookings.service';
import { Booking } from '../bookings/entities/booking.entity';
import { BookingMedia } from '../bookings/entities/booking-media.entity';
import { CustomerWalletService } from '../customer-wallet/customer-wallet.service';
import { CustomerWallet } from '../customer-wallet/entities/customer-wallet.entity';
import { CustomerWalletTransaction } from '../customer-wallet/entities/customer-wallet-transaction.entity';
import { Payment } from './entities/payment.entity';
import { PlatformDue } from './entities/platform-due.entity';
import { FinanceService } from './finance.service';
import { Quotation } from '../quotations/entities/quotation.entity';
import { QuotationItem } from '../quotations/entities/quotation-item.entity';
import { QuotationsService } from '../quotations/quotations.service';
import { AdditionalCostItem } from '../service-orders/entities/additional-cost-item.entity';
import { AdditionalCostRequest } from '../service-orders/entities/additional-cost-request.entity';
import { ArrivalCheckIn } from '../service-orders/entities/arrival-check-in.entity';
import { Cancellation } from '../service-orders/entities/cancellation.entity';
import { CancellationStrike } from '../service-orders/entities/cancellation-strike.entity';
import { CashSettlement } from '../service-orders/entities/cash-settlement.entity';
import { CommissionDue } from '../service-orders/entities/commission-due.entity';
import { CustomerServiceConfirmation } from '../service-orders/entities/customer-service-confirmation.entity';
import { Invoice } from '../service-orders/entities/invoice.entity';
import { InvoiceItem } from '../service-orders/entities/invoice-item.entity';
import { OrderStatusHistory } from '../service-orders/entities/order-status-history.entity';
import { RepairEvidence } from '../service-orders/entities/repair-evidence.entity';
import { ServiceOrder } from '../service-orders/entities/service-order.entity';
import { TechnicianAssignment } from '../service-orders/entities/technician-assignment.entity';
import { WarrantyCoverage } from '../service-orders/entities/warranty-coverage.entity';
import { ServiceOrdersService } from '../service-orders/service-orders.service';
import { Service } from '../services/entities/service.entity';
import { SupportCase } from '../support-cases/entities/support-case.entity';
import { SupportCasesService } from '../support-cases/support-cases.service';
import { TechnicianProfile } from '../technicians/entities/technician-profile.entity';
import { TechnicianSkill } from '../technicians/entities/technician-skill.entity';
import { Address } from '../users/entities/address.entity';
import { User } from '../users/entities/user.entity';
import { VisitGroup } from '../visit-groups/entities/visit-group.entity';
import { VisitGroupItem } from '../visit-groups/entities/visit-group-item.entity';
import { VisitGroupsService } from '../visit-groups/visit-groups.service';
import { RepairFailureVoucherEvidence } from '../vouchers/repair-failure-voucher-evidence';
import { VouchersService } from '../vouchers/vouchers.service';
import { Wallet } from '../wallet/entities/wallet.entity';
import { WalletTransaction } from '../wallet/entities/wallet-transaction.entity';
import { WithdrawalRequest } from '../wallet/entities/withdrawal-request.entity';
import { SettlementService } from '../wallet/settlement.service';
import { WalletService } from '../wallet/wallet.service';

/**
 * Money that can move twice or go missing, on a real PostgreSQL 16 with the real booking, order, finance, voucher and wallet
 * services (review 30/12/2026). Opt-in only: a fresh database on an isolated, throwaway server at loopback. Never reads .env,
 * DATABASE_* or a shared connection string. Run with MONEY_ISOLATED_PG=1 (and MONEY_PG_PORT when not 5432). Accounts and "a
 * technician took the job" are written with session_replication_role=replica; every command under test runs with triggers and FKs on.
 */
const PG = process.env.MONEY_ISOLATED_PG === '1';
const VNPAY_SECRET = 'synthetic-money-hmac-secret';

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
type Customer = Actor & { addressId: string };

describe.skipIf(!PG)('money integrity on isolated PostgreSQL', () => {
  const database = `fixhome_money_${randomUUID().replaceAll('-', '').slice(0, 20)}`;
  const connection = { type: 'postgres' as const, host: '127.0.0.1', port: Number(process.env.MONEY_PG_PORT ?? 5432),
    username: 'postgres', password: 'postgres', ssl: false, synchronize: false, logging: false };
  let admin: DataSource;
  let db: DataSource;
  let created = false;
  let audit: AuditLogService;
  let wallets: CustomerWalletService;
  let technicianWallets: WalletService;
  let bookings: BookingsService;
  let visits: VisitGroupsService;
  let quotations: QuotationsService;
  let finance: FinanceService;
  let orders: ServiceOrdersService;
  let vouchers: VouchersService;
  const environment: Record<string, string> = { VNPAY_TMN_CODE: 'TESTMN01', VNPAY_HASH_SECRET: VNPAY_SECRET,
    VNPAY_PAYMENT_URL: 'https://pay.example.test/vpcpay.html', VNPAY_RETURN_URL: 'https://api.example.test/return' };
  const serviceId = randomUUID();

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
    // A migration sets the database time zone, which only new sessions take. Reconnect: otherwise the session
    // that migrated stays on UTC and prints the same timestamps differently from the rest of the pool.
    await db.destroy();
    await db.initialize();

    const repo = <T extends ObjectLiteral>(entity: EntityTarget<T>) => db.getRepository(entity) as never;
    const none = undefined as never;
    audit = new AuditLogService(repo(AuditLog));
    wallets = new CustomerWalletService(repo(CustomerWallet), repo(CustomerWalletTransaction), db);
    technicianWallets = new WalletService(repo(Wallet), repo(WalletTransaction), repo(WithdrawalRequest), repo(User), db, config as never, audit);
    const settlement = new SettlementService(technicianWallets, db);
    const cases = new SupportCasesService(repo(SupportCase), repo(Booking), repo(ServiceOrder), repo(Invoice), repo(CashSettlement), repo(TechnicianAssignment),
      audit, { get: () => undefined } as never, none, wallets);
    vouchers = new VouchersService(db, new RepairFailureVoucherEvidence(), { get: () => finance } as never);
    finance = new FinanceService(repo(Invoice), repo(ServiceOrder), repo(Booking), repo(TechnicianAssignment), repo(CashSettlement), repo(CommissionDue),
      repo(Payment), repo(PlatformDue), db, config as never, cases, audit, {} as never, { get: (key: string) => environment[key] } as never, {} as never,
      settlement, technicianWallets, wallets, vouchers);
    orders = new ServiceOrdersService(repo(ServiceOrder), repo(TechnicianAssignment), repo(OrderStatusHistory), repo(ArrivalCheckIn), repo(RepairEvidence),
      repo(Cancellation), repo(CancellationStrike), repo(Invoice), repo(InvoiceItem), repo(WarrantyCoverage), repo(AdditionalCostRequest), repo(User),
      repo(TechnicianProfile), repo(CustomerServiceConfirmation), db, config as never, audit, {} as never, finance, settlement);
    bookings = new BookingsService(repo(Booking), repo(BookingMedia), repo(User), repo(Service), repo(Address), repo(TechnicianProfile), repo(TechnicianSkill),
      audit, db, {} as never, config as never);
    visits = new VisitGroupsService(db, repo(VisitGroup), repo(VisitGroupItem), bookings, config as never, cases, audit, {} as never, orders);
    quotations = new QuotationsService(repo(Quotation), repo(QuotationItem), repo(AdditionalCostRequest), repo(AdditionalCostItem), repo(ServiceOrder),
      repo(Booking), repo(TechnicianAssignment), db, config as never, audit);

    const categoryId = randomUUID();
    await db.query(`INSERT INTO service_categories(id,code,name,is_active) VALUES ($1,$2,'Danh mục thử',true)`, [categoryId, `C${categoryId.slice(0, 8)}`]);
    await db.query(`INSERT INTO services(id,category_id,code,name,pricing_mode,is_active) VALUES ($1,$2,$3,'Sửa thiết bị','inspection_required',true)`,
      [serviceId, categoryId, `S${serviceId.slice(0, 8)}`]);
  }, 300000);

  beforeEach(() => {
    for (const key of Object.keys(settings)) delete settings[key];
    settings['visit_group.enabled'] = 'true';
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
    const runner = db.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    try {
      await runner.query(`SET LOCAL session_replication_role = replica`);
      await work((sql, params) => runner.query(sql, params));
      await runner.commitTransaction();
    } catch (error) {
      if (runner.isTransactionActive) await runner.rollbackTransaction();
      throw error;
    } finally {
      await runner.release();
    }
  }

  async function account(role: Role, overrides?: Record<string, boolean>): Promise<Actor> {
    const id = randomUUID();
    await seed(async (q) => {
      await q(`INSERT INTO users(id,email,full_name,role,password_hash,status,is_active) VALUES ($1,$2,'Tài khoản thử',$3,'x','active',true)`,
        [id, `u-${id}@example.test`, role]);
      if (overrides) await q('INSERT INTO user_scopes(user_id,permission_overrides) VALUES ($1,$2::jsonb)', [id, JSON.stringify(overrides)]);
    });
    return { id, role };
  }
  /** A customer with an address and this much in the wallet, put there by a real ledger entry. */
  async function customerWith(balance: number): Promise<Customer> {
    const customer = await account(Role.CUSTOMER), addressId = randomUUID();
    await db.query(`INSERT INTO addresses(id,user_id,line1,district,province,lat,lng) VALUES ($1,$2,'1 Đường Thử','Huyện Thử','Tỉnh Thử',10.7,106.6)`, [addressId, customer.id]);
    if (balance > 0) await wallets.applyStandalone({ userId: customer.id, type: 'top_up', amount: balance, idempotencyKey: `T:${randomUUID()}` });
    return { ...customer, addressId };
  }

  /** A published 10.000đ voucher the customer has applied to this order or visit. */
  async function voucherOn(customer: Customer, scopeId: string) {
    const platformAdmin = await account(Role.ADMIN);
    const campaign = await vouchers.createCampaign(platformAdmin, { code: `MN${randomUUID().slice(0, 8).toUpperCase()}`, name: 'Giảm 10.000đ', kind: 'GENERAL', discount: 'FIXED',
      value: 10000, capVnd: null, minimumVnd: 0, categoryIds: [], serviceIds: [], quota: 10,
      startsAt: new Date(Date.now() - 3600_000).toISOString(), endsAt: new Date(Date.now() + 86400_000).toISOString() } as never);
    await vouchers.transitionCampaign(platformAdmin, campaign.id, { status: 'PUBLISHED', version: campaign.version, commandId: randomUUID() } as never);
    const claim = await vouchers.claim(customer, campaign.code);
    return vouchers.apply(customer, { claimId: claim.id, scopeId, attemptId: randomUUID() });
  }

  const windowDto = () => ({ preferredStartAt: new Date(Date.now() + 2 * 3600_000).toISOString(), preferredEndAt: new Date(Date.now() + 5 * 3600_000).toISOString() });
  /** The state matching leaves once a technician has the job. */
  async function dispatch(booking: { id: string }, status: 'accepted' | 'en_route' = 'en_route', arrived = true, technician?: Actor) {
    const holder = technician ?? await account(Role.TECHNICIAN), orderId = randomUUID(), assignmentId = randomUUID();
    await seed(async (q) => {
      await q(`UPDATE bookings SET status='matched' WHERE id=$1`, [booking.id]);
      await q(`INSERT INTO service_orders(id,booking_id,code,status) VALUES ($1,$2,$3,$4)`, [orderId, booking.id, `FH-${orderId.slice(0, 8)}`, status]);
      await q(`INSERT INTO technician_assignments(id,service_order_id,technician_id,is_active,assigned_at) VALUES ($1,$2,$3,true,now() - interval '1 hour')`,
        [assignmentId, orderId, holder.id]);
      if (arrived && status === 'en_route') {
        await q(`INSERT INTO arrival_check_ins(service_order_id,technician_id,result,lat,lng,accuracy_meters,checked_in_at) VALUES ($1,$2,'valid',10.7,106.6,10,now())`,
          [orderId, holder.id]);
      }
    });
    return { orderId, assignmentId, technician: holder };
  }
  const quote = (orderId: string, technician: Actor, labor: number) => quotations.createQuotation(orderId,
    { items: [{ type: CostItemType.LABOR, description: 'Công sửa', quantity: 1, unitPrice: labor }] } as never, technician);
  /** Approved, repaired, photographed and handed over by the real command, which also issues the invoice. */
  async function repairAndHandOver(orderId: string, technician: Actor, customer: Actor, labor: number) {
    const sent = await quote(orderId, technician, labor);
    await quotations.decideQuotation(sent.id, 'APPROVE', customer);
    await seed(async (q) => {
      await q(`UPDATE service_orders SET status='under_repair' WHERE id=$1`, [orderId]);
      await q(`INSERT INTO repair_evidences(service_order_id,uploader_id,type,media_url) VALUES ($1,$2,'after','cloudinary://after')`, [orderId, technician.id]);
    });
    await orders.requestCompletion(orderId, {}, technician);
    const [invoice] = await db.query('SELECT id FROM invoices WHERE service_order_id=$1', [orderId]);
    return invoice.id as string;
  }
  /** One order repaired for this much labour, waiting for its payment. */
  async function handedOver(labor: number, balance = 500000) {
    const customer = await customerWith(balance);
    const booking = await bookings.create({ serviceId, addressId: customer.addressId, ...windowDto(), description: 'Máy không chạy' } as never, customer);
    const { orderId, technician } = await dispatch(booking);
    return { customer, orderId, technician, invoiceId: await repairAndHandOver(orderId, technician, customer, labor) };
  }
  /** A visit of two devices, both repaired, waiting for its one payment of 120.000đ. */
  async function visitHandedOver() {
    const customer = await customerWith(500000);
    const visit = await visits.create({ addressId: customer.addressId, ...windowDto(), idempotencyKey: randomUUID(),
      items: [{ serviceId, description: 'Máy một' }, { serviceId, description: 'Máy hai' }] } as never, customer);
    const [one, two] = visit.items.map((item) => ({ id: item.booking!.id as string }));
    const first = await dispatch(one), second = await dispatch(two, 'en_route', true, first.technician);
    await repairAndHandOver(first.orderId, first.technician, customer, 80000);
    await repairAndHandOver(second.orderId, first.technician, customer, 40000);
    return { customer, visitId: visit.id as string, orderId: first.orderId, orderIds: [first.orderId, second.orderId], technician: first.technician };
  }

  const count = async (sql: string, params: unknown[]): Promise<number> => (await db.query(`SELECT count(*)::int AS n FROM ${sql}`, params))[0].n;

  /** Waits until `sessions` sessions of this database are blocked on a lock, so an interleaving is proven rather than hoped for. */
  async function blocked(sessions: number) {
    for (let i = 0; i < 100; i += 1) {
      const [row] = await admin.query(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=$1 AND wait_event_type='Lock'`, [database]);
      if (row.n >= sessions) return;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error(`Expected ${sessions} blocked session(s)`);
  }
  /** A VNPay notification for this payment link, signed like the provider's. */
  function ipnFor(paymentUrl: string, changes: Record<string, string> = {}): Record<string, string> {
    const asked = new URL(paymentUrl).searchParams;
    const fields: Record<string, string> = { vnp_TmnCode: 'TESTMN01', vnp_TxnRef: asked.get('vnp_TxnRef')!, vnp_Amount: asked.get('vnp_Amount')!,
      vnp_ResponseCode: '00', vnp_TransactionStatus: '00', vnp_TransactionNo: String(Date.now()), vnp_PayDate: asked.get('vnp_CreateDate')!, ...changes };
    const signed = Object.keys(fields).sort().map((key) => `${key}=${encodeURIComponent(fields[key]).replace(/%20/g, '+')}`).join('&');
    return { ...fields, vnp_SecureHash: createHmac('sha512', VNPAY_SECRET).update(signed, 'utf8').digest('hex') };
  }

  describe('A-NEW-01: a VNPay success that meets an attempt closed after its first read', () => {
    type Attempt = { table: 'payments' | 'visit_group_payments'; id: string };
    const attemptOf = async (table: Attempt['table'], query: Record<string, string>): Promise<Attempt> =>
      ({ table, id: (await db.query(`SELECT id FROM ${table} WHERE idempotency_key=$1`, [query.vnp_TxnRef]))[0].id });
    /** The link ran out an hour ago, past the grace too. */
    const age = (attempt: Attempt) => seed((q) => q(`UPDATE ${attempt.table} SET expires_at=now() - interval '1 hour' WHERE id=$1`, [attempt.id]));

    async function soloLink() {
      const o = await handedOver(120000);
      const query = ipnFor((await finance.createVnpayPaymentUrl(o.invoiceId, o.customer, '127.0.0.1')).paymentUrl);
      const attempt = await attemptOf('payments', query);
      await age(attempt);
      return { ...o, orderIds: [o.orderId], query, attempt, pay: () => finance.payInvoiceWithWallet(o.invoiceId, o.customer) as Promise<unknown>,
        close: (m: EntityManager) => (finance as any).closeAbandonedVnpayAttempts(m, [o.invoiceId], o.customer) as Promise<void> };
    }
    async function visitLink() {
      const v = await visitHandedOver();
      const query = ipnFor((await finance.createVisitVnpayUrl(v.visitId, v.customer, '127.0.0.1')).paymentUrl);
      const attempt = await attemptOf('visit_group_payments', query);
      await age(attempt);
      return { ...v, query, attempt, pay: () => finance.payVisitWithWallet(v.visitId, v.customer) as Promise<unknown>,
        close: async (m: EntityManager) => {
          await m.query('SELECT id FROM visit_groups WHERE id=$1 FOR UPDATE', [v.visitId]);
          await (finance as any).closeAbandonedVisitVnpayAttempts(m, v.visitId, v.customer);
        } };
    }
    const links = { solo: soloLink, visit: visitLink };
    type Link = Awaited<ReturnType<typeof soloLink>> | Awaited<ReturnType<typeof visitLink>>;

    /** The wallet payment holds its uncommitted closure while the callback, which already read "pending", waits on it. */
    async function walletWins(link: Pick<Link, 'customer' | 'pay' | 'query'>) {
      const runner = db.createQueryRunner();
      await runner.connect();
      await runner.startTransaction();
      let paying: Promise<unknown>, answering: ReturnType<FinanceService['handleVnpayIpn']>;
      try {
        await runner.query('SELECT id FROM customer_wallets WHERE user_id=$1 FOR UPDATE', [link.customer.id]);
        paying = link.pay();
        await blocked(1);
        answering = finance.handleVnpayIpn(link.query);
        await blocked(2);
      } finally {
        await runner.rollbackTransaction();
        await runner.release();
      }
      await paying;
      return answering;
    }
    const state = async (link: Pick<Link, 'attempt' | 'orderIds' | 'customer' | 'technician'>) => ({
      attempt: (await db.query(`SELECT lower(status::text) AS status, failure_code AS code FROM ${link.attempt.table} WHERE id=$1`, [link.attempt.id]))[0],
      reference: (await db.query(`SELECT provider_reference AS ref FROM ${link.attempt.table} WHERE id=$1`, [link.attempt.id]))[0].ref as string | null,
      cases: await count('support_cases WHERE service_order_id = ANY($1::uuid[])', [link.orderIds]),
      audits: await count(`audit_logs WHERE resource_id=$1 AND action IN ('VNPAY_PAID_AFTER_EXPIRY','VNPAY_PAID_AFTER_CLOSE')`, [link.attempt.id]),
      settled: await count(`payments p JOIN invoices i ON i.id=p.invoice_id WHERE i.service_order_id = ANY($1::uuid[]) AND lower(p.status::text)='verified'`, [link.orderIds]),
      paid: await count(`invoices WHERE service_order_id = ANY($1::uuid[]) AND lower(payment_status::text)='paid'`, [link.orderIds]),
      customerPaid: await count(`customer_wallet_transactions t JOIN customer_wallets w ON w.id=t.wallet_id WHERE w.user_id=$1 AND t.type='invoice_payment'`, [link.customer.id]),
      credits: await count('wallet_transactions t JOIN wallets w ON w.id=t.wallet_id WHERE w.technician_id=$1', [link.technician.id]),
    });

    const entriesOf = async (userId: string) => (await db.query(`SELECT t.amount::int AS amount FROM customer_wallet_transactions t JOIN customer_wallets w ON w.id=t.wallet_id WHERE w.user_id=$1 AND t.type='invoice_payment'`, [userId])).map((r: { amount: number }) => r.amount);

    for (const kind of ['solo', 'visit'] as const) {
      it(`${kind}: the wallet pays while the callback waits: one settlement, one held payment, one case, also after replays`, async () => {
        const link = await links[kind]();
        expect(['00', '02']).toContain((await walletWins(link)).RspCode);
        const n = link.orderIds.length;
        const once = { attempt: { status: 'cancelled', code: 'VNPAY_PAID_AFTER_EXPIRY' }, reference: link.query.vnp_TransactionNo, cases: 1, audits: 1, settled: n, paid: n, customerPaid: 1, credits: n };
        expect(await state(link)).toEqual(once);
        expect((await Promise.all([finance.handleVnpayIpn(link.query), finance.handleVnpayIpn(link.query)])).map((a) => a.RspCode)).toEqual(['02', '02']);
        expect(await state(link)).toEqual(once);
      });

      it(`${kind}: only the expiry commits, two identical callbacks wait on it: nothing is paid, the money is held once`, async () => {
        const link = await links[kind]();
        let answers: Promise<Array<{ RspCode: string }>>;
        await db.transaction(async (m) => {
          await link.close(m);
          answers = Promise.all([finance.handleVnpayIpn(link.query), finance.handleVnpayIpn(link.query)]);
          await blocked(2);
        });
        for (const answer of await answers!) expect(['00', '02']).toContain(answer.RspCode);
        expect(await state(link)).toEqual({ attempt: { status: 'cancelled', code: 'VNPAY_PAID_AFTER_EXPIRY' }, reference: link.query.vnp_TransactionNo, cases: 1, audits: 1, settled: 0, paid: 0, customerPaid: 0, credits: 0 });
      });

      it(`${kind}: two identical callbacks on an open attempt still settle once and hold nothing; a bad signature or amount changes nothing`, async () => {
        const link = await links[kind]();
        expect((await finance.handleVnpayIpn({ ...link.query, vnp_SecureHash: '0'.repeat(128) })).RspCode).toBe('97');
        const url = `https://pay.example.test/?${new URLSearchParams({ vnp_TxnRef: link.query.vnp_TxnRef, vnp_Amount: '100', vnp_CreateDate: link.query.vnp_PayDate })}`;
        expect((await finance.handleVnpayIpn(ipnFor(url))).RspCode).toBe('04');
        expect(await state(link)).toMatchObject({ attempt: { status: 'pending', code: null }, cases: 0, audits: 0, settled: 0, paid: 0 });
        await Promise.all([finance.handleVnpayIpn(link.query), finance.handleVnpayIpn(link.query)]);
        const n = link.orderIds.length;
        expect(await state(link)).toMatchObject({ attempt: { status: 'verified', code: null }, cases: 0, audits: 0, settled: n, paid: n, customerPaid: 0, credits: n });
      });
    }

    it('solo: the invoice was reissued at 320.000đ while the 120.000đ link was still pending: the money is held once, the new invoice stays unpaid', async () => {
      const link = await soloLink();
      await orders.requestHandoverUpdate(link.orderId, 'Thiếu một linh kiện', link.customer);
      await seed((q) => q(`INSERT INTO order_part_declarations(service_order_id,quotation_id,name,quantity,source,billed,reference_price_vnd,status,no_serial,no_old_part,installed_at)
        SELECT $1,(SELECT id FROM quotations WHERE service_order_id=$1 LIMIT 1),'Tụ điện',1,(enum_range(NULL::part_declaration_source_enum))[1],true,200000,'installed',true,true,now()`, [link.orderId]));
      await orders.requestCompletion(link.orderId, {}, link.technician);
      expect(await state(link)).toMatchObject({ attempt: { status: 'pending', code: null }, cases: 0 });
      expect((await finance.handleVnpayIpn({ ...link.query, vnp_SecureHash: '0'.repeat(128) })).RspCode).toBe('97');
      const url = `https://pay.example.test/?${new URLSearchParams({ vnp_TxnRef: link.query.vnp_TxnRef, vnp_Amount: '32000000', vnp_CreateDate: link.query.vnp_PayDate })}`;
      expect((await finance.handleVnpayIpn(ipnFor(url))).RspCode).toBe('04');
      expect(await state(link)).toMatchObject({ attempt: { status: 'pending', code: null }, cases: 0, audits: 0 });

      const held = { attempt: { status: 'cancelled', code: 'VNPAY_PAID_AFTER_CLOSE' }, reference: link.query.vnp_TransactionNo, cases: 1, audits: 1, settled: 0, paid: 0, customerPaid: 0, credits: 0 };
      for (const answer of await Promise.all([finance.handleVnpayIpn(link.query), finance.handleVnpayIpn(link.query)])) expect(['00', '02']).toContain(answer.RspCode);
      expect(await state(link)).toEqual(held);
      expect((await finance.handleVnpayIpn(link.query)).RspCode).toBe('02');
      expect(await state(link)).toEqual(held);
      // The reissued invoice is still the customer's to pay, in full and by any rail.
      await finance.payInvoiceWithWallet(link.invoiceId, link.customer);
      expect(await entriesOf(link.customer.id)).toEqual([320000]);
      expect(await state(link)).toEqual({ ...held, settled: 1, paid: 1, customerPaid: 1, credits: 1 });
    });

    it.each([
      ['ended', `ends_at=now() - interval '1 minute', starts_at=now() - interval '1 day'`],
      ['paused', `active=false, status='PAUSED'`],
    ])('voucher: a hold is still read back, and paid, once its campaign has %s', async (_name, change) => {
      const o = await handedOver(120000), reservation = await voucherOn(o.customer, o.orderId);
      const before = await vouchers.getHold(o.customer, o.orderId);
      await seed((q) => q(`UPDATE voucher_campaigns SET ${change} WHERE id=(SELECT campaign_id FROM voucher_reservations WHERE id=$1)`, [reservation.id]));
      expect(await vouchers.getHold(o.customer, o.orderId)).toEqual(before);
      expect(before).toMatchObject({ reservation: { id: reservation.id }, preview: { originalGrossVnd: 120000, customerDueVnd: 110000 } });
      // Nobody else can start using it.
      await expect(vouchers.checkoutPreview(o.customer, before!.reservation.claimId, o.orderId)).rejects.toThrow();
      await finance.payInvoiceWithWallet(o.invoiceId, o.customer, reservation.id);
      expect((await db.query('SELECT state::text AS state FROM voucher_reservations WHERE id=$1', [reservation.id]))[0].state).toBe('REDEEMED');
    });

    it('voucher: the hold and its link expire under the wallet payment: the evidence is quarantined and the money held once', async () => {
      const o = await handedOver(120000), reservation = await voucherOn(o.customer, o.orderId);
      const query = ipnFor((await finance.createVnpayPaymentUrl(o.invoiceId, o.customer, '127.0.0.1', 'web', undefined, reservation.id)).paymentUrl);
      const attempt = await attemptOf('payments', query);
      await age(attempt);
      await seed((q) => q(`UPDATE voucher_reservations SET reserved_at=reserved_at - interval '1 hour', expires_at=expires_at - interval '1 hour' WHERE id=$1`, [reservation.id]));
      const link = { ...o, orderIds: [o.orderId], query, attempt, pay: () => finance.payInvoiceWithWallet(o.invoiceId, o.customer) as Promise<unknown> };
      await walletWins(link);
      await finance.handleVnpayIpn(query);
      expect(await state(link)).toEqual({ attempt: { status: 'cancelled', code: 'VNPAY_PAID_AFTER_EXPIRY' }, reference: query.vnp_TransactionNo, cases: 1, audits: 1, settled: 1, paid: 1, customerPaid: 1, credits: 1 });
      expect(await count(`voucher_funding_entries e JOIN voucher_payment_links l ON l.id=e.link_id WHERE l.reservation_id=$1 AND e.kind='QUARANTINED'`, [reservation.id])).toBe(1);
      expect((await db.query('SELECT state::text AS state FROM voucher_reservations WHERE id=$1', [reservation.id]))[0].state).toBe('EXPIRED');
    });
  });

  describe('P1-01: the parts rate of the first issue follows the invoice', () => {
    const figures = async (orderId: string) => (await db.query(`SELECT parts_total::int AS parts, parts_warranty_ops_fee::int AS fee,
      parts_warranty_ops_rate_snapshot::float AS rate, commission_amount::int AS commission FROM invoices WHERE service_order_id=$1`, [orderId]))[0];
    const recorded = (invoiceId: string) => count(`audit_logs WHERE resource_type='invoice' AND resource_id=$1 AND action='INVOICE_PARTS_RATE_RECORDED'`, [invoiceId]);
    const preview = async (orderId: string) => (orders as any).technicianNetPreview(await db.getRepository(ServiceOrder).findOneByOrFail({ id: orderId })) as Promise<Record<string, number>>;
    const reopen = (o: { orderId: string; customer: Customer }) => orders.requestHandoverUpdate(o.orderId, 'Thiếu một linh kiện', o.customer);
    /** 100.000đ of labour handed over at this parts rate; reopened, a 200.000đ part installed, the rate now 3%. */
    async function reopenedWithPart(bps: number, legacy = false) {
      settings['parts.warranty_ops_fee_bps'] = String(bps);
      const o = await handedOver(100000);
      // What an invoice issued before the rate was always recorded looks like: 0 and no record.
      if (legacy) {
        await seed(async (q) => {
          await q('UPDATE invoices SET parts_warranty_ops_rate_snapshot=0 WHERE id=$1', [o.invoiceId]);
          await q(`DELETE FROM audit_logs WHERE resource_id=$1`, [o.invoiceId]);
        });
      }
      settings['parts.warranty_ops_fee_bps'] = '300';
      await reopen(o);
      await seed((q) => q(`INSERT INTO order_part_declarations(service_order_id,quotation_id,name,quantity,source,billed,reference_price_vnd,status,no_serial,no_old_part,installed_at)
        SELECT $1,(SELECT id FROM quotations WHERE service_order_id=$1 LIMIT 1),'Tụ điện',1,(enum_range(NULL::part_declaration_source_enum))[1],true,200000,'installed',true,true,now()`, [o.orderId]));
      return o;
    }

    for (const [name, bps, legacy, fee, rate] of [
      ['issued at 0%: stays 0%', 0, false, 0, 0], ['issued at 1,5%: stays 1,5%', 150, false, 3000, 0.015], ['issued before rates were recorded: takes the current 3%', 150, true, 6000, 0.03],
    ] as const) {
      for (const rail of ['wallet', 'cash'] as const) {
        it(`${name}; the preview, the reissued invoice and the ${rail} ledger agree`, async () => {
          const o = await reopenedWithPart(bps, legacy);
          const net = 100000 + 200000 - 10000 - fee;
          expect(await preview(o.orderId)).toMatchObject({ partsTotal: 200000, partsWarrantyOpsFee: fee, partsWarrantyOpsFeeBps: rate * 10000, net, estimate: true });
          await orders.requestCompletion(o.orderId, {}, o.technician);
          expect(await figures(o.orderId)).toEqual({ parts: 200000, fee, rate, commission: 10000 });
          expect(await preview(o.orderId)).toMatchObject({ partsWarrantyOpsFee: fee, net, estimate: false });
          if (rail === 'wallet') await finance.payInvoiceWithWallet(o.invoiceId, o.customer);
          else {
            await finance.declareCashSettlement(o.orderId, { declaredAmount: 300000 } as never, o.technician);
            await finance.confirmCashSettlement(o.orderId, { agreed: true } as never, o.customer);
          }
          const [{ balance }] = await db.query('SELECT balance::int AS balance FROM wallets WHERE technician_id=$1', [o.technician.id]);
          expect(balance).toBe(rail === 'wallet' ? net : -10000 - fee);
          expect(await recorded(o.invoiceId)).toBe(bps === 0 ? 1 : 0);
        });
      }
    }

    it('issued at 0%, the part added and then taken off again: a third issue still knows the 0%', async () => {
      const o = await reopenedWithPart(0);
      await orders.requestCompletion(o.orderId, {}, o.technician);
      await reopen(o);
      await seed((q) => q(`UPDATE order_part_declarations SET billed=false WHERE service_order_id=$1`, [o.orderId]));
      await orders.requestCompletion(o.orderId, {}, o.technician);
      await reopen(o);
      await seed((q) => q(`UPDATE order_part_declarations SET billed=true WHERE service_order_id=$1`, [o.orderId]));
      await orders.requestCompletion(o.orderId, {}, o.technician);
      expect(await figures(o.orderId)).toEqual({ parts: 200000, fee: 0, rate: 0, commission: 10000 });
      expect(await recorded(o.invoiceId)).toBe(1);
    });
  });

  describe('P2-01: the wallet list agrees with the wallet detail on who can take jobs', () => {
    it('active, exited and returned technicians under, at and over the minimum: flag, filter and count match the summary', async () => {
      settings['wallet.minimum_balance'] = '200000';
      const people: Array<{ id: string; cooperation: string; balance: number }> = [];
      for (const cooperation of ['none', 'ACTIVE', 'EXITED', 'RETURNED']) {
        for (const balance of [199999, 200000, 200001]) {
          const { id } = await account(Role.TECHNICIAN);
          await seed(async (q) => {
            await q('INSERT INTO wallets(technician_id,balance) VALUES ($1,$2)', [id, balance]);
            // A technician who came back is ACTIVE again; the old exit stays as history.
            if (cooperation === 'EXITED' || cooperation === 'RETURNED') {
              await q(`INSERT INTO technician_exit_episodes(technician_id,preview_id,request_id,request_fingerprint,reason_code,policy_version,config_snapshot,obligation_snapshot,receipt_no,confirmed_at,ended_at)
                VALUES ($1,$2,$3,repeat('a',64),'OTHER','T1','{}','{}',$4,now() - interval '2 days',$5)`, [id, randomUUID(), randomUUID(), `T-${id.slice(0, 20)}`, cooperation === 'RETURNED' ? new Date() : null]);
            }
            if (cooperation !== 'none') {
              await q(`INSERT INTO technician_cooperations(technician_id,state,current_episode_id) SELECT $1::uuid,$2::varchar,CASE WHEN $2::varchar='EXITED' THEN (SELECT id FROM technician_exit_episodes WHERE technician_id=$1::uuid) END`,
                [id, cooperation === 'EXITED' ? 'EXITED' : 'ACTIVE']);
            }
          });
          people.push({ id, cooperation, balance });
        }
      }
      const list = async (eligible?: string) => {
        const rows: Array<{ technicianId: string; eligibleForJobs: boolean; balance: number }> = [];
        let total = 0;
        for (let page = 1; page === 1 || rows.length < total; page += 1) {
          const read = await technicianWallets.listWallets({ page, limit: 5, eligible });
          expect(read.data.length).toBeGreaterThan(0);
          rows.push(...read.data);
          total = read.total;
        }
        expect(rows).toHaveLength(total);
        return rows;
      };
      const [all, yes, no] = [await list(), await list('true'), await list('false')];
      expect(yes.length + no.length).toBe(all.length);
      for (const p of people) {
        const expected = p.cooperation !== 'EXITED' && p.balance >= 200000;
        const summary = await technicianWallets.getWalletSummary(p.id);
        expect(summary, `${p.cooperation} ${p.balance}`).toMatchObject({ eligibleForJobs: expected, balance: p.balance });
        expect(all.find((row) => row.technicianId === p.id), `${p.cooperation} ${p.balance}`).toMatchObject({ eligibleForJobs: expected, balance: p.balance });
        expect([yes.some((row) => row.technicianId === p.id), no.some((row) => row.technicianId === p.id)]).toEqual([expected, !expected]);
      }
    });
  });
});
