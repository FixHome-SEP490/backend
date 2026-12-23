import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * FINAL F11 (decision 2, 23/12/2026): one security hold per technician, shared by every exit that needs it, and a
 * sandbox ledger for UAT with fake amounts. Nothing here touches wallets or wallet_transactions; the LIVE ledger value
 * exists only in the enum (technician.cooperation_reserve_live stays locked off).
 * - technician_security_holds: at most one HELD row per technician (partial unique); released once (release_key);
 *   pending_reason / last_checked_at say why it is still held; review_required flags a hold below the current policy.
 * - technician_security_reserves.hold_id: the exits that share a hold. A HELD reserve needs a wallet (live) or a hold.
 * - technician_sandbox_ledger_entries: one HOLD and at most one RELEASE per hold, each with its own idempotency key.
 * - technician.cooperation_reserve_sandbox (off): also needs COOPERATION_RESERVE_SANDBOX=1 in the server env.
 */
export class TechnicianSecurityHolds1799000000000 implements MigrationInterface {
  name = 'TechnicianSecurityHolds1799000000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS technician_security_holds (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        technician_id uuid NOT NULL REFERENCES users(id),
        ledger varchar(16) NOT NULL CONSTRAINT ck_technician_security_holds_ledger CHECK (ledger IN ('SANDBOX', 'LIVE')),
        state varchar(16) NOT NULL CONSTRAINT ck_technician_security_holds_state CHECK (state IN ('HELD', 'RELEASED')),
        amount_vnd bigint NOT NULL CONSTRAINT ck_technician_security_holds_amount CHECK (amount_vnd > 0),
        hold_key uuid NOT NULL CONSTRAINT uq_technician_security_holds_hold_key UNIQUE,
        release_key varchar(80) NULL CONSTRAINT uq_technician_security_holds_release_key UNIQUE,
        held_at timestamptz NOT NULL,
        released_at timestamptz NULL,
        release_reason varchar(64) NULL,
        pending_reason varchar(64) NULL,
        last_checked_at timestamptz NULL,
        review_required boolean NOT NULL DEFAULT false,
        review_reason varchar(64) NULL,
        version int NOT NULL DEFAULT 0 CONSTRAINT ck_technician_security_holds_version CHECK (version >= 0),
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT ck_technician_security_holds_released CHECK ((state = 'RELEASED') = (released_at IS NOT NULL)),
        CONSTRAINT ck_technician_security_holds_release_key CHECK ((state = 'RELEASED') = (release_key IS NOT NULL))
      );
      CREATE UNIQUE INDEX IF NOT EXISTS uq_technician_security_holds_active ON technician_security_holds (technician_id) WHERE state = 'HELD';

      ALTER TABLE technician_security_reserves ADD COLUMN IF NOT EXISTS hold_id uuid NULL
        CONSTRAINT fk_technician_security_reserves_hold REFERENCES technician_security_holds(id);
      CREATE INDEX IF NOT EXISTS ix_technician_security_reserves_hold ON technician_security_reserves (hold_id) WHERE hold_id IS NOT NULL;
      ALTER TABLE technician_security_reserves DROP CONSTRAINT IF EXISTS ck_technician_security_reserves_held;
      ALTER TABLE technician_security_reserves ADD CONSTRAINT ck_technician_security_reserves_held
        CHECK (state <> 'HELD' OR (held_at IS NOT NULL AND (wallet_id IS NOT NULL OR hold_id IS NOT NULL)));

      CREATE TABLE IF NOT EXISTS technician_sandbox_ledger_entries (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        hold_id uuid NOT NULL REFERENCES technician_security_holds(id),
        technician_id uuid NOT NULL REFERENCES users(id),
        kind varchar(16) NOT NULL CONSTRAINT ck_technician_sandbox_ledger_kind CHECK (kind IN ('HOLD', 'RELEASE')),
        amount_vnd bigint NOT NULL CONSTRAINT ck_technician_sandbox_ledger_amount CHECK (amount_vnd > 0),
        idempotency_key varchar(80) NOT NULL CONSTRAINT uq_technician_sandbox_ledger_key UNIQUE,
        created_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT uq_technician_sandbox_ledger_hold_kind UNIQUE (hold_id, kind)
      );

      DO $$ DECLARE table_name text; role_name text; BEGIN
        FOREACH table_name IN ARRAY ARRAY['technician_security_holds', 'technician_sandbox_ledger_entries'] LOOP
          EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', table_name);
          EXECUTE format('REVOKE ALL ON %I FROM PUBLIC', table_name);
          FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated'] LOOP
            IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
              EXECUTE format('REVOKE ALL ON %I FROM %I', table_name, role_name);
            END IF;
          END LOOP;
        END LOOP;
      END $$;

      INSERT INTO system_configs (key, value, value_type, description)
      VALUES ('technician.cooperation_reserve_sandbox', 'off', 'enum',
        'Khoản bảo đảm ghi vào sổ thử (tiền giả) cho UAT (on/off). Cần thêm biến môi trường riêng của máy chủ thử; không đụng ví thật.')
      ON CONFLICT (key) DO NOTHING;
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM technician_security_holds) THEN
          RAISE EXCEPTION 'Technician security holds exist; rollback requires a reviewed forward migration';
        END IF;
      END $$;
      DELETE FROM system_configs WHERE key = 'technician.cooperation_reserve_sandbox';
      DROP TABLE technician_sandbox_ledger_entries;
      ALTER TABLE technician_security_reserves DROP CONSTRAINT IF EXISTS ck_technician_security_reserves_held;
      ALTER TABLE technician_security_reserves ADD CONSTRAINT ck_technician_security_reserves_held
        CHECK (state <> 'HELD' OR (held_at IS NOT NULL AND wallet_id IS NOT NULL));
      DROP INDEX IF EXISTS ix_technician_security_reserves_hold;
      ALTER TABLE technician_security_reserves DROP COLUMN IF EXISTS hold_id;
      DROP TABLE technician_security_holds;
    `);
  }
}
