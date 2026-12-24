/** Dedicated DEV one-off migration (D3, SM UAT closure 23/12/2026): support_case_refund_proposals; runs before the KYC/cash gates, which refuse unknown pending migrations. */
import 'reflect-metadata';
import dataSource from './data-source';
import { SupportCaseRefundProposals1799200000003 } from './migrations/1799200000003-SupportCaseRefundProposals';

async function main(): Promise<void> {
  if (process.env.NODE_ENV !== 'production' || process.env.SUPPORT_CASE_REFUND_PROPOSALS_DEV_RELEASE !== '1')
    throw new Error('Refund proposals migration requires explicit DEV release flag');

  const db = await dataSource.initialize();
  const runner = db.createQueryRunner();
  await runner.connect();
  try {
    await runner.startTransaction();
    await runner.query("SELECT pg_advisory_xact_lock(hashtext('fixhome-support-case-refund-proposals-v1'))");
    const migration = new SupportCaseRefundProposals1799200000003();
    const applied: Array<{ name: string }> = await runner.query('SELECT name FROM public.migrations WHERE name=$1', [migration.name]);
    if (!applied.length) {
      // Idempotent: CREATE ... IF NOT EXISTS keeps what a partial earlier run added.
      await migration.up(runner);
      await runner.query('INSERT INTO public.migrations(timestamp,name) VALUES ($1,$2)', [1799200000003, migration.name]);
    }
    const [table] = await runner.query(
      `SELECT count(*)::int AS n FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relname = 'support_case_refund_proposals' AND c.relrowsecurity`,
    );
    const [constraints] = await runner.query(
      `SELECT count(*)::int AS n FROM pg_constraint
        WHERE conrelid = 'public.support_case_refund_proposals'::regclass AND contype = 'c'
          AND conname IN ('ck_support_case_refund_proposals_status', 'ck_support_case_refund_proposals_liable',
            'ck_support_case_refund_proposals_amount', 'ck_support_case_refund_proposals_four_eyes',
            'ck_support_case_refund_proposals_decided', 'ck_support_case_refund_proposals_failure')`,
    );
    const [indexes] = await runner.query(
      `SELECT count(*)::int AS n FROM pg_indexes
        WHERE schemaname = 'public' AND tablename = 'support_case_refund_proposals'
          AND indexname IN ('uq_support_case_refund_proposals_pending', 'uq_support_case_refund_proposals_executed',
            'ix_support_case_refund_proposals_queue', 'ix_support_case_refund_proposals_order')`,
    );
    if (table?.n !== 1 || constraints?.n !== 6 || indexes?.n !== 4) throw new Error('Refund proposals verification failed');
    await runner.commitTransaction();
    console.info('Refund proposals DEV migration applied/verified');
  } catch (error) {
    if (runner.isTransactionActive) await runner.rollbackTransaction();
    throw error;
  } finally {
    await runner.release();
    await db.destroy();
  }
}
void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'Refund proposals DEV release failed');
  process.exitCode = 1;
});
