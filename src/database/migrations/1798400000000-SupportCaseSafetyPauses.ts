import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * D01 (SM R2 18/12/2026): the owner of a support case pauses the completion of its order for safety. One new table;
 * a partial unique index keeps one pause in force per order. Nothing existing changes. Row level security is on with
 * no policy, so the Supabase Data API roles see nothing.
 */
export class SupportCaseSafetyPauses1798400000000 implements MigrationInterface {
  name = 'SupportCaseSafetyPauses1798400000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE support_case_safety_pauses (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        case_id uuid NOT NULL REFERENCES support_cases(id) ON DELETE CASCADE,
        service_order_id uuid NOT NULL REFERENCES service_orders(id),
        reason varchar(500) NOT NULL,
        paused_by uuid NOT NULL REFERENCES users(id),
        paused_at timestamptz NOT NULL DEFAULT now(),
        pause_command_id uuid NOT NULL CONSTRAINT uq_support_case_safety_pauses_pause UNIQUE,
        pause_fingerprint char(64) NOT NULL,
        released_by uuid NULL REFERENCES users(id),
        released_at timestamptz NULL,
        release_reason varchar(500) NULL,
        release_command_id uuid NULL CONSTRAINT uq_support_case_safety_pauses_release UNIQUE,
        release_fingerprint char(64) NULL,
        CONSTRAINT ck_support_case_safety_pauses_release CHECK (
          (released_at IS NULL AND released_by IS NULL AND release_reason IS NULL AND release_command_id IS NULL AND release_fingerprint IS NULL)
          OR (released_at IS NOT NULL AND released_by IS NOT NULL AND release_reason IS NOT NULL AND release_command_id IS NOT NULL
            AND release_fingerprint IS NOT NULL))
      );
      CREATE UNIQUE INDEX uq_support_case_safety_pauses_active ON support_case_safety_pauses (service_order_id) WHERE released_at IS NULL;
      CREATE INDEX ix_support_case_safety_pauses_case ON support_case_safety_pauses (case_id);

      ALTER TABLE support_case_safety_pauses ENABLE ROW LEVEL SECURITY;
      REVOKE ALL ON support_case_safety_pauses FROM PUBLIC;
      DO $$ DECLARE role_name text; BEGIN FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated'] LOOP
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
          EXECUTE format('REVOKE ALL ON support_case_safety_pauses FROM %I', role_name);
        END IF;
      END LOOP; END $$;
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM support_case_safety_pauses) THEN
          RAISE EXCEPTION 'Safety pauses exist; rollback requires a reviewed forward migration';
        END IF;
      END $$;
      DROP TABLE support_case_safety_pauses;
    `);
  }
}
