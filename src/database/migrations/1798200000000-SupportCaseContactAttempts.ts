import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * C05 (SM R2 18/12/2026): the owner of a support case records each call to the customer or the technician and,
 * when asked, the agreed callback time. One new append-only table; nothing existing changes. Row level security is
 * on with no policy, so the Supabase Data API roles see nothing.
 */
export class SupportCaseContactAttempts1798200000000 implements MigrationInterface {
  name = 'SupportCaseContactAttempts1798200000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE support_case_contact_attempts (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        case_id uuid NOT NULL REFERENCES support_cases(id) ON DELETE CASCADE,
        party varchar(16) NOT NULL CONSTRAINT ck_support_case_contact_attempts_party CHECK (party IN ('customer', 'technician')),
        outcome varchar(24) NOT NULL CONSTRAINT ck_support_case_contact_attempts_outcome
          CHECK (outcome IN ('REACHED', 'NO_ANSWER', 'BUSY', 'WRONG_NUMBER', 'CALLBACK_REQUESTED')),
        callback_at timestamptz NULL,
        note varchar(500) NULL,
        recorded_by uuid NOT NULL REFERENCES users(id),
        recorded_at timestamptz NOT NULL DEFAULT now(),
        command_id uuid NOT NULL CONSTRAINT uq_support_case_contact_attempts_command UNIQUE,
        command_fingerprint char(64) NOT NULL,
        CONSTRAINT ck_support_case_contact_attempts_callback
          CHECK ((outcome = 'CALLBACK_REQUESTED') = (callback_at IS NOT NULL))
      );
      CREATE INDEX ix_support_case_contact_attempts_case ON support_case_contact_attempts (case_id, recorded_at DESC);

      ALTER TABLE support_case_contact_attempts ENABLE ROW LEVEL SECURITY;
      REVOKE ALL ON support_case_contact_attempts FROM PUBLIC;
      DO $$ DECLARE role_name text; BEGIN FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated'] LOOP
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
          EXECUTE format('REVOKE ALL ON support_case_contact_attempts FROM %I', role_name);
        END IF;
      END LOOP; END $$;
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM support_case_contact_attempts) THEN
          RAISE EXCEPTION 'Contact attempts exist; rollback requires a reviewed forward migration';
        END IF;
      END $$;
      DROP TABLE support_case_contact_attempts;
    `);
  }
}
