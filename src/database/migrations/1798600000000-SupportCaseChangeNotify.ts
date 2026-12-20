import { MigrationInterface, QueryRunner } from 'typeorm';

const tables = [
  'support_cases', 'support_case_messages', 'support_case_chat_reads',
  'support_case_rebook_proposals', 'support_case_safety_pauses',
  'support_case_admin_responses', 'support_case_contact_attempts',
];

/** NOTIFY is delivered only after commit. Never put case content or participant data in its payload. */
export class SupportCaseChangeNotify1798600000000 implements MigrationInterface {
  name = 'SupportCaseChangeNotify1798600000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE FUNCTION fixhome_support_case_changed() RETURNS trigger
      LANGUAGE plpgsql AS $$
      DECLARE case_key uuid;
      BEGIN
        IF TG_TABLE_NAME = 'support_cases' THEN case_key := NEW.id;
        ELSE case_key := NEW.case_id;
        END IF;
        PERFORM pg_notify('fixhome_changes', json_build_object('t', 'support_cases', 'id', case_key)::text);
        RETURN NEW;
      END $$;
      REVOKE ALL ON FUNCTION fixhome_support_case_changed() FROM PUBLIC;
    `);
    for (const table of tables) {
      await queryRunner.query(`CREATE TRIGGER support_case_changed AFTER INSERT OR UPDATE ON ${table}
        FOR EACH ROW EXECUTE FUNCTION fixhome_support_case_changed()`);
    }
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    for (const table of tables) {
      await queryRunner.query(`DROP TRIGGER support_case_changed ON ${table}`);
    }
    await queryRunner.query('DROP FUNCTION fixhome_support_case_changed()');
  }
}
