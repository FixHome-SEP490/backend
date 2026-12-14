import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { DataSource } from 'typeorm';
import { PaymentStatus, Role } from '../../shared/enums';
import { FinanceService } from './finance.service';
import { inspectionFeeBasis, issueInspectionInvoice } from './inspection-fee';
import { loadVisitCharge } from './visit-charge';

/**
 * Inspection fee on a real PostgreSQL 16 (proposal bản 5, mục 3, 6.2, 6.5).
 * Opt-in only: a fresh database on an isolated, throwaway server at loopback.
 * Never reads .env, DATABASE_* or a shared connection string. Run with
 * INSPECTION_FEE_ISOLATED_PG=1 (and INSPECTION_FEE_PG_PORT when not 5432).
 */
const PG = process.env.INSPECTION_FEE_ISOLATED_PG === '1';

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

describe.skipIf(!PG)('inspection fee on isolated PostgreSQL', () => {
  const database = `fixhome_inspection_${randomUUID().replaceAll('-', '').slice(0, 20)}`;
  const connection = { type: 'postgres' as const, host: '127.0.0.1', port: Number(process.env.INSPECTION_FEE_PG_PORT ?? 5432),
    username: 'postgres', password: 'postgres', ssl: false, synchronize: false, logging: false };
  let admin: DataSource;
  let db: DataSource;
  let created = false;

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
    // Every real migration in order (the folder also holds specs), and every entity for the real code paths.
    const migrations = await classesIn(join(src, 'database/migrations'), /^\d+-[\w-]+\.ts$/, false);
    const entities = await classesIn(src, /\.entity\.ts$/, true);
    db = await new DataSource({ ...connection, database, migrations, entities, migrationsTransactionMode: 'each', extra: { max: 6 } }).initialize();
    await db.runMigrations();
  }, 300000);

  afterAll(async () => {
    if (db?.isInitialized) await db.destroy();
    if (admin?.isInitialized) {
      if (created) await admin.query(`DROP DATABASE "${database}" WITH (FORCE)`);
      await admin.destroy();
    }
  }, 60000);

  const TERMS = { enabled: true, amountVnd: 50000, policyVersion: 'IF1-50000', acceptedAt: '2026-12-01T08:00:00.000Z' };
  const customerId = randomUUID();
  const technicianId = randomUUID();
  const serviceId = randomUUID();

  /** A cancelled order whose customer refused a sent quotation after a valid check-in, with the fee acknowledged. */
  async function refusedOrder(options: { visitGroupId?: string; orderStatus?: string; terms?: object | null; outcome?: string; sequence?: number } = {}) {
    const bookingId = randomUUID(), orderId = randomUUID(), quoteId = randomUUID();
    if (!(await db.query('SELECT 1 FROM users WHERE id=$1', [customerId])).length) {
      await db.query(`INSERT INTO users(id,email,full_name,role,password_hash) VALUES ($1,$2,'Khách','customer','x'),($3,$4,'Kỹ thuật viên','technician','x')`,
        [customerId, `c-${customerId}@example.test`, technicianId, `t-${technicianId}@example.test`]);
      const categoryId = randomUUID();
      await db.query(`INSERT INTO service_categories(id,code,name) VALUES ($1,$2,'Danh mục')`, [categoryId, `C${categoryId.slice(0, 8)}`]);
      await db.query(`INSERT INTO services(id,category_id,code,name,pricing_mode) VALUES ($1,$2,$3,'Dịch vụ','inspection_required')`,
        [serviceId, categoryId, `S${serviceId.slice(0, 8)}`]);
    }
    await db.query(`INSERT INTO bookings(id,customer_id,service_id,description,pricing_mode_snapshot,status,inspection_fee_terms,visit_group_id)
      VALUES ($1,$2,$3,'Máy không chạy','inspection_required','cancelled',$4,$5)`,
      [bookingId, customerId, serviceId, options.terms === undefined ? TERMS : options.terms, options.visitGroupId ?? null]);
    if (options.visitGroupId) {
      await db.query(`INSERT INTO visit_group_items(group_id,sequence,booking_id,service_id,outcome) VALUES ($1,$2,$3,$4,$5)`,
        [options.visitGroupId, options.sequence ?? 1, bookingId, serviceId, options.outcome ?? 'quote_declined']);
    }
    await db.query(`INSERT INTO service_orders(id,booking_id,code,status) VALUES ($1,$2,$3,$4)`,
      [orderId, bookingId, `FH-${orderId.slice(0, 8)}`, options.orderStatus ?? 'cancelled']);
    await db.query(`INSERT INTO technician_assignments(service_order_id,technician_id,is_active,assigned_at) VALUES ($1,$2,false,'2026-12-02T07:00:00Z')`, [orderId, technicianId]);
    await db.query(`INSERT INTO arrival_check_ins(service_order_id,technician_id,result,lat,lng,accuracy_meters,checked_in_at) VALUES ($1,$2,'valid',10.7,106.6,10,'2026-12-02T09:00:00Z')`, [orderId, technicianId]);
    await db.query(`INSERT INTO quotations(id,service_order_id,technician_id,status,sent_at,decided_at) VALUES ($1,$2,$3,'rejected','2026-12-02T09:30:00Z','2026-12-02T10:00:00Z')`, [quoteId, orderId, technicianId]);
    await db.query(`INSERT INTO order_status_history(service_order_id,from_status,to_status,actor_user_id,actor_role,reason) VALUES ($1,'en_route','cancelled',$2,'customer','Official quotation rejected; no agreement')`, [orderId, customerId]);
    await db.query(`INSERT INTO cancellations(service_order_id,actor,actor_user_id,reason,state_at_cancel) VALUES ($1,'customer',$2,'Official quotation rejected; no agreement','en_route')`, [orderId, customerId]);
    await db.query(`INSERT INTO audit_logs(actor_user_id,actor_role,action,resource_type,resource_id,after) VALUES ($1,'customer','INSPECTION_FEE_ACKNOWLEDGED','quotation',$2,$3)`,
      [customerId, quoteId, { version: 1, serviceOrderId: orderId, amountVnd: 50000, policyVersion: 'IF1-50000' }]);
    return { bookingId, orderId, quoteId };
  }

  async function visitGroup() {
    const id = randomUUID();
    await db.query(`INSERT INTO visit_groups(id,customer_id,booking_mode,preferred_start_at,preferred_end_at,status) VALUES ($1,$2,'scheduled',now(),now(),'submitted')`, [id, customerId]);
    return id;
  }

  const invoiceSql = `INSERT INTO invoices(id,service_order_id,kind,labor_total,parts_total,fixhome_parts_total,technician_parts_total,
      technician_part_warranty_fee_total,shipping_fee,shipping_policy_version,customer_shipping_share,technician_shipping_share,grand_total,
      commission_base,commission_rate_snapshot,commission_amount,payment_status)
    VALUES ($1,$2,$3,$4,$5,0,0,0,$6,'LEGACY_100_0',0,0,$7,'LABOR',0.1,$8,'unpaid')`;
  const lineSql = `INSERT INTO invoice_items(invoice_id,source_type,source_item_id,type,description,quantity,unit_price,line_total,warranty_days_snapshot)
    VALUES ($1,$2,$3,$4,'Phí kiểm tra',1,$5,$5,$6)`;

  /** Runs statements in one transaction and returns the database error, or null on commit. */
  async function attempt(work: (q: (sql: string, params?: unknown[]) => Promise<unknown>) => Promise<void>): Promise<string | null> {
    const runner = db.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    try {
      await work((sql, params) => runner.query(sql, params));
      await runner.commitTransaction();
      return null;
    } catch (error) {
      if (runner.isTransactionActive) await runner.rollbackTransaction();
      return String((error as Error).message);
    } finally {
      await runner.release();
    }
  }

  it('applies every migration including InspectionFee, with the fee seeded OFF', async () => {
    const [last] = await db.query('SELECT name FROM migrations ORDER BY timestamp DESC LIMIT 1');
    expect(last.name).toBe('InspectionFee1797300000000');
    expect(await db.query("SELECT key, value FROM system_configs WHERE key LIKE 'inspection_fee.%' ORDER BY key"))
      .toEqual([{ key: 'inspection_fee.amount_vnd', value: '50000' }, { key: 'inspection_fee.enabled', value: 'false' }]);
    expect((await db.query(`SELECT count(*)::int AS n FROM invoices WHERE kind <> 'REPAIR'`))[0].n).toBe(0);
  });

  it('accepts exactly one well-formed INSPECTION invoice of a cancelled order, and lets it be paid', async () => {
    const { bookingId, orderId } = await refusedOrder();
    const id = randomUUID();
    expect(await attempt(async (q) => {
      await q(invoiceSql, [id, orderId, 'INSPECTION', 50000, 0, 0, 50000, 5000]);
      await q(lineSql, [id, 'INSPECTION_FEE', bookingId, 'labor', 50000, 0]);
    })).toBeNull();
    expect(await attempt(async (q) => { await q(`UPDATE invoices SET payment_status='paid', paid_at=now() WHERE id=$1`, [id]); })).toBeNull();
  });

  it('CHECK refuses parts, shipping or a grand total other than the labour', async () => {
    const { bookingId, orderId } = await refusedOrder();
    for (const [parts, shipping, grand] of [[1000, 0, 51000], [0, 1000, 51000], [0, 0, 60000]]) {
      const id = randomUUID();
      const error = await attempt(async (q) => {
        await q(invoiceSql, [id, orderId, 'INSPECTION', 50000, parts, shipping, grand, 5000]);
        await q(lineSql, [id, 'INSPECTION_FEE', bookingId, 'labor', 50000, 0]);
      });
      expect(error).toMatch(/ck_invoice_inspection_shape/);
    }
  });

  it('line trigger: no PART/ADDITIONAL line, no warranty, no change, no fee line on a REPAIR invoice, never zero lines', async () => {
    const { bookingId, orderId } = await refusedOrder();
    const id = randomUUID();
    expect(await attempt(async (q) => {
      await q(invoiceSql, [id, orderId, 'INSPECTION', 50000, 0, 0, 50000, 5000]);
      await q(lineSql, [id, 'INSPECTION_FEE', bookingId, 'labor', 50000, 0]);
    })).toBeNull();
    expect(await attempt(async (q) => { await q(lineSql, [id, 'QUOTATION', randomUUID(), 'parts_equipment', 1000, 0]); })).toMatch(/exactly its one inspection fee line/);
    expect(await attempt(async (q) => { await q(lineSql, [id, 'ADDITIONAL', randomUUID(), 'labor', 1000, 0]); })).toMatch(/exactly its one inspection fee line/);
    expect(await attempt(async (q) => { await q(`UPDATE invoice_items SET line_total=40000 WHERE invoice_id=$1`, [id]); })).toMatch(/immutable/);
    expect(await attempt(async (q) => { await q(`DELETE FROM invoice_items WHERE invoice_id=$1`, [id]); })).toMatch(/immutable/);

    const other = await refusedOrder();
    const warrantyId = randomUUID();
    expect(await attempt(async (q) => {
      await q(invoiceSql, [warrantyId, other.orderId, 'INSPECTION', 50000, 0, 0, 50000, 5000]);
      await q(lineSql, [warrantyId, 'INSPECTION_FEE', other.bookingId, 'labor', 50000, 30]);
    })).toMatch(/ck_invoice_item_inspection_fee/);
    expect(await attempt(async (q) => {
      await q(invoiceSql, [randomUUID(), other.orderId, 'INSPECTION', 50000, 0, 0, 50000, 5000]);
    })).toMatch(/must commit with exactly one line/);

    const repair = await refusedOrder({ orderStatus: 'under_repair' });
    const repairId = randomUUID();
    expect(await attempt(async (q) => {
      await q(invoiceSql, [repairId, repair.orderId, 'REPAIR', 50000, 0, 0, 50000, 5000]);
      await q(lineSql, [repairId, 'INSPECTION_FEE', repair.bookingId, 'labor', 50000, 0]);
    })).toMatch(/belongs to an INSPECTION invoice only/);
  });

  it('insert guard: no INSPECTION invoice on an order that is not cancelled', async () => {
    const { bookingId, orderId } = await refusedOrder({ orderStatus: 'en_route' });
    const id = randomUUID();
    expect(await attempt(async (q) => {
      await q(invoiceSql, [id, orderId, 'INSPECTION', 50000, 0, 0, 50000, 5000]);
      await q(lineSql, [id, 'INSPECTION_FEE', bookingId, 'labor', 50000, 0]);
    })).toMatch(/INSPECTION_INVOICE_ORDER_NOT_ELIGIBLE/);
  });

  it('immutability: invoice kind and booking terms cannot change', async () => {
    const { bookingId, orderId } = await refusedOrder();
    const id = randomUUID();
    await attempt(async (q) => {
      await q(invoiceSql, [id, orderId, 'INSPECTION', 50000, 0, 0, 50000, 5000]);
      await q(lineSql, [id, 'INSPECTION_FEE', bookingId, 'labor', 50000, 0]);
    });
    expect(await attempt(async (q) => { await q(`UPDATE invoices SET kind='REPAIR' WHERE id=$1`, [id]); })).toMatch(/immutable/);
    expect(await attempt(async (q) => { await q(`UPDATE bookings SET inspection_fee_terms=NULL WHERE id=$1`, [bookingId]); })).toMatch(/immutable/);
    const fresh = await refusedOrder({ terms: null });
    expect(await attempt(async (q) => { await q(`UPDATE bookings SET inspection_fee_terms=$2 WHERE id=$1`, [fresh.bookingId, TERMS]); })).toMatch(/immutable/);
    expect(await attempt(async (q) => { await q(`UPDATE bookings SET status='cancelled' WHERE id=$1`, [bookingId]); })).toBeNull();
  });

  it('R4: an order that already has a REPAIR invoice cannot also get an INSPECTION one', async () => {
    const { bookingId, orderId } = await refusedOrder();
    await db.query(invoiceSql, [randomUUID(), orderId, 'REPAIR', 50000, 0, 0, 50000, 5000]);
    const id = randomUUID();
    expect(await attempt(async (q) => {
      await q(invoiceSql, [id, orderId, 'INSPECTION', 50000, 0, 0, 50000, 5000]);
      await q(lineSql, [id, 'INSPECTION_FEE', bookingId, 'labor', 50000, 0]);
    })).toMatch(/uq_invoice_order|duplicate key/);
  });

  it('real code: inspectionFeeBasis and issueInspectionInvoice agree with the database', async () => {
    const { bookingId, orderId } = await refusedOrder();
    const basis = await inspectionFeeBasis(db.manager, orderId);
    expect(basis).toMatchObject({ serviceOrderId: orderId, scopeId: bookingId, technicianId, amountVnd: 50000 });
    const invoice = await db.transaction((manager) => issueInspectionInvoice(manager, basis!, 1000));
    expect((await db.query('SELECT kind, grand_total, commission_amount FROM invoices WHERE id=$1', [invoice.id]))[0])
      .toMatchObject({ kind: 'INSPECTION', grand_total: '50000', commission_amount: '5000' });
  });

  it('I6: two concurrent issues for the same visit scope: exactly one commits', async () => {
    const groupId = await visitGroup();
    const first = await refusedOrder({ visitGroupId: groupId, sequence: 1 });
    const second = await refusedOrder({ visitGroupId: groupId, sequence: 2 });
    const bases = await Promise.all([inspectionFeeBasis(db.manager, first.orderId), inspectionFeeBasis(db.manager, second.orderId)]);
    expect(bases.map((basis) => basis?.scopeId)).toEqual([groupId, groupId]);
    const results = await Promise.allSettled(bases.map((basis) => db.transaction((manager) => issueInspectionInvoice(manager, basis!, 1000))));
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(String((results.find((result) => result.status === 'rejected') as PromiseRejectedResult).reason?.message)).toMatch(/ux_invoice_items_inspection_scope|duplicate key/);
    expect((await db.query(`SELECT count(*)::int AS n FROM invoice_items WHERE source_item_id=$1`, [groupId]))[0].n).toBe(1);
  });

  it('C5 (1) on PostgreSQL: 1 refused + 1 failed → one fee due for the visit', async () => {
    const groupId = await visitGroup();
    const refused = await refusedOrder({ visitGroupId: groupId, sequence: 1 });
    const failed = await refusedOrder({ visitGroupId: groupId, sequence: 2, outcome: 'failed' });
    await db.query(`UPDATE quotations SET status='approved' WHERE service_order_id=$1`, [failed.orderId]);
    const charge = await loadVisitCharge(db.manager, groupId);
    expect(charge.inspectionFee).toEqual({ status: 'due', amountVnd: 50000, serviceOrderId: refused.orderId, invoiceId: null });
    expect(charge.total).toBe(50000);
  });

  it('I1 (ví): two concurrent wallet payments of one INSPECTION invoice — one pays, order stays CANCELLED, one commission due', async () => {
    const { orderId } = await refusedOrder();
    const basis = await inspectionFeeBasis(db.manager, orderId);
    const invoice = await db.transaction((manager) => issueInspectionInvoice(manager, basis!, 1000));
    const wallet = { apply: vi.fn(async () => ({ id: randomUUID(), balanceAfter: 0 })) };
    const settlement = { trySettleOrder: vi.fn(async () => ({ settled: true })) };
    const audit = { logWithManager: vi.fn(async () => undefined), logWithManagerStrict: vi.fn(async () => undefined) };
    const service = new FinanceService({} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never,
      db as never, { getInt: async (_k: string, f: number) => f, getString: async (_k: string, f: string) => f } as never, {} as never, audit as never,
      {} as never, { get: () => undefined } as never, {} as never, settlement as never, undefined, wallet as never, undefined);
    const actor = { id: customerId, role: Role.CUSTOMER };
    const results = await Promise.allSettled([service.payInvoiceWithWallet(invoice.id, actor), service.payInvoiceWithWallet(invoice.id, actor)]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(wallet.apply).toHaveBeenCalledTimes(1);
    expect((await db.query('SELECT payment_status FROM invoices WHERE id=$1', [invoice.id]))[0].payment_status).toBe(PaymentStatus.PAID);
    expect((await db.query('SELECT status FROM service_orders WHERE id=$1', [orderId]))[0].status).toBe('cancelled');
    expect(await db.query('SELECT technician_id, due_amount, status FROM commission_dues WHERE service_order_id=$1', [orderId]))
      .toEqual([{ technician_id: technicianId, due_amount: '5000.00', status: 'paid' }]);
    expect((await db.query('SELECT count(*)::int AS n FROM warranty_coverages WHERE service_order_id=$1', [orderId]))[0].n).toBe(0);
  });

  it('down() refuses while inspection history exists', async () => {
    const runner = db.createQueryRunner();
    const migration = db.migrations.find((m) => m.name === 'InspectionFee1797300000000' || m.constructor.name === 'InspectionFee1797300000000')!;
    await expect(migration.down(runner)).rejects.toThrow(/Refusing to discard inspection fee financial history/);
    await runner.release();
  });
});
