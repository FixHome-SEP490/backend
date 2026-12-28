/** Dedicated DEV one-off migration (PO 24/12/2026): booking guarantees and quote disputes, every flag seeded OFF; runs before the KYC/cash gates, which refuse unknown pending migrations. */
import 'reflect-metadata';
import dataSource from './data-source';
import { BookingGuarantee1799200000009 } from './migrations/1799200000009-BookingGuarantee';

async function main(): Promise<void> {
  if (process.env.NODE_ENV !== 'production' || process.env.BOOKING_GUARANTEE_DEV_RELEASE !== '1')
    throw new Error('Booking guarantee migration requires explicit DEV release flag');

  const db = await dataSource.initialize();
  const runner = db.createQueryRunner();
  await runner.connect();
  try {
    await runner.startTransaction();
    await runner.query("SELECT pg_advisory_xact_lock(hashtext('fixhome-booking-guarantee-v1'))");
    const migration = new BookingGuarantee1799200000009();
    const applied: Array<{ name: string }> = await runner.query('SELECT name FROM public.migrations WHERE name=$1', [migration.name]);
    if (!applied.length) {
      // Idempotent: IF NOT EXISTS / ON CONFLICT keep what a partial earlier run added.
      await migration.up(runner);
      await runner.query('INSERT INTO public.migrations(timestamp,name) VALUES ($1,$2)', [1799200000009, migration.name]);
    }
    // Text reads only: PostgreSQL refuses to use an enum value in the transaction that added it.
    const [verified] = await runner.query(`SELECT
      (SELECT count(*)::int FROM information_schema.tables WHERE table_schema='public' AND table_name IN ('booking_guarantees','quote_disputes')) AS tables,
      (SELECT count(*)::int FROM information_schema.columns WHERE table_schema='public' AND table_name='quotations'
         AND column_name IN ('decline_reason','decline_acknowledged_at')) AS cols,
      (SELECT count(*)::int FROM information_schema.columns WHERE table_schema='public' AND table_name='voucher_payment_links'
         AND column_name IN ('guarantee_vnd','guarantee_allocations')) AS links,
      (SELECT count(*)::int FROM pg_enum WHERE enumlabel IN ('quote_dispute','guarantee_compensation')) AS labels,
      (SELECT count(*)::int FROM public.system_configs WHERE key IN ('booking_guarantee.enabled','booking_guarantee.amount_vnd',
         'booking_guarantee.cohort','booking_guarantee.technician_share_bps','invitation_contact.enabled')) AS configs`);
    if (verified?.tables !== 2 || verified?.cols !== 2 || verified?.links !== 2 || verified?.labels < 2 || verified?.configs !== 5)
      throw new Error('Booking guarantee schema verification failed');
    await runner.commitTransaction();
    console.info('Booking guarantee DEV migration applied/verified');
  } catch (error) {
    if (runner.isTransactionActive) await runner.rollbackTransaction();
    throw error;
  } finally {
    await runner.release();
    await db.destroy();
  }
}
void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'Booking guarantee DEV release failed');
  process.exitCode = 1;
});
