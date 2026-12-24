/** Dedicated DEV one-off migration (D4, SM UAT closure 23/12/2026): the two contact reveal permissions; runs before the KYC/cash gates, which refuse unknown pending migrations. */
import 'reflect-metadata';
import dataSource from './data-source';
import { ContactRevealPermissions1799200000008 } from './migrations/1799200000008-ContactRevealPermissions';

async function main(): Promise<void> {
  if (process.env.NODE_ENV !== 'production' || process.env.CONTACT_REVEAL_PERMISSIONS_DEV_RELEASE !== '1')
    throw new Error('Contact reveal permissions migration requires explicit DEV release flag');

  const db = await dataSource.initialize();
  const runner = db.createQueryRunner();
  await runner.connect();
  try {
    await runner.startTransaction();
    await runner.query("SELECT pg_advisory_xact_lock(hashtext('fixhome-contact-reveal-permissions-v1'))");
    const migration = new ContactRevealPermissions1799200000008();
    const applied: Array<{ name: string }> = await runner.query('SELECT name FROM public.migrations WHERE name=$1', [migration.name]);
    if (!applied.length) {
      // Idempotent: IF NOT EXISTS / ON CONFLICT keep what a partial earlier run added.
      await migration.up(runner);
      await runner.query('INSERT INTO public.migrations(timestamp,name) VALUES ($1,$2)', [1799200000008, migration.name]);
    }
    const [granted] = await runner.query(
      `SELECT count(DISTINCT p.code)::int AS codes, count(rp.role_id)::int AS grants
         FROM permissions p LEFT JOIN role_permissions rp ON rp.permission_id = p.id
        WHERE p.code IN ('user:reveal_customer_contact', 'user:reveal_technician_contact')`,
    );
    if (granted?.codes !== 2 || granted?.grants !== 0) throw new Error('Contact reveal permissions verification failed');
    await runner.commitTransaction();
    console.info('Contact reveal permissions DEV migration applied/verified');
  } catch (error) {
    if (runner.isTransactionActive) await runner.rollbackTransaction();
    throw error;
  } finally {
    await runner.release();
    await db.destroy();
  }
}
void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'Contact reveal permissions DEV release failed');
  process.exitCode = 1;
});
