import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DataSource } from 'typeorm';
import { RefundAdminApproval1799200000007 } from '../../database/migrations/1799200000007-RefundAdminApproval';
import { seedRbac } from '../../database/seeds/seed-rbac';
import { Role } from '../../shared/enums';
import { AuditLogService } from '../audit-log/audit-log.service';
import { AuditLog } from '../audit-log/entities/audit-log.entity';
import { Booking } from '../bookings/entities/booking.entity';
import { CustomerWalletService } from '../customer-wallet/customer-wallet.service';
import { CustomerWallet } from '../customer-wallet/entities/customer-wallet.entity';
import { CustomerWalletTransaction } from '../customer-wallet/entities/customer-wallet-transaction.entity';
import { ServiceOrder } from '../service-orders/entities/service-order.entity';
import { SupportCase } from './entities';
import { RefundProposalService } from './refund-proposal.service';
import { SupportCasesService } from './support-cases.service';

/**
 * PO 24/12/2026: a service manager proposes a wallet refund and an admin approves it, on a real PostgreSQL 16 with the real
 * refund and wallet services. Opt-in only: a fresh database on an isolated, throwaway server at loopback. Never reads .env,
 * DATABASE_* or a shared connection string. Run with REFUND_APPROVAL_ISOLATED_PG=1 (and REFUND_APPROVAL_PG_PORT when not 5432).
 * Fixture rows are written with session_replication_role=replica (triggers and FKs off); every command runs with them on.
 */
const PG = process.env.REFUND_APPROVAL_ISOLATED_PG === '1';
const TOTAL = 400000;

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

describe.skipIf(!PG)('admin refund approval on isolated PostgreSQL', () => {
  const database = `fixhome_refund_${randomUUID().replaceAll('-', '').slice(0, 20)}`;
  const connection = { type: 'postgres' as const, host: '127.0.0.1', port: Number(process.env.REFUND_APPROVAL_PG_PORT ?? 5432),
    username: 'postgres', password: 'postgres', ssl: false, synchronize: false, logging: false };
  let admin: DataSource;
  let db: DataSource;
  let created = false;
  let cases: SupportCasesService;
  let proposals: RefundProposalService;
  const notices: { userId: string; type?: string; referenceId?: string }[] = [];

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
    db = await new DataSource({ ...connection, database, migrations, entities, migrationsTransactionMode: 'each', extra: { max: 10 } }).initialize();
    await db.runMigrations();
    await seedRbac(db);
    const audit = new AuditLogService(db.getRepository(AuditLog));
    const wallets = new CustomerWalletService(db.getRepository(CustomerWallet), db.getRepository(CustomerWalletTransaction), db);
    const unused = {} as never;
    cases = new SupportCasesService(db.getRepository(SupportCase), db.getRepository(Booking), db.getRepository(ServiceOrder),
      unused, unused, unused, audit, unused,
      { createManyNotifications: async (rows: typeof notices) => { notices.push(...rows); return []; }, createNotification: async () => ({}) } as never, wallets);
    proposals = new RefundProposalService(db, cases, audit, wallets);
  }, 300000);

  afterAll(async () => {
    if (db?.isInitialized) await db.destroy();
    if (admin?.isInitialized) {
      if (created) await admin.query(`DROP DATABASE "${database}" WITH (FORCE)`);
      await admin.destroy();
    }
  }, 60000);

  /** Setup writes with triggers and FKs off, in one transaction. */
  async function seed(work: (q: (sql: string, params?: unknown[]) => Promise<unknown>) => Promise<void>) {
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

  type Actor = { id: string; role: Role };
  async function account(role: Role, overrides?: Record<string, boolean>): Promise<Actor> {
    const id = randomUUID();
    await seed(async (q) => {
      await q(`INSERT INTO users(id,email,full_name,role,password_hash,status,is_active) VALUES ($1,$2,'Tài khoản thử',$3,'x','active',true)`,
        [id, `u-${id}@example.test`, role]);
      if (overrides) await q('INSERT INTO user_scopes(user_id,permission_overrides) VALUES ($1,$2::jsonb)', [id, JSON.stringify(overrides)]);
    });
    return { id, role };
  }

  /** A paid order; its customer starts with an empty wallet. */
  async function paidOrder() {
    const customer = await account(Role.CUSTOMER), bookingId = randomUUID(), orderId = randomUUID(), invoiceId = randomUUID();
    await seed(async (q) => {
      await q(`INSERT INTO bookings(id,customer_id,service_id,description,pricing_mode_snapshot,status)
        VALUES ($1,$2,$3,'Máy không chạy','inspection_required','matched')`, [bookingId, customer.id, randomUUID()]);
      await q(`INSERT INTO service_orders(id,booking_id,code,status) VALUES ($1,$2,$3,'completed')`, [orderId, bookingId, `FH-${orderId.slice(0, 8)}`]);
      await q(`INSERT INTO invoices(id,service_order_id,labor_total,parts_total,fixhome_parts_total,technician_parts_total,
          technician_part_warranty_fee_total,shipping_fee,shipping_policy_version,customer_shipping_share,technician_shipping_share,grand_total,
          commission_base,commission_rate_snapshot,commission_amount,payment_status,issued_at,paid_at)
        VALUES ($1,$2,$3,0,0,0,0,0,'LEGACY_100_0',0,0,$3,'LABOR',0.1,0,'paid',now(),now())`, [invoiceId, orderId, TOTAL]);
    });
    return { customer, orderId };
  }

  /** A warranty case on the order, owned by the manager. */
  async function warrantyCase(order: { customer: Actor; orderId: string }, manager: Actor): Promise<string> {
    const id = randomUUID();
    await seed(async (q) => {
      await q(`INSERT INTO support_cases(id,case_type,status,service_order_id,customer_id,created_by_user_id,assigned_manager_id,reason)
        VALUES ($1,'warranty_dispute','in_review',$2,$3,$3,$4,'Bảo hành không khắc phục được')`, [id, order.orderId, order.customer.id, manager.id]);
    });
    return id;
  }

  const newManager = () => account(Role.SERVICE_MANAGER, { 'refund:propose': true });
  const propose = async (caseId: string, manager: Actor, amount: number): Promise<string> => {
    const [row] = await db.query('SELECT workflow_version FROM support_cases WHERE id=$1', [caseId]);
    const { receipt } = await proposals.propose(caseId, { commandId: randomUUID(), expectedVersion: row.workflow_version, amount,
      liableParty: 'platform', reason: 'Bảo hành không khắc phục được' }, manager);
    return receipt.proposalId;
  };
  async function pendingProposal(amount = 150000) {
    const manager = await newManager(), order = await paidOrder(), caseId = await warrantyCase(order, manager);
    return { manager, order, caseId, proposalId: await propose(caseId, manager, amount) };
  }
  const walletOf = async (userId: string) => {
    const [row] = await db.query(`SELECT COALESCE((SELECT balance FROM customer_wallets WHERE user_id=$1),0)::int AS balance,
      (SELECT count(*)::int FROM customer_wallet_transactions t JOIN customer_wallets w ON w.id=t.wallet_id WHERE w.user_id=$1) AS entries`, [userId]);
    return row as { balance: number; entries: number };
  };
  const statusOf = async (proposalId: string): Promise<string> =>
    (await db.query('SELECT status FROM support_case_refund_proposals WHERE id=$1', [proposalId]))[0].status;
  const auditsOf = async (caseId: string, action: string): Promise<number> =>
    (await db.query('SELECT count(*)::int AS n FROM audit_logs WHERE resource_id=$1 AND action=$2', [caseId, action]))[0].n;

  /** Waits until `count` sessions of this database are blocked on a lock, so an interleaving is proven rather than hoped for. */
  async function blocked(count: number) {
    for (let i = 0; i < 100; i += 1) {
      const [row] = await admin.query(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=$1 AND wait_event_type='Lock'`, [database]);
      if (row.n >= count) return;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error(`Expected ${count} blocked session(s)`);
  }
  /** Holds the case row so commands on it queue up, runs `arrange`, then lets them go. */
  async function whileCaseHeld<T>(caseId: string, arrange: () => Promise<T>): Promise<T> {
    const runner = db.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    try {
      await runner.query('SELECT id FROM support_cases WHERE id=$1 FOR UPDATE', [caseId]);
      return await arrange();
    } finally {
      await runner.rollbackTransaction();
      await runner.release();
    }
  }
  const REVOKE = `DELETE FROM role_permissions rp USING roles r, permissions p
    WHERE rp.role_id=r.id AND rp.permission_id=p.id AND r.code='admin' AND p.code='refund:approve'`;
  const grants = async (): Promise<string[]> => (await db.query(`SELECT r.code FROM role_permissions rp JOIN roles r ON r.id=rp.role_id
    JOIN permissions p ON p.id=rp.permission_id WHERE p.code='refund:approve' ORDER BY r.code`)).map((r: { code: string }) => r.code);

  it('migration: run again on a seeded database it grants the admin role only, and leaves account settings alone', async () => {
    const manager = await account(Role.SERVICE_MANAGER, { 'refund:approve': true });
    await db.query(REVOKE);
    await db.query(`INSERT INTO role_permissions(role_id,permission_id) SELECT r.id,p.id FROM roles r, permissions p
      WHERE r.code='service_manager' AND p.code='refund:approve'`);
    const runner = db.createQueryRunner();
    await runner.connect();
    try {
      await new RefundAdminApproval1799200000007().up(runner);
      await new RefundAdminApproval1799200000007().up(runner);
    } finally {
      await runner.release();
    }
    expect(await grants()).toEqual(['admin']);
    const [scope] = await db.query('SELECT permission_overrides AS o FROM user_scopes WHERE user_id=$1', [manager.id]);
    expect(scope.o).toEqual({ 'refund:approve': true });
  });

  it('a new proposal tells every active admin once, never a manager with the old setting or a locked admin', async () => {
    const active = await account(Role.ADMIN), locked = await account(Role.ADMIN);
    const old = await account(Role.SERVICE_MANAGER, { 'refund:approve': true });
    await db.query('UPDATE users SET is_active=false WHERE id=$1', [locked.id]);
    const p = await pendingProposal();
    const told = notices.filter((n) => n.type === 'SUPPORT_REFUND_PROPOSED' && n.referenceId === p.caseId).map((n) => n.userId);
    expect(told.filter((id) => id === active.id)).toHaveLength(1);
    expect(told).not.toContain(locked.id);
    expect(told).not.toContain(old.id);
    expect(told).not.toContain(p.manager.id);
  });

  it('two admins approve at the same time: one refund, the other is told the proposal is no longer pending', async () => {
    const p = await pendingProposal();
    const admins = [await account(Role.ADMIN), await account(Role.ADMIN)];
    const running = await whileCaseHeld(p.caseId, async () => {
      const calls = Promise.allSettled(admins.map((a) => proposals.approve(p.caseId, p.proposalId, { commandId: randomUUID() }, a)));
      await blocked(2);
      return { calls };
    });
    const results = await running.calls;
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect((results.find((r) => r.status === 'rejected') as PromiseRejectedResult).reason).toMatchObject({ response: { code: 'SUPPORT_ACTION_UNAVAILABLE' } });
    expect(await walletOf(p.order.customer.id)).toEqual({ balance: 150000, entries: 1 });
    expect(await statusOf(p.proposalId)).toBe('EXECUTED');
    expect(await auditsOf(p.caseId, 'SUPPORT_REFUND_PROPOSAL_EXECUTED')).toBe(1);
  });

  it('approving again with the same command id, at once and later, returns the same receipt and refunds once', async () => {
    const p = await pendingProposal(), approver = await account(Role.ADMIN), command = { commandId: randomUUID() };
    const approve = () => proposals.approve(p.caseId, p.proposalId, command, approver);
    const both = await Promise.all([approve(), approve()]);
    expect(both.map((r) => r.replayed).sort()).toEqual([false, true]);
    const later = await approve();
    expect(later.replayed).toBe(true);
    expect(new Set([...both, later].map((r) => r.receipt.customerWalletTransactionId)).size).toBe(1);
    expect(await walletOf(p.order.customer.id)).toEqual({ balance: 150000, entries: 1 });
  });

  it('approve and reject at the same time: exactly one decision stands and the wallet agrees with it', async () => {
    const p = await pendingProposal();
    const [approver, rejecter] = [await account(Role.ADMIN), await account(Role.ADMIN)];
    const running = await whileCaseHeld(p.caseId, async () => {
      const calls = Promise.allSettled([
        proposals.approve(p.caseId, p.proposalId, { commandId: randomUUID() }, approver),
        proposals.reject(p.caseId, p.proposalId, { commandId: randomUUID(), note: 'Chưa đủ bằng chứng hỏng' }, rejecter),
      ]);
      await blocked(2);
      return { calls };
    });
    const [approved, rejected] = await running.calls;
    expect([approved.status, rejected.status].sort()).toEqual(['fulfilled', 'rejected']);
    const won = approved.status === 'fulfilled';
    expect(await statusOf(p.proposalId)).toBe(won ? 'EXECUTED' : 'REJECTED');
    expect(await walletOf(p.order.customer.id)).toEqual(won ? { balance: 150000, entries: 1 } : { balance: 0, entries: 0 });
  });

  it('two proposals over the cap: refused when proposed, and never refunded past the invoice when both got in and are approved at once', async () => {
    const manager = await newManager(), order = await paidOrder();
    const first = await warrantyCase(order, manager), second = await warrantyCase(order, manager);
    const firstId = await propose(first, manager, 250000);
    await expect(propose(second, manager, 250000)).rejects.toMatchObject({ response: { code: 'VALIDATION_FAILED' } });
    // Two proposals that each saw an empty ledger, as two concurrent ones on different cases can: 500.000 on a 400.000 invoice.
    const secondId = await propose(second, manager, 150000);
    await db.query('UPDATE support_case_refund_proposals SET amount_vnd=250000 WHERE id=$1', [secondId]);
    const admins = [await account(Role.ADMIN), await account(Role.ADMIN)];
    const results = await Promise.allSettled([
      proposals.approve(first, firstId, { commandId: randomUUID() }, admins[0]),
      proposals.approve(second, secondId, { commandId: randomUUID() }, admins[1]),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    // The loser either saw the first refund before it ran (stale) or was refused by the cap under the invoice lock (failed).
    const { reason } = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(['REFUND_PROPOSAL_STALE', 'REFUND_EXECUTION_FAILED']).toContain(reason.response?.code);
    expect(await walletOf(order.customer.id)).toEqual({ balance: 250000, entries: 1 });
  });

  it('a manager with the old refund:approve setting gets 403 on approve and reject, and is offered neither', async () => {
    const p = await pendingProposal();
    const old = await account(Role.SERVICE_MANAGER, { 'refund:approve': true, 'refund:propose': true });
    await expect(proposals.approve(p.caseId, p.proposalId, { commandId: randomUUID() }, old)).rejects.toMatchObject({ status: 403 });
    await expect(proposals.reject(p.caseId, p.proposalId, { commandId: randomUUID(), note: 'Quản lý không được từ chối' }, old)).rejects.toMatchObject({ status: 403 });
    // A token that still says admin does not help either: the role is read from the account.
    await expect(proposals.approve(p.caseId, p.proposalId, { commandId: randomUUID() }, { ...old, role: Role.ADMIN })).rejects.toMatchObject({ status: 403 });
    expect((await proposals.listForCase(p.caseId, old))[0].capabilities).toMatchObject({ canApprove: false, canReject: false });
    const real = await account(Role.ADMIN);
    expect((await proposals.listForCase(p.caseId, real))[0].capabilities).toEqual({ canWithdraw: false, canApprove: true, canReject: true });
    const queue = await proposals.queue({ page: 1, limit: 50 } as never, real);
    expect(queue.data.find((row) => row.id === p.proposalId)?.capabilities).toMatchObject({ canApprove: true, canReject: true });
    expect(await statusOf(p.proposalId)).toBe('PENDING');
    expect(await walletOf(p.order.customer.id)).toEqual({ balance: 0, entries: 0 });
  });

  it('the admin permission revoked midway: a revoke in progress is waited for and refuses; one that comes later waits for the refund', async () => {
    const p = await pendingProposal(), approver = await account(Role.ADMIN);
    const approve = () => proposals.approve(p.caseId, p.proposalId, { commandId: randomUUID() }, approver);
    const revoker = db.createQueryRunner();
    await revoker.connect();
    try {
      await revoker.startTransaction();
      await revoker.query(REVOKE);
      const refused = approve().then(() => null, (error: unknown) => error);
      await blocked(1);
      await revoker.commitTransaction();
      expect(await refused).toMatchObject({ status: 403 });
      expect(await statusOf(p.proposalId)).toBe('PENDING');
      expect(await walletOf(p.order.customer.id)).toEqual({ balance: 0, entries: 0 });

      await seedRbac(db);
      const running = await whileCaseHeld(p.caseId, async () => {
        const approving = approve();
        await blocked(1);
        const revoking = db.query(REVOKE);
        await blocked(2);
        return { approving, revoking };
      });
      expect((await running.approving).receipt.status).toBe('EXECUTED');
      await running.revoking;
      expect(await grants()).toEqual([]);
      expect(await walletOf(p.order.customer.id)).toEqual({ balance: 150000, entries: 1 });
      const next = await pendingProposal();
      await expect(proposals.approve(next.caseId, next.proposalId, { commandId: randomUUID() }, approver)).rejects.toMatchObject({ status: 403 });
    } finally {
      if (revoker.isTransactionActive) await revoker.rollbackTransaction();
      await revoker.release();
      await seedRbac(db);
    }
  });

  it('an admin account locked meanwhile cannot approve', async () => {
    const p = await pendingProposal(), approver = await account(Role.ADMIN);
    await db.query('UPDATE users SET is_active=false WHERE id=$1', [approver.id]);
    await expect(proposals.approve(p.caseId, p.proposalId, { commandId: randomUUID() }, approver)).rejects.toMatchObject({ status: 403 });
    expect(await walletOf(p.order.customer.id)).toEqual({ balance: 0, entries: 0 });
  });

  it('the generic resolve answers 409 REFUND_REQUIRES_APPROVAL, with or without a proposal, and changes neither case nor wallet', async () => {
    const manager = await newManager(), order = await paidOrder();
    const plain = await warrantyCase(order, manager), proposed = await warrantyCase(order, manager);
    const proposalId = await propose(proposed, manager, 100000);
    for (const caseId of [plain, proposed]) {
      const [before] = await db.query('SELECT * FROM support_cases WHERE id=$1', [caseId]);
      await expect(cases.resolveCase(caseId, { finalStatus: 'resolved', resolutionCode: 'refund_to_wallet',
        reason: 'Hoàn tiền trực tiếp như trước', amount: 100000 } as never, manager))
        .rejects.toMatchObject({ status: 409, response: { code: 'REFUND_REQUIRES_APPROVAL' } });
      expect((await db.query('SELECT * FROM support_cases WHERE id=$1', [caseId]))[0]).toEqual(before);
    }
    expect(await statusOf(proposalId)).toBe('PENDING');
    expect(await walletOf(order.customer.id)).toEqual({ balance: 0, entries: 0 });
  });
});
