/** Dedicated DEV one-off migration (B7 support case chat), runs before the KYC preflight (it refuses unknown pending migrations). */
import 'reflect-metadata';
import dataSource from './data-source';
import { SupportCaseChat1797700000000 } from './migrations/1797700000000-SupportCaseChat';

async function main(): Promise<void> {
  if (process.env.NODE_ENV !== 'production' || process.env.SUPPORT_CASE_CHAT_DEV_RELEASE !== '1')
    throw new Error('Support case chat migration requires explicit DEV release flag');

  const db = await dataSource.initialize();
  const runner = db.createQueryRunner();
  await runner.connect();
  try {
    await runner.startTransaction();
    await runner.query("SELECT pg_advisory_xact_lock(hashtext('fixhome-support-case-chat-v1'))");
    const migration = new SupportCaseChat1797700000000();
    const applied: Array<{ name: string }> = await runner.query('SELECT name FROM public.migrations WHERE name=$1', [migration.name]);
    if (!applied.length) {
      // Not idempotent on purpose: tables without a ledger row mean someone changed the schema by hand, so stop.
      await migration.up(runner);
      await runner.query('INSERT INTO public.migrations(timestamp,name) VALUES ($1,$2)', [1797700000000, migration.name]);
    }
    const [verified] = await runner.query(`SELECT
      (SELECT count(*)::int FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname='public' AND c.relkind='r' AND c.relrowsecurity
           AND c.relname IN ('support_case_messages','support_case_chat_reads')) AS rls_tables,
      (SELECT count(*)::int FROM pg_indexes WHERE schemaname='public' AND tablename='support_case_messages'
         AND indexname IN ('uq_support_case_messages_client','ix_support_case_messages_thread')) AS indexes,
      (SELECT count(*)::int FROM pg_roles r CROSS JOIN (VALUES ('public.support_case_messages'), ('public.support_case_chat_reads')) t(name)
         WHERE r.rolname IN ('anon','authenticated')
           AND (has_table_privilege(r.oid, t.name, 'SELECT') OR has_table_privilege(r.oid, t.name, 'INSERT')
             OR has_table_privilege(r.oid, t.name, 'UPDATE') OR has_table_privilege(r.oid, t.name, 'DELETE'))) AS api_grants`);
    if (verified?.rls_tables !== 2 || verified?.indexes !== 2 || verified?.api_grants !== 0)
      throw new Error('Support case chat schema verification failed');
    await runner.commitTransaction();
    console.info('Support case chat DEV migration applied/verified');
  } catch (error) {
    if (runner.isTransactionActive) await runner.rollbackTransaction();
    throw error;
  } finally {
    await runner.release();
    await db.destroy();
  }
}
void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'Support case chat DEV release failed');
  process.exitCode = 1;
});
