import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * D2 (SM UAT closure 23/12/2026, DECISIONS_R4 D): the service manager in charge of a support case prepares a booking
 * request for that case's customer; only the customer's own accept creates the booking, through the existing create flow.
 * One new table; nothing existing changes, and the customer's personal booking draft is never read or written.
 * The row is never deleted, so the decision key and fingerprint act as the receipt. Row level security is on with no policy.
 */
export class AssistedBookingDrafts1799200000004 implements MigrationInterface {
  name = 'AssistedBookingDrafts1799200000004';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS assisted_booking_drafts (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        case_id uuid NOT NULL REFERENCES support_cases(id),
        customer_id uuid NOT NULL REFERENCES users(id),
        proposed_by uuid NOT NULL REFERENCES users(id),
        status varchar(16) NOT NULL CONSTRAINT ck_assisted_booking_drafts_status
          CHECK (status IN ('PENDING', 'ACCEPTED', 'DECLINED', 'WITHDRAWN', 'EXPIRED', 'INVALIDATED')),
        version int NOT NULL DEFAULT 1 CONSTRAINT ck_assisted_booking_drafts_version CHECK (version >= 1),
        kind varchar(16) NOT NULL CONSTRAINT ck_assisted_booking_drafts_kind CHECK (kind IN ('booking', 'visit_group')),
        request jsonb NOT NULL CONSTRAINT ck_assisted_booking_drafts_request
          CHECK (jsonb_typeof(request) = 'object' AND octet_length(request::text) <= 65536),
        quote jsonb NOT NULL CONSTRAINT ck_assisted_booking_drafts_quote CHECK (jsonb_typeof(quote) = 'object'),
        quote_fingerprint char(64) NOT NULL,
        context_note varchar(500) NULL,
        propose_command_id uuid NOT NULL CONSTRAINT uq_assisted_booking_drafts_propose UNIQUE,
        propose_fingerprint char(64) NOT NULL,
        revise_command_id uuid NULL,
        revise_fingerprint char(64) NULL,
        expires_at timestamptz NOT NULL,
        decided_by uuid NULL REFERENCES users(id),
        decided_at timestamptz NULL,
        decision_operation_key uuid NULL CONSTRAINT uq_assisted_booking_drafts_decision UNIQUE,
        decision_fingerprint char(64) NULL,
        decline_note varchar(500) NULL,
        invalidated_reason varchar(32) NULL,
        booking_id uuid NULL REFERENCES bookings(id),
        visit_group_id uuid NULL REFERENCES visit_groups(id),
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT ck_assisted_booking_drafts_expiry CHECK (expires_at > created_at),
        -- An accepted draft points at exactly the one thing it created; every other state points at nothing.
        CONSTRAINT ck_assisted_booking_drafts_target CHECK (
          (status = 'ACCEPTED' AND ((kind = 'booking' AND booking_id IS NOT NULL AND visit_group_id IS NULL)
            OR (kind = 'visit_group' AND visit_group_id IS NOT NULL AND booking_id IS NULL)))
          OR (status <> 'ACCEPTED' AND booking_id IS NULL AND visit_group_id IS NULL)),
        CONSTRAINT ck_assisted_booking_drafts_decided CHECK (
          (status = 'PENDING' AND decided_at IS NULL AND decision_operation_key IS NULL)
          OR (status <> 'PENDING' AND decided_at IS NOT NULL)),
        -- Only the customer accepts or declines.
        CONSTRAINT ck_assisted_booking_drafts_decider CHECK (
          status NOT IN ('ACCEPTED', 'DECLINED') OR decided_by = customer_id)
      );
      CREATE UNIQUE INDEX IF NOT EXISTS uq_assisted_booking_drafts_pending
        ON assisted_booking_drafts (case_id) WHERE status = 'PENDING';
      CREATE INDEX IF NOT EXISTS ix_assisted_booking_drafts_customer
        ON assisted_booking_drafts (customer_id, status, created_at);
      CREATE INDEX IF NOT EXISTS ix_assisted_booking_drafts_case
        ON assisted_booking_drafts (case_id, created_at);

      ALTER TABLE assisted_booking_drafts ENABLE ROW LEVEL SECURITY;
      REVOKE ALL ON assisted_booking_drafts FROM PUBLIC;
      DO $$ DECLARE role_name text; BEGIN FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated'] LOOP
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
          EXECUTE format('REVOKE ALL ON assisted_booking_drafts FROM %I', role_name);
        END IF;
      END LOOP; END $$;
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DO $$ BEGIN
        IF to_regclass('public.assisted_booking_drafts') IS NOT NULL
          AND EXISTS (SELECT 1 FROM assisted_booking_drafts) THEN
          RAISE EXCEPTION 'Assisted booking drafts exist; rollback requires a reviewed forward migration';
        END IF;
      END $$;
      DROP TABLE IF EXISTS assisted_booking_drafts;
    `);
  }
}
