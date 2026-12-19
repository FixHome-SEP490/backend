/** Dedicated DEV one-off migration (A01 intake receipts), runs before the KYC preflight (it refuses unknown pending migrations). */
import 'reflect-metadata';
import dataSource from './data-source';
import { SupportCaseIntakeReceipts1797800000000 } from './migrations/1797800000000-SupportCaseIntakeReceipts';

async function main(): Promise<void> {
  if (process.env.NODE_ENV !== 'production' || process.env.SUPPORT_CASE_INTAKE_RECEIPTS_DEV_RELEASE !== '1')
    throw new Error('Support case intake receipts migration requires explicit DEV release flag');

  const db = await dataSource.initialize();
  const runner = db.createQueryRunner();
  await runner.connect();
  try {
    await runner.startTransaction();
    await runner.query("SELECT pg_advisory_xact_lock(hashtext('fixhome-support-case-intake-receipts-v1'))");
    const migration = new SupportCaseIntakeReceipts1797800000000();
    const applied: Array<{ name: string }> = await runner.query('SELECT name FROM public.migrations WHERE name=$1', [migration.name]);
    if (!applied.length) {
      // Not idempotent on purpose: a table without a ledger row means someone changed the schema by hand, so stop.
      await migration.up(runner);
      await runner.query('INSERT INTO public.migrations(timestamp,name) VALUES ($1,$2)', [1797800000000, migration.name]);
    }
    const [verified] = await runner.query(`SELECT
      (SELECT count(*)::int FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname='public' AND c.relkind='r' AND c.relrowsecurity AND c.relname='support_case_intake_receipts') AS rls_tables,
      (SELECT count(*)::int FROM pg_constraint WHERE conrelid='public.support_case_intake_receipts'::regclass
         AND conname IN ('pk_support_case_intake_receipts','ck_support_case_intake_receipts_source','ck_support_case_intake_receipts_outcome')) AS constraints,
      (SELECT count(*)::int FROM pg_roles r
         WHERE r.rolname IN ('anon','authenticated')
           AND (has_table_privilege(r.oid, 'public.support_case_intake_receipts', 'SELECT')
             OR has_table_privilege(r.oid, 'public.support_case_intake_receipts', 'INSERT')
             OR has_table_privilege(r.oid, 'public.support_case_intake_receipts', 'UPDATE')
             OR has_table_privilege(r.oid, 'public.support_case_intake_receipts', 'DELETE'))) AS api_grants`);
    if (verified?.rls_tables !== 1 || verified?.constraints !== 3 || verified?.api_grants !== 0)
      throw new Error('Support case intake receipts schema verification failed');
    await runner.commitTransaction();
    console.info('Support case intake receipts DEV migration applied/verified');
  } catch (error) {
    if (runner.isTransactionActive) await runner.rollbackTransaction();
    throw error;
  } finally {
    await runner.release();
    await db.destroy();
  }
}
void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'Support case intake receipts DEV release failed');
  process.exitCode = 1;
});
