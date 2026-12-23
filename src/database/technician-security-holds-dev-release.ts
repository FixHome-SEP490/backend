/** Dedicated DEV one-off migration (FINAL F11), runs before the KYC/W3/cash gates (they refuse unknown pending migrations). */
import 'reflect-metadata';
import dataSource from './data-source';
import { TechnicianSecurityHolds1799000000000 } from './migrations/1799000000000-TechnicianSecurityHolds';

async function main(): Promise<void> {
  if (process.env.NODE_ENV !== 'production' || process.env.TECHNICIAN_SECURITY_HOLDS_DEV_RELEASE !== '1')
    throw new Error('Technician security holds migration requires explicit DEV release flag');

  const db = await dataSource.initialize();
  const runner = db.createQueryRunner();
  await runner.connect();
  try {
    await runner.startTransaction();
    await runner.query("SELECT pg_advisory_xact_lock(hashtext('fixhome-technician-security-holds-v1'))");
    const migration = new TechnicianSecurityHolds1799000000000();
    const applied: Array<{ name: string }> = await runner.query('SELECT name FROM public.migrations WHERE name=$1', [migration.name]);
    if (!applied.length) {
      // Idempotent DDL (IF NOT EXISTS, DROP/ADD of the one check, ON CONFLICT DO NOTHING for the key).
      await migration.up(runner);
      await runner.query('INSERT INTO public.migrations(timestamp,name) VALUES ($1,$2)', [1799000000000, migration.name]);
    }
    const tables = ['technician_security_holds', 'technician_sandbox_ledger_entries'];
    const [verified] = await runner.query(`SELECT
      (SELECT count(*)::int FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname='public' AND c.relname = ANY($1::text[]) AND c.relrowsecurity) AS rls_tables,
      (SELECT count(*)::int FROM pg_indexes WHERE schemaname='public'
         AND indexname IN ('uq_technician_security_holds_active', 'ix_technician_security_reserves_hold')) AS indexes,
      (SELECT count(*)::int FROM information_schema.columns WHERE table_schema='public'
         AND table_name='technician_security_reserves' AND column_name='hold_id' AND is_nullable='YES') AS hold_column,
      (SELECT count(*)::int FROM system_configs WHERE key='technician.cooperation_reserve_sandbox') AS configs,
      (SELECT count(*)::int FROM system_configs WHERE key='technician.cooperation_reserve_live' AND value <> 'off') AS live_on,
      (SELECT count(*)::int FROM pg_roles r, unnest($1::text[]) t
         WHERE r.rolname IN ('anon', 'authenticated')
           AND (has_table_privilege(r.oid, 'public.' || t, 'SELECT') OR has_table_privilege(r.oid, 'public.' || t, 'INSERT'))) AS api_grants`,
      [tables]);
    if (verified?.rls_tables !== 2 || verified?.indexes !== 2 || verified?.hold_column !== 1 || verified?.configs !== 1
      || verified?.live_on !== 0 || verified?.api_grants !== 0)
      throw new Error('Technician security holds schema verification failed');
    await runner.commitTransaction();
    console.info('Technician security holds DEV migration applied/verified');
  } catch (error) {
    if (runner.isTransactionActive) await runner.rollbackTransaction();
    throw error;
  } finally {
    await runner.release();
    await db.destroy();
  }
}
void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'Technician security holds DEV release failed');
  process.exitCode = 1;
});
