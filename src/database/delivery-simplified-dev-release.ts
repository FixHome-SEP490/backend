/** Dedicated DEV one-off migration for simplified Delivery QR + Photo workflow,
 * runs before existing W3/cash gates so w3-dev-release-gate sees no unknown pending migration. */
import 'reflect-metadata';
import dataSource from './data-source';
import { DeliverySimplifiedQrPhotoFlow1795600000000 } from './migrations/1795600000000-DeliverySimplifiedQrPhotoFlow';

async function main(): Promise<void> {
  if (
    process.env.NODE_ENV !== 'production' ||
    process.env.DELIVERY_SIMPLIFIED_DEV_RELEASE !== '1'
  ) {
    throw new Error('Simplified delivery migration requires explicit DEV release flag');
  }

  const db = await dataSource.initialize();
  const runner = db.createQueryRunner();
  await runner.connect();
  try {
    await runner.startTransaction();
    await runner.query("SELECT pg_advisory_xact_lock(hashtext('fixhome-delivery-simplified-v1'))");
    const migration = new DeliverySimplifiedQrPhotoFlow1795600000000();
    const applied: Array<{ name: string }> = await runner.query(
      'SELECT name FROM public.migrations WHERE name=$1',
      [migration.name],
    );
    if (!applied.length) {
      await migration.up(runner);
      await runner.query('INSERT INTO public.migrations(timestamp,name) VALUES ($1,$2)', [
        1795600000000,
        migration.name,
      ]);
    }
    const [verified] = await runner.query(`SELECT COUNT(*)::integer AS columns
      FROM information_schema.columns
      WHERE table_schema='public'
        AND table_name='part_requests'
        AND column_name IN (
          'delivery_fee_status',
          'delivery_proposed_shipping_fee',
          'delivery_shipping_note',
          'delivery_customer_consented_at',
          'delivery_technician_consented_at',
          'delivery_dispatch_photo_ref',
          'delivery_courier_reference',
          'delivery_dispatched_at',
          'delivery_dispatched_by'
        )`);
    if (Number(verified?.columns) !== 9) {
      throw new Error('Simplified delivery schema verification failed');
    }
    await runner.commitTransaction();
    console.info('Simplified delivery DEV migration applied/verified');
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
    error instanceof Error ? error.message : 'Simplified delivery DEV release failed',
  );
  process.exitCode = 1;
});
