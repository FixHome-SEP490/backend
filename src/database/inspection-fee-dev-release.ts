/** Dedicated DEV one-off migration (inspection fee, feature seeded OFF); runs before the KYC/cash gates, which refuse unknown pending migrations. */
import 'reflect-metadata';
import dataSource from './data-source';
import { InspectionFee1799400000000 } from './migrations/1799400000000-InspectionFee';

/** Columns the migration's CHECK constraints and triggers read; created by older migrations the DEV database already ran. */
const REQUIRED_COLUMNS: Array<[table: string, column: string]> = [
  ['invoices', 'shipping_shipments'],
  ['invoices', 'shipping_policy_version'],
  ['invoices', 'commission_base'],
  ['invoices', 'fixhome_parts_total'],
  ['invoices', 'technician_parts_total'],
  ['invoices', 'technician_part_warranty_fee_total'],
  ['service_orders', 'completion_requested_at'],
];

async function main(): Promise<void> {
  if (process.env.NODE_ENV !== 'production' || process.env.INSPECTION_FEE_DEV_RELEASE !== '1')
    throw new Error('Inspection fee migration requires explicit DEV release flag');

  const db = await dataSource.initialize();
  const runner = db.createQueryRunner();
  await runner.connect();
  try {
    await runner.startTransaction();
    await runner.query("SELECT pg_advisory_xact_lock(hashtext('fixhome-inspection-fee-v1'))");
    const migration = new InspectionFee1799400000000();
    const applied: Array<{ name: string }> = await runner.query('SELECT name FROM public.migrations WHERE name=$1', [migration.name]);
    if (!applied.length) {
      // Fail before touching the schema when a column the constraints read is missing.
      for (const [table, column] of REQUIRED_COLUMNS) {
        const found: Array<{ n: number }> = await runner.query(
          `SELECT 1 AS n FROM information_schema.columns WHERE table_schema='public' AND table_name=$1 AND column_name=$2`,
          [table, column],
        );
        if (!found.length) throw new Error(`Inspection fee prerequisite missing: ${table}.${column}`);
      }
      // Applied once under the advisory lock; the migration name guards a second run.
      await migration.up(runner);
      await runner.query('INSERT INTO public.migrations(timestamp,name) VALUES ($1,$2)', [1799400000000, migration.name]);
    }
    const [verified] = await runner.query(`SELECT
      (SELECT count(*)::int FROM information_schema.columns WHERE table_schema='public'
         AND ((table_name='invoices' AND column_name='kind') OR (table_name='bookings' AND column_name='inspection_fee_terms'))) AS cols,
      (SELECT count(*)::int FROM public.system_configs WHERE key IN ('inspection_fee.enabled','inspection_fee.amount_vnd')) AS configs,
      (SELECT count(*)::int FROM pg_indexes WHERE schemaname='public' AND indexname='ux_invoice_items_inspection_scope') AS scope_index`);
    if (verified?.cols !== 2 || verified?.configs !== 2 || verified?.scope_index !== 1)
      throw new Error('Inspection fee schema verification failed');
    await runner.commitTransaction();
    console.info('Inspection fee DEV migration applied/verified');
  } catch (error) {
    if (runner.isTransactionActive) await runner.rollbackTransaction();
    throw error;
  } finally {
    await runner.release();
    await db.destroy();
  }
}
void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'Inspection fee DEV release failed');
  process.exitCode = 1;
});
