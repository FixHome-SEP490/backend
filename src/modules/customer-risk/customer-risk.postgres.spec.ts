import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DataSource } from 'typeorm';
import { DELAY_NOTICE_CANCEL_REASON, SUPPORT_REBOOK_CONSENT_REASON } from '../service-orders/cancel-reasons';
import { customerHighRiskMap } from './customer-risk';

/**
 * customerHighRisk queries on a real PostgreSQL 16: the declared-cash NOT EXISTS (cash_settlements and
 * visit_group_payments jsonb @>), the excluded cancel reasons and the audit fromStatus filter.
 * Opt-in only: a fresh database on an isolated, throwaway server at loopback. Never reads .env, DATABASE_* or a
 * shared connection string. Run with CUSTOMER_RISK_ISOLATED_PG=1 (and CUSTOMER_RISK_PG_PORT when not 5432).
 * Rows are written with session_replication_role=replica (triggers and FKs off): the subject is the read,
 * not the money flows that normally write these rows. CHECK and NOT NULL still apply.
 */
const PG = process.env.CUSTOMER_RISK_ISOLATED_PG === '1';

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

describe.skipIf(!PG)('customerHighRisk on isolated PostgreSQL', () => {
  const database = `fixhome_risk_${randomUUID().replaceAll('-', '').slice(0, 20)}`;
  const connection = { type: 'postgres' as const, host: '127.0.0.1', port: Number(process.env.CUSTOMER_RISK_PG_PORT ?? 5432),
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
    const migrations = await classesIn(join(src, 'database/migrations'), /^\d+-[\w-]+\.ts$/, false);
    const entities = await classesIn(src, /\.entity\.ts$/, true);
    db = await new DataSource({ ...connection, database, migrations, entities, migrationsTransactionMode: 'each', extra: { max: 4 } }).initialize();
    await db.runMigrations();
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

  const technicianId = randomUUID();
  const serviceId = randomUUID();

  async function customer(): Promise<string> {
    const id = randomUUID();
    await seed(async (q) => {
      await q(`INSERT INTO users(id,email,full_name,role,password_hash) VALUES ($1,$2,'Khách','customer','x')`, [id, `c-${id}@example.test`]);
      if (!(await db.query('SELECT 1 FROM users WHERE id=$1', [technicianId])).length) {
        await q(`INSERT INTO users(id,email,full_name,role,password_hash) VALUES ($1,$2,'Thợ','technician','x') ON CONFLICT DO NOTHING`, [technicianId, `t-${technicianId}@example.test`]);
      }
    });
    return id;
  }

  /** A booking with its order; status as given. */
  async function order(customerId: string, options: { visitGroupId?: string; orderStatus?: string } = {}) {
    const bookingId = randomUUID(), orderId = randomUUID();
    await seed(async (q) => {
      await q(`INSERT INTO bookings(id,customer_id,service_id,description,pricing_mode_snapshot,status,visit_group_id)
        VALUES ($1,$2,$3,'Máy không chạy','inspection_required','cancelled',$4)`, [bookingId, customerId, serviceId, options.visitGroupId ?? null]);
      await q(`INSERT INTO service_orders(id,booking_id,code,status) VALUES ($1,$2,$3,$4)`, [orderId, bookingId, `FH-${orderId.slice(0, 8)}`, options.orderStatus ?? 'cancelled']);
    });
    return { bookingId, orderId };
  }

  async function inspectionInvoice(orderId: string, hoursAgo: number) {
    const id = randomUUID();
    await seed(async (q) => {
      await q(`INSERT INTO invoices(id,service_order_id,kind,labor_total,parts_total,fixhome_parts_total,technician_parts_total,
          technician_part_warranty_fee_total,shipping_fee,shipping_policy_version,customer_shipping_share,technician_shipping_share,grand_total,
          commission_base,commission_rate_snapshot,commission_amount,payment_status,issued_at)
        VALUES ($1,$2,'INSPECTION',50000,0,0,0,0,0,'LEGACY_100_0',0,0,50000,'LABOR',0.1,5000,'unpaid',now() - make_interval(hours => $3))`, [id, orderId, hoursAgo]);
    });
    return id;
  }

  const risky = async (customerId: string) => (await customerHighRiskMap(db.manager, [customerId])).get(customerId);

  it('1. an unpaid INSPECTION invoice: 23h no, 25h yes', async () => {
    const fresh = await customer();
    await inspectionInvoice((await order(fresh)).orderId, 23);
    expect(await risky(fresh)).toBe(false);
    const old = await customer();
    await inspectionInvoice((await order(old)).orderId, 25);
    expect(await risky(old)).toBe(true);
  });

  it('1. solo cash declared by the technician (pending or confirmed) is not a debt; disputed still is', async () => {
    for (const [status, expected] of [['pending_confirmation', false], ['confirmed', false], ['disputed', true]] as const) {
      const c = await customer();
      const { orderId } = await order(c);
      await inspectionInvoice(orderId, 30);
      await seed(async (q) => {
        await q(`INSERT INTO cash_settlements(service_order_id,declared_by_technician_id,declared_amount,status) VALUES ($1,$2,50000,$3)`, [orderId, technicianId, status]);
      });
      expect(await risky(c), status).toBe(expected);
    }
  });

  it('1. visit cash declared for that invoice (jsonb allocation) is not a debt; a cancelled or other-invoice declaration is', async () => {
    for (const [status, sameInvoice, expected] of [['pending_confirmation', true, false], ['verified', true, false], ['cancelled', true, true], ['pending_confirmation', false, true]] as const) {
      const c = await customer();
      const groupId = randomUUID();
      await seed(async (q) => {
        await q(`INSERT INTO visit_groups(id,customer_id,booking_mode,preferred_start_at,preferred_end_at,status) VALUES ($1,$2,'scheduled',now(),now(),'submitted')`, [groupId, c]);
      });
      const { orderId } = await order(c, { visitGroupId: groupId });
      const invoiceId = await inspectionInvoice(orderId, 30);
      await seed(async (q) => {
        await q(`INSERT INTO visit_group_payments(visit_group_id,rail,status,amount,allocations,idempotency_key,requested_by_user_id) VALUES ($1,'cash',$2,50000,$3,$4,$5)`,
          [groupId, status, JSON.stringify([{ invoiceId: sameInvoice ? invoiceId : randomUUID(), serviceOrderId: orderId, amount: 50000 }]), randomUUID(), technicianId]);
      });
      expect(await risky(c), `${status} ${sameInvoice}`).toBe(expected);
    }
  });

  async function cancellation(customerId: string, reason: string, visitGroupId?: string) {
    const { orderId } = await order(customerId, { visitGroupId });
    await seed(async (q) => {
      await q(`INSERT INTO cancellations(service_order_id,actor,actor_user_id,reason,state_at_cancel) VALUES ($1,'customer',$2,$3,'accepted')`, [orderId, customerId, reason]);
    });
  }

  it('3. cancels after a technician took the job: 3 count; excluded reasons and one visit do not', async () => {
    const plain = await customer();
    for (let i = 0; i < 3; i += 1) await cancellation(plain, 'Đổi ý');
    expect(await risky(plain)).toBe(true);

    const excused = await customer();
    await cancellation(excused, 'Đổi ý');
    await cancellation(excused, 'Đổi ý');
    await cancellation(excused, SUPPORT_REBOOK_CONSENT_REASON);
    await cancellation(excused, DELAY_NOTICE_CANCEL_REASON);
    await cancellation(excused, 'Official quotation rejected; no agreement');
    expect(await risky(excused)).toBe(false);

    const visit = await customer();
    const groupId = randomUUID();
    await seed(async (q) => {
      await q(`INSERT INTO visit_groups(id,customer_id,booking_mode,preferred_start_at,preferred_end_at,status) VALUES ($1,$2,'scheduled',now(),now(),'cancelled')`, [groupId, visit]);
    });
    for (let i = 0; i < 3; i += 1) await cancellation(visit, 'Đổi ý', groupId);
    expect(await risky(visit)).toBe(false);
  });

  async function ownCancel(customerId: string, after: object, action = 'BOOKING_CANCEL') {
    await seed(async (q) => {
      await q(`INSERT INTO audit_logs(actor_user_id,actor_role,action,resource_type,resource_id,after) VALUES ($1,'customer',$2,$3,$4,$5)`,
        [customerId, action, action === 'BOOKING_CANCEL' ? 'booking' : 'visit_group', randomUUID(), after]);
    });
  }

  it('3. own cancels: 3 count, those of a booking already closed (no technician) do not, older rows without fromStatus do', async () => {
    const counted = await customer();
    for (const status of ['matching', 'submitted', 'matching']) await ownCancel(counted, { reason: 'x', fromStatus: status });
    expect(await risky(counted)).toBe(true);

    const closed = await customer();
    await ownCancel(closed, { reason: 'x', fromStatus: 'matching' });
    await ownCancel(closed, { reason: 'x', fromStatus: 'closed' });
    await ownCancel(closed, { reason: 'x', fromStatus: 'closed', bookingIds: [] }, 'VISIT_GROUP_CANCEL');
    await ownCancel(closed, { reason: 'x', fromStatus: 'submitted' });
    expect(await risky(closed)).toBe(false);

    const legacy = await customer();
    for (let i = 0; i < 3; i += 1) await ownCancel(legacy, { reason: 'x' });
    expect(await risky(legacy)).toBe(true);
  });
});
