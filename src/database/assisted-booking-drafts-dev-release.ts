/** Dedicated DEV one-off migration (D2, SM UAT closure 23/12/2026): assisted_booking_drafts; runs before the KYC/cash gates, which refuse unknown pending migrations. */
import 'reflect-metadata';
import dataSource from './data-source';
import { AssistedBookingDrafts1799200000004 } from './migrations/1799200000004-AssistedBookingDrafts';

async function main(): Promise<void> {
  if (process.env.NODE_ENV !== 'production' || process.env.ASSISTED_BOOKING_DRAFTS_DEV_RELEASE !== '1')
    throw new Error('Assisted booking drafts migration requires explicit DEV release flag');

  const db = await dataSource.initialize();
  const runner = db.createQueryRunner();
  await runner.connect();
  try {
    await runner.startTransaction();
    await runner.query("SELECT pg_advisory_xact_lock(hashtext('fixhome-assisted-booking-drafts-v1'))");
    const migration = new AssistedBookingDrafts1799200000004();
    const applied: Array<{ name: string }> = await runner.query('SELECT name FROM public.migrations WHERE name=$1', [migration.name]);
    if (!applied.length) {
      // Idempotent: CREATE ... IF NOT EXISTS keeps what a partial earlier run added.
      await migration.up(runner);
      await runner.query('INSERT INTO public.migrations(timestamp,name) VALUES ($1,$2)', [1799200000004, migration.name]);
    }
    const [table] = await runner.query(
      `SELECT count(*)::int AS n FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relname = 'assisted_booking_drafts' AND c.relrowsecurity`,
    );
    const [constraints] = await runner.query(
      `SELECT count(*)::int AS n FROM pg_constraint
        WHERE conrelid = 'public.assisted_booking_drafts'::regclass AND contype = 'c'
          AND conname IN ('ck_assisted_booking_drafts_status', 'ck_assisted_booking_drafts_version',
            'ck_assisted_booking_drafts_kind', 'ck_assisted_booking_drafts_request', 'ck_assisted_booking_drafts_quote',
            'ck_assisted_booking_drafts_expiry', 'ck_assisted_booking_drafts_target', 'ck_assisted_booking_drafts_decided',
            'ck_assisted_booking_drafts_decider')`,
    );
    const [indexes] = await runner.query(
      `SELECT count(*)::int AS n FROM pg_indexes
        WHERE schemaname = 'public' AND tablename = 'assisted_booking_drafts'
          AND indexname IN ('uq_assisted_booking_drafts_pending', 'ix_assisted_booking_drafts_customer',
            'ix_assisted_booking_drafts_case')`,
    );
    if (table?.n !== 1 || constraints?.n !== 9 || indexes?.n !== 3) throw new Error('Assisted booking drafts verification failed');
    await runner.commitTransaction();
    console.info('Assisted booking drafts DEV migration applied/verified');
  } catch (error) {
    if (runner.isTransactionActive) await runner.rollbackTransaction();
    throw error;
  } finally {
    await runner.release();
    await db.destroy();
  }
}
void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'Assisted booking drafts DEV release failed');
  process.exitCode = 1;
});
