import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * C06 (SM R2 18/12/2026): a customer or technician opens a follow-up case on a closed one. One nullable column that
 * points at the closed case, and a partial unique index that keeps at most one open follow-up per author and parent
 * case even under concurrent requests. Existing rows keep NULL; nothing else changes.
 */
export class SupportCaseParent1798300000000 implements MigrationInterface {
  name = 'SupportCaseParent1798300000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE support_cases ADD COLUMN parent_case_id uuid NULL REFERENCES support_cases(id);
      CREATE INDEX ix_support_cases_parent ON support_cases (parent_case_id) WHERE parent_case_id IS NOT NULL;
      CREATE UNIQUE INDEX uq_support_cases_open_follow_up ON support_cases (parent_case_id, created_by_user_id)
        WHERE parent_case_id IS NOT NULL AND status IN ('open', 'in_review');
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM support_cases WHERE parent_case_id IS NOT NULL) THEN
          RAISE EXCEPTION 'Follow-up cases exist; rollback requires a reviewed forward migration';
        END IF;
      END $$;
      DROP INDEX uq_support_cases_open_follow_up;
      DROP INDEX ix_support_cases_parent;
      ALTER TABLE support_cases DROP COLUMN parent_case_id;
    `);
  }
}
