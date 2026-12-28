/** Dedicated DEV one-off migration (F07 support case change notices), runs before the KYC preflight (it refuses unknown pending migrations). */
import 'reflect-metadata';
import dataSource from './data-source';
import { SupportCaseChangeNotify1798600000000 } from './migrations/1798600000000-SupportCaseChangeNotify';

const TABLES = ['support_cases', 'support_case_messages', 'support_case_chat_reads', 'support_case_rebook_proposals',
  'support_case_safety_pauses', 'support_case_admin_responses', 'support_case_contact_attempts'];

async function main(): Promise<void> {
  if (process.env.NODE_ENV !== 'production' || process.env.SUPPORT_CASE_CHANGE_NOTIFY_DEV_RELEASE !== '1')
    throw new Error('Support case change notify migration requires explicit DEV release flag');

  const db = await dataSource.initialize();
  const runner = db.createQueryRunner();
  await runner.connect();
  try {
    await runner.startTransaction();
    await runner.query("SELECT pg_advisory_xact_lock(hashtext('fixhome-support-case-change-notify-v1'))");
    const migration = new SupportCaseChangeNotify1798600000000();
    const applied: Array<{ name: string }> = await runner.query('SELECT name FROM public.migrations WHERE name=$1', [migration.name]);
    if (!applied.length) {
      // Not idempotent on purpose: a trigger without a ledger row means someone changed the schema by hand, so stop.
      await migration.up(runner);
      await runner.query('INSERT INTO public.migrations(timestamp,name) VALUES ($1,$2)', [1798600000000, migration.name]);
    }
    const [verified] = await runner.query(`SELECT
      (SELECT count(*)::int FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname='public' AND p.proname='fixhome_support_case_changed') AS functions,
      (SELECT count(*)::int FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname='public' AND NOT t.tgisinternal AND t.tgname='support_case_changed' AND c.relname = ANY($1::text[])) AS triggers,
      (SELECT count(*)::int FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname='public' AND p.proname='fixhome_support_case_changed'
           AND has_function_privilege('public', p.oid, 'EXECUTE')) AS public_execute`, [TABLES]);
    if (verified?.functions !== 1 || verified?.triggers !== TABLES.length || verified?.public_execute !== 0)
      throw new Error('Support case change notify schema verification failed');
    await runner.commitTransaction();
    console.info('Support case change notify DEV migration applied/verified');
  } catch (error) {
    if (runner.isTransactionActive) await runner.rollbackTransaction();
    throw error;
  } finally {
    await runner.release();
    await db.destroy();
  }
}
void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'Support case change notify DEV release failed');
  process.exitCode = 1;
});
