import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * request 27/12/2026: a service manager prepares a booking draft and sends it as a card in the support chat.
 * - support_case_messages.assisted_draft_id: the draft a message carries (additive, nullable).
 * - booking:draft_assist becomes a default of the service manager role; an account switched off by an admin stays off.
 */
export class AssistedDraftChat1799600000000 implements MigrationInterface {
  name = 'AssistedDraftChat1799600000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE support_case_messages ADD COLUMN IF NOT EXISTS assisted_draft_id uuid
        REFERENCES assisted_booking_drafts(id) ON DELETE SET NULL;
      CREATE INDEX IF NOT EXISTS ix_support_case_messages_assisted_draft
        ON support_case_messages (assisted_draft_id) WHERE assisted_draft_id IS NOT NULL;
      INSERT INTO permissions (code, resource, action, description) VALUES
        ('booking:draft_assist', 'booking', 'draft_assist', 'Prepare a booking draft for the customer of a support case')
        ON CONFLICT (code) DO NOTHING;
      INSERT INTO role_permissions (role_id, permission_id)
        SELECT r.id, p.id FROM roles r CROSS JOIN permissions p
        WHERE r.code = 'service_manager' AND p.code = 'booking:draft_assist'
        ON CONFLICT DO NOTHING;
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DELETE FROM role_permissions WHERE permission_id IN (SELECT id FROM permissions WHERE code = 'booking:draft_assist');
      DELETE FROM permissions WHERE code = 'booking:draft_assist';
      DROP INDEX IF EXISTS ix_support_case_messages_assisted_draft;
      ALTER TABLE support_case_messages DROP COLUMN IF EXISTS assisted_draft_id;
    `);
  }
}
