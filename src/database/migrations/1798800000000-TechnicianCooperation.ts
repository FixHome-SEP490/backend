import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * V3 C (approved 21/12/2026): a technician stops cooperating and may ask to come back, on the same profile. Five new
 * tables, nothing existing changes: no row in technician_cooperations means ACTIVE, so old data needs no backfill.
 * Row level security is on with no policy, so the Supabase Data API roles see nothing. `down` refuses once used.
 */
export class TechnicianCooperation1798800000000 implements MigrationInterface {
  name = 'TechnicianCooperation1798800000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE SEQUENCE technician_exit_receipt_seq;

      CREATE TABLE technician_cooperations (
        technician_id uuid PRIMARY KEY REFERENCES users(id),
        state varchar(16) NOT NULL DEFAULT 'ACTIVE' CONSTRAINT ck_technician_cooperations_state CHECK (state IN ('ACTIVE', 'EXITED')),
        current_episode_id uuid NULL,
        version int NOT NULL DEFAULT 0 CONSTRAINT ck_technician_cooperations_version CHECK (version >= 0),
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT ck_technician_cooperations_episode CHECK ((state = 'EXITED') = (current_episode_id IS NOT NULL))
      );

      CREATE TABLE technician_exit_previews (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        technician_id uuid NOT NULL REFERENCES users(id),
        reason_code varchar(32) NOT NULL CONSTRAINT ck_technician_exit_previews_reason
          CHECK (reason_code IN ('TEMPORARY_BREAK', 'CHANGE_JOB', 'OTHER')),
        reason_text varchar(500) NULL,
        policy_version varchar(32) NOT NULL,
        config_snapshot jsonb NOT NULL,
        obligation_snapshot jsonb NOT NULL,
        reserve_quote jsonb NOT NULL,
        fingerprint char(64) NOT NULL,
        expires_at timestamptz NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX ix_technician_exit_previews_technician ON technician_exit_previews (technician_id, created_at DESC);

      CREATE TABLE technician_exit_episodes (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        technician_id uuid NOT NULL REFERENCES users(id),
        preview_id uuid NOT NULL REFERENCES technician_exit_previews(id),
        request_id uuid NOT NULL CONSTRAINT uq_technician_exit_episodes_request UNIQUE,
        request_fingerprint char(64) NOT NULL,
        reason_code varchar(32) NOT NULL CONSTRAINT ck_technician_exit_episodes_reason
          CHECK (reason_code IN ('TEMPORARY_BREAK', 'CHANGE_JOB', 'OTHER')),
        reason_text varchar(500) NULL,
        policy_version varchar(32) NOT NULL,
        config_snapshot jsonb NOT NULL,
        obligation_snapshot jsonb NOT NULL,
        receipt_no varchar(32) NOT NULL CONSTRAINT uq_technician_exit_episodes_receipt UNIQUE,
        confirmed_at timestamptz NOT NULL,
        obligations_cleared_at timestamptz NULL,
        ended_at timestamptz NULL,
        ended_by_return_request_id uuid NULL,
        created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE UNIQUE INDEX uq_technician_exit_episodes_open ON technician_exit_episodes (technician_id) WHERE ended_at IS NULL;
      CREATE INDEX ix_technician_exit_episodes_uncleared ON technician_exit_episodes (confirmed_at) WHERE obligations_cleared_at IS NULL;
      ALTER TABLE technician_cooperations ADD CONSTRAINT fk_technician_cooperations_episode
        FOREIGN KEY (current_episode_id) REFERENCES technician_exit_episodes(id);

      CREATE TABLE technician_security_reserves (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        episode_id uuid NOT NULL REFERENCES technician_exit_episodes(id) CONSTRAINT uq_technician_security_reserves_episode UNIQUE,
        technician_id uuid NOT NULL REFERENCES users(id),
        wallet_id uuid NULL REFERENCES wallets(id),
        state varchar(16) NOT NULL CONSTRAINT ck_technician_security_reserves_state
          CHECK (state IN ('NONE', 'HELD', 'RELEASED', 'OWNER_REVIEW')),
        amount_vnd bigint NOT NULL CONSTRAINT ck_technician_security_reserves_amount CHECK (amount_vnd >= 0),
        quote jsonb NOT NULL,
        held_at timestamptz NULL,
        released_at timestamptz NULL,
        release_reason varchar(64) NULL,
        version int NOT NULL DEFAULT 0 CONSTRAINT ck_technician_security_reserves_version CHECK (version >= 0),
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT ck_technician_security_reserves_held CHECK (state <> 'HELD' OR (held_at IS NOT NULL AND wallet_id IS NOT NULL)),
        CONSTRAINT ck_technician_security_reserves_released CHECK ((state = 'RELEASED') = (released_at IS NOT NULL))
      );
      CREATE INDEX ix_technician_security_reserves_held ON technician_security_reserves (technician_id) WHERE state = 'HELD';

      CREATE TABLE technician_return_requests (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        episode_id uuid NOT NULL REFERENCES technician_exit_episodes(id),
        technician_id uuid NOT NULL REFERENCES users(id),
        request_id uuid NOT NULL CONSTRAINT uq_technician_return_requests_request UNIQUE,
        request_fingerprint char(64) NOT NULL,
        status varchar(16) NOT NULL CONSTRAINT ck_technician_return_requests_status
          CHECK (status IN ('REQUESTED', 'NEEDS_INFO', 'APPROVED', 'REJECTED')),
        reason varchar(2000) NOT NULL,
        public_note varchar(1000) NULL,
        internal_note varchar(2000) NULL,
        decided_by uuid NULL REFERENCES users(id),
        decided_at timestamptz NULL,
        decision_command_id uuid NULL CONSTRAINT uq_technician_return_requests_decision UNIQUE,
        decision_fingerprint char(64) NULL,
        version int NOT NULL DEFAULT 0 CONSTRAINT ck_technician_return_requests_version CHECK (version >= 0),
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE UNIQUE INDEX uq_technician_return_requests_open ON technician_return_requests (episode_id) WHERE status IN ('REQUESTED', 'NEEDS_INFO');
      CREATE INDEX ix_technician_return_requests_status ON technician_return_requests (status, created_at DESC);
      ALTER TABLE technician_exit_episodes ADD CONSTRAINT fk_technician_exit_episodes_return
        FOREIGN KEY (ended_by_return_request_id) REFERENCES technician_return_requests(id);

      DO $$ DECLARE table_name text; role_name text; BEGIN
        FOREACH table_name IN ARRAY ARRAY['technician_cooperations', 'technician_exit_previews', 'technician_exit_episodes',
          'technician_security_reserves', 'technician_return_requests'] LOOP
          EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', table_name);
          EXECUTE format('REVOKE ALL ON %I FROM PUBLIC', table_name);
          FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated'] LOOP
            IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
              EXECUTE format('REVOKE ALL ON %I FROM %I', table_name, role_name);
            END IF;
          END LOOP;
        END LOOP;
        REVOKE ALL ON SEQUENCE technician_exit_receipt_seq FROM PUBLIC;
        FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated'] LOOP
          IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
            EXECUTE format('REVOKE ALL ON SEQUENCE technician_exit_receipt_seq FROM %I', role_name);
          END IF;
        END LOOP;
      END $$;
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM technician_exit_previews) OR EXISTS (SELECT 1 FROM technician_cooperations) THEN
          RAISE EXCEPTION 'Technician cooperation data exists; rollback requires a reviewed forward migration';
        END IF;
      END $$;
      ALTER TABLE technician_exit_episodes DROP CONSTRAINT fk_technician_exit_episodes_return;
      DROP TABLE technician_return_requests;
      DROP TABLE technician_security_reserves;
      ALTER TABLE technician_cooperations DROP CONSTRAINT fk_technician_cooperations_episode;
      DROP TABLE technician_exit_episodes;
      DROP TABLE technician_exit_previews;
      DROP TABLE technician_cooperations;
      DROP SEQUENCE technician_exit_receipt_seq;
    `);
  }
}
