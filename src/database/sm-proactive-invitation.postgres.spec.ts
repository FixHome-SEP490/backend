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
import { SmProactiveInvitationMarkers1797100000000 } from './migrations/1797100000000-SmProactiveInvitationMarkers';
import { runSmProactiveInvitationDevGate, SM_PROACTIVE_INVITATION_MIGRATION } from './sm-proactive-invitation-dev-gate';
import { runKycProfileReviewDevGate } from './kyc-profile-review-dev-gate';

const prerequisiteRows = [
  { timestamp: 1792994400000, name: 'VoucherCore1792994400000' },
  { timestamp: 1792994400001, name: 'VoucherFundingLedger1792994400001' },
  { timestamp: 1793116800000, name: 'VoucherCampaignLifecycle1793116800000' },
  { timestamp: 1793203200000, name: 'InterruptionWorkflow1793203200000' },
  { timestamp: 1796200000000, name: 'PartRecords1796200000000' },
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
  SmProactiveInvitationMarkers1797100000000,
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

/**
 * Under the real `pg` driver, TypeORM's `PostgresQueryRunner.query` returns
 * `[rows, affectedRowCount]` for UPDATE/DELETE (see `PostgresQueryRunner.query`),
 * not a flat rows array. Unpack that tuple strictly so a blocked write is proven
 * by zero returned rows AND zero affected rows instead of array length.
 */
function unpackDmlResult<T>(result: unknown): { rows: T[]; affected: number } {
  if (!Array.isArray(result) || !Array.isArray(result[0]) || typeof result[1] !== 'number') {
    throw new Error(`Expected a TypeORM UPDATE/DELETE [rows, affected] result, received ${JSON.stringify(result)}`);
  }
  return { rows: result[0] as T[], affected: result[1] };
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

describe.skipIf(process.env.SM_PROACTIVE_INVITATION_ISOLATED_PG !== '1')('SM proactive invitation isolated PostgreSQL release gate', () => {
  let admin: DataSource;
  const fixtures: Array<{ database: string; db: DataSource; logger: QueryCaptureLogger }> = [];
  const fetcher = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => new Response(
    JSON.stringify(bucketMetadata), { status: init?.method === 'GET' ? 200 : 405 },
  ));

  async function createFixture(): Promise<{ database: string; db: DataSource; logger: QueryCaptureLogger }> {
    const database = `fixhome_r442_${randomUUID().replaceAll('-', '').slice(0, 20)}`;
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
        CREATE TABLE public.bookings(
          id uuid PRIMARY KEY,
          customer_id uuid NOT NULL REFERENCES public.users(id),
          status varchar(32) NOT NULL DEFAULT 'submitted'
        );
        CREATE TABLE public.booking_invitation_groups(
          id uuid PRIMARY KEY,
          booking_id uuid NOT NULL REFERENCES public.bookings(id),
          extension_used_at timestamptz NULL,
          created_at timestamptz NOT NULL DEFAULT now()
        );
        CREATE TABLE public.booking_invitations(
          id uuid PRIMARY KEY,
          group_id uuid NULL REFERENCES public.booking_invitation_groups(id),
          booking_id uuid NOT NULL REFERENCES public.bookings(id),
          technician_id uuid NOT NULL REFERENCES public.users(id),
          priority_order integer NOT NULL DEFAULT 1,
          status varchar(32) NOT NULL DEFAULT 'pending',
          invited_at timestamptz NOT NULL DEFAULT now(),
          responded_at timestamptz NULL,
          expires_at timestamptz NULL
        );
        ALTER TABLE public.booking_invitation_groups ENABLE ROW LEVEL SECURITY;
        ALTER TABLE public.booking_invitations ENABLE ROW LEVEL SECURITY;
        -- Mirror actual Supabase DEV observation: broad grants exist, default-deny RLS (0 policies) blocks anon/authenticated DML.
        GRANT SELECT, INSERT, UPDATE, DELETE ON public.booking_invitation_groups TO anon, authenticated;
        GRANT SELECT, INSERT, UPDATE, DELETE ON public.booking_invitations TO anon, authenticated;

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
      await db.query(`
        INSERT INTO public.users(id) VALUES ('11111111-1111-4111-8111-111111111111'), ('22222222-2222-4222-8222-222222222222');
        INSERT INTO public.bookings(id, customer_id, status) VALUES ('33333333-3333-4333-8333-333333333333', '11111111-1111-4111-8111-111111111111', 'closed');
        INSERT INTO public.booking_invitation_groups(id, booking_id) VALUES ('44444444-4444-4444-8444-444444444444', '33333333-3333-4333-8333-333333333333');
        INSERT INTO public.booking_invitations(id, group_id, booking_id, technician_id, priority_order, status)
          VALUES ('55555555-5555-4555-8555-555555555555', '44444444-4444-4444-8444-444444444444', '33333333-3333-4333-8333-333333333333', '22222222-2222-4222-8222-222222222222', 1, 'declined');
      `);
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
    if (process.env.CI !== 'true') throw new Error('Isolated SM proactive invitation migration test requires the CI PostgreSQL service');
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

  it('preflights read-only, applies without backfilling, proves RLS blocks anon/authenticated writes, replays idempotently, and rolls back cleanly', async () => {
    await withFixture(async ({ db, logger }) => {
      // 1. Read-only preflight passes with zero DDL.
      expect(await runSmProactiveInvitationDevGate(db, { preflightOnly: true })).toEqual([SM_PROACTIVE_INVITATION_MIGRATION.name]);
      expect(logger.queries.join('\n')).toContain('READ ONLY');
      expect(logger.queries.join('\n')).not.toMatch(/^\s*(ALTER|CREATE|INSERT|UPDATE|DELETE|GRANT|REVOKE)\b/im);

      // 2. KYC preflight allows pending SmProactiveInvitationMarkers1797100000000, while non-preflight KYC refuses until applied.
      const kycOpts = { supabaseUrl: 'https://isolated-test.supabase.co', serviceRoleKey: 'synthetic-key', bucket: 'kyc-private', fetcher };
      expect(await runKycProfileReviewDevGate(db, { ...kycOpts, preflightOnly: true })).toHaveLength(2);
      await expect(runKycProfileReviewDevGate(db, kycOpts)).rejects.toThrow(/Unexpected pending migration/);

      // 3. Apply proactive invitation migration under advisory lock.
      logger.queries.length = 0;
      expect(await runSmProactiveInvitationDevGate(db)).toEqual([SM_PROACTIVE_INVITATION_MIGRATION.name]);
      expect(logger.queries.join('\n')).toContain('pg_advisory_xact_lock(hashtext');

      // Existing historical rows keep safe defaults (manual_accept_only = false, exhausted_at = NULL).
      const [legacyInvite] = await db.query('SELECT manual_accept_only FROM public.booking_invitations WHERE id = $1', ['55555555-5555-4555-8555-555555555555']);
      const [legacyGroup] = await db.query('SELECT exhausted_at FROM public.booking_invitation_groups WHERE id = $1', ['44444444-4444-4444-8444-444444444444']);
      expect(legacyInvite.manual_accept_only).toBe(false);
      expect(legacyGroup.exhausted_at).toBeNull();

      // 4. Prove authenticated & anon roles cannot actually INSERT or UPDATE marker columns under default-deny RLS.
      for (const role of ['anon', 'authenticated'] as const) {
        const runner = db.createQueryRunner();
        await runner.connect();
        await runner.startTransaction();
        try {
          await runner.query(`SET LOCAL ROLE ${role}`);
          await runner.query('SAVEPOINT rls_insert_group');
          await expect(
            runner.query(`INSERT INTO public.booking_invitation_groups(id, booking_id, exhausted_at) VALUES ($1, $2, now())`, [randomUUID(), '33333333-3333-4333-8333-333333333333']),
          ).rejects.toThrow(/row-level security/i);
          await runner.query('ROLLBACK TO SAVEPOINT rls_insert_group');

          await runner.query('SAVEPOINT rls_insert_invitation');
          await expect(
            runner.query(
              `INSERT INTO public.booking_invitations(id, group_id, booking_id, technician_id, priority_order, status, manual_accept_only) VALUES ($1, $2, $3, $4, 2, 'pending', true)`,
              [randomUUID(), '44444444-4444-4444-8444-444444444444', '33333333-3333-4333-8333-333333333333', '22222222-2222-4222-8222-222222222222'],
            ),
          ).rejects.toThrow(/row-level security/i);
          await runner.query('ROLLBACK TO SAVEPOINT rls_insert_invitation');

          const updatedInv = unpackDmlResult<{ id: string }>(
            await runner.query(`UPDATE public.booking_invitations SET manual_accept_only = true WHERE id = $1 RETURNING id`, ['55555555-5555-4555-8555-555555555555']),
          );
          expect(updatedInv.rows).toEqual([]);
          expect(updatedInv.affected).toBe(0);
          const updatedGrp = unpackDmlResult<{ id: string }>(
            await runner.query(`UPDATE public.booking_invitation_groups SET exhausted_at = now() WHERE id = $1 RETURNING id`, ['44444444-4444-4444-8444-444444444444']),
          );
          expect(updatedGrp.rows).toEqual([]);
          expect(updatedGrp.affected).toBe(0);
        } finally {
          await runner.rollbackTransaction();
          await runner.release();
        }
      }

      // RLS blocked both writes above: read as superuser outside the rolled-back role transaction,
      // the historical rows still carry the safe defaults (manual_accept_only = false, exhausted_at = NULL).
      const [unchangedInvite] = await db.query('SELECT manual_accept_only FROM public.booking_invitations WHERE id = $1', ['55555555-5555-4555-8555-555555555555']);
      const [unchangedGroup] = await db.query('SELECT exhausted_at FROM public.booking_invitation_groups WHERE id = $1', ['44444444-4444-4444-8444-444444444444']);
      expect(unchangedInvite.manual_accept_only).toBe(false);
      expect(unchangedGroup.exhausted_at).toBeNull();

      // 5. Idempotent replay emits zero DDL.
      logger.queries.length = 0;
      expect(await runSmProactiveInvitationDevGate(db)).toEqual([]);
      expect(logger.queries.some(q => /^\s*(ALTER TABLE|CREATE |DROP )/i.test(q))).toBe(false);

      // 6. Non-preflight KYC gate now succeeds after proactive invitation migration is applied.
      expect(await runKycProfileReviewDevGate(db, kycOpts)).toHaveLength(2);

      // 7. Clean down() rollback drops only the two additive columns and re-applying succeeds.
      const rollbackRunner = db.createQueryRunner();
      await rollbackRunner.connect();
      try {
        await new SmProactiveInvitationMarkers1797100000000().down(rollbackRunner);
        await rollbackRunner.query('DELETE FROM public.migrations WHERE name = $1', [SM_PROACTIVE_INVITATION_MIGRATION.name]);
      } finally {
        await rollbackRunner.release();
      }
      expect(await runSmProactiveInvitationDevGate(db)).toEqual([SM_PROACTIVE_INVITATION_MIGRATION.name]);
    });
  }, 30000);

  it('serializes concurrent first runs via advisory lock', async () => {
    await withFixture(async ({ db }) => {
      const results = await Promise.all([
        runSmProactiveInvitationDevGate(db),
        runSmProactiveInvitationDevGate(db),
      ]);
      expect(results.map(r => r.length).sort()).toEqual([0, 1]);
    });
  }, 30000);

  it('fails closed before DDL if RLS is disabled, a permissive untrusted write policy exists, or an unexpected view/function exists', async () => {
    await withFixture(async ({ db }) => {
      await db.query('ALTER TABLE public.booking_invitations DISABLE ROW LEVEL SECURITY');
      await expect(runSmProactiveInvitationDevGate(db, { preflightOnly: true })).rejects.toThrow(/RLS default-deny not effective/);

      await db.query('ALTER TABLE public.booking_invitations ENABLE ROW LEVEL SECURITY');
      await db.query('CREATE POLICY open_write ON public.booking_invitations FOR UPDATE TO authenticated USING (true) WITH CHECK (true)');
      await expect(runSmProactiveInvitationDevGate(db, { preflightOnly: true })).rejects.toThrow(/RLS default-deny not effective/);

      await db.query('DROP POLICY open_write ON public.booking_invitations');
      await db.query('CREATE VIEW public.leaked_invitations_view AS SELECT id FROM public.booking_invitations');
      await expect(runSmProactiveInvitationDevGate(db, { preflightOnly: true })).rejects.toThrow(/unexpected dependent view or function/);

      await db.query('DROP VIEW public.leaked_invitations_view');
      await db.query(`CREATE FUNCTION public.leaked_inv_fn() RETURNS int LANGUAGE sql AS 'SELECT count(*)::int FROM public.booking_invitations'`);
      await expect(runSmProactiveInvitationDevGate(db, { preflightOnly: true })).rejects.toThrow(/unexpected dependent view or function/);
    });
  }, 30000);
});
