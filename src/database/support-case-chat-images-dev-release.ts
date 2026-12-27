/** Dedicated DEV one-off migration (SM UAT 27/12/2026): photos in the support chat; runs before the KYC/cash gates, which refuse unknown pending migrations. */
import 'reflect-metadata';
import dataSource from './data-source';
import { SupportCaseChatImages1799800000000 } from './migrations/1799800000000-SupportCaseChatImages';

async function main(): Promise<void> {
  if (process.env.NODE_ENV !== 'production' || process.env.SUPPORT_CASE_CHAT_IMAGES_DEV_RELEASE !== '1')
    throw new Error('Support chat images migration requires explicit DEV release flag');

  const db = await dataSource.initialize();
  const runner = db.createQueryRunner();
  await runner.connect();
  try {
    await runner.startTransaction();
    await runner.query("SELECT pg_advisory_xact_lock(hashtext('fixhome-support-case-chat-images-v1'))");
    const migration = new SupportCaseChatImages1799800000000();
    const applied: Array<{ name: string }> = await runner.query('SELECT name FROM public.migrations WHERE name=$1', [migration.name]);
    if (!applied.length) {
      // Idempotent: IF NOT EXISTS keeps what a partial earlier run added.
      await migration.up(runner);
      await runner.query('INSERT INTO public.migrations(timestamp,name) VALUES ($1,$2)', [1799800000000, migration.name]);
    }
    const [columns] = await runner.query(
      `SELECT count(*)::int AS n FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'support_case_messages'
          AND column_name IN ('attachment_kind', 'attachment_ref', 'attachment_mime', 'attachment_size')`,
    );
    const [check] = await runner.query(
      `SELECT count(*)::int AS n FROM pg_constraint
        WHERE conrelid = 'public.support_case_messages'::regclass AND conname = 'ck_support_case_messages_attachment'`,
    );
    if (columns?.n !== 4 || check?.n !== 1) throw new Error('Support chat images verification failed');
    await runner.commitTransaction();
    console.info('Support chat images DEV migration applied/verified');
  } catch (error) {
    if (runner.isTransactionActive) await runner.rollbackTransaction();
    throw error;
  } finally {
    await runner.release();
    await db.destroy();
  }
}
void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'Support chat images DEV release failed');
  process.exitCode = 1;
});
