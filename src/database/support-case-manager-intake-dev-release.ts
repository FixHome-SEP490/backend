/** Dedicated DEV one-off migration (QD-01 manager intake), runs before the KYC preflight (it refuses unknown pending migrations). */
import 'reflect-metadata';
import dataSource from './data-source';
import { SupportCaseManagerIntake1797600000000 } from './migrations/1797600000000-SupportCaseManagerIntake';

async function main(): Promise<void> {
  if (process.env.NODE_ENV !== 'production' || process.env.SUPPORT_CASE_MANAGER_INTAKE_DEV_RELEASE !== '1')
    throw new Error('Support case manager intake migration requires explicit DEV release flag');

  const db = await dataSource.initialize();
  const runner = db.createQueryRunner();
  await runner.connect();
  try {
    await runner.startTransaction();
    await runner.query("SELECT pg_advisory_xact_lock(hashtext('fixhome-support-case-manager-intake-v1'))");
    const migration = new SupportCaseManagerIntake1797600000000();
    const applied: Array<{ name: string }> = await runner.query('SELECT name FROM public.migrations WHERE name=$1', [migration.name]);
    if (!applied.length) {
      // Not idempotent on purpose: columns without a ledger row mean someone changed the schema by hand, so stop.
      await migration.up(runner);
      await runner.query('INSERT INTO public.migrations(timestamp,name) VALUES ($1,$2)', [1797600000000, migration.name]);
    }
    const [verified] = await runner.query(`SELECT
      (SELECT count(*)::int FROM information_schema.columns WHERE table_schema='public' AND table_name='support_cases'
         AND is_nullable='YES' AND column_name IN ('contact_source','request_id')) AS columns,
      (SELECT count(*)::int FROM pg_constraint WHERE contype='c' AND conname='ck_support_cases_contact_source'
         AND conrelid='public.support_cases'::regclass) AS checks,
      (SELECT count(*)::int FROM pg_indexes WHERE schemaname='public' AND tablename='support_cases'
         AND indexname='uq_support_cases_request_id' AND indexdef ILIKE '%UNIQUE%' AND indexdef ILIKE '%WHERE%') AS indexes`);
    if (verified?.columns !== 2 || verified?.checks !== 1 || verified?.indexes !== 1)
      throw new Error('Support case manager intake schema verification failed');
    await runner.commitTransaction();
    console.info('Support case manager intake DEV migration applied/verified');
  } catch (error) {
    if (runner.isTransactionActive) await runner.rollbackTransaction();
    throw error;
  } finally {
    await runner.release();
    await db.destroy();
  }
}
void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'Support case manager intake DEV release failed');
  process.exitCode = 1;
});
