import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DataSource } from 'typeorm';
import { plainToInstance } from 'class-transformer';
import { QuoteRefusalReportQueryDto } from './quote-report.dto';
import { QuoteReportService, technicianQuoteStats } from './quote-report.service';

/**
 * Phần B quote refusal report on a real PostgreSQL 16: per-order counting, the window, paid inspection fees and the
 * thresholds. Opt-in only: a fresh database on an isolated, throwaway server at loopback. Never reads .env, DATABASE_*
 * or a shared connection string. Run with QUOTE_REPORT_ISOLATED_PG=1 (and QUOTE_REPORT_PG_PORT when not 5432).
 * Rows are written with session_replication_role=replica (triggers and FKs off).
 */
const PG = process.env.QUOTE_REPORT_ISOLATED_PG === '1';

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

describe.skipIf(!PG)('quote refusal report on isolated PostgreSQL', () => {
  const database = `fixhome_quote_${randomUUID().replaceAll('-', '').slice(0, 20)}`;
  const connection = { type: 'postgres' as const, host: '127.0.0.1', port: Number(process.env.QUOTE_REPORT_PG_PORT ?? 5432),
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

  const customerId = randomUUID();
  const serviceId = randomUUID();
  const read = async (raw: Record<string, unknown> = {}) =>
    (await new QuoteReportService(db).refusals(plainToInstance(QuoteRefusalReportQueryDto, { limit: '100', ...raw }))).data;

  async function technician(name: string): Promise<string> {
    const id = randomUUID();
    await seed(async (q) => {
      if (!(await db.query('SELECT 1 FROM users WHERE id=$1', [customerId])).length) {
        await q(`INSERT INTO users(id,email,full_name,role,password_hash) VALUES ($1,$2,'Khách','customer','x') ON CONFLICT DO NOTHING`, [customerId, `c-${customerId}@example.test`]);
      }
      await q(`INSERT INTO users(id,email,full_name,role,password_hash) VALUES ($1,$2,$3,'technician','x')`, [id, `t-${id}@example.test`, name]);
    });
    return id;
  }

  /** One order and its quotations, oldest version first; each sent `daysAgo` days ago. */
  async function order(technicianId: string, statuses: string[], daysAgo = 1): Promise<string> {
    const bookingId = randomUUID(), orderId = randomUUID();
    await seed(async (q) => {
      await q(`INSERT INTO bookings(id,customer_id,service_id,description,pricing_mode_snapshot,status)
        VALUES ($1,$2,$3,'Máy không chạy','inspection_required','cancelled')`, [bookingId, customerId, serviceId]);
      await q(`INSERT INTO service_orders(id,booking_id,code,status) VALUES ($1,$2,$3,'cancelled')`, [orderId, bookingId, `FH-${orderId.slice(0, 8)}`]);
      for (const [index, status] of statuses.entries()) {
        await q(`INSERT INTO quotations(id,service_order_id,technician_id,status,version,labor_total,parts_total,sent_at,decided_at,created_at)
          VALUES ($1,$2,$3,$4,$5,100000,0,
            CASE WHEN $7 THEN now() - make_interval(days => $6) ELSE NULL END,
            CASE WHEN $8 THEN now() - make_interval(days => $6) ELSE NULL END,
            now() - make_interval(days => $6))`,
          // $4 only feeds the enum column; whether it was sent or decided travels as booleans (CI 906: 42P08 on $4).
          [randomUUID(), orderId, technicianId, status, index + 1, daysAgo, status !== 'draft', status === 'approved' || status === 'rejected']);
      }
    });
    return orderId;
  }

  async function paidInspectionInvoice(orderId: string, amount: number, paidDaysAgo = 1) {
    await seed(async (q) => {
      await q(`INSERT INTO invoices(id,service_order_id,kind,labor_total,parts_total,fixhome_parts_total,technician_parts_total,
          technician_part_warranty_fee_total,shipping_fee,shipping_policy_version,customer_shipping_share,technician_shipping_share,grand_total,
          commission_base,commission_rate_snapshot,commission_amount,payment_status,issued_at,paid_at)
        VALUES ($1,$2,'INSPECTION',$3,0,0,0,0,0,'LEGACY_100_0',0,0,$3,'LABOR',0.1,0,'paid',now() - make_interval(days => $4),now() - make_interval(days => $4))`,
        [randomUUID(), orderId, amount, paidDaysAgo]);
    });
  }

  const rowOf = async (technicianId: string, raw: Record<string, unknown> = {}) => (await read(raw)).rows.find((r) => r.technicianId === technicianId);

  it('a revised quotation counts once per order; superseded is not a refusal; drafts never count', async () => {
    const t = await technician('Thợ Đếm');
    const refused = await order(t, ['superseded', 'rejected']);
    await order(t, ['sent']);
    await order(t, ['approved']);
    await order(t, ['superseded', 'approved']);
    await order(t, ['draft']);
    await paidInspectionInvoice(refused, 50000);
    expect(await rowOf(t)).toEqual({ technicianId: t, name: 'Thợ Đếm', quotations: 4, refused: 1, refusalRate: 0.25,
      inspectionFeesPaid: { count: 1, amountVnd: 50000 }, flagged: false });
    expect(await technicianQuoteStats(db.manager, t)).toEqual({ quotations: 4, refused: 1, refusalRate: 0.25 });
  });

  it('the window: a quotation sent 40 days ago counts in 90 days, not in 30; a draft-only technician has no row', async () => {
    const t = await technician('Thợ Cửa Sổ');
    await order(t, ['rejected'], 40);
    expect(await rowOf(t)).toBeUndefined();
    expect(await rowOf(t, { days: '90' })).toMatchObject({ quotations: 1, refused: 1, refusalRate: 1 });
    const drafts = await technician('Thợ Nháp');
    await order(drafts, ['draft']);
    expect(await rowOf(drafts, { days: '90' })).toBeUndefined();
  });

  it('thresholds: 4 refused of 4 is not flagged, 3 of 5 is; 1 of 2 at 5+ orders needs 50%', async () => {
    const four = await technician('Thợ Bốn');
    for (let i = 0; i < 4; i += 1) await order(four, ['rejected']);
    const five = await technician('Thợ Năm');
    for (const s of ['rejected', 'rejected', 'rejected', 'approved', 'sent']) await order(five, [s]);
    const half = await technician('Thợ Nửa');
    for (const s of ['rejected', 'rejected', 'rejected', 'approved', 'approved', 'sent']) await order(half, [s]);
    expect(await rowOf(four)).toMatchObject({ quotations: 4, refusalRate: 1, flagged: false });
    expect(await rowOf(five)).toMatchObject({ quotations: 5, refusalRate: 0.6, flagged: true });
    expect(await rowOf(half)).toMatchObject({ quotations: 6, refusalRate: 0.5, flagged: true });
    const flagged = await read({ flaggedOnly: 'true' });
    expect(flagged.rows.every((r) => r.flagged)).toBe(true);
    expect(flagged.rows.map((r) => r.technicianId)).toEqual(expect.arrayContaining([five, half]));
    expect(flagged.rows.map((r) => r.technicianId)).not.toContain(four);
  });

  it('sorts by rate then refusals and pages with a stable total', async () => {
    const all = await read();
    const rates = all.rows.map((r) => [r.refusalRate, r.refused] as const);
    expect(rates).toEqual([...rates].sort((a, b) => b[0] - a[0] || b[1] - a[1]));
    const first = await read({ limit: '2', page: '1' });
    const second = await read({ limit: '2', page: '2' });
    expect(first.total).toBe(all.total);
    expect([...first.rows, ...second.rows].map((r) => r.technicianId)).toEqual(all.rows.slice(0, 4).map((r) => r.technicianId));
    const beyond = await read({ limit: '100', page: '999' });
    expect(beyond).toMatchObject({ total: all.total, rows: [] });
  });

  it('search ignores accents', async () => {
    const t = await technician('Nguyễn Văn Đức');
    await order(t, ['sent']);
    expect((await read({ search: 'nguyen van duc' })).rows.map((r) => r.technicianId)).toEqual([t]);
  });
});
