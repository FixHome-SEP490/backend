/** Dedicated DEV one-off migration (B01 rebook proposals), runs before the KYC preflight (it refuses unknown pending migrations). */
import 'reflect-metadata';
import dataSource from './data-source';
import { SupportCaseRebookProposals1797900000000 } from './migrations/1797900000000-SupportCaseRebookProposals';

async function main(): Promise<void> {
  if (process.env.NODE_ENV !== 'production' || process.env.SUPPORT_CASE_REBOOK_PROPOSALS_DEV_RELEASE !== '1')
    throw new Error('Support case rebook proposals migration requires explicit DEV release flag');

  const db = await dataSource.initialize();
  const runner = db.createQueryRunner();
  await runner.connect();
  try {
    await runner.startTransaction();
    await runner.query("SELECT pg_advisory_xact_lock(hashtext('fixhome-support-case-rebook-proposals-v1'))");
    const migration = new SupportCaseRebookProposals1797900000000();
    const applied: Array<{ name: string }> = await runner.query('SELECT name FROM public.migrations WHERE name=$1', [migration.name]);
    if (!applied.length) {
      // Not idempotent on purpose: a table without a ledger row means someone changed the schema by hand, so stop.
      await migration.up(runner);
      await runner.query('INSERT INTO public.migrations(timestamp,name) VALUES ($1,$2)', [1797900000000, migration.name]);
    }
    const [verified] = await runner.query(`SELECT
      (SELECT count(*)::int FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname='public' AND c.relkind='r' AND c.relrowsecurity AND c.relname='support_case_rebook_proposals') AS rls_tables,
      (SELECT count(*)::int FROM pg_indexes WHERE schemaname='public' AND tablename='support_case_rebook_proposals'
         AND indexname IN ('uq_support_case_rebook_proposals_pending','uq_support_case_rebook_proposals_accepted')) AS indexes,
      (SELECT count(*)::int FROM information_schema.columns WHERE table_schema='public' AND table_name='support_cases'
         AND column_name='rebook_service_order_id' AND is_nullable='YES') AS columns,
      (SELECT count(*)::int FROM pg_roles r
         WHERE r.rolname IN ('anon','authenticated')
           AND (has_table_privilege(r.oid, 'public.support_case_rebook_proposals', 'SELECT')
             OR has_table_privilege(r.oid, 'public.support_case_rebook_proposals', 'INSERT')
             OR has_table_privilege(r.oid, 'public.support_case_rebook_proposals', 'UPDATE')
             OR has_table_privilege(r.oid, 'public.support_case_rebook_proposals', 'DELETE'))) AS api_grants`);
    if (verified?.rls_tables !== 1 || verified?.indexes !== 2 || verified?.columns !== 1 || verified?.api_grants !== 0)
      throw new Error('Support case rebook proposals schema verification failed');
    await runner.commitTransaction();
    console.info('Support case rebook proposals DEV migration applied/verified');
  } catch (error) {
    if (runner.isTransactionActive) await runner.rollbackTransaction();
    throw error;
  } finally {
    await runner.release();
    await db.destroy();
  }
}
void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'Support case rebook proposals DEV release failed');
  process.exitCode = 1;
});
