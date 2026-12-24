/** Dedicated DEV one-off migration (PO 24/12/2026): refund approval moves to the admin role; runs before the KYC/cash gates, which refuse unknown pending migrations. */
import 'reflect-metadata';
import dataSource from './data-source';
import { RefundAdminApproval1799200000007 } from './migrations/1799200000007-RefundAdminApproval';

async function main(): Promise<void> {
  if (process.env.NODE_ENV !== 'production' || process.env.REFUND_ADMIN_APPROVAL_DEV_RELEASE !== '1')
    throw new Error('Refund admin approval migration requires explicit DEV release flag');

  const db = await dataSource.initialize();
  const runner = db.createQueryRunner();
  await runner.connect();
  try {
    await runner.startTransaction();
    await runner.query("SELECT pg_advisory_xact_lock(hashtext('fixhome-refund-admin-approval-v1'))");
    const migration = new RefundAdminApproval1799200000007();
    const applied: Array<{ name: string }> = await runner.query('SELECT name FROM public.migrations WHERE name=$1', [migration.name]);
    if (!applied.length) {
      // Idempotent: IF NOT EXISTS / ON CONFLICT keep what a partial earlier run added.
      await migration.up(runner);
      await runner.query('INSERT INTO public.migrations(timestamp,name) VALUES ($1,$2)', [1799200000007, migration.name]);
    }
    const [granted] = await runner.query(
      `SELECT count(*) FILTER (WHERE r.code = 'admin')::int AS admin, count(*) FILTER (WHERE r.code <> 'admin')::int AS other
         FROM role_permissions rp JOIN roles r ON r.id = rp.role_id JOIN permissions p ON p.id = rp.permission_id
        WHERE p.code = 'refund:approve'`,
    );
    if (granted?.admin !== 1 || granted?.other !== 0) throw new Error('Refund admin approval verification failed');
    await runner.commitTransaction();
    console.info('Refund admin approval DEV migration applied/verified');
  } catch (error) {
    if (runner.isTransactionActive) await runner.rollbackTransaction();
    throw error;
  } finally {
    await runner.release();
    await db.destroy();
  }
}
void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'Refund admin approval DEV release failed');
  process.exitCode = 1;
});
