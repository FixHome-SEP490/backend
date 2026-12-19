import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * D02 (SM R2 18/12/2026): an admin answers an escalated support case; the service manager still closes it. One new
 * table (one answer per escalation audit, RLS on with no policy, Data API roles revoked) and one new permission,
 * support:admin_respond, granted to the admin role only. The grant is idempotent; down removes exactly that permission.
 */
export class SupportCaseAdminResponses1798500000000 implements MigrationInterface {
  name = 'SupportCaseAdminResponses1798500000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE support_case_admin_responses (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        case_id uuid NOT NULL REFERENCES support_cases(id) ON DELETE CASCADE,
        escalation_audit_id uuid NOT NULL CONSTRAINT uq_support_case_admin_responses_escalation UNIQUE,
        admin_id uuid NOT NULL REFERENCES users(id),
        conclusion varchar(32) NOT NULL
          CONSTRAINT ck_support_case_admin_responses_conclusion CHECK (conclusion IN ('SUPPORT_MANAGER_PLAN','REJECT_REQUEST','NEED_MORE_INFO')),
        note varchar(2000) NOT NULL CONSTRAINT ck_support_case_admin_responses_note CHECK (length(btrim(note)) BETWEEN 10 AND 2000),
        command_id uuid NOT NULL CONSTRAINT uq_support_case_admin_responses_command UNIQUE,
        command_fingerprint char(64) NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX ix_support_case_admin_responses_case ON support_case_admin_responses (case_id, created_at);

      ALTER TABLE support_case_admin_responses ENABLE ROW LEVEL SECURITY;
      REVOKE ALL ON support_case_admin_responses FROM PUBLIC;
      DO $$ DECLARE role_name text; BEGIN FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated'] LOOP
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
          EXECUTE format('REVOKE ALL ON support_case_admin_responses FROM %I', role_name);
        END IF;
      END LOOP; END $$;

      INSERT INTO permissions (code, resource, action, description)
        VALUES ('support:admin_respond', 'support', 'admin_respond', 'Answer an escalated support case')
        ON CONFLICT (code) DO NOTHING;
      INSERT INTO role_permissions (role_id, permission_id)
        SELECT r.id, p.id FROM roles r CROSS JOIN permissions p
        WHERE r.code = 'admin' AND p.code = 'support:admin_respond'
        ON CONFLICT DO NOTHING;
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM support_case_admin_responses) THEN
          RAISE EXCEPTION 'Admin responses exist; rollback requires a reviewed forward migration';
        END IF;
      END $$;
      DELETE FROM role_permissions WHERE permission_id IN (SELECT id FROM permissions WHERE code = 'support:admin_respond');
      DELETE FROM permissions WHERE code = 'support:admin_respond';
      DROP TABLE support_case_admin_responses;
    `);
  }
}
