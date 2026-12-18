import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * B01/B03 (SM R2 18/12/2026): a manager proposes a rebook on a support case and the customer accepts or declines it
 * before the order changes. One new table and one nullable support_cases column (the single new order of the rebook,
 * linked when the new technician accepts). Nothing existing changes. Row level security is on with no policy, so the
 * Supabase Data API roles see nothing.
 */
export class SupportCaseRebookProposals1797900000000 implements MigrationInterface {
  name = 'SupportCaseRebookProposals1797900000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE support_case_rebook_proposals (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        case_id uuid NOT NULL REFERENCES support_cases(id) ON DELETE CASCADE,
        service_order_id uuid NOT NULL REFERENCES service_orders(id),
        booking_id uuid NOT NULL REFERENCES bookings(id),
        customer_id uuid NOT NULL REFERENCES users(id),
        previous_technician_id uuid NOT NULL REFERENCES users(id),
        status varchar(16) NOT NULL CONSTRAINT ck_support_case_rebook_proposals_status
          CHECK (status IN ('PENDING', 'ACCEPTED', 'DECLINED', 'INVALIDATED')),
        version int NOT NULL DEFAULT 1 CONSTRAINT ck_support_case_rebook_proposals_version CHECK (version >= 1),
        public_reason varchar(500) NOT NULL,
        proposed_by uuid NOT NULL REFERENCES users(id),
        proposed_at timestamptz NOT NULL DEFAULT now(),
        propose_command_id uuid NOT NULL CONSTRAINT uq_support_case_rebook_proposals_propose UNIQUE,
        propose_fingerprint char(64) NOT NULL,
        decided_by uuid NULL REFERENCES users(id),
        decided_at timestamptz NULL,
        decision_command_id uuid NULL CONSTRAINT uq_support_case_rebook_proposals_decision UNIQUE,
        decision_fingerprint char(64) NULL,
        decline_note varchar(500) NULL,
        invalidated_reason varchar(32) NULL CONSTRAINT ck_support_case_rebook_proposals_invalidated
          CHECK (invalidated_reason IS NULL OR invalidated_reason IN ('MANAGER_WITHDREW', 'CASE_CLOSED')),
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE UNIQUE INDEX uq_support_case_rebook_proposals_pending ON support_case_rebook_proposals (case_id) WHERE status = 'PENDING';
      CREATE UNIQUE INDEX uq_support_case_rebook_proposals_accepted ON support_case_rebook_proposals (case_id) WHERE status = 'ACCEPTED';
      CREATE INDEX ix_support_case_rebook_proposals_booking ON support_case_rebook_proposals (booking_id);

      ALTER TABLE support_cases ADD COLUMN rebook_service_order_id uuid NULL REFERENCES service_orders(id);

      ALTER TABLE support_case_rebook_proposals ENABLE ROW LEVEL SECURITY;
      REVOKE ALL ON support_case_rebook_proposals FROM PUBLIC;
      DO $$ DECLARE role_name text; BEGIN FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated'] LOOP
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
          EXECUTE format('REVOKE ALL ON support_case_rebook_proposals FROM %I', role_name);
        END IF;
      END LOOP; END $$;
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM support_case_rebook_proposals) OR EXISTS (SELECT 1 FROM support_cases WHERE rebook_service_order_id IS NOT NULL) THEN
          RAISE EXCEPTION 'Rebook proposals exist; rollback requires a reviewed forward migration';
        END IF;
      END $$;
      ALTER TABLE support_cases DROP COLUMN rebook_service_order_id;
      DROP TABLE support_case_rebook_proposals;
    `);
  }
}
