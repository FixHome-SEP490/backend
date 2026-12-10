/** Dedicated DEV one-off migration (platform = labor only: drops parts, warehouse, custody, delivery and W3 tables), runs before the cash gate (it refuses unknown pending migrations). */
import 'reflect-metadata';
import dataSource from './data-source';
import { DropPartsWarehouse1796100000000 } from './migrations/1796100000000-DropPartsWarehouse';

async function main(): Promise<void> {
  if (process.env.NODE_ENV !== 'production' || process.env.PARTS_WAREHOUSE_DROP_DEV_RELEASE !== '1')
    throw new Error('Parts/warehouse drop migration requires explicit DEV release flag');

  const db = await dataSource.initialize();
  const runner = db.createQueryRunner();
  await runner.connect();
  try {
    await runner.startTransaction();
    await runner.query("SELECT pg_advisory_xact_lock(hashtext('fixhome-drop-parts-warehouse-v1'))");
    const migration = new DropPartsWarehouse1796100000000();
    const applied: Array<{ name: string }> = await runner.query('SELECT name FROM public.migrations WHERE name=$1', [migration.name]);
    if (!applied.length) {
      // Every statement is IF EXISTS; the migration name guards a second run.
      await migration.up(runner);
      await runner.query('INSERT INTO public.migrations(timestamp,name) VALUES ($1,$2)', [1796100000000, migration.name]);
    }
    const [verified] = await runner.query(`SELECT count(*)::int AS left_over FROM information_schema.tables
      WHERE table_schema='public' AND table_name IN ('part_requests','part_catalog','warehouses','warehouse_stock','part_custodies','w3_commission_config_versions')`);
    if (verified?.left_over !== 0) throw new Error('Parts/warehouse drop verification failed');
    await runner.commitTransaction();
    console.info('Parts/warehouse drop DEV migration applied/verified');
  } catch (error) {
    if (runner.isTransactionActive) await runner.rollbackTransaction();
    throw error;
  } finally {
    await runner.release();
    await db.destroy();
  }
}
void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'Parts/warehouse drop DEV release failed');
  process.exitCode = 1;
});
