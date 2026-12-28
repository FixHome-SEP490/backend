/** Dedicated DEV one-off migration (FH-13, PO 25/12/2026): one HELD hold per technician and ledger; runs before the KYC/cash gates, which refuse unknown pending migrations. */
import 'reflect-metadata';
import dataSource from './data-source';
import { TechnicianLiveSecurityHold1799200000010 } from './migrations/1799200000010-TechnicianLiveSecurityHold';

async function main(): Promise<void> {
  if (process.env.NODE_ENV !== 'production' || process.env.TECHNICIAN_LIVE_SECURITY_HOLD_DEV_RELEASE !== '1')
    throw new Error('Technician live security hold migration requires explicit DEV release flag');

  const db = await dataSource.initialize();
  const runner = db.createQueryRunner();
  await runner.connect();
  try {
    await runner.startTransaction();
    await runner.query("SELECT pg_advisory_xact_lock(hashtext('fixhome-technician-live-security-hold-v1'))");
    const migration = new TechnicianLiveSecurityHold1799200000010();
    const applied: Array<{ name: string }> = await runner.query('SELECT name FROM public.migrations WHERE name=$1', [migration.name]);
    if (!applied.length) {
      await migration.up(runner);
      await runner.query('INSERT INTO public.migrations(timestamp,name) VALUES ($1,$2)', [1799200000010, migration.name]);
    }
    const [index]: Array<{ definition: string }> = await runner.query(
      "SELECT indexdef AS definition FROM pg_indexes WHERE schemaname='public' AND indexname='uq_technician_security_holds_active'");
    if (!/UNIQUE INDEX .*\(technician_id, ledger\) WHERE/.test(index?.definition ?? ''))
      throw new Error('Technician live security hold schema verification failed');
    await runner.commitTransaction();
    console.info('Technician live security hold DEV migration applied/verified');
  } catch (error) {
    if (runner.isTransactionActive) await runner.rollbackTransaction();
    throw error;
  } finally {
    await runner.release();
    await db.destroy();
  }
}
void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'Technician live security hold DEV release failed');
  process.exitCode = 1;
});
