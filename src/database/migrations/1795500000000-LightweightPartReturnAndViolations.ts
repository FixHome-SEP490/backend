import { MigrationInterface, QueryRunner } from 'typeorm';

export class LightweightPartReturnAndViolations1795500000000 implements MigrationInterface {
  name = 'LightweightPartReturnAndViolations1795500000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      ALTER TABLE part_custodies
        ADD COLUMN IF NOT EXISTS return_due_at timestamptz NULL,
        ADD COLUMN IF NOT EXISTS reminder_sent_at timestamptz NULL;

      CREATE INDEX IF NOT EXISTS ix_part_custodies_due_sweep
        ON part_custodies (return_due_at)
        WHERE tracking_only = true;

      DO $$
      DECLARE
        r RECORD;
      BEGIN
        FOR r IN
          SELECT conname
          FROM pg_constraint
          WHERE conrelid = 'part_custodies'::regclass
            AND contype = 'c'
            AND (
              pg_get_constraintdef(oid) ILIKE '%managerAcceptedQty%'
              OR pg_get_constraintdef(oid) ILIKE '%outstandingQty%'
              OR pg_get_constraintdef(oid) ILIKE '%unresolvedQty%'
            )
        LOOP
          EXECUTE format('ALTER TABLE part_custodies DROP CONSTRAINT IF EXISTS %I', r.conname);
        END LOOP;
      END $$;

      ALTER TABLE part_custodies
        ADD CONSTRAINT chk_part_custodies_state_quantities CHECK (
          state ? 'issuedQty'
          AND state ? 'usedQty'
          AND state ? 'managerAcceptedQty'
          AND state ? 'outstandingQty'
          AND (state->>'issuedQty')::int >= 0
          AND (state->>'usedQty')::int >= 0
          AND (state->>'managerAcceptedQty')::int >= 0
          AND (state->>'outstandingQty')::int >= 0
          AND COALESCE((state->>'returnedGoodQty')::int, 0) >= 0
          AND COALESCE((state->>'returnedDamagedQty')::int, 0) >= 0
          AND COALESCE((state->>'compensatedQty')::int, 0) >= 0
          AND (state->>'version')::bigint >= 0
          AND (state->>'managerAcceptedQty')::int =
            COALESCE((state->>'returnedGoodQty')::int, (state->>'managerAcceptedQty')::int)
            + COALESCE((state->>'returnedDamagedQty')::int, 0)
          AND (state->>'outstandingQty')::int = CASE
            WHEN state->>'source' = 'fixhome' THEN GREATEST(
              0,
              (state->>'issuedQty')::int
                - (state->>'usedQty')::int
                - (state->>'managerAcceptedQty')::int
                - COALESCE((state->>'compensatedQty')::int, 0)
            )
            ELSE 0
          END
        );

      CREATE OR REPLACE FUNCTION protect_part_custody() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF TG_OP = 'DELETE' THEN
          RAISE EXCEPTION 'part_custodies rows are immutable';
        END IF;

        IF NEW.id <> OLD.id
          OR NEW.tracking_only <> OLD.tracking_only
          OR NEW.service_order_id <> OLD.service_order_id
          OR NEW.part_request_id <> OLD.part_request_id
          OR NEW.part_request_item_id <> OLD.part_request_item_id
          OR NEW.technician_id <> OLD.technician_id
          OR NEW.cohort_activated_at <> OLD.cohort_activated_at
          OR NEW.handed_over_at <> OLD.handed_over_at
          OR NEW.created_at <> OLD.created_at THEN
          RAISE EXCEPTION 'part_custodies identity fields are immutable';
        END IF;

        IF NEW.state IS DISTINCT FROM OLD.state THEN
          IF (NEW.state->>'version')::bigint <> (OLD.state->>'version')::bigint + 1 THEN
            RAISE EXCEPTION 'part_custodies state version must increment sequentially';
          END IF;
        END IF;

        RETURN NEW;
      END $$;

      ALTER TABLE part_custody_entries
        ADD COLUMN IF NOT EXISTS evidence_urls jsonb NULL,
        ADD COLUMN IF NOT EXISTS condition varchar(24) NULL,
        ADD COLUMN IF NOT EXISTS metadata jsonb NULL;

      DO $$
      DECLARE
        r RECORD;
      BEGIN
        FOR r IN
          SELECT conname
          FROM pg_constraint
          WHERE conrelid = 'part_custody_entries'::regclass
            AND contype = 'c'
            AND (
              pg_get_constraintdef(oid) ILIKE '%kind%'
              OR pg_get_constraintdef(oid) ILIKE '%quantity%'
            )
        LOOP
          EXECUTE format('ALTER TABLE part_custody_entries DROP CONSTRAINT IF EXISTS %I', r.conname);
        END LOOP;
      END $$;

      ALTER TABLE part_custody_entries
        ADD CONSTRAINT chk_part_custody_entries_kind CHECK (
          kind IN ('record_usage', 'declare_return', 'accept_return', 'report_discrepancy', 'compensate_external')
        ),
        ADD CONSTRAINT chk_part_custody_entries_qty CHECK (
          (kind IN ('declare_return', 'accept_return', 'compensate_external') AND quantity >= 1)
          OR (kind IN ('record_usage', 'report_discrepancy') AND quantity >= 0)
        );

      CREATE TABLE IF NOT EXISTS part_return_requests (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        custody_id uuid NOT NULL REFERENCES part_custodies(id) ON DELETE CASCADE,
        service_order_id uuid NOT NULL REFERENCES service_orders(id) ON DELETE CASCADE,
        part_request_id uuid NOT NULL REFERENCES part_requests(id) ON DELETE CASCADE,
        part_request_item_id uuid NOT NULL REFERENCES part_request_items(id) ON DELETE CASCADE,
        warehouse_id uuid NULL REFERENCES warehouses(id) ON DELETE SET NULL,
        technician_id uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
        part_name_snapshot varchar(255) NOT NULL,
        issued_qty int NOT NULL CHECK (issued_qty >= 1),
        used_qty int NOT NULL CHECK (used_qty >= 0),
        return_due_qty int NOT NULL CHECK (return_due_qty >= 0),
        declared_qty int NOT NULL CHECK (declared_qty >= 1),
        accepted_qty int NOT NULL DEFAULT 0 CHECK (accepted_qty >= 0 AND accepted_qty <= declared_qty),
        rejected_qty int NOT NULL DEFAULT 0 CHECK (rejected_qty >= 0 AND rejected_qty <= declared_qty),
        status varchar(24) NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'ACCEPTED', 'PARTIALLY_ACCEPTED', 'REJECTED')),
        condition varchar(32) NULL CHECK (condition IS NULL OR condition IN ('GOOD', 'SCRATCHED', 'DAMAGED')),
        rejection_reason text NULL,
        technician_note text NULL,
        review_note text NULL,
        evidence_urls jsonb NOT NULL DEFAULT '[]'::jsonb,
        reviewed_by_user_id uuid NULL REFERENCES users(id) ON DELETE SET NULL,
        reviewed_at timestamptz NULL,
        idempotency_key varchar(128) NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      );

      CREATE UNIQUE INDEX IF NOT EXISTS uq_part_return_requests_idem
        ON part_return_requests (technician_id, idempotency_key);
      CREATE INDEX IF NOT EXISTS ix_part_return_requests_custody_status
        ON part_return_requests (custody_id, status);
      CREATE INDEX IF NOT EXISTS ix_part_return_requests_wh_status
        ON part_return_requests (warehouse_id, status);
      CREATE INDEX IF NOT EXISTS ix_part_return_requests_tech_created
        ON part_return_requests (technician_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS ix_part_return_requests_status_created
        ON part_return_requests (status, created_at DESC);

      CREATE TABLE IF NOT EXISTS part_return_violations (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        custody_id uuid NOT NULL REFERENCES part_custodies(id) ON DELETE CASCADE,
        service_order_id uuid NOT NULL REFERENCES service_orders(id) ON DELETE CASCADE,
        part_request_id uuid NOT NULL REFERENCES part_requests(id) ON DELETE CASCADE,
        warehouse_id uuid NULL REFERENCES warehouses(id) ON DELETE SET NULL,
        technician_id uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
        part_name_snapshot varchar(255) NOT NULL,
        outstanding_qty_snapshot int NOT NULL CHECK (outstanding_qty_snapshot >= 1),
        due_at timestamptz NOT NULL,
        status varchar(24) NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'RESOLVED', 'WAIVED')),
        resolution_type varchar(32) NULL CHECK (resolution_type IS NULL OR resolution_type IN ('RETURNED', 'COMPENSATED_EXTERNAL', 'WRITTEN_OFF')),
        resolved_at timestamptz NULL,
        resolved_by_user_id uuid NULL REFERENCES users(id) ON DELETE SET NULL,
        resolution_reason text NULL,
        evidence_urls jsonb NOT NULL DEFAULT '[]'::jsonb,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      );

      CREATE UNIQUE INDEX IF NOT EXISTS uq_part_return_violation_open
        ON part_return_violations (custody_id)
        WHERE status = 'OPEN';
      CREATE INDEX IF NOT EXISTS ix_part_return_violations_tech_status
        ON part_return_violations (technician_id, status);
      CREATE INDEX IF NOT EXISTS ix_part_return_violations_status_created
        ON part_return_violations (status, created_at DESC);

      CREATE OR REPLACE FUNCTION prevent_part_return_violation_delete() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        RAISE EXCEPTION 'part_return_violations history cannot be deleted';
      END $$;

      DROP TRIGGER IF EXISTS trg_prevent_part_return_violation_delete ON part_return_violations;
      CREATE TRIGGER trg_prevent_part_return_violation_delete
        BEFORE DELETE ON part_return_violations
        FOR EACH ROW EXECUTE FUNCTION prevent_part_return_violation_delete();

      INSERT INTO system_configs (key, value, value_type, description)
      VALUES
        ('part_return.deadline_hours', '48', 'int', 'Thời hạn hoàn trả linh kiện FixHome (giờ) sau khi đơn kết thúc hoặc giao phụ tùng.'),
        ('part_return.reminder_hours', '6', 'int', 'Số giờ trước hạn hoàn trả linh kiện để gửi thông báo nhắc kỹ thuật viên.')
      ON CONFLICT (key) DO NOTHING;
    `);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`
      DELETE FROM system_configs
      WHERE key IN ('part_return.deadline_hours', 'part_return.reminder_hours');

      DROP TRIGGER IF EXISTS trg_prevent_part_return_violation_delete ON part_return_violations;
      DROP FUNCTION IF EXISTS prevent_part_return_violation_delete();
      DROP TABLE IF EXISTS part_return_violations;
      DROP TABLE IF EXISTS part_return_requests;

      ALTER TABLE part_custody_entries
        DROP CONSTRAINT IF EXISTS chk_part_custody_entries_kind,
        DROP CONSTRAINT IF EXISTS chk_part_custody_entries_qty,
        DROP COLUMN IF EXISTS evidence_urls,
        DROP COLUMN IF EXISTS condition,
        DROP COLUMN IF EXISTS metadata;

      ALTER TABLE part_custodies
        DROP CONSTRAINT IF EXISTS chk_part_custodies_state_quantities;

      DROP INDEX IF EXISTS ix_part_custodies_due_sweep;
      ALTER TABLE part_custodies
        DROP COLUMN IF EXISTS return_due_at,
        DROP COLUMN IF EXISTS reminder_sent_at;
    `);
  }
}
