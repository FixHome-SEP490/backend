import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { DataSource, type EntityTarget, type ObjectLiteral } from 'typeorm';
import { Role } from '../shared/enums';
import { AuditLogService } from '../modules/audit-log/audit-log.service';
import { AuditLog } from '../modules/audit-log/entities/audit-log.entity';
import { AuthService } from '../modules/auth/auth.service';
import { OtpVerification } from '../modules/auth/entities/otp-verification.entity';
import { CustomerVerification } from '../modules/customer-verifications/entities/customer-verification.entity';
import { User } from '../modules/users/entities/user.entity';
import { UsersService } from '../modules/users/users.service';

/**
 * Races between a slow outside call and a change of the same record, on a real PostgreSQL 16. Opt-in only: a fresh database
 * on an isolated, throwaway server at loopback. Never reads .env, DATABASE_* or a shared connection string. Run with
 * ACCESS_RACES_ISOLATED_PG=1 (and ACCESS_RACES_PG_PORT when not 5432). Fixture rows are written with
 * session_replication_role=replica (triggers and FKs off); every command under test runs with them on.
 */
const PG = process.env.ACCESS_RACES_ISOLATED_PG === '1';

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

describe.skipIf(!PG)('access races on isolated PostgreSQL', () => {
  const database = `fixhome_access_${randomUUID().replaceAll('-', '').slice(0, 20)}`;
  const connection = { type: 'postgres' as const, host: '127.0.0.1', port: Number(process.env.ACCESS_RACES_PG_PORT ?? 5432),
    username: 'postgres', password: 'postgres', ssl: false, synchronize: false, logging: false };
  let admin: DataSource;
  let db: DataSource;
  let created = false;
  let audit: AuditLogService;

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
    // A migration sets the database time zone, which only new sessions take.
    await db.destroy();
    await db.initialize();
    audit = new AuditLogService(db.getRepository(AuditLog));
  }, 300000);

  afterAll(async () => {
    if (db?.isInitialized) await db.destroy();
    if (admin?.isInitialized) {
      if (created) await admin.query(`DROP DATABASE "${database}" WITH (FORCE)`);
      await admin.destroy();
    }
  }, 60000);

  type Query = (sql: string, params?: unknown[]) => Promise<any>;
  const repo = <T extends ObjectLiteral>(entity: EntityTarget<T>) => db.getRepository(entity) as never;

  /** Setup writes with triggers and FKs off, in one transaction. */
  async function seed(work: (q: Query) => Promise<void>) {
    await db.transaction(async (tx) => {
      await tx.query('SET LOCAL session_replication_role = replica');
      await work((sql, params) => tx.query(sql, params));
    });
  }

  /** Another request's transaction, kept open until the test ends it. */
  async function rival() {
    const runner = db.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    const q: Query = (sql, params) => runner.query(sql, params);
    return {
      q,
      commit: () => runner.commitTransaction(),
      close: async () => { if (runner.isTransactionActive) await runner.rollbackTransaction(); await runner.release(); },
    };
  }

  /** Until `count` sessions of this database wait on a lock. */
  async function waiting(count: number) {
    let n = 0;
    for (let i = 0; i < 200; i += 1) {
      [{ n }] = await admin.query(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=$1 AND wait_event_type='Lock'`, [database]);
      if (n >= count) break;
      await new Promise((done) => setTimeout(done, 25));
    }
    expect(n).toBe(count);
  }

  /** An outside call the test holds open: `started` resolves when it is made, `finish` answers it. */
  function held<T>(answer: T) {
    let begin!: () => void;
    let finish!: () => void;
    const started = new Promise<void>((done) => { begin = done; });
    const gate = new Promise<void>((done) => { finish = done; });
    return { started, finish, call: async () => { begin(); await gate; return answer; } };
  }

  const failure = (work: Promise<unknown>) => work.then(() => null, (error: unknown) => error);

  let serial = 0;
  const newPhone = () => `09${String(30000000 + (serial += 1))}`;
  async function account(role: Role, phone = newPhone()) {
    const id = randomUUID();
    await seed(async (q) => {
      await q(`INSERT INTO users(id,email,phone_number,full_name,role,password_hash,status,is_active)
        VALUES ($1,$2,$3,'Tài khoản thử',$4,'x','active',true)`, [id, `u-${id}@example.test`, phone, role]);
    });
    return { id, role, phone };
  }

  describe('B-NEW-01: a phone OTP verifies only the number it was sent to', () => {
    const sms = { sendOtp: vi.fn(async () => undefined), checkOtp: vi.fn(async () => true) };
    const phoneOf = async (id: string) => (await db.query('SELECT phone_number AS phone, is_phone_verified AS verified FROM users WHERE id=$1', [id]))[0];
    const auth = () => new AuthService(repo(User), repo(OtpVerification), {} as never, {} as never, {} as never, undefined, sms as never);
    const users = () => new UsersService(repo(User), audit, repo(CustomerVerification));

    it('the customer changes the number while the code of the old one is checked: the new number stays unverified', async () => {
      const customer = await account(Role.CUSTOMER), next = newPhone(), check = held(true);
      sms.checkOtp.mockImplementationOnce(check.call);
      const outcome = failure(auth().confirmPhoneVerification(customer.id, { otp: '123456' }));
      await check.started;
      await users().updateProfile(customer.id, { phoneNumber: next });
      check.finish();
      expect(await outcome).toMatchObject({ status: 409 });
      expect(await phoneOf(customer.id)).toEqual({ phone: next, verified: false });

      await expect(auth().confirmPhoneVerification(customer.id, { otp: '654321' })).resolves.toMatchObject({ isPhoneVerified: true });
      expect(sms.checkOtp).toHaveBeenLastCalledWith(next, '654321');
      expect(await phoneOf(customer.id)).toEqual({ phone: next, verified: true });
    });

    it('a change of number not committed yet is waited for, then refuses the old code', async () => {
      const customer = await account(Role.CUSTOMER), next = newPhone(), change = await rival();
      try {
        await change.q('UPDATE users SET phone_number=$2, is_phone_verified=false WHERE id=$1', [customer.id, next]);
        const outcome = failure(auth().confirmPhoneVerification(customer.id, { otp: '123456' }));
        await waiting(1);
        await change.commit();
        expect(await outcome).toMatchObject({ status: 409 });
        expect(await phoneOf(customer.id)).toEqual({ phone: next, verified: false });
      } finally {
        await change.close();
      }
    });

    it('verifies a number stored as +84, and only on the account that asked', async () => {
      const customer = await account(Role.CUSTOMER, `+84${newPhone().slice(1)}`), other = await account(Role.CUSTOMER);
      await auth().confirmPhoneVerification(customer.id, { otp: '123456' });
      expect(await phoneOf(customer.id)).toEqual({ phone: customer.phone, verified: true });
      expect(await phoneOf(other.id)).toEqual({ phone: other.phone, verified: false });
    });
  });
});
