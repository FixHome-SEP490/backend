import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * V6 CHAT-01: the read cursor of a support case thread becomes the pair (last_read_at, last_read_message_id), the same
 * order the thread is listed in (created_at, id). Two messages with the same timestamp no longer leave or join the badge
 * together. One nullable column, nothing else changes: NULL means "everything at or before last_read_at" (old rows and
 * older apps that send no throughMessageId).
 */
export class SupportChatReadMessageId1798900000000 implements MigrationInterface {
  name = 'SupportChatReadMessageId1798900000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('ALTER TABLE support_case_chat_reads ADD COLUMN IF NOT EXISTS last_read_message_id uuid NULL');
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('ALTER TABLE support_case_chat_reads DROP COLUMN IF EXISTS last_read_message_id');
  }
}
