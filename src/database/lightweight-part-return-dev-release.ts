/** Dedicated DEV one-off migration for lightweight part returns and violations, run before the W3/cash gates. */
import 'reflect-metadata';
import dataSource from './data-source';
import { LightweightPartReturnAndViolations1795500000000 } from './migrations/1795500000000-LightweightPartReturnAndViolations';

async function main(): Promise<void> {
  if (process.env.NODE_ENV !== 'production' || process.env.LIGHTWEIGHT_PART_RETURN_DEV_RELEASE !== '1') {
    throw new Error('Lightweight part return migration requires explicit DEV release flag');
  }

  const db = await dataSource.initialize();
  const runner = db.createQueryRunner();
  await runner.connect();
  try {
    await runner.startTransaction();
    await runner.query("SELECT pg_advisory_xact_lock(hashtext('fixhome-lightweight-part-return-v1'))");
    const migration = new LightweightPartReturnAndViolations1795500000000();
    const applied: Array<{ name: string }> = await runner.query(
      'SELECT name FROM public.migrations WHERE name = $1',
      [migration.name],
    );
    if (!applied.length) {
      await migration.up(runner);
      await runner.query(
        'INSERT INTO public.migrations(timestamp, name) VALUES ($1, $2)',
        [1795500000000, migration.name],
      );
    }
    const [verified] = await runner.query(`SELECT
      to_regclass('public.part_return_requests') IS NOT NULL AS has_requests_table,
      to_regclass('public.part_return_violations') IS NOT NULL AS has_violations_table,
      EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'part_custodies' AND column_name = 'return_due_at'
      ) AS has_return_due_at,
      (
        SELECT count(*)::int FROM public.system_configs
        WHERE key IN ('part_return.deadline_hours', 'part_return.reminder_hours')
      ) AS return_configs`);
    if (
      !verified?.has_requests_table ||
      !verified?.has_violations_table ||
      !verified?.has_return_due_at ||
      verified?.return_configs !== 2
    ) {
      throw new Error('Lightweight part return schema verification failed');
    }
    await runner.commitTransaction();
    console.info('Lightweight part return DEV migration applied/verified');
  } catch (error) {
    if (runner.isTransactionActive) await runner.rollbackTransaction();
    throw error;
  } finally {
    await runner.release();
    await db.destroy();
  }
}

void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'Lightweight part return DEV release failed');
  process.exitCode = 1;
});
