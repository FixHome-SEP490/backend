import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * QD-01 (SM 18/12/2026): a service manager opens or reuses a support case from an order when a customer or
 * technician calls. Records how the contact came in and the client's command id, so a retried request returns
 * the case it already created. Additive only; existing rows keep NULL.
 */
export class SupportCaseManagerIntake1797600000000 implements MigrationInterface {
  name = 'SupportCaseManagerIntake1797600000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE support_cases
        ADD COLUMN contact_source varchar(32) NULL,
        ADD COLUMN request_id uuid NULL;
      ALTER TABLE support_cases ADD CONSTRAINT ck_support_cases_contact_source
        CHECK (contact_source IS NULL OR contact_source IN ('customer_call', 'technician_call', 'manager_initiated', 'other'));
      CREATE UNIQUE INDEX uq_support_cases_request_id ON support_cases (request_id) WHERE request_id IS NOT NULL;
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM support_cases WHERE request_id IS NOT NULL OR contact_source IS NOT NULL) THEN
          RAISE EXCEPTION 'Manager-opened support cases exist; rollback requires a reviewed forward migration';
        END IF;
      END $$;
      DROP INDEX uq_support_cases_request_id;
      ALTER TABLE support_cases DROP CONSTRAINT ck_support_cases_contact_source;
      ALTER TABLE support_cases DROP COLUMN request_id, DROP COLUMN contact_source;
    `);
  }
}
