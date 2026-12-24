import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * N01 + L03 (SM UAT closure 23/12/2026, DECISIONS_R4 E9): one additive scope on support_cases for the two case kinds
 * that have no order flow of their own.
 *  - `general`: a customer or technician asks for help with no booking or order (case_type stays 'other', because the
 *    deployed Web and installed apps throw on an unknown case type); it carries a category.
 *  - `historical_appeal`: a technician who no longer holds a cancelled order appeals it (case_type stays
 *    'cancellation_review'); never a customer party, never a booking (E7), at most one open per order and technician.
 * Both are created with a request id and a request fingerprint, so a replay is recognised by the database row itself.
 * No new table, no new enum value, no new permission (E1). Existing rows keep NULL and are unchanged.
 */
export class SupportCaseScope1799200000002 implements MigrationInterface {
  name = 'SupportCaseScope1799200000002';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE support_cases
        ADD COLUMN IF NOT EXISTS case_scope varchar(24) NULL,
        ADD COLUMN IF NOT EXISTS support_category varchar(32) NULL,
        ADD COLUMN IF NOT EXISTS request_fingerprint char(64) NULL;
      ALTER TABLE support_cases DROP CONSTRAINT IF EXISTS ck_support_cases_case_scope;
      ALTER TABLE support_cases ADD CONSTRAINT ck_support_cases_case_scope
        CHECK (case_scope IS NULL OR case_scope IN ('general', 'historical_appeal'));
      ALTER TABLE support_cases DROP CONSTRAINT IF EXISTS ck_support_cases_support_category;
      ALTER TABLE support_cases ADD CONSTRAINT ck_support_cases_support_category CHECK (
        (case_scope IS DISTINCT FROM 'general' AND support_category IS NULL)
        OR (case_scope = 'general' AND support_category IN ('account_login', 'profile_kyc', 'app_issue', 'wallet_payment', 'booking_help', 'other')));
      ALTER TABLE support_cases DROP CONSTRAINT IF EXISTS ck_support_cases_general_shape;
      ALTER TABLE support_cases ADD CONSTRAINT ck_support_cases_general_shape CHECK (case_scope IS DISTINCT FROM 'general' OR (
        case_type = 'other' AND booking_id IS NULL AND service_order_id IS NULL AND num_nonnulls(customer_id, technician_id) <= 1
        AND request_id IS NOT NULL AND request_fingerprint IS NOT NULL AND request_intent IS NULL AND hold_completion = false
        AND rebook_service_order_id IS NULL AND interruption_command_id IS NULL AND reason_class IS NULL AND parent_case_id IS NULL));
      ALTER TABLE support_cases DROP CONSTRAINT IF EXISTS ck_support_cases_appeal_shape;
      ALTER TABLE support_cases ADD CONSTRAINT ck_support_cases_appeal_shape CHECK (case_scope IS DISTINCT FROM 'historical_appeal' OR (
        case_type = 'cancellation_review' AND customer_id IS NULL AND booking_id IS NULL AND service_order_id IS NOT NULL
        AND request_id IS NOT NULL AND request_fingerprint IS NOT NULL AND request_intent IS NULL AND hold_completion = false
        AND rebook_service_order_id IS NULL AND interruption_command_id IS NULL AND parent_case_id IS NULL));
      CREATE INDEX IF NOT EXISTS ix_support_cases_general_owner ON support_cases (created_by_user_id, status)
        WHERE case_scope = 'general';
      CREATE UNIQUE INDEX IF NOT EXISTS uq_support_cases_open_historical_appeal ON support_cases (service_order_id, technician_id)
        WHERE case_scope = 'historical_appeal' AND status IN ('open', 'in_review');
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM support_cases WHERE case_scope IS NOT NULL) THEN
          RAISE EXCEPTION 'General or appeal support cases exist; rollback requires a reviewed forward migration';
        END IF;
      END $$;
      DROP INDEX IF EXISTS uq_support_cases_open_historical_appeal;
      DROP INDEX IF EXISTS ix_support_cases_general_owner;
      ALTER TABLE support_cases DROP CONSTRAINT IF EXISTS ck_support_cases_appeal_shape;
      ALTER TABLE support_cases DROP CONSTRAINT IF EXISTS ck_support_cases_general_shape;
      ALTER TABLE support_cases DROP CONSTRAINT IF EXISTS ck_support_cases_support_category;
      ALTER TABLE support_cases DROP CONSTRAINT IF EXISTS ck_support_cases_case_scope;
      ALTER TABLE support_cases DROP COLUMN IF EXISTS request_fingerprint;
      ALTER TABLE support_cases DROP COLUMN IF EXISTS support_category;
      ALTER TABLE support_cases DROP COLUMN IF EXISTS case_scope;
    `);
  }
}
