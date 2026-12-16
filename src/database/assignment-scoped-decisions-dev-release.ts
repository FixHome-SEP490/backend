/** Dedicated DEV one-off migration (assignment-scoped decisions), runs before the KYC preflight (it refuses unknown pending migrations). */
import 'reflect-metadata';
import dataSource from './data-source';
import { AssignmentScopedDecisions1797400000000 } from './migrations/1797400000000-AssignmentScopedDecisions';

async function main(): Promise<void> {
  if (process.env.NODE_ENV !== 'production' || process.env.ASSIGNMENT_SCOPED_DECISIONS_DEV_RELEASE !== '1')
    throw new Error('Assignment-scoped decisions migration requires explicit DEV release flag');

  const db = await dataSource.initialize();
  const runner = db.createQueryRunner();
  await runner.connect();
  try {
    await runner.startTransaction();
    await runner.query("SELECT pg_advisory_xact_lock(hashtext('fixhome-assignment-scoped-decisions-v1'))");
    const migration = new AssignmentScopedDecisions1797400000000();
    const applied: Array<{ name: string }> = await runner.query('SELECT name FROM public.migrations WHERE name=$1', [migration.name]);
    if (!applied.length) {
      // Not idempotent on purpose: columns without a ledger row mean someone changed the schema by hand, so stop.
      await migration.up(runner);
      await runner.query('INSERT INTO public.migrations(timestamp,name) VALUES ($1,$2)', [1797400000000, migration.name]);
    }
    const [verified] = await runner.query(`SELECT
      (SELECT count(*)::int FROM information_schema.columns WHERE table_schema='public' AND is_nullable='YES'
         AND (table_name, column_name) IN (('service_orders','delay_wait_until'),
           ('service_orders','delay_wait_assignment_id'), ('cancellations','technician_assignment_id'))) AS columns,
      (SELECT count(*)::int FROM pg_constraint WHERE contype='f' AND confdeltype='n'
         AND confrelid='public.technician_assignments'::regclass
         AND ((conname='fk_order_delay_wait_assignment' AND conrelid='public.service_orders'::regclass)
           OR (conname='fk_cancellation_assignment' AND conrelid='public.cancellations'::regclass))) AS keys`);
    if (verified?.columns !== 3 || verified?.keys !== 2)
      throw new Error('Assignment-scoped decisions schema verification failed');
    await runner.commitTransaction();
    console.info('Assignment-scoped decisions DEV migration applied/verified');
  } catch (error) {
    if (runner.isTransactionActive) await runner.rollbackTransaction();
    throw error;
  } finally {
    await runner.release();
    await db.destroy();
  }
}
void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'Assignment-scoped decisions DEV release failed');
  process.exitCode = 1;
});
