/** Dedicated DEV one-off migration (request 27/12/2026): booking draft cards in the support chat; runs before the KYC/cash gates, which refuse unknown pending migrations. */
import 'reflect-metadata';
import dataSource from './data-source';
import { AssistedDraftChat1799600000000 } from './migrations/1799600000000-AssistedDraftChat';

async function main(): Promise<void> {
  if (process.env.NODE_ENV !== 'production' || process.env.ASSISTED_DRAFT_CHAT_DEV_RELEASE !== '1')
    throw new Error('Assisted draft chat migration requires explicit DEV release flag');

  const db = await dataSource.initialize();
  const runner = db.createQueryRunner();
  await runner.connect();
  try {
    await runner.startTransaction();
    await runner.query("SELECT pg_advisory_xact_lock(hashtext('fixhome-assisted-draft-chat-v1'))");
    const migration = new AssistedDraftChat1799600000000();
    const applied: Array<{ name: string }> = await runner.query('SELECT name FROM public.migrations WHERE name=$1', [migration.name]);
    if (!applied.length) {
      // Idempotent: IF NOT EXISTS / ON CONFLICT keep what a partial earlier run added.
      await migration.up(runner);
      await runner.query('INSERT INTO public.migrations(timestamp,name) VALUES ($1,$2)', [1799600000000, migration.name]);
    }
    const [granted] = await runner.query(
      `SELECT count(*)::int AS n FROM role_permissions rp JOIN roles r ON r.id = rp.role_id JOIN permissions p ON p.id = rp.permission_id
        WHERE p.code = 'booking:draft_assist' AND r.code = 'service_manager'`,
    );
    const [column] = await runner.query(
      `SELECT count(*)::int AS n FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'support_case_messages' AND column_name = 'assisted_draft_id'`,
    );
    if (granted?.n !== 1 || column?.n !== 1) throw new Error('Assisted draft chat verification failed');
    await runner.commitTransaction();
    console.info('Assisted draft chat DEV migration applied/verified');
  } catch (error) {
    if (runner.isTransactionActive) await runner.rollbackTransaction();
    throw error;
  } finally {
    await runner.release();
    await db.destroy();
  }
}
void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'Assisted draft chat DEV release failed');
  process.exitCode = 1;
});
