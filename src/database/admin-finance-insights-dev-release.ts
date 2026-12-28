/** Dedicated DEV one-off migration (PO 23/12/2026: payments notify on change, the AI keys the code now reads); runs before the KYC/cash gates, which refuse unknown pending migrations. */
import 'reflect-metadata';
import dataSource from './data-source';
import { AdminFinanceInsights1799300000000 } from './migrations/1799300000000-AdminFinanceInsights';

async function main(): Promise<void> {
  if (process.env.NODE_ENV !== 'production' || process.env.ADMIN_FINANCE_INSIGHTS_DEV_RELEASE !== '1')
    throw new Error('Admin finance insights migration requires explicit DEV release flag');

  const db = await dataSource.initialize();
  const runner = db.createQueryRunner();
  await runner.connect();
  try {
    await runner.startTransaction();
    await runner.query("SELECT pg_advisory_xact_lock(hashtext('fixhome-admin-finance-insights-v1'))");
    const migration = new AdminFinanceInsights1799300000000();
    const applied: Array<{ name: string }> = await runner.query('SELECT name FROM public.migrations WHERE name=$1', [migration.name]);
    if (!applied.length) {
      // Idempotent: CREATE OR REPLACE, DROP TRIGGER IF EXISTS, and the updates only touch untouched seed values.
      await migration.up(runner);
      await runner.query('INSERT INTO public.migrations(timestamp,name) VALUES ($1,$2)', [1799300000000, migration.name]);
    }
    const [verified] = await runner.query(
      `SELECT count(*)::int AS n FROM pg_trigger WHERE tgname = 'payment_changed' AND tgrelid = 'public.payments'::regclass AND NOT tgisinternal`,
    );
    if (verified?.n !== 1) throw new Error('Admin finance insights verification failed');
    await runner.commitTransaction();
    console.info('Admin finance insights DEV migration applied/verified');
  } catch (error) {
    if (runner.isTransactionActive) await runner.rollbackTransaction();
    throw error;
  } finally {
    await runner.release();
    await db.destroy();
  }
}
void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'Admin finance insights DEV release failed');
  process.exitCode = 1;
});
