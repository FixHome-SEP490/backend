import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * A01 (SM R2 18/12/2026): every successful manager intake keeps a receipt, request id -> case, whether it created
 * the case or reused the one already open. A replay of the same command returns the same case, also after the case
 * closed. One new table only; support_cases.request_id stays for older cases. Row level security is on with no
 * policy, so the Supabase Data API roles see nothing.
 */
export class SupportCaseIntakeReceipts1797800000000 implements MigrationInterface {
  name = 'SupportCaseIntakeReceipts1797800000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE support_case_intake_receipts (
        request_id uuid NOT NULL CONSTRAINT pk_support_case_intake_receipts PRIMARY KEY,
        case_id uuid NOT NULL REFERENCES support_cases(id) ON DELETE CASCADE,
        actor_user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        service_order_id uuid NOT NULL,
        case_type varchar(64) NOT NULL,
        contact_source varchar(32) NOT NULL CONSTRAINT ck_support_case_intake_receipts_source
          CHECK (contact_source IN ('customer_call', 'technician_call', 'manager_initiated', 'other')),
        outcome varchar(16) NOT NULL CONSTRAINT ck_support_case_intake_receipts_outcome CHECK (outcome IN ('created', 'open_case')),
        created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX ix_support_case_intake_receipts_case ON support_case_intake_receipts (case_id);

      ALTER TABLE support_case_intake_receipts ENABLE ROW LEVEL SECURITY;
      REVOKE ALL ON support_case_intake_receipts FROM PUBLIC;
      DO $$ DECLARE role_name text; BEGIN FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated'] LOOP
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
          EXECUTE format('REVOKE ALL ON support_case_intake_receipts FROM %I', role_name);
        END IF;
      END LOOP; END $$;
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM support_case_intake_receipts) THEN
          RAISE EXCEPTION 'Support case intake receipts exist; rollback requires a reviewed forward migration';
        END IF;
      END $$;
      DROP TABLE support_case_intake_receipts;
    `);
  }
}
