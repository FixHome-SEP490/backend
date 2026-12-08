/** Dedicated DEV one-off migration (commission config save failed: revision lost IDENTITY), runs before the W3/cash gates (they refuse unknown pending migrations). */
import 'reflect-metadata';
import dataSource from './data-source';
import { W3CommissionRevisionIdentity1796000000000 } from './migrations/1796000000000-W3CommissionRevisionIdentity';

async function main(): Promise<void> {
  if (process.env.NODE_ENV !== 'production' || process.env.COMMISSION_REVISION_DEV_RELEASE !== '1')
    throw new Error('Commission revision identity migration requires explicit DEV release flag');

  const db = await dataSource.initialize();
  const runner = db.createQueryRunner();
  await runner.connect();
  try {
    await runner.startTransaction();
    await runner.query("SELECT pg_advisory_xact_lock(hashtext('fixhome-commission-revision-identity-v1'))");
    const migration = new W3CommissionRevisionIdentity1796000000000();
    const applied: Array<{ name: string }> = await runner.query('SELECT name FROM public.migrations WHERE name=$1', [migration.name]);
    if (!applied.length) {
      // Applied once under the advisory lock; the migration name guards a second run.
      await migration.up(runner);
      await runner.query('INSERT INTO public.migrations(timestamp,name) VALUES ($1,$2)', [1796000000000, migration.name]);
    }
    const [verified] = await runner.query(`SELECT
      (SELECT is_identity FROM information_schema.columns WHERE table_schema='public'
         AND table_name='w3_commission_config_versions' AND column_name='revision') AS identity,
      pg_get_serial_sequence('public.w3_commission_config_versions','revision') AS seq`);
    if (verified?.identity !== 'YES' || verified?.seq !== 'public.w3_commission_config_versions_revision_seq')
      throw new Error('Commission revision identity verification failed');
    await runner.commitTransaction();
    console.info('Commission revision identity DEV migration applied/verified');
  } catch (error) {
    if (runner.isTransactionActive) await runner.rollbackTransaction();
    throw error;
  } finally {
    await runner.release();
    await db.destroy();
  }
}
void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'Commission revision identity DEV release failed');
  process.exitCode = 1;
});
