/** Dedicated DEV one-off migration (Phần B, PO 24/12/2026): the quote refusal report permission; runs before the KYC/cash gates, which refuse unknown pending migrations. */
import 'reflect-metadata';
import dataSource from './data-source';
import { QuoteReportPermission1799200000006 } from './migrations/1799200000006-QuoteReportPermission';

async function main(): Promise<void> {
  if (process.env.NODE_ENV !== 'production' || process.env.QUOTE_REPORT_PERMISSION_DEV_RELEASE !== '1')
    throw new Error('Quote report permission migration requires explicit DEV release flag');

  const db = await dataSource.initialize();
  const runner = db.createQueryRunner();
  await runner.connect();
  try {
    await runner.startTransaction();
    await runner.query("SELECT pg_advisory_xact_lock(hashtext('fixhome-quote-report-permission-v1'))");
    const migration = new QuoteReportPermission1799200000006();
    const applied: Array<{ name: string }> = await runner.query('SELECT name FROM public.migrations WHERE name=$1', [migration.name]);
    if (!applied.length) {
      // Idempotent: IF NOT EXISTS / ON CONFLICT keep what a partial earlier run added.
      await migration.up(runner);
      await runner.query('INSERT INTO public.migrations(timestamp,name) VALUES ($1,$2)', [1799200000006, migration.name]);
    }
    const [granted] = await runner.query(
      `SELECT count(*)::int AS n FROM role_permissions rp JOIN roles r ON r.id = rp.role_id JOIN permissions p ON p.id = rp.permission_id
        WHERE p.code = 'quote_report:read' AND r.code IN ('service_manager', 'admin')`,
    );
    if (granted?.n !== 2) throw new Error('Quote report permission verification failed');
    await runner.commitTransaction();
    console.info('Quote report permission DEV migration applied/verified');
  } catch (error) {
    if (runner.isTransactionActive) await runner.rollbackTransaction();
    throw error;
  } finally {
    await runner.release();
    await db.destroy();
  }
}
void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'Quote report permission DEV release failed');
  process.exitCode = 1;
});
