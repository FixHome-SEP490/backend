/** Dedicated DEV one-off migration (N01 + L03, SM UAT closure 23/12/2026): support_cases scope/category/fingerprint; runs before the KYC/cash gates, which refuse unknown pending migrations. */
import 'reflect-metadata';
import dataSource from './data-source';
import { SupportCaseScope1799200000002 } from './migrations/1799200000002-SupportCaseScope';

async function main(): Promise<void> {
  if (process.env.NODE_ENV !== 'production' || process.env.SUPPORT_CASE_SCOPE_DEV_RELEASE !== '1')
    throw new Error('Support case scope migration requires explicit DEV release flag');

  const db = await dataSource.initialize();
  const runner = db.createQueryRunner();
  await runner.connect();
  try {
    await runner.startTransaction();
    await runner.query("SELECT pg_advisory_xact_lock(hashtext('fixhome-support-case-scope-v1'))");
    const migration = new SupportCaseScope1799200000002();
    const applied: Array<{ name: string }> = await runner.query('SELECT name FROM public.migrations WHERE name=$1', [migration.name]);
    if (!applied.length) {
      // Idempotent: IF NOT EXISTS / DROP CONSTRAINT IF EXISTS keep what a partial earlier run added.
      await migration.up(runner);
      await runner.query('INSERT INTO public.migrations(timestamp,name) VALUES ($1,$2)', [1799200000002, migration.name]);
    }
    const [columns] = await runner.query(
      `SELECT count(*)::int AS n FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'support_cases' AND is_nullable = 'YES'
          AND column_name IN ('case_scope', 'support_category', 'request_fingerprint')`,
    );
    const [constraints] = await runner.query(
      `SELECT count(*)::int AS n FROM pg_constraint
        WHERE conrelid = 'public.support_cases'::regclass AND contype = 'c'
          AND conname IN ('ck_support_cases_case_scope', 'ck_support_cases_support_category', 'ck_support_cases_general_shape', 'ck_support_cases_appeal_shape')`,
    );
    const [indexes] = await runner.query(
      `SELECT count(*)::int AS n FROM pg_indexes
        WHERE schemaname = 'public' AND tablename = 'support_cases'
          AND indexname IN ('ix_support_cases_general_owner', 'uq_support_cases_open_historical_appeal')`,
    );
    if (columns?.n !== 3 || constraints?.n !== 4 || indexes?.n !== 2) throw new Error('Support case scope verification failed');
    await runner.commitTransaction();
    console.info('Support case scope DEV migration applied/verified');
  } catch (error) {
    if (runner.isTransactionActive) await runner.rollbackTransaction();
    throw error;
  } finally {
    await runner.release();
    await db.destroy();
  }
}
void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'Support case scope DEV release failed');
  process.exitCode = 1;
});
