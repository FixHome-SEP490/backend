/** Dedicated DEV one-off migration (V6 CHAT-01), runs before the KYC/W3/cash gates (they refuse unknown pending migrations). */
import 'reflect-metadata';
import dataSource from './data-source';
import { SupportChatReadMessageId1798900000000 } from './migrations/1798900000000-SupportChatReadMessageId';

async function main(): Promise<void> {
  if (process.env.NODE_ENV !== 'production' || process.env.SUPPORT_CHAT_READ_MESSAGE_DEV_RELEASE !== '1')
    throw new Error('Support chat read message migration requires explicit DEV release flag');

  const db = await dataSource.initialize();
  const runner = db.createQueryRunner();
  await runner.connect();
  try {
    await runner.startTransaction();
    await runner.query("SELECT pg_advisory_xact_lock(hashtext('fixhome-support-chat-read-message-v1'))");
    const migration = new SupportChatReadMessageId1798900000000();
    const applied: Array<{ name: string }> = await runner.query('SELECT name FROM public.migrations WHERE name=$1', [migration.name]);
    if (!applied.length) {
      // Idempotent: ADD COLUMN IF NOT EXISTS.
      await migration.up(runner);
      await runner.query('INSERT INTO public.migrations(timestamp,name) VALUES ($1,$2)', [1798900000000, migration.name]);
    }
    const [verified] = await runner.query(`SELECT
      (SELECT is_nullable FROM information_schema.columns WHERE table_schema='public'
         AND table_name='support_case_chat_reads' AND column_name='last_read_message_id') AS nullable,
      (SELECT data_type FROM information_schema.columns WHERE table_schema='public'
         AND table_name='support_case_chat_reads' AND column_name='last_read_message_id') AS type`);
    if (verified?.nullable !== 'YES' || verified?.type !== 'uuid')
      throw new Error('Support chat read message schema verification failed');
    await runner.commitTransaction();
    console.info('Support chat read message DEV migration applied/verified');
  } catch (error) {
    if (runner.isTransactionActive) await runner.rollbackTransaction();
    throw error;
  } finally {
    await runner.release();
    await db.destroy();
  }
}
void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'Support chat read message DEV release failed');
  process.exitCode = 1;
});
