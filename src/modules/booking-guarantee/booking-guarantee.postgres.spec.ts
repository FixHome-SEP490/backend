import 'reflect-metadata';
import { createHmac, randomUUID } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DataSource, type EntityTarget, type ObjectLiteral } from 'typeorm';
import { seedRbac } from '../../database/seeds/seed-rbac';
import { CostItemType, Role, ServiceOrderStatus } from '../../shared/enums';
import { AuditLogService } from '../audit-log/audit-log.service';
import { AuditLog } from '../audit-log/entities/audit-log.entity';
import { BookingsService } from '../bookings/bookings.service';
import { Booking } from '../bookings/entities/booking.entity';
import { BookingMedia } from '../bookings/entities/booking-media.entity';
import { AdminCustomerWalletsService } from '../customer-wallet/admin-customer-wallets.service';
import { CustomerWalletService } from '../customer-wallet/customer-wallet.service';
import { CustomerWallet } from '../customer-wallet/entities/customer-wallet.entity';
import { CustomerWalletTransaction } from '../customer-wallet/entities/customer-wallet-transaction.entity';
import { AdminRevenueService } from '../finance/admin-revenue.service';
import { CashPaymentIntent } from '../finance/entities/cash-payment-intent.entity';
import { Payment } from '../finance/entities/payment.entity';
import { PlatformDue } from '../finance/entities/platform-due.entity';
import { FinanceService } from '../finance/finance.service';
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
import { FinanceTraceService } from '../service-order-finance-trace/finance-trace.service';
import { Service } from '../services/entities/service.entity';
import { caseTargets } from '../support-cases/case-target';
import { caseGuaranteeViews, decideQuoteDispute, type QuoteDisputeDecision } from '../support-cases/quote-dispute-decision';
import { SupportCase } from '../support-cases/entities/support-case.entity';
import { ScopedSupportCasesService } from '../support-cases/scoped-support-cases.service';
import { SupportCasesService } from '../support-cases/support-cases.service';
import { TechnicianReportService } from '../support-cases/technician-report.service';
import { TechnicianProfile } from '../technicians/entities/technician-profile.entity';
import { TechnicianSkill } from '../technicians/entities/technician-skill.entity';
import { Address } from '../users/entities/address.entity';
import { User } from '../users/entities/user.entity';
import { VisitGroup } from '../visit-groups/entities/visit-group.entity';
import { VisitGroupItem } from '../visit-groups/entities/visit-group-item.entity';
import { VisitGroupPayment } from '../visit-groups/entities/visit-group-payment.entity';
import { VisitGroupsService } from '../visit-groups/visit-groups.service';
import { VoucherFundingEntry, VoucherPaymentLink } from '../vouchers/entities/voucher-funding.entity';
import { RepairFailureVoucherEvidence } from '../vouchers/repair-failure-voucher-evidence';
import { VouchersService } from '../vouchers/vouchers.service';
import { Wallet } from '../wallet/entities/wallet.entity';
import { WalletTransaction } from '../wallet/entities/wallet-transaction.entity';
import { WithdrawalRequest } from '../wallet/entities/withdrawal-request.entity';
import { SettlementService } from '../wallet/settlement.service';
import { WalletService } from '../wallet/wallet.service';
import { guaranteeOf, settleEndedGuarantee, technicianGuarantees } from './booking-guarantee';
import { guaranteeOffered, readGuaranteePolicy } from './guarantee-policy';

/**
 * The optional booking guarantee and the quote dispute on a real PostgreSQL 16, with the real booking, visit, quotation,
 * order, finance, voucher and wallet services (PO test numbers T01 to T30 in the names). Opt-in only: a fresh database on an
 * isolated, throwaway server at loopback. Never reads .env, DATABASE_* or a shared connection string. Run with
 * BOOKING_GUARANTEE_ISOLATED_PG=1 (and BOOKING_GUARANTEE_PG_PORT when not 5432). Accounts, addresses and "a technician took
 * the job" are written directly with session_replication_role=replica; every command under test runs with triggers and FKs on.
 */
const PG = process.env.BOOKING_GUARANTEE_ISOLATED_PG === '1';
const AMOUNT = 50000;
const POLICY = 'BG1-50000-9000';
const VNPAY_SECRET = 'synthetic-guarantee-hmac-secret';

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
const code = (value: string) => ({ response: { code: value } });

describe.skipIf(!PG)('booking guarantee on isolated PostgreSQL', () => {
  const database = `fixhome_guarantee_${randomUUID().replaceAll('-', '').slice(0, 20)}`;
  const connection = { type: 'postgres' as const, host: '127.0.0.1', port: Number(process.env.BOOKING_GUARANTEE_PG_PORT ?? 5432),
    username: 'postgres', password: 'postgres', ssl: false, synchronize: false, logging: false };
  let admin: DataSource;
  let db: DataSource;
  let created = false;
  let seededConfig: Array<{ key: string; value: string }> = [];
  let audit: AuditLogService;
  let wallets: CustomerWalletService;
  let technicianWallets: WalletService;
  let bookings: BookingsService;
  let visits: VisitGroupsService;
  let quotations: QuotationsService;
  let finance: FinanceService;
  let orders: ServiceOrdersService;
  let vouchers: VouchersService;
  let reports: TechnicianReportService;
  const environment: Record<string, string> = { VNPAY_TMN_CODE: 'TESTBG01', VNPAY_HASH_SECRET: VNPAY_SECRET,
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
    await seedRbac(db);
    seededConfig = await db.query(`SELECT key, value FROM system_configs WHERE key LIKE 'booking_guarantee.%' OR key IN ('invitation_contact.enabled', 'inspection_fee.enabled') ORDER BY key`);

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
    reports = new TechnicianReportService(db, audit, {} as never);

    const categoryId = randomUUID();
    await db.query(`INSERT INTO service_categories(id,code,name,is_active) VALUES ($1,$2,'Danh mục thử',true)`, [categoryId, `C${categoryId.slice(0, 8)}`]);
    await db.query(`INSERT INTO services(id,category_id,code,name,pricing_mode,is_active) VALUES ($1,$2,$3,'Sửa thiết bị','inspection_required',true)`,
      [serviceId, categoryId, `S${serviceId.slice(0, 8)}`]);
  }, 300000);

  beforeEach(async () => {
    for (const key of Object.keys(settings)) delete settings[key];
    delete environment.CASH_FIRST_ENABLED;
    await setFlag(true);
    Object.assign(settings, { 'booking_guarantee.cohort': 'all', 'booking_guarantee.amount_vnd': String(AMOUNT), 'booking_guarantee.technician_share_bps': '9000',
      'visit_group.enabled': 'true' });
  });

  afterAll(async () => {
    if (db?.isInitialized) await db.destroy();
    if (admin?.isInitialized) {
      if (created) await admin.query(`DROP DATABASE "${database}" WITH (FORCE)`);
      await admin.destroy();
    }
  }, 60000);

  /** The flag as an admin sets it: in the table, and in what the services read. */
  async function setFlag(on: boolean) {
    settings['booking_guarantee.enabled'] = String(on);
    await db.query(`UPDATE system_configs SET value=$1 WHERE key='booking_guarantee.enabled'`, [String(on)]);
  }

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
    const campaign = await vouchers.createCampaign(platformAdmin, { code: `BG${randomUUID().slice(0, 8).toUpperCase()}`, name: 'Giảm 10.000đ', kind: 'GENERAL', discount: 'FIXED',
      value: 10000, capVnd: null, minimumVnd: 0, categoryIds: [], serviceIds: [], quota: 10,
      startsAt: new Date(Date.now() - 3600_000).toISOString(), endsAt: new Date(Date.now() + 86400_000).toISOString() } as never);
    await vouchers.transitionCampaign(platformAdmin, campaign.id, { status: 'PUBLISHED', version: campaign.version, commandId: randomUUID() } as never);
    const claim = await vouchers.claim(customer, campaign.code);
    expect(await vouchers.checkoutPreview(customer, claim.id, scopeId)).toMatchObject({ customerDueVnd: 60000 });
    return vouchers.apply(customer, { claimId: claim.id, scopeId, attemptId: randomUUID() });
  }

  const windowDto = () => ({ preferredStartAt: new Date(Date.now() + 2 * 3600_000).toISOString(), preferredEndAt: new Date(Date.now() + 5 * 3600_000).toISOString() });
  const bookingDto = (customer: Customer, consent: string | null) => ({ serviceId, addressId: customer.addressId, ...windowDto(), description: 'Máy không chạy',
    ...(consent ? { guaranteeConsent: { policyVersion: consent } } : {}) }) as never;
  const book = (customer: Customer, consent: string | null = POLICY) => bookings.create(bookingDto(customer, consent), customer);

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
  const reject = (quotationId: string, customer: Actor, reason = 'Giá cao hơn dự kiến') => quotations.decideQuotation(quotationId, 'REJECT', customer, false, reason);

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
  /** A guaranteed (or plain) booking repaired for this much labour, waiting for its payment. */
  async function handedOver(labor: number, options: { balance?: number; consent?: string | null } = {}) {
    const customer = await customerWith(options.balance ?? AMOUNT);
    const booking = await book(customer, options.consent === undefined ? POLICY : options.consent);
    const { orderId, technician } = await dispatch(booking);
    return { customer, booking, orderId, technician, invoiceId: await repairAndHandOver(orderId, technician, customer, labor) };
  }
  /** A guaranteed booking whose quotation waits for the customer. */
  async function quoted(options: { balance?: number; consent?: string | null; labor?: number } = {}) {
    const customer = await customerWith(options.balance ?? AMOUNT);
    const booking = await book(customer, options.consent === undefined ? POLICY : options.consent);
    const { orderId, technician, assignmentId } = await dispatch(booking);
    const sent = await quote(orderId, technician, options.labor ?? 300000);
    return { customer, booking, orderId, technician, assignmentId, quotationId: sent.id };
  }
  /** A manager holding the case. */
  async function takeCase(caseId: string, manager?: Actor) {
    const holder = manager ?? await account(Role.SERVICE_MANAGER);
    await db.query(`UPDATE support_cases SET assigned_manager_id=$2, status='in_review' WHERE id=$1`, [caseId, holder.id]);
    return holder;
  }
  const decide = (caseId: string, manager: Actor, decision: QuoteDisputeDecision, reason = 'Kết luận sau khi xem báo giá', requestId = randomUUID()) =>
    db.transaction((m) => decideQuoteDispute(m, audit, caseId, { requestId, decision, reason }, manager));

  const guarantee = async (booking: { id: string }) => (await db.query(`SELECT g.id, g.status, g.applied_vnd AS applied, g.released_vnd AS released, g.retained_vnd AS retained,
      g.technician_share_vnd AS "technicianShare", g.platform_share_vnd AS "platformShare", g.support_case_id AS "caseId"
      FROM booking_guarantees g JOIN bookings b ON b.id=g.booking_id OR b.visit_group_id=g.visit_group_id WHERE b.id=$1`, [booking.id]))[0] as {
        id: string; status: string; applied: number; released: number; retained: number; technicianShare: number; platformShare: number; caseId: string | null } | undefined;
  const balance = (userId: string) => wallets.balanceOf(userId);
  const entries = async (userId: string, type: string): Promise<number[]> => (await db.query(`SELECT t.amount FROM customer_wallet_transactions t JOIN customer_wallets w ON w.id=t.wallet_id
      WHERE w.user_id=$1 AND t.type=$2 ORDER BY t.created_at`, [userId, type])).map((r: { amount: string }) => Number(r.amount));
  const earned = async (technicianId: string): Promise<number> => Number((await db.query('SELECT balance FROM wallets WHERE technician_id=$1', [technicianId]))[0]?.balance ?? 0);
  /** The rows a manager finds in the technician's ledger for one order, as [type, reference, amount signed, order linked]. */
  const ledgerOf = async (technician: Actor, serviceOrderId: string) => {
    const [wallet] = await db.query('SELECT id FROM wallets WHERE technician_id=$1', [technician.id]);
    const { data } = await technicianWallets.listTransactions(wallet.id, { serviceOrderId } as never, { canLink: true });
    return data.map((row) => [row.type, row.referenceType, row.signedAmount, row.link.serviceOrderId]).sort((a, b) => Number(b[2]) - Number(a[2]));
  };
  /** What the voucher link froze: due after the voucher, and how much of that the guarantee pays. */
  const linkOf = async (reservationId: string) => {
    const [row] = await db.query('SELECT customer_due_vnd AS due, guarantee_vnd AS guarantee FROM voucher_payment_links WHERE reservation_id=$1', [reservationId]);
    return { due: Number(row.due), guarantee: Number(row.guarantee) };
  };
  const orderOf = async (orderId: string) => (await db.query('SELECT status::text AS status, lower(payment_status::text) AS paid FROM service_orders WHERE id=$1', [orderId]))[0] as { status: string; paid: string };
  const invoicesOf = async (orderId: string): Promise<Array<{ kind: string; paid: string }>> =>
    db.query('SELECT kind, lower(payment_status::text) AS paid FROM invoices WHERE service_order_id=$1', [orderId]);
  const casesOf = async (orderId: string): Promise<Array<{ id: string; type: string; status: string }>> =>
    db.query('SELECT id, case_type::text AS type, status::text AS status FROM support_cases WHERE service_order_id=$1 ORDER BY created_at', [orderId]);
  /** The technician cannot continue at the customer's home; an absent customer first needs two calls, a notice and ten minutes. */
  async function stopOnsite(orderId: string, technician: Actor, reasonCode: string) {
    const absent = reasonCode === 'customer_absent';
    await seed((q) => q(`UPDATE arrival_check_ins SET checked_in_at=now() - interval '20 minutes' WHERE service_order_id=$1`, [orderId]));
    if (absent) {
      await reports.contactAttempt(orderId, { commandId: randomUUID(), kind: 'CALL_ATTEMPT' } as never, technician);
      await seed((q) => q(`UPDATE audit_logs SET created_at=now() - interval '12 minutes' WHERE action='SOLO_CONTACT_ATTEMPT' AND resource_id=$1`, [orderId]));
      await reports.contactAttempt(orderId, { commandId: randomUUID(), kind: 'IN_APP_NOTIFICATION' } as never, technician);
      await reports.contactAttempt(orderId, { commandId: randomUUID(), kind: 'CALL_ATTEMPT' } as never, technician);
    }
    const command = { commandId: randomUUID(), reasonClass: reasonCode === 'skill_gap' ? 'technician_skill_gap' : 'non_technician_exception', reasonCode,
      reason: 'Không thể tiếp tục tại nhà khách', photoEvidenceIds: [] } as never;
    await reports.cannotContinue(orderId, command, technician);
    return () => reports.cannotContinue(orderId, command, technician);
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
  /** Holds one row so both commands queue up on it, then lets them go together. */
  async function race<A, B>(table: 'users' | 'customer_wallets' | 'service_orders' | 'bookings', id: string, commands: () => [Promise<A>, Promise<B>]) {
    const runner = db.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    let running: Promise<[PromiseSettledResult<A>, PromiseSettledResult<B>]>;
    try {
      await runner.query(`SELECT id FROM ${table} WHERE id=$1 FOR UPDATE`, [id]);
      running = Promise.allSettled(commands()) as never;
      await blocked(2);
    } finally {
      await runner.rollbackTransaction();
      await runner.release();
    }
    return running;
  }
  const failure = (results: PromiseSettledResult<unknown>[]) => (results.find((r) => r.status === 'rejected') as PromiseRejectedResult | undefined)?.reason;
  const won = (results: PromiseSettledResult<unknown>[]) => results.filter((r) => r.status === 'fulfilled').length;

  describe('migration and database rules', () => {
    it('seeds every flag OFF with the agreed terms', () => {
      expect(Object.fromEntries(seededConfig.map((row) => [row.key, row.value]))).toEqual({
        'booking_guarantee.enabled': 'false', 'booking_guarantee.amount_vnd': '50000', 'booking_guarantee.cohort': 'high_risk',
        'booking_guarantee.technician_share_bps': '9000', 'invitation_contact.enabled': 'false', 'inspection_fee.enabled': 'false' });
    });

    it('extends the voucher links for real here, although it skips them where the table does not exist', async () => {
      expect(await db.query(`SELECT column_name AS name FROM information_schema.columns WHERE table_name='voucher_payment_links' AND column_name LIKE 'guarantee%' ORDER BY 1`))
        .toEqual([{ name: 'guarantee_allocations' }, { name: 'guarantee_vnd' }]);
      const [{ rule }] = await db.query(`SELECT pg_get_constraintdef(oid) AS rule FROM pg_constraint WHERE conname='ck_voucher_link_payment'`);
      expect(rule).toContain('guarantee_vnd');
    });

    it('refuses a second guarantee, a sum that loses money, a changed term and any change after the end', async () => {
      const customer = await customerWith(AMOUNT), booking = await book(customer), held = (await guarantee(booking))!;
      await expect(db.query(`INSERT INTO booking_guarantees(customer_id,booking_id,policy_version,amount_vnd,technician_share_bps) VALUES ($1,$2,$3,50000,9000)`,
        [customer.id, booking.id, POLICY])).rejects.toThrow(/uq_booking_guarantees_booking/);
      await expect(db.query(`UPDATE booking_guarantees SET status='RELEASED', released_vnd=40000, settled_at=now() WHERE id=$1`, [held.id])).rejects.toThrow(/ck_booking_guarantees/);
      await expect(db.query(`UPDATE booking_guarantees SET status='REVIEW_PENDING' WHERE id=$1`, [held.id])).rejects.toThrow(/ck_booking_guarantees_review/);
      await expect(db.query(`UPDATE booking_guarantees SET amount_vnd=60000 WHERE id=$1`, [held.id])).rejects.toThrow(/terms of a booking guarantee never change/);
      await bookings.cancelBooking(booking.id, 'Đổi kế hoạch', customer);
      expect(await guarantee(booking)).toMatchObject({ status: 'RELEASED', released: AMOUNT });
      await expect(db.query(`UPDATE booking_guarantees SET reason_text='x' WHERE id=$1`, [held.id])).rejects.toThrow(/settled booking guarantee never changes/);
    });
  });

  describe('booking with a guarantee', () => {
    it('T01: a normal customer with 0đ books as before; the flag OFF or the wrong group is not offered it and nothing is created', async () => {
      const customer = await customerWith(0);
      await setFlag(false);
      const plain = await book(customer, null);
      expect(plain).not.toHaveProperty('guarantee');
      expect(await guarantee(plain)).toBeUndefined();
      await expect(book(customer)).rejects.toMatchObject(code('GUARANTEE_NOT_OFFERED'));
      await setFlag(true);
      settings['booking_guarantee.cohort'] = 'high_risk';
      expect(await guaranteeOffered(db.manager, await readGuaranteePolicy(config), customer.id)).toBe(false);
      await expect(book(customer)).rejects.toMatchObject(code('GUARANTEE_NOT_OFFERED'));
      expect(await count('bookings WHERE customer_id=$1', [customer.id])).toBe(1);
      expect(await balance(customer.id)).toBe(0);
    });

    it('T02: a high-risk customer with 0đ or 20.000đ is offered it, is told the shortfall, and still books without it', async () => {
      settings['booking_guarantee.cohort'] = 'high_risk';
      for (const money of [0, 20000]) {
        const customer = await customerWith(money);
        await db.query('UPDATE users SET reputation_points=10 WHERE id=$1', [customer.id]);
        expect(await guaranteeOffered(db.manager, await readGuaranteePolicy(config), customer.id)).toBe(true);
        await expect(book(customer)).rejects.toMatchObject({ response: { code: 'GUARANTEE_INSUFFICIENT_BALANCE',
          details: { requiredVnd: AMOUNT, availableVnd: money, shortfallVnd: AMOUNT - money } } });
        expect(await count('bookings WHERE customer_id=$1', [customer.id])).toBe(0);
        const booking = await book(customer, null);
        expect(booking.id).toBeTruthy();
        expect(await guarantee(booking)).toBeUndefined();
        expect(await balance(customer.id)).toBe(money);
      }
    });

    it('T03: 50.000đ is held once with the booking and shows as held, not as spent', async () => {
      const customer = await customerWith(AMOUNT), booking = await book(customer);
      expect(booking).toMatchObject({ guarantee: { status: 'HELD', amountVnd: AMOUNT } });
      expect((booking as unknown as { guarantee: object }).guarantee).not.toHaveProperty('technicianShareVnd');
      expect(await wallets.summary(customer.id)).toMatchObject({ balance: 0, heldVnd: AMOUNT });
      expect(await entries(customer.id, 'guarantee_hold')).toEqual([AMOUNT]);
      expect(await new AdminCustomerWalletsService(db, wallets, audit, {} as never).list({ search: `u-${customer.id}`, withBalance: true }))
        .toMatchObject({ data: [{ userId: customer.id, balance: 0, heldVnd: AMOUNT }], meta: { total: 1, totalBalance: 0, totalHeldVnd: AMOUNT } });
      expect(await count(`audit_logs WHERE action='BOOKING_GUARANTEE_HELD' AND resource_id=$1`, [(await guarantee(booking))!.id])).toBe(1);
    });

    it('a changed policy is refused with the new one and creates nothing', async () => {
      const customer = await customerWith(AMOUNT);
      settings['booking_guarantee.amount_vnd'] = '60000';
      await expect(book(customer)).rejects.toMatchObject({ response: { code: 'GUARANTEE_POLICY_CHANGED', details: { policy: { amountVnd: 60000, policyVersion: 'BG1-60000-9000' } } } });
      expect(await count('bookings WHERE customer_id=$1', [customer.id])).toBe(0);
      expect(await balance(customer.id)).toBe(AMOUNT);
    });

    it('T07: the same visit submitted from two tabs is one visit and one hold', async () => {
      const customer = await customerWith(2 * AMOUNT), idempotencyKey = randomUUID();
      const dto = { addressId: customer.addressId, ...windowDto(), idempotencyKey, guaranteeConsent: { policyVersion: POLICY },
        items: [{ serviceId, description: 'Máy một' }, { serviceId, description: 'Máy hai' }] } as never;
      const results = await race('users', customer.id, () => [visits.create(dto, customer), visits.create(dto, customer)]);
      expect(won(results)).toBe(2);
      const ids = results.map((r) => (r as PromiseFulfilledResult<{ id: string }>).value.id);
      expect(new Set(ids).size).toBe(1);
      expect(await entries(customer.id, 'guarantee_hold')).toEqual([AMOUNT]);
      expect(await count('booking_guarantees WHERE visit_group_id=$1', [ids[0]])).toBe(1);
      expect(await visits.detail(ids[0], customer)).toMatchObject({ guarantee: { status: 'HELD', amountVnd: AMOUNT } });
    });

    it('T07: two bookings at once with money for one: one is created with its hold, the other not at all', async () => {
      const customer = await customerWith(AMOUNT);
      const other = Object.assign({}, bookingDto(customer, POLICY) as object, { description: 'Máy khác kêu to' }) as never;
      const results = await race('users', customer.id, () => [book(customer), bookings.create(other, customer)]);
      expect(won(results)).toBe(1);
      expect(failure(results)).toMatchObject(code('GUARANTEE_INSUFFICIENT_BALANCE'));
      expect(await count('bookings WHERE customer_id=$1', [customer.id])).toBe(1);
      expect(await entries(customer.id, 'guarantee_hold')).toEqual([AMOUNT]);
      expect(await balance(customer.id)).toBe(0);
    });

    it('T07: the same single booking sent twice at once, or again a moment later, is one booking and one hold', async () => {
      const customer = await customerWith(3 * AMOUNT), dto = bookingDto(customer, POLICY);
      const results = await race('users', customer.id, () => [bookings.create(dto, customer), bookings.create(dto, customer)]);
      expect(won(results)).toBe(2);
      const made = results.map((r) => (r as PromiseFulfilledResult<Booking & { guarantee: unknown }>).value);
      expect(made[1].id).toBe(made[0].id);
      for (const booking of [...made, await bookings.create(dto, customer)]) expect(booking).toMatchObject({ id: made[0].id, guarantee: { status: 'HELD', amountVnd: AMOUNT } });
      expect(await count('bookings WHERE customer_id=$1', [customer.id])).toBe(1);
      expect(await count(`audit_logs WHERE action='BOOKING_CREATE' AND resource_id=$1`, [made[0].id])).toBe(1);
      expect(await entries(customer.id, 'guarantee_hold')).toEqual([AMOUNT]);
      expect(await balance(customer.id)).toBe(2 * AMOUNT);
      // Two minutes on it is a new request, and without a guarantee two are two, as before.
      await db.query(`UPDATE booking_guarantees SET held_at=now() - interval '3 minutes' WHERE booking_id=$1`, [made[0].id]);
      expect((await bookings.create(dto, customer)).id).not.toBe(made[0].id);
      const plain = await customerWith(0), without = bookingDto(plain, null);
      expect((await bookings.create(without, plain)).id).not.toBe((await bookings.create(without, plain)).id);
    });

    it('T08: a failure after the hold takes the booking, the hold and the ledger entry back together', async () => {
      const customer = await customerWith(AMOUNT);
      await expect(db.transaction(async (manager) => {
        const booking = await bookings.create(bookingDto(customer, POLICY), customer, { manager, visitGroupId: null });
        expect(await guaranteeOf(manager, booking)).toMatchObject({ status: 'HELD' });
        throw new Error('synthetic failure after the hold');
      })).rejects.toThrow('synthetic failure');
      expect(await balance(customer.id)).toBe(AMOUNT);
      expect(await entries(customer.id, 'guarantee_hold')).toEqual([]);
      expect(await count('bookings WHERE customer_id=$1', [customer.id])).toBe(0);
      expect(await count('booking_guarantees WHERE customer_id=$1', [customer.id])).toBe(0);
    });

    it('T29: a hold and a withdrawal of the same money: one of them, never both', async () => {
      const customer = await customerWith(AMOUNT);
      const [wallet] = await db.query('SELECT id FROM customer_wallets WHERE user_id=$1', [customer.id]);
      const results = await race('customer_wallets', wallet.id, () => [book(customer),
        wallets.applyStandalone({ userId: customer.id, type: 'withdrawal', amount: AMOUNT, idempotencyKey: `W:${randomUUID()}` })]);
      expect(won(results)).toBe(1);
      expect(['GUARANTEE_INSUFFICIENT_BALANCE', 'VALIDATION_FAILED']).toContain(failure(results).response?.code);
      expect(await balance(customer.id)).toBe(0);
      expect(await count('bookings WHERE customer_id=$1', [customer.id])).toBe(results[0].status === 'fulfilled' ? 1 : 0);
    });
  });

  describe('paying the invoice', () => {
    it('T15 cash: labour 120.000đ collects 70.000đ and leaves the technician the same 108.000đ as without a guarantee', async () => {
      const held = await handedOver(120000);
      expect(await finance.getInvoice(held.orderId, held.customer)).toMatchObject({ guaranteeAppliedVnd: AMOUNT, amountDueVnd: 70000 });
      await finance.declareCashSettlement(held.orderId, { declaredAmount: 70000 } as never, held.technician);
      await finance.confirmCashSettlement(held.orderId, { agreed: true } as never, held.customer);
      expect(await guarantee(held.booking)).toMatchObject({ status: 'APPLIED', applied: AMOUNT, released: 0 });
      expect(await orderOf(held.orderId)).toEqual({ status: 'completed', paid: 'paid' });
      expect((await db.query(`SELECT amount FROM payments WHERE invoice_id=$1 AND status='verified'`, [held.invoiceId])).map((p: { amount: string }) => Number(p.amount))).toEqual([70000]);
      // 70.000 in hand + 50.000 credited - 12.000 commission.
      expect(await earned(held.technician.id)).toBe(38000);
      expect(await count(`commission_dues WHERE service_order_id=$1 AND status='paid' AND due_amount=12000`, [held.orderId])).toBe(1);
      expect(await finance.getInvoice(held.orderId, held.customer)).toMatchObject({ grandTotal: 120000, guaranteeAppliedVnd: AMOUNT });

      // T39: both movements are found from the order.
      expect(await ledgerOf(held.technician, held.orderId)).toEqual([['ADJUSTMENT', 'BOOKING_GUARANTEE', AMOUNT, held.orderId], ['PLATFORM_FEE', 'SERVICE_ORDER', -12000, held.orderId]]);

      const plain = await handedOver(120000, { consent: null });
      await finance.declareCashSettlement(plain.orderId, { declaredAmount: 120000 } as never, plain.technician);
      await finance.confirmCashSettlement(plain.orderId, { agreed: true } as never, plain.customer);
      expect(120000 + await earned(plain.technician.id)).toBe(70000 + await earned(held.technician.id));
      expect(await balance(plain.customer.id)).toBe(AMOUNT);
    });

    it('T15 cash: declaring the full invoice is a mismatch, and the guarantee stays held', async () => {
      const o = await handedOver(120000);
      await expect(finance.declareCashSettlement(o.orderId, { declaredAmount: 120000 } as never, o.technician)).rejects.toMatchObject(code('CASH_SETTLEMENT_MISMATCH'));
      expect(await guarantee(o.booking)).toMatchObject({ status: 'HELD' });
      expect(await invoicesOf(o.orderId)).toEqual([{ kind: 'REPAIR', paid: 'unpaid' }]);
      expect(await earned(o.technician.id)).toBe(0);
    });

    it('T15 wallet: 70.000đ is taken from the wallet, twice pressed is once paid', async () => {
      const o = await handedOver(120000, { balance: 200000 });
      const results = await race('users', o.customer.id, () => [finance.payInvoiceWithWallet(o.invoiceId, o.customer), finance.payInvoiceWithWallet(o.invoiceId, o.customer)]);
      expect(won(results)).toBe(1);
      expect(failure(results)).toMatchObject(code('CONFLICT'));
      expect(await entries(o.customer.id, 'invoice_payment')).toEqual([70000]);
      expect(await balance(o.customer.id)).toBe(80000);
      expect(await guarantee(o.booking)).toMatchObject({ status: 'APPLIED', applied: AMOUNT });
      expect(await earned(o.technician.id)).toBe(108000);
    });

    it('T15, T07 VNPay: the link asks for 70.000đ and two identical callbacks apply the guarantee once', async () => {
      const o = await handedOver(120000);
      const { paymentUrl } = await finance.createVnpayPaymentUrl(o.invoiceId, o.customer, '127.0.0.1');
      const asked = new URL(paymentUrl).searchParams;
      expect(Number(asked.get('vnp_Amount'))).toBe(70000 * 100);
      const fields: Record<string, string> = { vnp_TmnCode: 'TESTBG01', vnp_TxnRef: asked.get('vnp_TxnRef')!, vnp_Amount: asked.get('vnp_Amount')!,
        vnp_ResponseCode: '00', vnp_TransactionStatus: '00', vnp_TransactionNo: String(Date.now()), vnp_PayDate: asked.get('vnp_CreateDate')! };
      const signed = Object.keys(fields).sort().map((key) => `${key}=${encodeURIComponent(fields[key]).replace(/%20/g, '+')}`).join('&');
      const query = { ...fields, vnp_SecureHash: createHmac('sha512', VNPAY_SECRET).update(signed, 'utf8').digest('hex') };
      const answers = await Promise.all([finance.handleVnpayIpn(query), finance.handleVnpayIpn(query)]);
      expect(answers.map((a) => a.RspCode)).toContain('00');
      expect((await finance.handleVnpayIpn(query)).RspCode).toBe('02');
      expect(await guarantee(o.booking)).toMatchObject({ status: 'APPLIED', applied: AMOUNT });
      expect(await orderOf(o.orderId)).toEqual({ status: 'completed', paid: 'paid' });
      expect(await earned(o.technician.id)).toBe(108000);
      expect(await count(`wallet_transactions t JOIN wallets w ON w.id=t.wallet_id WHERE w.technician_id=$1`, [o.technician.id])).toBe(1);
    });

    it('T15 voucher: the voucher first, then the guarantee, and the wallet pays the 60.000đ left', async () => {
      const o = await handedOver(120000, { balance: 200000 }), reservation = await voucherOn(o.customer, o.orderId);
      await finance.payInvoiceWithWallet(o.invoiceId, o.customer, reservation.id);
      expect(await entries(o.customer.id, 'invoice_payment')).toEqual([60000]);
      expect(await guarantee(o.booking)).toMatchObject({ status: 'APPLIED', applied: AMOUNT });
      expect(await earned(o.technician.id)).toBe(108000);
      expect(await finance.getInvoice(o.orderId, o.customer)).toMatchObject({ guaranteeAppliedVnd: AMOUNT, amountDueVnd: 60000 });
    });

    it('T15 voucher and cash chosen by the customer: the technician collects 60.000đ and ends with the same 108.000đ', async () => {
      environment.CASH_FIRST_ENABLED = 'true';
      const o = await handedOver(120000), reservation = await voucherOn(o.customer, o.orderId);
      const intent = await finance.createCashIntent('SOLO', o.orderId, { commandId: randomUUID(), voucherReservationId: reservation.id }, o.customer);
      expect(intent).toMatchObject({ grossVnd: 120000, customerDueVnd: 60000 });
      const receipt = { intentId: intent.id, commandId: randomUUID(), receivedAmountVnd: 60000 };
      expect(await finance.receiveCashIntent('SOLO', o.orderId, receipt, o.technician)).toMatchObject({ status: 'received' });
      expect(await finance.receiveCashIntent('SOLO', o.orderId, receipt, o.technician)).toMatchObject({ status: 'received' });
      expect(await guarantee(o.booking)).toMatchObject({ status: 'APPLIED', applied: AMOUNT, released: 0 });
      expect(await linkOf(reservation.id)).toEqual({ due: 110000, guarantee: AMOUNT });
      expect(await orderOf(o.orderId)).toEqual({ status: 'completed', paid: 'paid' });
      expect(60000 + await earned(o.technician.id)).toBe(108000);
    });

    it('T16: an invoice of 30.000đ closes by itself: 30.000đ applied, 20.000đ back, once', async () => {
      const o = await handedOver(30000);
      expect(await guarantee(o.booking)).toMatchObject({ status: 'APPLIED', applied: 30000, released: 20000 });
      expect(await orderOf(o.orderId)).toEqual({ status: 'completed', paid: 'paid' });
      expect(await finance.settleCoveredByGuarantee(o.orderId)).toBe(false);
      await orders.sweepBookingGuarantees();
      expect(await entries(o.customer.id, 'guarantee_release')).toEqual([20000]);
      expect(await balance(o.customer.id)).toBe(20000);
      expect(await earned(o.technician.id)).toBe(27000);
      expect(await count(`notifications WHERE user_id=$1 AND type='GUARANTEE_APPLIED' AND reference_type='SERVICE_ORDER' AND reference_id=$2`, [o.customer.id, o.orderId])).toBe(1);
      await expect(finance.payInvoiceWithWallet(o.invoiceId, o.customer)).rejects.toMatchObject(code('CONFLICT'));
    });

    it('T16: an invoice of 0đ gives the whole guarantee back', async () => {
      const o = await handedOver(0);
      expect(await guarantee(o.booking)).toMatchObject({ status: 'RELEASED', released: AMOUNT, applied: 0 });
      expect(await balance(o.customer.id)).toBe(AMOUNT);
      expect(await orderOf(o.orderId)).toEqual({ status: 'completed', paid: 'paid' });
    });

    it('an order without a guarantee is never closed by itself, however small', async () => {
      const o = await handedOver(30000, { consent: null });
      await orders.sweepBookingGuarantees();
      expect(await invoicesOf(o.orderId)).toEqual([{ kind: 'REPAIR', paid: 'unpaid' }]);
      expect(await finance.getInvoice(o.orderId, o.customer)).toMatchObject({ guaranteeAppliedVnd: 0, amountDueVnd: 30000 });
    });
  });

  describe('declined and disputed quotations', () => {
    it('T17: without a guarantee a refusal costs nothing and opens no case; the technician acknowledges and may still ask a manager', async () => {
      const o = await quoted({ consent: null });
      expect(await reject(o.quotationId, o.customer)).toMatchObject({ dispute: null });
      expect(await invoicesOf(o.orderId)).toEqual([]);
      expect(await casesOf(o.orderId)).toEqual([]);
      expect(await balance(o.customer.id)).toBe(AMOUNT);
      expect(await quotations.acknowledgeDecline(o.quotationId, o.technician)).toMatchObject({ declineAcknowledgedAt: expect.any(Date), dispute: null });
      // The order is closed and the technician no longer holds it; no item ids are needed.
      const reported = await quotations.reportQuotation(o.quotationId, { requestId: randomUUID(), reason: 'Giá đúng thị trường khu vực' }, o.technician);
      expect(reported.quotation.dispute).toMatchObject({ status: 'OPEN', caseCode: reported.caseCode });
      expect(await casesOf(o.orderId)).toEqual([{ id: reported.supportCaseId, type: 'quote_dispute', status: 'open' }]);
      const manager = await takeCase(reported.supportCaseId);
      await decide(reported.supportCaseId, manager, 'REASONABLE');
      expect(await balance(o.customer.id)).toBe(AMOUNT);
      expect(await invoicesOf(o.orderId)).toEqual([]);
    });

    it('T18, T21: a refusal waits for a manager; found reasonable, 45.000đ goes to the technician and 5.000đ to the platform, with no inspection invoice', async () => {
      const today = async () => (await new AdminRevenueService(db).report({} as never)).meta.summary.guaranteePlatformShare;
      const before = await today();
      const o = await quoted();
      await reject(o.quotationId, o.customer);
      const pending = (await guarantee(o.booking))!;
      expect(pending).toMatchObject({ status: 'REVIEW_PENDING', applied: 0, released: 0, retained: 0, caseId: expect.any(String) });
      expect(await earned(o.technician.id)).toBe(0);
      expect(await wallets.summary(o.customer.id)).toMatchObject({ balance: 0, heldVnd: AMOUNT });
      expect(await orderOf(o.orderId)).toMatchObject({ status: 'cancelled' });
      const manager = await takeCase(pending.caseId!), requestId = randomUUID();
      await decide(pending.caseId!, manager, 'REASONABLE', 'Báo giá đúng với thiết bị', requestId);
      await decide(pending.caseId!, manager, 'REASONABLE', 'Báo giá đúng với thiết bị', requestId);
      expect(await guarantee(o.booking)).toMatchObject({ status: 'RETAINED', retained: AMOUNT, technicianShare: 45000, platformShare: 5000 });
      expect(await earned(o.technician.id)).toBe(45000);
      expect(await ledgerOf(o.technician, o.orderId)).toEqual([['guarantee_compensation', 'BOOKING_GUARANTEE', 45000, o.orderId]]);
      expect(await count(`wallet_transactions t JOIN wallets w ON w.id=t.wallet_id WHERE w.technician_id=$1 AND t.type='guarantee_compensation'`, [o.technician.id])).toBe(1);
      expect(await invoicesOf(o.orderId)).toEqual([]);
      expect(await today() - before).toBe(5000);
      expect(await casesOf(o.orderId)).toEqual([{ id: pending.caseId, type: 'quote_dispute', status: 'resolved' }]);
      await expect(decide(pending.caseId!, manager, 'UNREASONABLE')).rejects.toMatchObject(code('SUPPORT_ACTION_UNAVAILABLE'));
    });

    it('T22: the customer reports a waiting quotation; found unreasonable the order closes and all 50.000đ comes back, with the audit', async () => {
      const o = await quoted(), requestId = randomUUID();
      const report = () => quotations.reportQuotation(o.quotationId, { requestId, reason: 'Giá gấp đôi nơi khác báo' }, o.customer);
      const first = await report();
      expect(await report()).toMatchObject({ supportCaseId: first.supportCaseId });
      // FH-02: one case however often it is sent, and the managers' notice opens that case.
      expect(await count(`support_cases WHERE service_order_id=$1`, [o.orderId])).toBe(1);
      expect(await count(`notifications WHERE type='QUOTE_DISPUTE_OPENED' AND reference_type='SUPPORT_CASE' AND reference_id<>$1
        AND message LIKE '%' || (SELECT code FROM service_orders WHERE id=$2::uuid) || '%'`, [first.supportCaseId, o.orderId])).toBe(0);
      expect(await orderOf(o.orderId)).toMatchObject({ status: 'en_route' });
      expect(await guarantee(o.booking)).toMatchObject({ status: 'HELD' });
      await expect(quotations.decideQuotation(o.quotationId, 'APPROVE', o.customer)).rejects.toMatchObject(code('QUOTATION_UNDER_REVIEW'));
      const manager = await takeCase(first.supportCaseId);
      await decide(first.supportCaseId, manager, 'UNREASONABLE');
      expect(await guarantee(o.booking)).toMatchObject({ status: 'RELEASED', released: AMOUNT });
      expect(await balance(o.customer.id)).toBe(AMOUNT);
      expect(await orderOf(o.orderId)).toMatchObject({ status: 'cancelled' });
      expect(await earned(o.technician.id)).toBe(0);
      expect(await count(`audit_logs WHERE action='BOOKING_GUARANTEE_RELEASED' AND resource_id=$1`, [(await guarantee(o.booking))!.id])).toBe(1);
      for (const user of [o.customer, o.technician]) expect(await count(`notifications WHERE user_id=$1 AND type='QUOTE_DISPUTE_DECIDED' AND reference_type='SERVICE_ORDER'`, [user.id])).toBe(1);
      // FH-03: both sides read who ended the order, the standard reason, when, and the conclusion with the case they may open.
      for (const reader of [o.customer, o.technician]) {
        expect((await orders.findById(o.orderId, reader) as { cancellation?: unknown }).cancellation).toEqual({
          by: 'service_manager', reason: 'Quản lý dịch vụ kết luận báo giá không hợp lý', at: expect.any(String),
          quoteDispute: { decision: 'UNREASONABLE', decidedAt: expect.any(String), caseId: first.supportCaseId, conclusionText: expect.any(String) } });
      }
    });

    it('SM-05: found reasonable first and refused afterwards, it is kept without a second debit and both sides can read why', async () => {
      const o = await quoted();
      const { supportCaseId } = await quotations.reportQuotation(o.quotationId, { requestId: randomUUID(), reason: 'Giá gấp đôi nơi khác báo' }, o.customer);
      await decide(supportCaseId, await takeCase(supportCaseId), 'REASONABLE', 'Báo giá đúng với thiết bị');
      expect(await guarantee(o.booking)).toMatchObject({ status: 'HELD' });
      await reject(o.quotationId, o.customer);
      expect(await guarantee(o.booking)).toMatchObject({ status: 'RETAINED', retained: AMOUNT, technicianShare: 45000, platformShare: 5000 });
      expect(await earned(o.technician.id)).toBe(45000);
      const [{ code: orderCode }] = await db.query('SELECT code FROM service_orders WHERE id=$1', [o.orderId]) as Array<{ code: string }>;
      const wallet = await wallets.summary(o.customer.id);
      expect(wallet).toMatchObject({ balance: 0, heldVnd: 0 });
      expect(wallet.transactions.filter(t => t.referenceType === 'BOOKING_GUARANTEE')).toMatchObject([{ type: 'guarantee_hold', guarantee: { status: 'RETAINED', retainedVnd: AMOUNT,
        releasedVnd: 0, orderId: o.orderId, orderCode, supportCaseId, reasonText: 'Báo giá đúng với thiết bị' } }]);
      for (const user of [o.customer, o.technician]) {
        const notices = await db.query(`SELECT message, reference_type AS "referenceType", reference_id AS "referenceId" FROM notifications WHERE user_id=$1 AND type='GUARANTEE_RETAINED'`, [user.id]) as Array<{ message: string }>;
        expect(notices).toMatchObject([{ referenceType: 'SERVICE_ORDER', referenceId: o.orderId }]);
        expect(notices[0].message).toContain(orderCode);
      }
      expect(await count(`notifications WHERE user_id=$1 AND type='GUARANTEE_HELD'`, [o.customer.id])).toBe(1);
      const history = await orders.findById(o.orderId, o.technician) as { guaranteeOutcome?: unknown };
      expect(history.guaranteeOutcome).toMatchObject({ status: 'RETAINED', creditedVnd: 45000, reasonText: 'Báo giá đúng với thiết bị', supportCaseId });
      expect(JSON.stringify(history)).not.toMatch(/platformShare|retainedVnd/);
    });

    it('T22: refused first and found unreasonable afterwards, the money also comes back', async () => {
      const o = await quoted();
      await reject(o.quotationId, o.customer);
      const { caseId } = (await guarantee(o.booking))!;
      await decide(caseId!, await takeCase(caseId!), 'UNREASONABLE');
      expect(await guarantee(o.booking)).toMatchObject({ status: 'RELEASED', released: AMOUNT });
      expect(await balance(o.customer.id)).toBe(AMOUNT);
    });

    it('T23: asked for a revision, the hold stays and only the new quotation can be decided', async () => {
      const o = await quoted();
      const { supportCaseId } = await quotations.reportQuotation(o.quotationId, { requestId: randomUUID(), reason: 'Chưa rõ công việc phải làm' }, o.customer);
      await expect(quote(o.orderId, o.technician, 250000)).rejects.toMatchObject(code('QUOTATION_UNDER_REVIEW'));
      await decide(supportCaseId, await takeCase(supportCaseId), 'REQUEST_REVISION');
      expect(await guarantee(o.booking)).toMatchObject({ status: 'HELD' });
      await expect(quotations.decideQuotation(o.quotationId, 'APPROVE', o.customer)).rejects.toMatchObject(code('ADDITIONAL_COST_ALREADY_DECIDED'));
      const second = await quote(o.orderId, o.technician, 250000);
      expect(second).toMatchObject({ version: 2, dispute: null });
      expect(await quotations.decideQuotation(second.id, 'APPROVE', o.customer)).toMatchObject({ status: 'approved' });
      expect(await guarantee(o.booking)).toMatchObject({ status: 'HELD' });
    });

    it('T24: report and approve at the same time: exactly one stands', async () => {
      const o = await quoted();
      const results = await race('service_orders', o.orderId, () => [
        quotations.decideQuotation(o.quotationId, 'APPROVE', o.customer),
        quotations.reportQuotation(o.quotationId, { requestId: randomUUID(), reason: 'Giá gấp đôi nơi khác báo' }, o.customer)]);
      expect(won(results)).toBe(1);
      expect(['QUOTATION_UNDER_REVIEW', 'ADDITIONAL_COST_ALREADY_DECIDED']).toContain(failure(results).response?.code);
      const [{ status }] = await db.query('SELECT status::text AS status FROM quotations WHERE id=$1', [o.quotationId]);
      expect([status, (await casesOf(o.orderId)).length]).toEqual(results[0].status === 'fulfilled' ? ['approved', 0] : ['sent', 1]);
      expect(await guarantee(o.booking)).toMatchObject({ status: 'HELD' });
    });

    it('T24: report and cancel at the same time: one case, and the guarantee waits for it', async () => {
      const o = await quoted();
      const results = await race('users', o.customer.id, () => [
        orders.cancel(o.orderId, { reason: 'Không muốn sửa nữa' }, o.customer),
        quotations.reportQuotation(o.quotationId, { requestId: randomUUID(), reason: 'Giá gấp đôi nơi khác báo' }, o.customer)]);
      expect(results[0].status).toBe('fulfilled');
      if (results[1].status === 'rejected') expect(results[1].reason).toMatchObject(code('ADDITIONAL_COST_ALREADY_DECIDED'));
      const cases = await casesOf(o.orderId);
      expect(cases).toHaveLength(1);
      expect(cases[0].type).toBe(results[1].status === 'fulfilled' ? 'quote_dispute' : 'cancellation_review');
      expect(await guarantee(o.booking)).toMatchObject({ status: 'REVIEW_PENDING', caseId: cases[0].id });
    });
  });

  describe('cancelled, dropped and forgotten bookings', () => {
    it('T25: cancelled before the technician sets out, all of it comes back, once', async () => {
      const early = await customerWith(AMOUNT), waiting = await book(early);
      await race('users', early.id, () => [bookings.cancelBooking(waiting.id, 'Đổi kế hoạch', early), bookings.cancelBooking(waiting.id, 'Đổi kế hoạch', early)]);
      expect(await guarantee(waiting)).toMatchObject({ status: 'RELEASED', released: AMOUNT });
      expect(await entries(early.id, 'guarantee_release')).toEqual([AMOUNT]);

      const customer = await customerWith(AMOUNT), booking = await book(customer), { orderId } = await dispatch(booking, 'accepted');
      expect(await orders.cancelPreview(orderId, customer)).toMatchObject({ guarantee: { amountVnd: AMOUNT, outcome: 'RELEASE' } });
      await orders.cancel(orderId, { reason: 'Đổi kế hoạch' }, customer);
      expect(await guarantee(booking)).toMatchObject({ status: 'RELEASED' });
      expect(await balance(customer.id)).toBe(AMOUNT);
    });

    it('T26: cancelled after departure it waits for a manager, who decides once even when pressed twice at the same time', async () => {
      const customer = await customerWith(AMOUNT), booking = await book(customer), { orderId, technician } = await dispatch(booking, 'en_route', false);
      expect(await orders.cancelPreview(orderId, customer)).toMatchObject({ guarantee: { amountVnd: AMOUNT, outcome: 'REVIEW' } });
      await orders.cancel(orderId, { reason: 'Không cần sửa nữa' }, customer);
      const { caseId, status } = (await guarantee(booking))!;
      expect(status).toBe('REVIEW_PENDING');
      expect(await casesOf(orderId)).toEqual([{ id: caseId, type: 'cancellation_review', status: 'open' }]);
      expect(await balance(customer.id)).toBe(0);
      const manager = await takeCase(caseId!);
      const results = await race('users', customer.id, () => [decide(caseId!, manager, 'RELEASE'), decide(caseId!, manager, 'RETAIN')]);
      expect(won(results)).toBe(1);
      expect(failure(results)).toMatchObject(code('SUPPORT_ACTION_UNAVAILABLE'));
      const kept = results[1].status === 'fulfilled';
      expect(await guarantee(booking)).toMatchObject(kept ? { status: 'RETAINED', technicianShare: 45000, platformShare: 5000 } : { status: 'RELEASED', released: AMOUNT });
      expect([await balance(customer.id), await earned(technician.id)]).toEqual(kept ? [0, 45000] : [AMOUNT, 0]);
    });

    it('T27: the technician withdraws and nobody replaces them, or staff close the order: everything comes back', async () => {
      const customer = await customerWith(2 * AMOUNT), booking = await book(customer), { orderId, technician } = await dispatch(booking, 'en_route', false);
      await orders.cancel(orderId, { reason: 'Xe hỏng giữa đường' }, technician);
      expect(await orderOf(orderId)).toMatchObject({ status: 'cancelled' });
      expect(await guarantee(booking)).toMatchObject({ status: 'RELEASED' });

      const second = await book(customer), taken = await dispatch(second, 'en_route', false), manager = await account(Role.SERVICE_MANAGER);
      await orders.cancel(taken.orderId, { reason: 'Đóng đơn do lỗi hệ thống', expectedAssignmentId: taken.assignmentId, expectedStatus: ServiceOrderStatus.EN_ROUTE }, manager);
      expect(await guarantee(second)).toMatchObject({ status: 'RELEASED' });
      expect(await casesOf(taken.orderId)).toEqual([]);
      expect(await balance(customer.id)).toBe(2 * AMOUNT);
    });

    it('T27: a request closed without a technician keeps the hold while it can be sent out again, then two sweeps release it once', async () => {
      const customer = await customerWith(AMOUNT), booking = await book(customer);
      await db.query(`UPDATE bookings SET status='closed' WHERE id=$1`, [booking.id]);
      await orders.sweepBookingGuarantees();
      expect(await guarantee(booking)).toMatchObject({ status: 'HELD' });
      await db.query(`UPDATE bookings SET preferred_start_at=now() - interval '3 hours', preferred_end_at=now() - interval '1 minute' WHERE id=$1`, [booking.id]);
      const results = await race('users', customer.id, () => [orders.sweepBookingGuarantees(), orders.sweepBookingGuarantees()]);
      expect(won(results)).toBe(2);
      expect(await guarantee(booking)).toMatchObject({ status: 'RELEASED' });
      expect(await entries(customer.id, 'guarantee_release')).toEqual([AMOUNT]);
    });

    it('T28: a review past its time reminds the managers once and decides nothing', async () => {
      const customer = await customerWith(AMOUNT), booking = await book(customer), { orderId } = await dispatch(booking, 'en_route', false);
      await orders.cancel(orderId, { reason: 'Không cần sửa nữa' }, customer);
      const { caseId } = (await guarantee(booking))!, manager = await takeCase(caseId!);
      await db.query(`UPDATE support_cases SET respond_by=now() - interval '1 hour' WHERE id=$1`, [caseId]);
      await orders.sweepBookingGuarantees();
      await orders.sweepBookingGuarantees();
      expect(await db.query(`SELECT user_id AS "userId", reference_type AS "referenceType" FROM notifications WHERE type='GUARANTEE_REVIEW_OVERDUE' AND reference_id=$1`, [caseId]))
        .toEqual([{ userId: manager.id, referenceType: 'SUPPORT_CASE' }]);
      expect(await guarantee(booking)).toMatchObject({ status: 'REVIEW_PENDING', released: 0, retained: 0 });
      expect(await casesOf(orderId)).toEqual([{ id: caseId, type: 'cancellation_review', status: 'in_review' }]);
    });

    it('T29: a manager whose permission was taken away, or who does not hold the case, cannot decide about the money', async () => {
      const o = await quoted();
      await reject(o.quotationId, o.customer);
      const caseId = (await guarantee(o.booking))!.caseId!;
      const revoked = await takeCase(caseId, await account(Role.SERVICE_MANAGER, { 'support:resolve': false }));
      await expect(decide(caseId, revoked, 'REASONABLE')).rejects.toMatchObject(code('RBAC_FORBIDDEN'));
      await takeCase(caseId);
      await expect(decide(caseId, await account(Role.SERVICE_MANAGER), 'REASONABLE')).rejects.toMatchObject(code('SUPPORT_CASE_NOT_OWNER'));
      expect(await guarantee(o.booking)).toMatchObject({ status: 'REVIEW_PENDING' });
      expect(await earned(o.technician.id)).toBe(0);
    });
  });

  describe('stopped at the customer\'s home', () => {
    it('an absent customer: the hold waits for a manager in a case of its own, whose decision gives it back', async () => {
      const customer = await customerWith(AMOUNT), booking = await book(customer), { orderId, technician } = await dispatch(booking);
      const again = await stopOnsite(orderId, technician, 'customer_absent');
      const held = (await guarantee(booking))!;
      expect(held).toMatchObject({ status: 'REVIEW_PENDING', caseId: expect.any(String) });
      expect((await casesOf(orderId)).map((c) => c.type).sort()).toEqual(['cancellation_review', 'technician_replacement']);
      expect(await orderOf(orderId)).toMatchObject({ status: 'en_route' });
      await again();
      expect(await casesOf(orderId)).toHaveLength(2);
      await decide(held.caseId!, await takeCase(held.caseId!), 'RELEASE');
      expect(await guarantee(booking)).toMatchObject({ status: 'RELEASED', released: AMOUNT });
      expect(await balance(customer.id)).toBe(AMOUNT);
    });

    it('a technician without the skill: it comes back in the same transaction, once', async () => {
      const customer = await customerWith(AMOUNT), booking = await book(customer), { orderId, technician } = await dispatch(booking);
      const again = await stopOnsite(orderId, technician, 'skill_gap');
      expect(await guarantee(booking)).toMatchObject({ status: 'RELEASED', released: AMOUNT });
      await again();
      expect(await entries(customer.id, 'guarantee_release')).toEqual([AMOUNT]);
      expect((await casesOf(orderId)).map((c) => c.type)).toEqual(['technician_replacement']);
    });

    it('with the quotation disputed, that case decides about the money and leaves the stopped order as it is', async () => {
      const o = await quoted();
      const { supportCaseId } = await quotations.reportQuotation(o.quotationId, { requestId: randomUUID(), reason: 'Giá gấp đôi nơi khác báo' }, o.customer);
      await stopOnsite(o.orderId, o.technician, 'dispute_or_other');
      expect(await guarantee(o.booking)).toMatchObject({ status: 'REVIEW_PENDING', caseId: supportCaseId });
      const manager = await takeCase(supportCaseId);
      await expect(decide(supportCaseId, manager, 'REQUEST_REVISION')).rejects.toMatchObject(code('SUPPORT_ACTION_UNAVAILABLE'));
      await decide(supportCaseId, manager, 'UNREASONABLE');
      expect(await guarantee(o.booking)).toMatchObject({ status: 'RELEASED' });
      // Still open, so the customer can book again from it and the old obligations are reconciled separately.
      expect(await orderOf(o.orderId)).toMatchObject({ status: 'en_route' });
    });

    it('an order stopped before this rule existed is settled by the sweep', async () => {
      const customer = await customerWith(0), booking = await book(customer, null), { orderId, technician } = await dispatch(booking);
      await stopOnsite(orderId, technician, 'severe_damage');
      await db.query('INSERT INTO booking_guarantees(customer_id,booking_id,policy_version,amount_vnd,technician_share_bps) VALUES ($1,$2,$3,50000,9000)', [customer.id, booking.id, POLICY]);
      await orders.sweepBookingGuarantees();
      expect(await guarantee(booking)).toMatchObject({ status: 'RELEASED', released: AMOUNT });
    });
  });

  describe('T30: one visit, one guarantee', () => {
    async function visitOfTwo() {
      const customer = await customerWith(AMOUNT);
      const visit = await visits.create({ addressId: customer.addressId, ...windowDto(), idempotencyKey: randomUUID(), guaranteeConsent: { policyVersion: POLICY },
        items: [{ serviceId, description: 'Máy một' }, { serviceId, description: 'Máy hai' }] } as never, customer);
      const [one, two] = visit.items.map((item) => ({ id: item.booking!.id as string }));
      const first = await dispatch(one), second = await dispatch(two, 'en_route', true, first.technician);
      return { customer, visit, one, first, second, technician: first.technician };
    }

    it('one device repaired and one refused: the repair uses the guarantee, nothing is reviewed or charged twice', async () => {
      const v = await visitOfTwo();
      const refused = await quote(v.second.orderId, v.technician, 80000);
      await reject(refused.id, v.customer);
      expect(await guarantee(v.one)).toMatchObject({ status: 'HELD' });
      await repairAndHandOver(v.first.orderId, v.technician, v.customer, 120000);
      expect(await finance.visitCheckout(v.visit.id, v.customer)).toMatchObject({ total: 120000, guaranteeAppliedVnd: AMOUNT, amountDueVnd: 70000 });
      await expect(finance.declareVisitCash(v.visit.id, { declaredAmount: 120000 } as never, v.technician)).rejects.toMatchObject(code('CASH_SETTLEMENT_MISMATCH'));
      await finance.declareVisitCash(v.visit.id, { declaredAmount: 70000 } as never, v.technician);
      await finance.confirmVisitCash(v.visit.id, { agreed: true } as never, v.customer);
      expect(await guarantee(v.one)).toMatchObject({ status: 'APPLIED', applied: AMOUNT, released: 0 });
      expect(await earned(v.technician.id)).toBe(38000);
      expect([...await invoicesOf(v.first.orderId), ...await invoicesOf(v.second.orderId)]).toEqual([{ kind: 'REPAIR', paid: 'paid' }]);
      expect([...await casesOf(v.first.orderId), ...await casesOf(v.second.orderId)]).toEqual([]);
      expect(await finance.visitCheckout(v.visit.id, v.customer)).toMatchObject({ paid: true, guaranteeAppliedVnd: AMOUNT, amountDueVnd: 0 });
    });

    it('voucher and cash chosen by the customer for the whole visit: 60.000đ collected, the guarantee applied, 108.000đ for the technician', async () => {
      environment.CASH_FIRST_ENABLED = 'true';
      const v = await visitOfTwo();
      await repairAndHandOver(v.first.orderId, v.technician, v.customer, 80000);
      await repairAndHandOver(v.second.orderId, v.technician, v.customer, 40000);
      const reservation = await voucherOn(v.customer, v.visit.id);
      const intent = await finance.createCashIntent('VISIT_GROUP', v.visit.id, { commandId: randomUUID(), voucherReservationId: reservation.id }, v.customer);
      expect(intent).toMatchObject({ grossVnd: 120000, customerDueVnd: 60000 });
      await finance.receiveCashIntent('VISIT_GROUP', v.visit.id, { intentId: intent.id, commandId: randomUUID(), receivedAmountVnd: 60000 }, v.technician);
      expect(await guarantee(v.one)).toMatchObject({ status: 'APPLIED', applied: AMOUNT, released: 0 });
      expect(await linkOf(reservation.id)).toEqual({ due: 110000, guarantee: AMOUNT });
      // One guarantee over two invoices: each order finds its own part, and the parts add up.
      const credits = [];
      for (const { orderId } of [v.first, v.second]) {
        for (const [, reference, amount, order] of await ledgerOf(v.technician, orderId)) if (reference === 'BOOKING_GUARANTEE') credits.push([amount, order === orderId]);
      }
      expect(credits.reduce((sum, [amount]) => sum + Number(amount), 0)).toBe(AMOUNT);
      expect(credits.every(([, own]) => own)).toBe(true);
      expect([...await invoicesOf(v.first.orderId), ...await invoicesOf(v.second.orderId)].map((i) => i.paid)).toEqual(['paid', 'paid']);
      expect(60000 + await earned(v.technician.id)).toBe(108000);
    });

    it('one device stopped by the technician and the other refused: the refusal is what a manager looks at', async () => {
      const v = await visitOfTwo();
      await stopOnsite(v.first.orderId, v.technician, 'skill_gap');
      expect(await guarantee(v.one)).toMatchObject({ status: 'HELD' });
      await reject((await quote(v.second.orderId, v.technician, 80000)).id, v.customer);
      const held = (await guarantee(v.one))!;
      expect(held.status).toBe('REVIEW_PENDING');
      expect((await casesOf(v.second.orderId)).map((c) => c.id)).toEqual([held.caseId]);
    });

    it('two quotations reported in one visit: one found unreasonable gives the money back, whichever is concluded first', async () => {
      for (const unreasonableFirst of [false, true]) {
        const v = await visitOfTwo(), caseIds: string[] = [];
        for (const { orderId } of [v.first, v.second]) {
          const sent = await quote(orderId, v.technician, 80000);
          caseIds.push((await quotations.reportQuotation(sent.id, { requestId: randomUUID(), reason: 'Giá gấp đôi nơi khác báo' }, v.customer)).supportCaseId);
        }
        await orders.cancelVisit(v.visit.id, { reason: 'Không muốn sửa nữa' }, v.customer);
        const waiting = (await guarantee(v.one))!;
        expect(waiting.status).toBe('REVIEW_PENDING');
        const here = waiting.caseId!, there = caseIds.find((id) => id !== here)!;
        if (unreasonableFirst) await decide(there, await takeCase(there), 'UNREASONABLE');
        await decide(here, await takeCase(here), 'REASONABLE');
        if (!unreasonableFirst) {
          expect(await guarantee(v.one)).toMatchObject({ status: 'REVIEW_PENDING', caseId: there });
          await decide(there, await takeCase(there), 'UNREASONABLE');
        }
        expect(await guarantee(v.one)).toMatchObject({ status: 'RELEASED', released: AMOUNT });
        expect([await balance(v.customer.id), await earned(v.technician.id)]).toEqual([AMOUNT, 0]);
      }
    });

    it('both devices refused: one case and one decision for the visit', async () => {
      const v = await visitOfTwo();
      for (const { orderId } of [v.first, v.second]) await reject((await quote(orderId, v.technician, 80000)).id, v.customer);
      const pending = (await guarantee(v.one))!;
      expect(pending.status).toBe('REVIEW_PENDING');
      expect([...await casesOf(v.first.orderId), ...await casesOf(v.second.orderId)].map((c) => c.id)).toEqual([pending.caseId]);
      await decide(pending.caseId!, await takeCase(pending.caseId!), 'REASONABLE');
      expect(await guarantee(v.one)).toMatchObject({ status: 'RETAINED', technicianShare: 45000, platformShare: 5000 });
      expect(await earned(v.technician.id)).toBe(45000);
    });
  });

  describe('SM-03: an additional cost is disputed on its own, through the same case', () => {
    const REASON = 'Phần việc thêm này không cần thiết';
    /** An order being repaired, its first quotation approved at 300.000đ, with one extra of 80.000đ waiting. */
    async function repairing() {
      const o = await quoted();
      await quotations.decideQuotation(o.quotationId, 'APPROVE', o.customer);
      await seed((q) => q(`UPDATE service_orders SET status='under_repair' WHERE id=$1`, [o.orderId]));
      return { ...o, cost: await extra(o, 80000) };
    }
    const extraDto = (labor: number) => ({ reason: 'Tụ hỏng cần thay', items: [{ type: CostItemType.LABOR, description: 'Công thay tụ', quantity: 1, unitPrice: labor }] }) as never;
    const extra = (o: { orderId: string; technician: Actor }, labor: number) => quotations.createAdditionalCost(o.orderId, extraDto(labor), o.technician);
    const report = (costId: string, actor: Actor, requestId: string = randomUUID(), itemIds?: string[]) =>
      quotations.reportAdditionalCost(costId, { requestId, reason: REASON, ...(itemIds ? { itemIds } : {}) }, actor);
    const costOf = async (o: { orderId: string; customer: Actor }, id: string) => (await quotations.findAdditionalCostsByOrderId(o.orderId, o.customer)).find((c) => c.id === id)!;
    /** Everything a conclusion on an extra may never move. */
    const untouched = async (o: { orderId: string; booking: { id: string }; customer: Actor; technician: Actor }) => ({
      order: (await db.query('SELECT status::text, labor_total, parts_total, grand_total, cancelled_at FROM service_orders WHERE id=$1', [o.orderId]))[0],
      booking: (await db.query('SELECT status::text FROM bookings WHERE id=$1', [o.booking.id]))[0],
      quotations: await db.query('SELECT id, status::text, decided_at FROM quotations WHERE service_order_id=$1', [o.orderId]),
      cancellations: await count('cancellations WHERE service_order_id=$1', [o.orderId]),
      invoices: await invoicesOf(o.orderId),
      guarantee: (await db.query('SELECT * FROM booking_guarantees WHERE booking_id=$1', [o.booking.id]))[0],
      money: [await balance(o.customer.id), await earned(o.technician.id)],
      ledger: await count('customer_wallet_transactions t JOIN customer_wallets w ON w.id=t.wallet_id WHERE w.user_id=$1', [o.customer.id]),
    });

    it('the customer reports it from the card: one case however often it is sent, and that proposal is locked', async () => {
      const o = await repairing(), requestId = randomUUID(), before = await untouched(o);
      expect(o.cost.dispute).toBeNull();
      const first = await report(o.cost.id, o.customer, requestId, [o.cost.items[0].id]);
      expect(first.additionalCost).toMatchObject({ id: o.cost.id, status: 'pending_approval', dispute: { status: 'OPEN', supportCaseId: first.supportCaseId, caseCode: first.caseCode } });
      expect(await report(o.cost.id, o.customer, requestId.toUpperCase())).toMatchObject({ supportCaseId: first.supportCaseId });
      await expect(report(o.cost.id, o.customer)).rejects.toMatchObject(code('QUOTATION_UNDER_REVIEW'));
      expect(await casesOf(o.orderId)).toEqual([{ id: first.supportCaseId, type: 'quote_dispute', status: 'open' }]);
      expect(await db.query('SELECT target_type, quotation_id, additional_cost_request_id FROM quote_disputes WHERE support_case_id=$1', [first.supportCaseId]))
        .toEqual([{ target_type: 'ADDITIONAL_COST', quotation_id: null, additional_cost_request_id: o.cost.id }]);
      for (const action of ['APPROVE', 'REJECT'] as const) await expect(quotations.decideAdditionalCost(o.cost.id, action, o.customer)).rejects.toMatchObject(code('QUOTATION_UNDER_REVIEW'));
      await expect(quotations.reviseAdditionalCost(o.cost.id, extraDto(50000), o.technician)).rejects.toMatchObject(code('QUOTATION_UNDER_REVIEW'));
      expect(await untouched(o)).toEqual(before);
    });

    it('only the order\'s own customer and technician, only their own lines, and only when it is their turn', async () => {
      const o = await repairing(), other = await repairing();
      for (const stranger of [other.customer, other.technician, await account(Role.SERVICE_MANAGER), await account(Role.ADMIN)]) await expect(report(o.cost.id, stranger)).rejects.toMatchObject({ status: 403 });
      await expect(report(o.cost.id, o.customer, randomUUID(), [other.cost.items[0].id])).rejects.toMatchObject(code('VALIDATION_FAILED'));
      await expect(report(o.cost.id, o.technician)).rejects.toMatchObject(code('ORDER_INVALID_TRANSITION'));
      await quotations.decideAdditionalCost(o.cost.id, 'APPROVE', o.customer);
      await expect(report(o.cost.id, o.customer)).rejects.toMatchObject(code('ADDITIONAL_COST_ALREADY_DECIDED'));
      await db.query(`UPDATE additional_cost_requests SET expires_at=now() - interval '1 minute' WHERE id=$1`, [other.cost.id]);
      await expect(report(other.cost.id, other.customer)).rejects.toMatchObject(code('ADDITIONAL_COST_ALREADY_DECIDED'));
      expect([...await casesOf(o.orderId), ...await casesOf(other.orderId)]).toEqual([]);
    });

    it('does not run out while a manager looks at it; reasonable gives the customer the whole time again and nothing else moves', async () => {
      const o = await repairing(), { supportCaseId } = await report(o.cost.id, o.customer);
      const sibling = await extra(o, 20000);
      await db.query(`UPDATE additional_cost_requests SET created_at=created_at - interval '3 hours', expires_at=expires_at - interval '3 hours' WHERE service_order_id=$1`, [o.orderId]);
      expect((await costOf(o, o.cost.id)).status).toBe('pending_approval');
      expect((await costOf(o, sibling.id)).status).toBe('expired');
      await expect(orders.requestCompletion(o.orderId, {}, o.technician)).rejects.toBeDefined();
      const before = await untouched(o), manager = await takeCase(supportCaseId), requestId = randomUUID();
      const detail = await db.transaction(async (m) => caseGuaranteeViews(m, await m.findOneByOrFail(SupportCase, { id: supportCaseId })));
      expect(detail).toMatchObject({ guaranteeReview: null, quoteDispute: { targetType: 'ADDITIONAL_COST', quotationId: null, additionalCostRequestId: o.cost.id, targetPending: true, orderClosed: false,
        proposalReason: 'Tụ hỏng cần thay', laborTotal: 80000, partsTotal: 0, grandTotal: 80000, customerReason: REASON, guarantee: null, allowedDecisions: ['REASONABLE', 'UNREASONABLE', 'REQUEST_REVISION'] } });
      expect(detail.quoteDispute!.quotationNo).toMatch(/-PS1$/);
      for (let i = 0; i < 2; i += 1) await decide(supportCaseId, manager, 'REASONABLE', 'Giá đúng với việc phải làm', requestId);
      expect(await untouched(o)).toEqual(before);
      const reopened = await costOf(o, o.cost.id);
      expect(reopened).toMatchObject({ status: 'pending_approval', dispute: { status: 'REASONABLE', conclusionText: 'Giá đúng với việc phải làm' } });
      expect(new Date(reopened.expiresAt).getTime() - Date.now()).toBeGreaterThan(55 * 60_000);
      expect(await casesOf(o.orderId)).toEqual([{ id: supportCaseId, type: 'quote_dispute', status: 'resolved' }]);
      for (const user of [o.customer, o.technician]) expect(await count(`notifications WHERE user_id=$1 AND type='QUOTE_DISPUTE_DECIDED' AND reference_id=$2`, [user.id, o.orderId])).toBe(1);
      await expect(report(o.cost.id, o.customer)).rejects.toMatchObject(code('CONFLICT'));
      await expect(decide(supportCaseId, manager, 'UNREASONABLE')).rejects.toMatchObject(code('SUPPORT_ACTION_UNAVAILABLE'));
      expect(await quotations.decideAdditionalCost(o.cost.id, 'APPROVE', o.customer)).toMatchObject({ status: 'approved' });
      expect(Number((await db.query('SELECT grand_total FROM service_orders WHERE id=$1', [o.orderId]))[0].grand_total)).toBe(380000);
    });

    it.each(['UNREASONABLE', 'REQUEST_REVISION'] as const)('%s cancels that one proposal: the order goes on, the guarantee stays held, and the technician may send another', async (decision) => {
      const o = await repairing(), approved = await extra(o, 30000);
      await quotations.decideAdditionalCost(approved.id, 'APPROVE', o.customer);
      const { supportCaseId } = await report(o.cost.id, o.customer), before = await untouched(o);
      await decide(supportCaseId, await takeCase(supportCaseId), decision);
      expect(await untouched(o)).toEqual(before);
      expect(before).toMatchObject({ order: { status: 'under_repair' }, guarantee: { status: 'HELD' } });
      expect((await costOf(o, o.cost.id)).status).toBe('cancelled');
      expect((await costOf(o, approved.id)).status).toBe('approved');
      for (const action of ['APPROVE', 'REJECT'] as const) await expect(quotations.decideAdditionalCost(o.cost.id, action, o.customer)).rejects.toMatchObject(code('ADDITIONAL_COST_ALREADY_DECIDED'));
      const second = await quotations.reviseAdditionalCost(o.cost.id, extraDto(50000), o.technician);
      expect(second).toMatchObject({ status: 'pending_approval', supersedesId: o.cost.id, dispute: null });
      // The new version is another proposal, so it may be reported in its own case.
      expect((await report(second.id, o.customer)).supportCaseId).not.toBe(supportCaseId);
    });

    it('the technician may ask within 7 days of a refusal: a finding only, whatever it is', async () => {
      for (const decision of ['REASONABLE', 'UNREASONABLE'] as const) {
        const o = await repairing();
        await quotations.decideAdditionalCost(o.cost.id, 'REJECT', o.customer);
        const touchedAt = async () => new Date((await db.query('SELECT updated_at FROM additional_cost_requests WHERE id=$1', [o.cost.id]))[0].updated_at).getTime();
        const atRefusal = await touchedAt();
        const { supportCaseId } = await report(o.cost.id, o.technician), before = await untouched(o), manager = await takeCase(supportCaseId);
        const atReport = await touchedAt();
        expect(atReport).toBeGreaterThan(atRefusal);
        await expect(decide(supportCaseId, manager, 'REQUEST_REVISION')).rejects.toMatchObject(code('SUPPORT_ACTION_UNAVAILABLE'));
        await decide(supportCaseId, manager, decision);
        expect(await untouched(o)).toEqual(before);
        expect((await costOf(o, o.cost.id)).status).toBe('rejected');
        expect(await touchedAt()).toBeGreaterThan(atReport);
      }
      const late = await repairing();
      await quotations.decideAdditionalCost(late.cost.id, 'REJECT', late.customer);
      await db.query(`UPDATE additional_cost_requests SET decided_at=now() - interval '8 days' WHERE id=$1`, [late.cost.id]);
      await expect(report(late.cost.id, late.technician)).rejects.toMatchObject(code('ORDER_INVALID_TRANSITION'));
    });

    it('only the manager in charge concludes, never with a guarantee decision', async () => {
      const o = await repairing(), { supportCaseId } = await report(o.cost.id, o.customer), manager = await takeCase(supportCaseId);
      await expect(decide(supportCaseId, await account(Role.SERVICE_MANAGER), 'UNREASONABLE')).rejects.toMatchObject(code('SUPPORT_CASE_NOT_OWNER'));
      await expect(decide(supportCaseId, o.customer, 'UNREASONABLE')).rejects.toMatchObject(code('RBAC_FORBIDDEN'));
      for (const decision of ['RELEASE', 'RETAIN'] as const) await expect(decide(supportCaseId, manager, decision)).rejects.toMatchObject(code('SUPPORT_ACTION_UNAVAILABLE'));
      expect((await costOf(o, o.cost.id)).status).toBe('pending_approval');
    });

    it('an order that ended meanwhile: its own rules settle the guarantee, the open extra has no say, and the conclusion is a record', async () => {
      const o = await repairing(), { supportCaseId } = await report(o.cost.id, o.customer);
      await seed(async (q) => {
        await q(`UPDATE service_orders SET status='cancelled', cancelled_at=now() WHERE id=$1`, [o.orderId]);
        await q(`UPDATE bookings SET status='cancelled' WHERE id=$1`, [o.booking.id]);
        await q(`UPDATE additional_cost_requests SET status='cancelled', decided_at=now() WHERE id=$1`, [o.cost.id]);
      });
      const manager = await takeCase(supportCaseId), before = await untouched(o);
      expect(before.guarantee.status).toBe('HELD');
      await expect(decide(supportCaseId, manager, 'REQUEST_REVISION')).rejects.toMatchObject(code('SUPPORT_ACTION_UNAVAILABLE'));
      await decide(supportCaseId, manager, 'UNREASONABLE');
      expect(await untouched(o)).toEqual(before);
      expect(((await orders.findById(o.orderId, o.customer)) as { cancellation?: { quoteDispute: unknown } }).cancellation?.quoteDispute).toBeNull();
      await db.transaction((m) => settleEndedGuarantee(m, o.booking));
      expect(await guarantee(o.booking)).toMatchObject({ status: 'RELEASED', released: AMOUNT });
    });

    it('each party reads in their own support list and case which kind of dispute it is', async () => {
      const o = await repairing(), { supportCaseId } = await report(o.cost.id, o.customer), target = { type: 'ADDITIONAL_COST', id: o.cost.id };
      const first = await quoted(), { supportCaseId: initial } = await quotations.reportQuotation(first.quotationId, { requestId: randomUUID(), reason: REASON }, first.customer);
      const threads = new ScopedSupportCasesService(db, undefined as never, undefined as never);
      for (const party of [o.customer, o.technician]) {
        expect((await threads.myThreads(party, {} as never)).data).toEqual([expect.objectContaining({ caseId: supportCaseId, caseType: 'quote_dispute', target })]);
      }
      expect((await threads.myThreads(first.customer, {} as never)).data[0]).toMatchObject({ caseId: initial, target: { type: 'INITIAL_QUOTATION', id: first.quotationId } });
      const cases = await db.manager.find(SupportCase);
      expect((await caseTargets(db.manager, cases)).get(supportCaseId)).toEqual(target);
    });

    it('report and approve at the same time: exactly one stands', async () => {
      const o = await repairing();
      const results = await race('service_orders', o.orderId, () => [quotations.decideAdditionalCost(o.cost.id, 'APPROVE', o.customer), report(o.cost.id, o.customer)]);
      expect(won(results)).toBe(1);
      expect(['QUOTATION_UNDER_REVIEW', 'ADDITIONAL_COST_ALREADY_DECIDED']).toContain(failure(results).response?.code);
    });

    it('the table itself refuses a dispute with no target, two targets, or a second one for the same cost', async () => {
      const o = await repairing(), { supportCaseId } = await report(o.cost.id, o.customer);
      const insert = (type: string, quotationId: string | null, costId: string | null) => db.query(
        `INSERT INTO quote_disputes(target_type,quotation_id,additional_cost_request_id,service_order_id,support_case_id) VALUES ($1,$2,$3,$4,$5)`, [type, quotationId, costId, o.orderId, supportCaseId]);
      await expect(insert('ADDITIONAL_COST', null, null)).rejects.toThrow(/ck_quote_disputes_target/);
      await expect(insert('ADDITIONAL_COST', o.quotationId, o.cost.id)).rejects.toThrow(/ck_quote_disputes_target/);
      await expect(insert('INITIAL_QUOTATION', null, o.cost.id)).rejects.toThrow(/ck_quote_disputes_target/);
      await expect(insert('ADDITIONAL_COST', null, o.cost.id)).rejects.toThrow(/uq_quote_disputes_additional_cost/);
    });
  });

  describe('finance trace: the service manager reads where the guarantee went', () => {
    const READS = { 'order:read_related': true, 'invoice:read_related': true, 'support:read_all': true };
    const reader = () => account(Role.SERVICE_MANAGER, READS);
    const trace = (orderId: string, actor: Actor) => {
      const repo = <T extends ObjectLiteral>(entity: EntityTarget<T>) => db.getRepository(entity) as never;
      return new FinanceTraceService(repo(ServiceOrder), repo(Booking), repo(Invoice), repo(InvoiceItem), repo(Payment), repo(CashSettlement), repo(CashPaymentIntent),
        repo(VisitGroupPayment), repo(CommissionDue), repo(PlatformDue), repo(WalletTransaction), repo(CustomerWalletTransaction), repo(SupportCase),
        repo(VoucherPaymentLink), repo(VoucherFundingEntry), db).get(orderId, actor);
    };
    const kinds = (entries: Array<{ side: string; kind: string; amountVnd: number | null }>) => entries.map((entry) => [entry.side, entry.kind, entry.amountVnd]);
    /** Everything money-related this read could have touched. */
    const money = async () => (await db.query(`SELECT (SELECT count(*) FROM customer_wallet_transactions)::int AS a, (SELECT count(*) FROM wallet_transactions)::int AS b,
      (SELECT coalesce(sum(balance), 0) FROM customer_wallets)::text AS c, (SELECT coalesce(sum(balance), 0) FROM wallets)::text AS d,
      (SELECT md5(string_agg(g::text, '|' ORDER BY g.id)) FROM booking_guarantees g) AS e, (SELECT count(*) FROM invoices)::int AS f, (SELECT count(*) FROM audit_logs)::int AS g`))[0];

    it('kept without an invoice: held, waiting, then 45.000đ and 5.000đ with the reason, the case and both entries; reading again moves nothing', async () => {
      const o = await quoted(), manager = await reader();
      expect((await trace(o.orderId, manager)).guarantee).toMatchObject({ scope: 'BOOKING', status: 'HELD', amountVnd: AMOUNT, settledAt: null, releasedVnd: 0, retainedVnd: 0,
        ledger: [{ side: 'CUSTOMER', kind: 'HOLD', amountVnd: AMOUNT }] });
      await reject(o.quotationId, o.customer);
      const waiting = (await trace(o.orderId, manager)).guarantee!;
      expect(waiting).toMatchObject({ status: 'REVIEW_PENDING', settledAt: null, retainedVnd: 0, supportCaseId: expect.any(String) });
      await decide(waiting.supportCaseId!, await takeCase(waiting.supportCaseId!), 'REASONABLE', 'Báo giá đúng với thiết bị');
      const before = await money();
      for (let i = 0; i < 3; i += 1) {
        const result = await trace(o.orderId, manager);
        expect(result.invoice).toBeNull();
        expect(result.guarantee).toMatchObject({ status: 'RETAINED', amountVnd: AMOUNT, retainedVnd: AMOUNT, releasedVnd: 0, appliedVnd: 0, technicianShareVnd: 45000, platformShareVnd: 5000,
          technicianShareBps: 9000, reasonText: 'Báo giá đúng với thiết bị', supportCaseId: waiting.supportCaseId, settledAt: expect.any(String) });
        expect(kinds(result.guarantee!.ledger)).toEqual([['CUSTOMER', 'HOLD', AMOUNT], ['TECHNICIAN', 'COMPENSATION', 45000]]);
      }
      expect(await money()).toEqual(before);
      // The same figures the technician's wallet and the customer's wallet hold.
      expect(await earned(o.technician.id)).toBe(45000);
      expect(await entries(o.customer.id, 'guarantee_hold')).toEqual([AMOUNT]);
    });

    it('given back in full, or never chosen', async () => {
      const o = await quoted(), manager = await reader();
      const { supportCaseId } = await quotations.reportQuotation(o.quotationId, { requestId: randomUUID(), reason: 'Giá gấp đôi nơi khác báo' }, o.customer);
      await decide(supportCaseId, await takeCase(supportCaseId), 'UNREASONABLE');
      const back = (await trace(o.orderId, manager)).guarantee!;
      expect(back).toMatchObject({ status: 'RELEASED', releasedVnd: AMOUNT, retainedVnd: 0, technicianShareVnd: 0, platformShareVnd: 0 });
      expect(kinds(back.ledger)).toEqual([['CUSTOMER', 'HOLD', AMOUNT], ['CUSTOMER', 'RELEASE', AMOUNT]]);
      const plain = await quoted({ consent: null });
      const none = await trace(plain.orderId, manager);
      expect(none.guarantee).toBeNull();
      expect(none.dataAvailability.guaranteeAvailable).toBe(true);
    });

    it('used on the invoice: all of it with cash, credited to the technician, or a part with the rest returned', async () => {
      const manager = await reader();
      const cash = await handedOver(120000);
      await finance.declareCashSettlement(cash.orderId, { declaredAmount: 70000 } as never, cash.technician);
      await finance.confirmCashSettlement(cash.orderId, { agreed: true } as never, cash.customer);
      const full = (await trace(cash.orderId, manager)).guarantee!;
      expect(full).toMatchObject({ status: 'APPLIED', appliedVnd: AMOUNT, appliedToOrderVnd: AMOUNT, releasedVnd: 0, retainedVnd: 0 });
      expect(kinds(full.ledger)).toEqual([['CUSTOMER', 'HOLD', AMOUNT], ['TECHNICIAN', 'APPLY', AMOUNT]]);
      const small = await handedOver(30000);
      const part = (await trace(small.orderId, manager)).guarantee!;
      expect(part).toMatchObject({ status: 'APPLIED', appliedVnd: 30000, appliedToOrderVnd: 30000, releasedVnd: 20000 });
      expect(kinds(part.ledger)).toContainEqual(['CUSTOMER', 'RELEASE', 20000]);
    });

    it('one visit, one guarantee: every device shows the same one, and only its own part of the invoice', async () => {
      const customer = await customerWith(AMOUNT), manager = await reader();
      const visit = await visits.create({ addressId: customer.addressId, ...windowDto(), idempotencyKey: randomUUID(), guaranteeConsent: { policyVersion: POLICY },
        items: [{ serviceId, description: 'Máy một' }, { serviceId, description: 'Máy hai' }] } as never, customer);
      const [one, two] = visit.items.map((item) => ({ id: item.booking!.id as string }));
      const first = await dispatch(one), second = await dispatch(two, 'en_route', true, first.technician);
      await repairAndHandOver(first.orderId, first.technician, customer, 30000);
      await repairAndHandOver(second.orderId, first.technician, customer, 90000);
      await finance.declareVisitCash(visit.id, { declaredAmount: 70000 } as never, first.technician);
      await finance.confirmVisitCash(visit.id, { agreed: true } as never, customer);
      const [a, b] = [(await trace(first.orderId, manager)).guarantee!, (await trace(second.orderId, manager)).guarantee!];
      for (const g of [a, b]) expect(g).toMatchObject({ id: a.id, scope: 'VISIT_GROUP', status: 'APPLIED', amountVnd: AMOUNT, appliedVnd: AMOUNT });
      expect(a.appliedToOrderVnd! + b.appliedToOrderVnd!).toBe(AMOUNT);
      for (const g of [a, b]) expect(kinds(g.ledger).filter(([side]) => side === 'TECHNICIAN')).toEqual([['TECHNICIAN', 'APPLY', g.appliedToOrderVnd]]);
    });

    it('without the right to read support cases the case is not named; the customer and the technician are refused', async () => {
      const o = await quoted();
      await reject(o.quotationId, o.customer);
      const plain = (await trace(o.orderId, await account(Role.SERVICE_MANAGER, { ...READS, 'support:read_all': false }))).guarantee!;
      expect(plain).toMatchObject({ status: 'REVIEW_PENDING', supportCaseId: null });
      for (const party of [o.customer, o.technician]) await expect(trace(o.orderId, party)).rejects.toMatchObject(code('RBAC_FORBIDDEN'));
    });
  });

  it('what a technician is told: held or not while on; while off nothing at all, except what is still held', async () => {
    const customer = await customerWith(AMOUNT), held = await book(customer), plain = await book(customer, null);
    const told = async () => {
      const map = await technicianGuarantees(db.manager, [held, plain]);
      return [map.get(held.id), map.get(plain.id)];
    };
    expect(await told()).toEqual([{ guaranteeStatus: 'HELD', guaranteeAmountVnd: AMOUNT }, { guaranteeStatus: 'NONE' }]);
    await setFlag(false);
    expect(await told()).toEqual([{ guaranteeStatus: 'HELD', guaranteeAmountVnd: AMOUNT }, {}]);
    // Turning it off only stops new ones: this one still ends normally.
    await bookings.cancelBooking(held.id, 'Đổi kế hoạch', customer);
    expect(await guarantee(held)).toMatchObject({ status: 'RELEASED', released: AMOUNT });
    expect(await told()).toEqual([{}, {}]);
  });
});
