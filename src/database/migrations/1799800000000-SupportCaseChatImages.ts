import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * SM-04 (SM UAT 27/12/2026): one photo per support chat message, kept private like the booking chat photos: the row holds
 * the storage reference and the type and size read from the file's bytes, never a public URL. Photos only, no video.
 * Additive and nullable; it can run again on a table a partial earlier run already changed.
 */
export class SupportCaseChatImages1799800000000 implements MigrationInterface {
  name = 'SupportCaseChatImages1799800000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE support_case_messages
        ADD COLUMN IF NOT EXISTS attachment_kind varchar(10) NULL,
        ADD COLUMN IF NOT EXISTS attachment_ref varchar(500) NULL,
        ADD COLUMN IF NOT EXISTS attachment_mime varchar(30) NULL,
        ADD COLUMN IF NOT EXISTS attachment_size integer NULL;
      ALTER TABLE support_case_messages DROP CONSTRAINT IF EXISTS ck_support_case_messages_attachment;
      ALTER TABLE support_case_messages ADD CONSTRAINT ck_support_case_messages_attachment CHECK (
        (attachment_kind IS NULL AND attachment_ref IS NULL AND attachment_mime IS NULL AND attachment_size IS NULL)
        OR (attachment_kind IS NOT NULL AND attachment_kind = 'image' AND attachment_ref IS NOT NULL
          AND attachment_mime IS NOT NULL AND attachment_mime IN ('image/jpeg', 'image/png', 'image/webp')
          AND attachment_size IS NOT NULL AND attachment_size > 0));
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE support_case_messages DROP CONSTRAINT IF EXISTS ck_support_case_messages_attachment;
      ALTER TABLE support_case_messages
        DROP COLUMN IF EXISTS attachment_size,
        DROP COLUMN IF EXISTS attachment_mime,
        DROP COLUMN IF EXISTS attachment_ref,
        DROP COLUMN IF EXISTS attachment_kind;
    `);
  }
}
