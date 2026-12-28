/** Dedicated DEV one-off migration (PO 23/12/2026: admin sets the reputation penalty steps); runs before the KYC/cash gates, which refuse unknown pending migrations. */
import 'reflect-metadata';
import dataSource from './data-source';
import { REPUTATION_PENALTY_STEP_ROWS, ReputationPenaltySteps1799100000000 } from './migrations/1799100000000-ReputationPenaltySteps';

async function main(): Promise<void> {
  if (process.env.NODE_ENV !== 'production' || process.env.REPUTATION_PENALTY_STEPS_DEV_RELEASE !== '1')
    throw new Error('Reputation penalty steps migration requires explicit DEV release flag');

  const db = await dataSource.initialize();
  const runner = db.createQueryRunner();
  await runner.connect();
  try {
    await runner.startTransaction();
    await runner.query("SELECT pg_advisory_xact_lock(hashtext('fixhome-reputation-penalty-steps-v1'))");
    const migration = new ReputationPenaltySteps1799100000000();
    const applied: Array<{ name: string }> = await runner.query('SELECT name FROM public.migrations WHERE name=$1', [migration.name]);
    if (!applied.length) {
      // Idempotent: INSERT ... ON CONFLICT DO NOTHING keeps any value already set.
      await migration.up(runner);
      await runner.query('INSERT INTO public.migrations(timestamp,name) VALUES ($1,$2)', [1799100000000, migration.name]);
    }
    const [verified] = await runner.query(
      `SELECT count(*)::int AS n FROM public.system_configs WHERE key = ANY($1)`,
      [REPUTATION_PENALTY_STEP_ROWS.map(([key]) => key)],
    );
    if (verified?.n !== REPUTATION_PENALTY_STEP_ROWS.length) throw new Error('Reputation penalty steps verification failed');
    await runner.commitTransaction();
    console.info('Reputation penalty steps DEV migration applied/verified');
  } catch (error) {
    if (runner.isTransactionActive) await runner.rollbackTransaction();
    throw error;
  } finally {
    await runner.release();
    await db.destroy();
  }
}
void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'Reputation penalty steps DEV release failed');
  process.exitCode = 1;
});
