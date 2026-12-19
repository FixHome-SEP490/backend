/** Dedicated DEV one-off migration (D02 admin responses), runs before the KYC preflight (it refuses unknown pending migrations). */
import 'reflect-metadata';
import dataSource from './data-source';
import { SupportCaseAdminResponses1798500000000 } from './migrations/1798500000000-SupportCaseAdminResponses';

async function main(): Promise<void> {
  if (process.env.NODE_ENV !== 'production' || process.env.SUPPORT_CASE_ADMIN_RESPONSES_DEV_RELEASE !== '1')
    throw new Error('Support case admin responses migration requires explicit DEV release flag');

  const db = await dataSource.initialize();
  const runner = db.createQueryRunner();
  await runner.connect();
  try {
    await runner.startTransaction();
    await runner.query("SELECT pg_advisory_xact_lock(hashtext('fixhome-support-case-admin-responses-v1'))");
    const migration = new SupportCaseAdminResponses1798500000000();
    const applied: Array<{ name: string }> = await runner.query('SELECT name FROM public.migrations WHERE name=$1', [migration.name]);
    if (!applied.length) {
      // The table is not idempotent on purpose (the grant is): a table without a ledger row means someone changed the schema by hand, so stop.
      await migration.up(runner);
      await runner.query('INSERT INTO public.migrations(timestamp,name) VALUES ($1,$2)', [1798500000000, migration.name]);
    }
    const [verified] = await runner.query(`SELECT
      (SELECT count(*)::int FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname='public' AND c.relkind='r' AND c.relrowsecurity AND c.relname='support_case_admin_responses') AS rls_tables,
      (SELECT count(*)::int FROM pg_indexes WHERE schemaname='public' AND tablename='support_case_admin_responses'
         AND indexname IN ('uq_support_case_admin_responses_escalation','uq_support_case_admin_responses_command','ix_support_case_admin_responses_case')) AS indexes,
      (SELECT count(*)::int FROM pg_roles r
         WHERE r.rolname IN ('anon','authenticated')
           AND (has_table_privilege(r.oid, 'public.support_case_admin_responses', 'SELECT')
             OR has_table_privilege(r.oid, 'public.support_case_admin_responses', 'INSERT')
             OR has_table_privilege(r.oid, 'public.support_case_admin_responses', 'UPDATE')
             OR has_table_privilege(r.oid, 'public.support_case_admin_responses', 'DELETE'))) AS api_grants,
      (SELECT count(*)::int FROM role_permissions rp JOIN roles r ON r.id = rp.role_id JOIN permissions p ON p.id = rp.permission_id
         WHERE p.code = 'support:admin_respond') AS grants,
      (SELECT count(*)::int FROM role_permissions rp JOIN roles r ON r.id = rp.role_id JOIN permissions p ON p.id = rp.permission_id
         WHERE p.code = 'support:admin_respond' AND r.code = 'admin') AS admin_grants`);
    if (verified?.rls_tables !== 1 || verified?.indexes !== 3 || verified?.api_grants !== 0
      || verified?.grants !== 1 || verified?.admin_grants !== 1)
      throw new Error('Support case admin responses schema verification failed');
    await runner.commitTransaction();
    console.info('Support case admin responses DEV migration applied/verified');
  } catch (error) {
    if (runner.isTransactionActive) await runner.rollbackTransaction();
    throw error;
  } finally {
    await runner.release();
    await db.destroy();
  }
}
void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'Support case admin responses DEV release failed');
  process.exitCode = 1;
});
