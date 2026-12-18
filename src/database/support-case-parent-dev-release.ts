/** Dedicated DEV one-off migration (C06 follow-up parent case), runs before the KYC preflight (it refuses unknown pending migrations). */
import 'reflect-metadata';
import dataSource from './data-source';
import { SupportCaseParent1798300000000 } from './migrations/1798300000000-SupportCaseParent';

async function main(): Promise<void> {
  if (process.env.NODE_ENV !== 'production' || process.env.SUPPORT_CASE_PARENT_DEV_RELEASE !== '1')
    throw new Error('Support case parent migration requires explicit DEV release flag');

  const db = await dataSource.initialize();
  const runner = db.createQueryRunner();
  await runner.connect();
  try {
    await runner.startTransaction();
    await runner.query("SELECT pg_advisory_xact_lock(hashtext('fixhome-support-case-parent-v1'))");
    const migration = new SupportCaseParent1798300000000();
    const applied: Array<{ name: string }> = await runner.query('SELECT name FROM public.migrations WHERE name=$1', [migration.name]);
    if (!applied.length) {
      // Not idempotent on purpose: a column without a ledger row means someone changed the schema by hand, so stop.
      await migration.up(runner);
      await runner.query('INSERT INTO public.migrations(timestamp,name) VALUES ($1,$2)', [1798300000000, migration.name]);
    }
    const [verified] = await runner.query(`SELECT
      (SELECT count(*)::int FROM information_schema.columns WHERE table_schema='public' AND table_name='support_cases'
         AND column_name='parent_case_id' AND is_nullable='YES') AS columns,
      (SELECT count(*)::int FROM pg_indexes WHERE schemaname='public' AND tablename='support_cases'
         AND indexname IN ('ix_support_cases_parent','uq_support_cases_open_follow_up')) AS indexes`);
    if (verified?.columns !== 1 || verified?.indexes !== 2)
      throw new Error('Support case parent schema verification failed');
    await runner.commitTransaction();
    console.info('Support case parent DEV migration applied/verified');
  } catch (error) {
    if (runner.isTransactionActive) await runner.rollbackTransaction();
    throw error;
  } finally {
    await runner.release();
    await db.destroy();
  }
}
void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'Support case parent DEV release failed');
  process.exitCode = 1;
});
