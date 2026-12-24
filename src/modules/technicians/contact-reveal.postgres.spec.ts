import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DataSource } from 'typeorm';
import { seedRbac } from '../../database/seeds/seed-rbac';
import { Role } from '../../shared/enums';
import { AuditLogService } from '../audit-log/audit-log.service';
import { AuditLog } from '../audit-log/entities/audit-log.entity';
import { ContactRevealService, type ContactRevealTarget } from './contact-reveal.service';
import type { ContactRevealField } from './dto/contact-reveal.dto';

/**
 * D4 contact reveal on a real PostgreSQL 16. Opt-in only: a fresh database on an isolated, throwaway server at loopback. Never
 * reads .env, DATABASE_* or a shared connection string. Run with CONTACT_REVEAL_ISOLATED_PG=1 (and CONTACT_REVEAL_PG_PORT when
 * not 5432). Fixture rows are written with session_replication_role=replica (triggers and FKs off); every command runs with them on.
 */
const PG = process.env.CONTACT_REVEAL_ISOLATED_PG === '1';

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

describe.skipIf(!PG)('contact reveal on isolated PostgreSQL', () => {
  const database = `fixhome_reveal_${randomUUID().replaceAll('-', '').slice(0, 20)}`;
  const connection = { type: 'postgres' as const, host: '127.0.0.1', port: Number(process.env.CONTACT_REVEAL_PG_PORT ?? 5432),
    username: 'postgres', password: 'postgres', ssl: false, synchronize: false, logging: false };
  let admin: DataSource;
  let db: DataSource;
  let created = false;
  let audit: AuditLogService;
  let contacts: ContactRevealService;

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
    audit = new AuditLogService(db.getRepository(AuditLog));
    contacts = new ContactRevealService(db, audit);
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

  const CUSTOMER_CODE = 'user:reveal_customer_contact', TECHNICIAN_CODE = 'user:reveal_technician_contact';
  let serial = 0;
  async function account(role: Role, overrides?: Record<string, boolean>) {
    const id = randomUUID(), phone = `09${String(10000000 + (serial += 1))}`, email = `u-${id}@example.test`;
    await seed(async (q) => {
      await q(`INSERT INTO users(id,email,phone_number,full_name,role,password_hash,status,is_active)
        VALUES ($1,$2,$3,'Tài khoản thử',$4,'x','active',true)`, [id, email, phone, role]);
      if (overrides) await q('INSERT INTO user_scopes(user_id,permission_overrides) VALUES ($1,$2::jsonb)', [id, JSON.stringify(overrides)]);
    });
    return { id, role, phone, email };
  }
  const body = (field: ContactRevealField = 'phone') => ({ requestId: randomUUID(), field, reason: 'Khách nhờ gọi lại về lịch hẹn' });
  const reveal = (actor: { id: string; role: Role }, target: ContactRevealTarget, id: string, field: ContactRevealField = 'phone') =>
    contacts.reveal(actor, target, id, body(field));
  const auditsOn = async (id: string): Promise<{ actor_user_id: string; after: Record<string, unknown> }[]> =>
    db.query(`SELECT * FROM audit_logs WHERE action='SM_CONTACT_REVEAL' AND resource_id=$1 ORDER BY created_at`, [id]);

  it('is off by default and opens only the role the account was given', async () => {
    const [customer, technician] = [await account(Role.CUSTOMER), await account(Role.TECHNICIAN)];
    const grants = await db.query(`SELECT p.code, rp.role_id FROM permissions p LEFT JOIN role_permissions rp ON rp.permission_id=p.id
      WHERE p.code = ANY($1::text[]) ORDER BY p.code`, [[CUSTOMER_CODE, TECHNICIAN_CODE]]);
    expect(grants).toEqual([{ code: CUSTOMER_CODE, role_id: null }, { code: TECHNICIAN_CODE, role_id: null }]);
    for (const actor of [await account(Role.SERVICE_MANAGER), await account(Role.SERVICE_MANAGER, {}), await account(Role.ADMIN)]) {
      await expect(reveal(actor, 'customer', customer.id)).rejects.toMatchObject({ status: 403 });
      await expect(reveal(actor, 'technician', technician.id)).rejects.toMatchObject({ status: 403 });
    }
    const forCustomers = await account(Role.SERVICE_MANAGER, { [CUSTOMER_CODE]: true });
    expect(await reveal(forCustomers, 'customer', customer.id)).toMatchObject({ field: 'phone', value: customer.phone });
    expect(await reveal(forCustomers, 'customer', customer.id, 'email')).toMatchObject({ field: 'email', value: customer.email });
    await expect(reveal(forCustomers, 'technician', technician.id)).rejects.toMatchObject({ status: 403 });
    const forTechnicians = await account(Role.SERVICE_MANAGER, { [TECHNICIAN_CODE]: true });
    expect(await reveal(forTechnicians, 'technician', technician.id)).toMatchObject({ value: technician.phone });
    // user:read_all turned off for the account closes this too.
    const noList = await account(Role.SERVICE_MANAGER, { [CUSTOMER_CODE]: true, 'user:read_all': false });
    await expect(reveal(noList, 'customer', customer.id)).rejects.toMatchObject({ status: 403 });
  });

  it('a target of another role is 404 and leaves no audit row', async () => {
    const actor = await account(Role.SERVICE_MANAGER, { [CUSTOMER_CODE]: true, [TECHNICIAN_CODE]: true });
    const [customer, technician, colleague] = [await account(Role.CUSTOMER), await account(Role.TECHNICIAN), await account(Role.SERVICE_MANAGER)];
    for (const [target, id] of [['customer', technician.id], ['technician', customer.id], ['customer', colleague.id], ['customer', randomUUID()]] as const) {
      await expect(reveal(actor, target, id)).rejects.toMatchObject({ status: 404 });
      expect(await auditsOn(id)).toHaveLength(0);
    }
  });

  it('audits who, whom, which field and why, never the contact itself', async () => {
    const actor = await account(Role.SERVICE_MANAGER, { [CUSTOMER_CODE]: true }), customer = await account(Role.CUSTOMER), dto = body();
    await contacts.reveal(actor, 'customer', customer.id, dto);
    const rows = await auditsOn(customer.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ actor_user_id: actor.id, after: { targetRole: 'customer', field: 'phone', reason: dto.reason, requestId: dto.requestId, hasValue: true } });
    expect(JSON.stringify(rows)).not.toContain(customer.phone);
    expect(JSON.stringify(rows)).not.toContain(customer.email);
  });

  it('without the audit row there is no value: 503', async () => {
    const actor = await account(Role.SERVICE_MANAGER, { [CUSTOMER_CODE]: true }), customer = await account(Role.CUSTOMER);
    await db.query(`ALTER TABLE audit_logs ADD CONSTRAINT ck_test_no_reveal CHECK (action <> 'SM_CONTACT_REVEAL') NOT VALID`);
    try {
      const refused = await reveal(actor, 'customer', customer.id).then(() => null, (error: { getStatus(): number; getResponse(): unknown }) => error);
      expect(refused?.getStatus()).toBe(503);
      expect(JSON.stringify(refused?.getResponse())).not.toContain(customer.phone);
      expect(await auditsOn(customer.id)).toHaveLength(0);
    } finally {
      await db.query('ALTER TABLE audit_logs DROP CONSTRAINT ck_test_no_reveal');
    }
  });

  it('a revoke in progress is waited for, and then refuses', async () => {
    const actor = await account(Role.SERVICE_MANAGER, { [CUSTOMER_CODE]: true }), customer = await account(Role.CUSTOMER);
    const revoker = db.createQueryRunner();
    await revoker.connect();
    try {
      await revoker.startTransaction();
      await revoker.query('UPDATE user_scopes SET permission_overrides=$2::jsonb WHERE user_id=$1', [actor.id, JSON.stringify({ [CUSTOMER_CODE]: false })]);
      const refused = reveal(actor, 'customer', customer.id).then(() => null, (error: unknown) => error);
      let waiting = 0;
      for (let i = 0; i < 100 && !waiting; i += 1) {
        [{ n: waiting }] = await admin.query(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=$1 AND wait_event_type='Lock'`, [database]);
        if (!waiting) await new Promise((done) => setTimeout(done, 50));
      }
      expect(waiting).toBe(1);
      await revoker.commitTransaction();
      expect(await refused).toMatchObject({ status: 403 });
      expect(await auditsOn(customer.id)).toHaveLength(0);
    } finally {
      if (revoker.isTransactionActive) await revoker.rollbackTransaction();
      await revoker.release();
    }
  });
});
