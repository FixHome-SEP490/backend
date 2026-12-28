/** Dedicated DEV one-off migrations (V3 C technician cooperation), run before the KYC preflight (it refuses unknown pending migrations). */
import 'reflect-metadata';
import dataSource from './data-source';
import { TechnicianCooperation1798800000000 } from './migrations/1798800000000-TechnicianCooperation';
import { TechnicianCooperationConfig1798800000001 } from './migrations/1798800000001-TechnicianCooperationConfig';
import { TechnicianCooperationPermissions1798800000002 } from './migrations/1798800000002-TechnicianCooperationPermissions';

const TABLES = ['technician_cooperations', 'technician_exit_previews', 'technician_exit_episodes', 'technician_security_reserves', 'technician_return_requests'];

async function main(): Promise<void> {
  if (process.env.NODE_ENV !== 'production' || process.env.TECHNICIAN_COOPERATION_DEV_RELEASE !== '1')
    throw new Error('Technician cooperation migration requires explicit DEV release flag');

  const db = await dataSource.initialize();
  const runner = db.createQueryRunner();
  await runner.connect();
  try {
    await runner.startTransaction();
    await runner.query("SELECT pg_advisory_xact_lock(hashtext('fixhome-technician-cooperation-v1'))");
    const steps: Array<[number, { name: string; up: (r: typeof runner) => Promise<void> }]> = [
      [1798800000000, new TechnicianCooperation1798800000000()],
      [1798800000001, new TechnicianCooperationConfig1798800000001()],
      [1798800000002, new TechnicianCooperationPermissions1798800000002()],
    ];
    for (const [timestamp, migration] of steps) {
      const applied: Array<{ name: string }> = await runner.query('SELECT name FROM public.migrations WHERE name=$1', [migration.name]);
      if (applied.length) continue;
      // Not idempotent on purpose: a table without a ledger row means someone changed the schema by hand, so stop.
      await migration.up(runner);
      await runner.query('INSERT INTO public.migrations(timestamp,name) VALUES ($1,$2)', [timestamp, migration.name]);
    }
    const [verified] = await runner.query(`SELECT
      (SELECT count(*)::int FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname='public' AND c.relkind='r' AND c.relrowsecurity AND c.relname = ANY($1::text[])) AS rls_tables,
      (SELECT count(*)::int FROM pg_indexes WHERE schemaname='public'
         AND indexname IN ('uq_technician_exit_episodes_open','uq_technician_return_requests_open')) AS indexes,
      (SELECT count(*)::int FROM system_configs WHERE key IN ('technician.cooperation_exit_enabled',
         'wallet.technician_cooperation_security_reserve_vnd','technician.cooperation_reserve_live')) AS configs,
      (SELECT count(*)::int FROM role_permissions rp JOIN roles r ON r.id = rp.role_id JOIN permissions p ON p.id = rp.permission_id
         WHERE (r.code IN ('service_manager','admin') AND p.code = 'technician_cooperation:read')
            OR (r.code = 'service_manager' AND p.code = 'technician_cooperation:decide')) AS grants,
      (SELECT count(*)::int FROM pg_roles r, unnest($1::text[]) t
         WHERE r.rolname IN ('anon','authenticated')
           AND (has_table_privilege(r.oid, 'public.' || t, 'SELECT') OR has_table_privilege(r.oid, 'public.' || t, 'INSERT')
             OR has_table_privilege(r.oid, 'public.' || t, 'UPDATE') OR has_table_privilege(r.oid, 'public.' || t, 'DELETE'))) AS api_grants`,
    [TABLES]);
    if (verified?.rls_tables !== 5 || verified?.indexes !== 2 || verified?.configs !== 3 || verified?.grants !== 3 || verified?.api_grants !== 0)
      throw new Error('Technician cooperation schema verification failed');
    await runner.commitTransaction();
    console.info('Technician cooperation DEV migrations applied/verified');
  } catch (error) {
    if (runner.isTransactionActive) await runner.rollbackTransaction();
    throw error;
  } finally {
    await runner.release();
    await db.destroy();
  }
}
void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'Technician cooperation DEV release failed');
  process.exitCode = 1;
});
