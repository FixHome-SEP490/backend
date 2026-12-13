import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { DataSource, Logger } from 'typeorm';
import { VoucherCore1792994400000 } from './migrations/1792994400000-VoucherCore';
import { VoucherFundingLedger1792994400001 } from './migrations/1792994400001-VoucherFundingLedger';
import { VoucherCampaignLifecycle1793116800000 } from './migrations/1793116800000-VoucherCampaignLifecycle';
import { InterruptionWorkflow1793203200000 } from './migrations/1793203200000-InterruptionWorkflow';
import { CashPaymentIntents1793293200000 } from './migrations/1793293200000-CashPaymentIntents';
import { TechnicianResponsibility1793293200001 } from './migrations/1793293200001-TechnicianResponsibility';
import { PartRecords1796200000000 } from './migrations/1796200000000-PartRecords';
import { KycStaffSupplementDocuments1796200000001 } from './migrations/1796200000001-KycStaffSupplementDocuments';
import { TechnicianProfileReviewMode1796200000002 } from './migrations/1796200000002-TechnicianProfileReviewMode';
import { runKycProfileReviewDevGate } from './kyc-profile-review-dev-gate';

const prerequisiteRows = [
  { timestamp: 1792994400000, name: 'VoucherCore1792994400000' },
  { timestamp: 1792994400001, name: 'VoucherFundingLedger1792994400001' },
  { timestamp: 1793116800000, name: 'VoucherCampaignLifecycle1793116800000' },
  { timestamp: 1793203200000, name: 'InterruptionWorkflow1793203200000' },
  { timestamp: 1796200000000, name: 'PartRecords1796200000000' },
];
const kycRows = [
  { timestamp: 1796200000001, name: 'KycStaffSupplementDocuments1796200000001' },
  { timestamp: 1796200000002, name: 'TechnicianProfileReviewMode1796200000002' },
];
const migrationImage = [
  VoucherCore1792994400000,
  VoucherFundingLedger1792994400001,
  VoucherCampaignLifecycle1793116800000,
  InterruptionWorkflow1793203200000,
  CashPaymentIntents1793293200000,
  TechnicianResponsibility1793293200001,
  PartRecords1796200000000,
  KycStaffSupplementDocuments1796200000001,
  TechnicianProfileReviewMode1796200000002,
];
const bucketMetadata = {
  id: 'kyc-private',
  public: false,
  file_size_limit: 10 * 1024 * 1024,
  allowed_mime_types: ['application/pdf', 'image/jpeg', 'image/png', 'image/webp', 'video/mp4', 'video/webm'],
};

class QueryCaptureLogger implements Logger {
  readonly queries: string[] = [];

  logQuery(query: string): void { this.queries.push(query); }
  logQueryError(_error: string | Error, _query: string): void {}
  logQuerySlow(_time: number, _query: string): void {}
  logSchemaBuild(_message: string): void {}
  logMigration(_message: string): void {}
  log(_level: 'log' | 'info' | 'warn', _message: any): void {}
}

const connection = {
  type: 'postgres' as const,
  host: '127.0.0.1',
  port: 5432,
  username: 'postgres',
  password: 'postgres',
  ssl: false,
  synchronize: false,
  logging: ['query'] as Array<'query'>,
};

describe.skipIf(process.env.KYC_PROFILE_REVIEW_ISOLATED_PG !== '1')('KYC/profile-review isolated PostgreSQL release gate', () => {
  let admin: DataSource;
  const fixtures: Array<{ database: string; db: DataSource; logger: QueryCaptureLogger }> = [];
  const fetcher = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => new Response(
    JSON.stringify(bucketMetadata), { status: init?.method === 'GET' ? 200 : 405 },
  ));

  const gateOptions = () => ({
    supabaseUrl: 'https://isolated-test.supabase.co',
    serviceRoleKey: 'synthetic-service-role-key',
    bucket: 'kyc-private',
    fetcher,
  });

  async function createFixture(): Promise<{ database: string; db: DataSource; logger: QueryCaptureLogger }> {
    const database = `fixhome_kyc_${randomUUID().replaceAll('-', '').slice(0, 20)}`;
    await admin.query(`CREATE DATABASE "${database}"`);
    const logger = new QueryCaptureLogger();
    let db: DataSource | undefined;
    try {
      db = await new DataSource({
        ...connection,
        database,
        migrations: migrationImage,
        migrationsTransactionMode: 'each',
        logger,
      }).initialize();
      const fixture = { database, db, logger };
      fixtures.push(fixture);
      await db.query(`
        CREATE TABLE public.users(id uuid PRIMARY KEY);
        CREATE TABLE public.verification_documents(
          id uuid PRIMARY KEY,
          verification_id uuid,
          skill_verification_id uuid,
          issued_by uuid,
          document_type varchar(32),
          storage_object_path text,
          evidence_type text,
          evidence_group text,
          issuer text,
          reference_number text,
          issued_at timestamptz,
          expires_at timestamptz,
          claimed_years integer,
          review_status text,
          review_note text,
          created_at timestamptz NOT NULL DEFAULT now()
        );
        ALTER TABLE public.verification_documents ENABLE ROW LEVEL SECURITY;
        CREATE TABLE public.technician_profiles(id uuid PRIMARY KEY);
        CREATE TABLE public.technician_office_visits(
          id uuid PRIMARY KEY,
          technician_id uuid NOT NULL,
          status varchar(24) NOT NULL
        );
        CREATE TABLE public.migrations(
          id serial PRIMARY KEY,
          timestamp bigint NOT NULL,
          name varchar NOT NULL
        );
      `);
      for (const row of prerequisiteRows) {
        await db.query('INSERT INTO public.migrations(timestamp,name) VALUES ($1,$2)', [row.timestamp, row.name]);
      }
      logger.queries.length = 0;
      return fixture;
    } catch (error) {
      if (db?.isInitialized) await db.destroy();
      await admin.query(`DROP DATABASE "${database}" WITH (FORCE)`);
      const index = fixtures.findIndex(fixture => fixture.database === database);
      if (index >= 0) fixtures.splice(index, 1);
      throw error;
    }
  }

  async function disposeFixture(fixture: { database: string; db: DataSource; logger: QueryCaptureLogger }): Promise<void> {
    const index = fixtures.indexOf(fixture);
    if (index >= 0) fixtures.splice(index, 1);
    if (fixture.db.isInitialized) await fixture.db.destroy();
    await admin.query(`DROP DATABASE "${fixture.database}" WITH (FORCE)`);
  }

  async function withFixture<T>(callback: (fixture: Awaited<ReturnType<typeof createFixture>>) => Promise<T>): Promise<T> {
    const fixture = await createFixture();
    try {
      return await callback(fixture);
    } finally {
      await disposeFixture(fixture);
    }
  }

  beforeAll(async () => {
    if (process.env.CI !== 'true') throw new Error('Isolated KYC migration test requires the CI PostgreSQL service');
    admin = await new DataSource({ ...connection, database: 'postgres', logging: false }).initialize();
    await admin.query(`DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='anon') THEN CREATE ROLE anon NOLOGIN; END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='service_role') THEN CREATE ROLE service_role NOLOGIN; END IF;
    END $$`);
  }, 30000);

  afterAll(async () => {
    while (fixtures.length) await disposeFixture(fixtures[0]);
    if (admin?.isInitialized) await admin.destroy();
  }, 30000);

  it('applies the exact two migrations under the authenticated session role and replays without DDL', async () => {
    await withFixture(async ({ db, logger }) => {
      const [session] = await db.query('SELECT current_user AS role_name');
      expect(session.role_name).toBe('postgres');

      expect(await runKycProfileReviewDevGate(db, gateOptions())).toEqual(kycRows.map(row => row.name));
      const rows = await db.query('SELECT timestamp::text AS timestamp,name FROM public.migrations ORDER BY id');
      expect(rows).toEqual([...prerequisiteRows, ...kycRows].map(row => ({ ...row, timestamp: String(row.timestamp) })));
      const sql = logger.queries.join('\n');
      expect(sql).toContain('pg_advisory_xact_lock(hashtext');
      expect(sql).toContain('has_table_privilege(current_user');
      expect(sql).toContain('to_regrole(current_user)');
      expect(sql).not.toMatch(/has_table_privilege\(\$\d|to_regrole\(\$\d/);
      const advisoryLock = logger.queries.findIndex(query => query.includes('pg_advisory_xact_lock(hashtext'));
      const tableLock = logger.queries.findIndex(query => /^\s*LOCK TABLE/i.test(query));
      const firstDdl = logger.queries.findIndex(query => /^\s*(ALTER TABLE|CREATE (?:UNIQUE )?INDEX)/i.test(query));
      expect(advisoryLock).toBeGreaterThanOrEqual(0);
      expect(advisoryLock).toBeLessThan(tableLock);
      expect(tableLock).toBeLessThan(firstDdl);

      for (const role of ['anon', 'authenticated', 'service_role']) {
        for (const privilege of ['SELECT', 'INSERT', 'UPDATE', 'DELETE']) {
          const [access] = await db.query('SELECT has_table_privilege($1, $2, $3) AS allowed', [role, 'public.verification_documents', privilege]);
          expect(access.allowed, `${role} ${privilege}`).toBe(false);
        }
      }

      logger.queries.length = 0;
      fetcher.mockClear();
      expect(await runKycProfileReviewDevGate(db, gateOptions())).toEqual([]);
      expect(logger.queries.some(query => /^\s*(ALTER TABLE|CREATE (?:UNIQUE )?INDEX)/i.test(query))).toBe(false);
      expect((await db.query('SELECT name FROM public.migrations ORDER BY id')).map((row: { name: string }) => row.name))
        .toEqual([...prerequisiteRows, ...kycRows].map(row => row.name));
      expect(fetcher).toHaveBeenCalledOnce();
    });
  }, 30000);

  it('checks the deployed catalog without changing its schema or ledger', async () => {
    await withFixture(async ({ db, logger }) => {
      logger.queries.length = 0;
      const pending = await runKycProfileReviewDevGate(db, { ...gateOptions(), preflightOnly: true });
      expect(pending).toEqual(kycRows.map(row => row.name));
      expect(logger.queries.join('\n')).toContain('READ ONLY');
      expect(logger.queries.join('\n')).not.toMatch(/^\s*(ALTER|CREATE|INSERT|UPDATE|DELETE|GRANT|REVOKE)\b/im);
      expect((await db.query('SELECT name FROM public.migrations ORDER BY id')).map((row: { name: string }) => row.name))
        .toEqual(prerequisiteRows.map(row => row.name));
    });
  }, 30000);

  it('serializes concurrent first runs so only one applies each migration', async () => {
    await withFixture(async ({ db }) => {
      const results = await Promise.all([
        runKycProfileReviewDevGate(db, gateOptions()),
        runKycProfileReviewDevGate(db, gateOptions()),
      ]);
      expect(results.map(result => result.length).sort()).toEqual([0, 2]);
      const rows = await db.query('SELECT timestamp::text AS timestamp,name FROM public.migrations ORDER BY id');
      expect(rows).toEqual([...prerequisiteRows, ...kycRows].map(row => ({ ...row, timestamp: String(row.timestamp) })));
    });
  }, 30000);

  it('rolls back both migration schemas and ledger when the second migration fails after its DDL', async () => {
    await withFixture(async ({ db }) => {
      await db.query(`CREATE FUNCTION public.fail_kyc_second_ledger_row() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF NEW.name='TechnicianProfileReviewMode1796200000002' THEN
            RAISE EXCEPTION 'injected second migration ledger failure';
          END IF;
          RETURN NEW;
        END;
      $$;
      CREATE TRIGGER fail_kyc_second_ledger_row BEFORE INSERT ON public.migrations
        FOR EACH ROW EXECUTE FUNCTION public.fail_kyc_second_ledger_row();`);

      await expect(runKycProfileReviewDevGate(db, gateOptions())).rejects.toThrow('injected second migration ledger failure');
      const [schema] = await db.query(`SELECT
        (SELECT count(*)::int FROM information_schema.columns WHERE table_schema='public' AND table_name='verification_documents'
          AND column_name=ANY(ARRAY['is_staff_supplement','supplemented_by_id','supplement_category','internal_note','supplement_request_id','supplement_content_sha256'])) AS kyc_columns,
        (SELECT count(*)::int FROM information_schema.columns WHERE table_schema='public'
          AND ((table_name='technician_profiles' AND column_name=ANY(ARRAY['review_attempt_id','review_mode','review_revision']))
            OR (table_name='technician_office_visits' AND column_name='review_attempt_id'))) AS review_columns,
        (SELECT count(*)::int FROM pg_constraint WHERE conname IN ('fk_verification_documents_supplemented_by',
          'ck_verification_documents_staff_supplement','ck_technician_profiles_review_mode')) AS constraints,
        (SELECT count(*)::int FROM pg_class WHERE relname IN ('ux_verification_documents_supplement_request',
          'ix_verification_documents_staff_supplement_page','idx_office_visits_review_attempt')) AS indexes`);
      expect(schema).toEqual({ kyc_columns: 0, review_columns: 0, constraints: 0, indexes: 0 });
      expect((await db.query('SELECT timestamp,name FROM public.migrations ORDER BY id')).map((row: { name: string }) => row.name))
        .toEqual(prerequisiteRows.map(row => row.name));
      await db.query('DROP TRIGGER fail_kyc_second_ledger_row ON public.migrations; DROP FUNCTION public.fail_kyc_second_ledger_row()');
    });
  }, 30000);
});
