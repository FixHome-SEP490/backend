/** Dedicated DEV one-off migration (L02, SM UAT closure 23/12/2026): cancellations.assignment_recorded; runs before the KYC/cash gates, which refuse unknown pending migrations. */
import 'reflect-metadata';
import dataSource from './data-source';
import { CancellationAssignmentRecorded1799200000001 } from './migrations/1799200000001-CancellationAssignmentRecorded';

async function main(): Promise<void> {
  if (process.env.NODE_ENV !== 'production' || process.env.CANCELLATION_ASSIGNMENT_RECORDED_DEV_RELEASE !== '1')
    throw new Error('Cancellation assignment recorded migration requires explicit DEV release flag');

  const db = await dataSource.initialize();
  const runner = db.createQueryRunner();
  await runner.connect();
  try {
    await runner.startTransaction();
    await runner.query("SELECT pg_advisory_xact_lock(hashtext('fixhome-cancellation-assignment-recorded-v1'))");
    const migration = new CancellationAssignmentRecorded1799200000001();
    const applied: Array<{ name: string }> = await runner.query('SELECT name FROM public.migrations WHERE name=$1', [migration.name]);
    if (!applied.length) {
      // Idempotent: ADD COLUMN IF NOT EXISTS keeps a column already added.
      await migration.up(runner);
      await runner.query('INSERT INTO public.migrations(timestamp,name) VALUES ($1,$2)', [1799200000001, migration.name]);
    }
    const [verified] = await runner.query(
      `SELECT count(*)::int AS n FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'cancellations' AND column_name = 'assignment_recorded'
          AND data_type = 'boolean' AND is_nullable = 'NO'`,
    );
    if (verified?.n !== 1) throw new Error('Cancellation assignment recorded verification failed');
    await runner.commitTransaction();
    console.info('Cancellation assignment recorded DEV migration applied/verified');
  } catch (error) {
    if (runner.isTransactionActive) await runner.rollbackTransaction();
    throw error;
  } finally {
    await runner.release();
    await db.destroy();
  }
}
void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'Cancellation assignment recorded DEV release failed');
  process.exitCode = 1;
});
