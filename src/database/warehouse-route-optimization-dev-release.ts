/** Dedicated DEV one-off migration for W2 route distance snapshots and allocation realtime trigger,
 * runs before existing W3/cash gates so w3-dev-release-gate sees no unknown pending migration. */
import 'reflect-metadata';
import dataSource from './data-source';
import { WarehouseRouteOptimization1795500000000 } from './migrations/1795500000000-WarehouseRouteOptimization';

async function main(): Promise<void> {
  if (
    process.env.NODE_ENV !== 'production' ||
    process.env.WAREHOUSE_ROUTE_OPTIMIZATION_DEV_RELEASE !== '1'
  ) {
    throw new Error('Warehouse route optimization migration requires explicit DEV release flag');
  }

  const db = await dataSource.initialize();
  const runner = db.createQueryRunner();
  await runner.connect();
  try {
    await runner.startTransaction();
    await runner.query("SELECT pg_advisory_xact_lock(hashtext('fixhome-warehouse-route-v1'))");
    const migration = new WarehouseRouteOptimization1795500000000();
    const applied: Array<{ name: string }> = await runner.query(
      'SELECT name FROM public.migrations WHERE name=$1',
      [migration.name],
    );
    if (!applied.length) {
      await migration.up(runner);
      await runner.query('INSERT INTO public.migrations(timestamp,name) VALUES ($1,$2)', [
        1795500000000,
        migration.name,
      ]);
    }
    const [verified] = await runner.query(`SELECT
      (SELECT COUNT(*)::integer FROM information_schema.columns
        WHERE table_schema='public'
          AND table_name='part_request_warehouse_allocations'
          AND column_name IN ('origin_to_warehouse_km','warehouse_to_customer_km','total_estimated_km','selection_mode')) AS columns,
      (SELECT COUNT(*)::integer FROM pg_trigger
        WHERE tgrelid='public.part_request_warehouse_allocations'::regclass
          AND tgname='trg_realtime_part_request_warehouse_allocations'
          AND NOT tgisinternal) AS triggers`);
    if (Number(verified?.columns) !== 4 || Number(verified?.triggers) !== 1) {
      throw new Error('Warehouse route optimization schema verification failed');
    }
    await runner.commitTransaction();
    console.info('Warehouse route optimization DEV migration applied/verified');
  } catch (error) {
    if (runner.isTransactionActive) await runner.rollbackTransaction();
    throw error;
  } finally {
    await runner.release();
    await db.destroy();
  }
}

void main().catch((error: unknown) => {
  console.error(
    error instanceof Error ? error.message : 'Warehouse route optimization DEV release failed',
  );
  process.exitCode = 1;
});
