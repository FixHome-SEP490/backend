/** Dedicated DEV one-off migration (Phần A, PO 24/12/2026): customer risk overrides and notices; runs before the KYC/cash gates, which refuse unknown pending migrations. */
import 'reflect-metadata';
import dataSource from './data-source';
import { CustomerRiskOverrides1799200000005 } from './migrations/1799200000005-CustomerRiskOverrides';

async function main(): Promise<void> {
  if (process.env.NODE_ENV !== 'production' || process.env.CUSTOMER_RISK_OVERRIDES_DEV_RELEASE !== '1')
    throw new Error('Customer risk overrides migration requires explicit DEV release flag');

  const db = await dataSource.initialize();
  const runner = db.createQueryRunner();
  await runner.connect();
  try {
    await runner.startTransaction();
    await runner.query("SELECT pg_advisory_xact_lock(hashtext('fixhome-customer-risk-overrides-v1'))");
    const migration = new CustomerRiskOverrides1799200000005();
    const applied: Array<{ name: string }> = await runner.query('SELECT name FROM public.migrations WHERE name=$1', [migration.name]);
    if (!applied.length) {
      // Idempotent: IF NOT EXISTS / ON CONFLICT keep what a partial earlier run added.
      await migration.up(runner);
      await runner.query('INSERT INTO public.migrations(timestamp,name) VALUES ($1,$2)', [1799200000005, migration.name]);
    }
    const [tables] = await runner.query(
      `SELECT count(*)::int AS n FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relname IN ('customer_risk_overrides', 'customer_risk_unmatched_notices') AND c.relrowsecurity`,
    );
    const [constraints] = await runner.query(
      `SELECT count(*)::int AS n FROM pg_constraint
        WHERE conrelid = 'public.customer_risk_overrides'::regclass AND contype = 'c'
          AND conname IN ('ck_customer_risk_overrides_days', 'ck_customer_risk_overrides_reason',
            'ck_customer_risk_overrides_until', 'ck_customer_risk_overrides_revoked')`,
    );
    const [permissions] = await runner.query(
      `SELECT count(*)::int AS n FROM permissions WHERE code IN ('customer_risk:read', 'customer_risk:override')`,
    );
    if (tables?.n !== 2 || constraints?.n !== 4 || permissions?.n !== 2) throw new Error('Customer risk overrides verification failed');
    await runner.commitTransaction();
    console.info('Customer risk overrides DEV migration applied/verified');
  } catch (error) {
    if (runner.isTransactionActive) await runner.rollbackTransaction();
    throw error;
  } finally {
    await runner.release();
    await db.destroy();
  }
}
void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'Customer risk overrides DEV release failed');
  process.exitCode = 1;
});
