import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Phần A (PO 24/12/2026): a service manager lifts a customer's "Khách có rủi ro cao" label for 7, 14 or 30 days.
 * Two new tables and two permission codes; nothing existing changes.
 * - customer_risk_overrides: one row per lift, never deleted; a revoke fills revoked_*. request ids are the receipts.
 * - customer_risk_unmatched_notices: one row per booking once the BOOKING_HIGH_RISK_UNMATCHED notice went out.
 * - customer_risk:read for service managers and admins; customer_risk:override is granted per account only.
 * Row level security is on with no policy.
 */
export class CustomerRiskOverrides1799200000005 implements MigrationInterface {
  name = 'CustomerRiskOverrides1799200000005';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS customer_risk_overrides (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        customer_id uuid NOT NULL REFERENCES users(id),
        until timestamptz NOT NULL,
        days smallint NOT NULL CONSTRAINT ck_customer_risk_overrides_days CHECK (days IN (7, 14, 30)),
        reason varchar(500) NOT NULL CONSTRAINT ck_customer_risk_overrides_reason CHECK (char_length(btrim(reason)) BETWEEN 10 AND 500),
        created_by uuid NOT NULL REFERENCES users(id),
        created_at timestamptz NOT NULL DEFAULT now(),
        request_id uuid NOT NULL CONSTRAINT uq_customer_risk_overrides_request UNIQUE,
        revoked_at timestamptz NULL,
        revoked_by uuid NULL REFERENCES users(id),
        revoke_reason varchar(500) NULL,
        revoke_request_id uuid NULL CONSTRAINT uq_customer_risk_overrides_revoke_request UNIQUE,
        CONSTRAINT ck_customer_risk_overrides_until CHECK (until > created_at),
        CONSTRAINT ck_customer_risk_overrides_revoked CHECK (
          (revoked_at IS NULL AND revoked_by IS NULL AND revoke_reason IS NULL AND revoke_request_id IS NULL)
          OR (revoked_at IS NOT NULL AND revoked_by IS NOT NULL AND revoke_request_id IS NOT NULL
              AND char_length(btrim(revoke_reason)) BETWEEN 10 AND 500))
      );
      CREATE INDEX IF NOT EXISTS ix_customer_risk_overrides_customer
        ON customer_risk_overrides (customer_id, until) WHERE revoked_at IS NULL;

      CREATE TABLE IF NOT EXISTS customer_risk_unmatched_notices (
        booking_id uuid PRIMARY KEY REFERENCES bookings(id),
        customer_id uuid NOT NULL REFERENCES users(id),
        notified_at timestamptz NOT NULL DEFAULT now()
      );

      ALTER TABLE customer_risk_overrides ENABLE ROW LEVEL SECURITY;
      ALTER TABLE customer_risk_unmatched_notices ENABLE ROW LEVEL SECURITY;
      REVOKE ALL ON customer_risk_overrides FROM PUBLIC;
      REVOKE ALL ON customer_risk_unmatched_notices FROM PUBLIC;
      DO $$ DECLARE role_name text; BEGIN FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated'] LOOP
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
          EXECUTE format('REVOKE ALL ON customer_risk_overrides FROM %I', role_name);
          EXECUTE format('REVOKE ALL ON customer_risk_unmatched_notices FROM %I', role_name);
        END IF;
      END LOOP; END $$;

      INSERT INTO permissions (code, resource, action, description) VALUES
        ('customer_risk:read', 'customer_risk', 'read', 'Read why a customer carries the high-risk label and its overrides'),
        ('customer_risk:override', 'customer_risk', 'override', 'Lift or restore a customer''s high-risk label (per account only)')
        ON CONFLICT (code) DO NOTHING;
      INSERT INTO role_permissions (role_id, permission_id)
        SELECT r.id, p.id FROM roles r CROSS JOIN permissions p
        WHERE r.code IN ('service_manager', 'admin') AND p.code = 'customer_risk:read'
        ON CONFLICT DO NOTHING;
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DO $$ BEGIN
        IF to_regclass('public.customer_risk_overrides') IS NOT NULL
          AND EXISTS (SELECT 1 FROM customer_risk_overrides) THEN
          RAISE EXCEPTION 'Customer risk overrides exist; rollback requires a reviewed forward migration';
        END IF;
      END $$;
      DROP TABLE IF EXISTS customer_risk_unmatched_notices;
      DROP TABLE IF EXISTS customer_risk_overrides;
      DELETE FROM role_permissions WHERE permission_id IN (SELECT id FROM permissions
        WHERE code IN ('customer_risk:read', 'customer_risk:override'));
      DELETE FROM permissions WHERE code IN ('customer_risk:read', 'customer_risk:override');
    `);
  }
}
