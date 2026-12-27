/** Dedicated DEV one-off migration (request 27/12/2026, SM-03): quote disputes gain a target; runs before the KYC/cash gates, which refuse unknown pending migrations. */
import 'reflect-metadata';
import dataSource from './data-source';
import { QuoteDisputeTarget1799700000000 } from './migrations/1799700000000-QuoteDisputeTarget';

async function main(): Promise<void> {
  if (process.env.NODE_ENV !== 'production' || process.env.QUOTE_DISPUTE_TARGET_DEV_RELEASE !== '1')
    throw new Error('Quote dispute target migration requires explicit DEV release flag');

  const db = await dataSource.initialize();
  const runner = db.createQueryRunner();
  await runner.connect();
  try {
    await runner.startTransaction();
    await runner.query("SELECT pg_advisory_xact_lock(hashtext('fixhome-quote-dispute-target-v1'))");
    const migration = new QuoteDisputeTarget1799700000000();
    const applied: Array<{ name: string }> = await runner.query('SELECT name FROM public.migrations WHERE name=$1', [migration.name]);
    if (!applied.length) {
      // Idempotent: a partial earlier run is completed, never doubled.
      await migration.up(runner);
      await runner.query('INSERT INTO public.migrations(timestamp,name) VALUES ($1,$2)', [1799700000000, migration.name]);
    }
    const [check] = await runner.query(
      `SELECT (SELECT count(*)::int FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'quote_disputes'
                AND ((column_name = 'target_type' AND is_nullable = 'NO') OR (column_name IN ('additional_cost_request_id', 'quotation_id') AND is_nullable = 'YES'))) AS columns,
              (SELECT count(*)::int FROM pg_constraint WHERE conrelid = 'public.quote_disputes'::regclass
                AND conname IN ('fk_quote_disputes_additional_cost', 'uq_quote_disputes_additional_cost', 'ck_quote_disputes_target')) AS constraints`,
    );
    if (check?.columns !== 3 || check?.constraints !== 3) throw new Error('Quote dispute target verification failed');
    await runner.commitTransaction();
    console.info('Quote dispute target DEV migration applied/verified');
  } catch (error) {
    if (runner.isTransactionActive) await runner.rollbackTransaction();
    throw error;
  } finally {
    await runner.release();
    await db.destroy();
  }
}
void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'Quote dispute target DEV release failed');
  process.exitCode = 1;
});
