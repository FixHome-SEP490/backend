import { MigrationInterface, QueryRunner } from 'typeorm';

/** The payment rule of a voucher link, on what the payment collects. */
const LINK_PAYMENT_CHECK = (due: string) => `CHECK (
          (rail = 'ZERO' AND ${due} = 0 AND payment_id IS NULL
            AND cash_settlement_id IS NULL AND visit_group_payment_id IS NULL)
          OR (rail <> 'ZERO' AND ${due} > 0
            AND ((scope_kind = 'SOLO' AND rail = 'CASH' AND cash_settlement_id IS NOT NULL
              AND payment_id IS NULL AND visit_group_payment_id IS NULL)
              OR (scope_kind = 'SOLO' AND rail <> 'CASH' AND payment_id IS NOT NULL
                AND cash_settlement_id IS NULL AND visit_group_payment_id IS NULL)
              OR (scope_kind = 'VISIT_GROUP' AND visit_group_payment_id IS NOT NULL
                AND payment_id IS NULL AND cash_settlement_id IS NULL))))`;

/**
 * Optional booking guarantee and quote disputes (PO 24/12/2026, contract 09B sections 1 to 5). Additive.
 *
 * - booking_guarantees: at most one per solo booking or per visit group. Money held is not income: a row ends once,
 *   and then applied + released + retained is exactly the amount held (CHECK); an ended row never changes (trigger).
 * - quote_disputes: at most one per quotation version, always with its support case.
 * - quotations: why the customer declined and when the technician acknowledged it.
 * - voucher_payment_links: how much of the amount after the voucher the guarantee paid, frozen with the link. With 0
 *   (every existing link) the payment rule is exactly the old one.
 *   The table belongs to the voucher funding migration, which the private-schema e2e suites leave out: there is then
 *   nothing to extend. booking-guarantee-dev-release.ts and the PostgreSQL gate check the columns are really there.
 * - Every flag is seeded OFF, including invitation_contact.enabled (section 6, built separately).
 *
 * The new enum values are only added here, never used: PostgreSQL refuses to use one in the transaction that added it.
 */
export class BookingGuarantee1799200000009 implements MigrationInterface {
  name = 'BookingGuarantee1799200000009';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TYPE "support_case_type_enum" ADD VALUE IF NOT EXISTS 'quote_dispute'`);
    await queryRunner.query(`ALTER TYPE "wallet_transaction_type_enum" ADD VALUE IF NOT EXISTS 'guarantee_compensation'`);
    await queryRunner.query(`
      ALTER TABLE customer_wallet_transactions DROP CONSTRAINT IF EXISTS customer_wallet_transactions_type_check;
      ALTER TABLE customer_wallet_transactions ADD CONSTRAINT customer_wallet_transactions_type_check
        CHECK (type IN ('top_up', 'invoice_payment', 'refund', 'adjustment_credit', 'adjustment_debit', 'withdrawal',
          'withdrawal_refund', 'guarantee_hold', 'guarantee_release'));

      ALTER TABLE quotations ADD COLUMN IF NOT EXISTS decline_reason varchar(300) NULL;
      ALTER TABLE quotations ADD COLUMN IF NOT EXISTS decline_acknowledged_at timestamptz NULL;

      CREATE TABLE IF NOT EXISTS booking_guarantees (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        customer_id uuid NOT NULL REFERENCES users(id),
        booking_id uuid NULL CONSTRAINT uq_booking_guarantees_booking UNIQUE REFERENCES bookings(id),
        visit_group_id uuid NULL CONSTRAINT uq_booking_guarantees_visit_group UNIQUE REFERENCES visit_groups(id),
        status varchar(16) NOT NULL DEFAULT 'HELD' CONSTRAINT ck_booking_guarantees_status
          CHECK (status IN ('HELD', 'REVIEW_PENDING', 'APPLIED', 'RELEASED', 'RETAINED')),
        policy_version varchar(64) NOT NULL,
        amount_vnd int NOT NULL,
        technician_share_bps int NOT NULL,
        applied_vnd int NOT NULL DEFAULT 0,
        released_vnd int NOT NULL DEFAULT 0,
        retained_vnd int NOT NULL DEFAULT 0,
        technician_share_vnd int NOT NULL DEFAULT 0,
        platform_share_vnd int NOT NULL DEFAULT 0,
        allocations jsonb NOT NULL DEFAULT '[]'::jsonb,
        technician_id uuid NULL REFERENCES users(id),
        support_case_id uuid NULL REFERENCES support_cases(id),
        reason_text varchar(500) NULL,
        decided_by uuid NULL REFERENCES users(id),
        decision_request_id uuid NULL CONSTRAINT uq_booking_guarantees_decision UNIQUE,
        held_at timestamptz NOT NULL DEFAULT now(),
        settled_at timestamptz NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT ck_booking_guarantees_scope CHECK (num_nonnulls(booking_id, visit_group_id) = 1),
        CONSTRAINT ck_booking_guarantees_amounts CHECK (amount_vnd > 0 AND technician_share_bps BETWEEN 0 AND 10000
          AND applied_vnd >= 0 AND released_vnd >= 0 AND retained_vnd >= 0 AND technician_share_vnd >= 0 AND platform_share_vnd >= 0
          AND jsonb_typeof(allocations) = 'array'),
        CONSTRAINT ck_booking_guarantees_open CHECK (status NOT IN ('HELD', 'REVIEW_PENDING')
          OR (settled_at IS NULL AND applied_vnd = 0 AND released_vnd = 0 AND retained_vnd = 0)),
        CONSTRAINT ck_booking_guarantees_review CHECK (status <> 'REVIEW_PENDING' OR support_case_id IS NOT NULL),
        CONSTRAINT ck_booking_guarantees_settled CHECK (status IN ('HELD', 'REVIEW_PENDING')
          OR (settled_at IS NOT NULL AND applied_vnd + released_vnd + retained_vnd = amount_vnd)),
        CONSTRAINT ck_booking_guarantees_outcome CHECK (
          (status <> 'APPLIED' OR (applied_vnd > 0 AND retained_vnd = 0))
          AND (status <> 'RELEASED' OR released_vnd = amount_vnd)
          AND (status <> 'RETAINED' OR (retained_vnd = amount_vnd AND technician_id IS NOT NULL))
          AND technician_share_vnd + platform_share_vnd = retained_vnd)
      );
      CREATE INDEX IF NOT EXISTS ix_booking_guarantees_customer ON booking_guarantees (customer_id, status);
      CREATE INDEX IF NOT EXISTS ix_booking_guarantees_open ON booking_guarantees (held_at) WHERE status = 'HELD';
      CREATE INDEX IF NOT EXISTS ix_booking_guarantees_case ON booking_guarantees (support_case_id) WHERE support_case_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS ix_booking_guarantees_settled ON booking_guarantees (settled_at) WHERE status = 'RETAINED';

      CREATE OR REPLACE FUNCTION booking_guarantee_guard() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF OLD.status IN ('APPLIED', 'RELEASED', 'RETAINED') THEN
          RAISE EXCEPTION 'A settled booking guarantee never changes';
        END IF;
        IF NEW.amount_vnd IS DISTINCT FROM OLD.amount_vnd OR NEW.customer_id IS DISTINCT FROM OLD.customer_id
          OR NEW.booking_id IS DISTINCT FROM OLD.booking_id OR NEW.visit_group_id IS DISTINCT FROM OLD.visit_group_id
          OR NEW.policy_version IS DISTINCT FROM OLD.policy_version
          OR NEW.technician_share_bps IS DISTINCT FROM OLD.technician_share_bps THEN
          RAISE EXCEPTION 'The terms of a booking guarantee never change';
        END IF;
        RETURN NEW;
      END $$;
      DROP TRIGGER IF EXISTS booking_guarantee_guard ON booking_guarantees;
      CREATE TRIGGER booking_guarantee_guard BEFORE UPDATE ON booking_guarantees
        FOR EACH ROW EXECUTE FUNCTION booking_guarantee_guard();

      CREATE TABLE IF NOT EXISTS quote_disputes (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        quotation_id uuid NOT NULL CONSTRAINT uq_quote_disputes_quotation UNIQUE REFERENCES quotations(id),
        service_order_id uuid NOT NULL REFERENCES service_orders(id),
        support_case_id uuid NOT NULL REFERENCES support_cases(id),
        status varchar(24) NOT NULL DEFAULT 'OPEN' CONSTRAINT ck_quote_disputes_status
          CHECK (status IN ('OPEN', 'REASONABLE', 'UNREASONABLE', 'REVISION_REQUESTED')),
        customer_reason varchar(500) NULL,
        technician_reason varchar(500) NULL,
        customer_request_id uuid NULL,
        technician_request_id uuid NULL,
        reported_item_ids jsonb NOT NULL DEFAULT '[]'::jsonb,
        conclusion_text varchar(500) NULL,
        decided_at timestamptz NULL,
        decided_by uuid NULL REFERENCES users(id),
        decision_request_id uuid NULL CONSTRAINT uq_quote_disputes_decision UNIQUE,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT ck_quote_disputes_decided CHECK ((status = 'OPEN') = (decided_at IS NULL)),
        CONSTRAINT ck_quote_disputes_conclusion CHECK (status = 'OPEN' OR conclusion_text IS NOT NULL)
      );
      CREATE INDEX IF NOT EXISTS ix_quote_disputes_case ON quote_disputes (support_case_id);
      CREATE INDEX IF NOT EXISTS ix_quote_disputes_order ON quote_disputes (service_order_id);

      DO $$ BEGIN IF to_regclass('voucher_payment_links') IS NOT NULL THEN
        ALTER TABLE voucher_payment_links ADD COLUMN IF NOT EXISTS guarantee_vnd bigint NOT NULL DEFAULT 0;
        ALTER TABLE voucher_payment_links ADD COLUMN IF NOT EXISTS guarantee_allocations jsonb NOT NULL DEFAULT '[]'::jsonb;
        ALTER TABLE voucher_payment_links DROP CONSTRAINT IF EXISTS ck_voucher_link_guarantee;
        ALTER TABLE voucher_payment_links ADD CONSTRAINT ck_voucher_link_guarantee
          CHECK (guarantee_vnd >= 0 AND guarantee_vnd <= customer_due_vnd AND jsonb_typeof(guarantee_allocations) = 'array');
        ALTER TABLE voucher_payment_links DROP CONSTRAINT IF EXISTS ck_voucher_link_payment;
        ALTER TABLE voucher_payment_links ADD CONSTRAINT ck_voucher_link_payment ${LINK_PAYMENT_CHECK('customer_due_vnd - guarantee_vnd')};
      END IF; END $$;

      ALTER TABLE booking_guarantees ENABLE ROW LEVEL SECURITY;
      ALTER TABLE quote_disputes ENABLE ROW LEVEL SECURITY;
      REVOKE ALL ON booking_guarantees, quote_disputes FROM PUBLIC;
      DO $$ DECLARE role_name text; BEGIN FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated'] LOOP
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
          EXECUTE format('REVOKE ALL ON booking_guarantees, quote_disputes FROM %I', role_name);
        END IF;
      END LOOP; END $$;
    `);
    await queryRunner.query(`INSERT INTO system_configs (key, value, value_type, description) VALUES
      ('booking_guarantee.enabled', 'false', 'boolean', 'Cho khách chọn khoản đảm bảo khi đặt lịch (true/false). Tắt chỉ chặn khoản mới, khoản đang giữ vẫn được xử lý đến hết'),
      ('booking_guarantee.amount_vnd', '50000', 'int', 'Số tiền đảm bảo mỗi lượt đặt (₫). Đổi mức không ảnh hưởng khoản đang giữ'),
      ('booking_guarantee.cohort', 'high_risk', 'enum', 'Nhóm khách được mời chọn khoản đảm bảo: high_risk hoặc all'),
      ('booking_guarantee.technician_share_bps', '9000', 'int', 'Phần của kỹ thuật viên khi khoản đảm bảo được giữ hợp lệ (điểm cơ bản, 9000 = 90%)'),
      ('invitation_contact.enabled', 'false', 'boolean', 'Kỹ thuật viên được mời xem số điện thoại và nhắn khách trước khi nhận việc (true/false)')
      ON CONFLICT (key) DO NOTHING`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM booking_guarantees) OR EXISTS (SELECT 1 FROM quote_disputes) THEN
          RAISE EXCEPTION 'Booking guarantees or quote disputes exist; rollback requires a reviewed forward migration';
        END IF;
      END $$;
      DROP TABLE quote_disputes;
      DROP TABLE booking_guarantees;
      DROP FUNCTION booking_guarantee_guard();
      DO $$ BEGIN IF to_regclass('voucher_payment_links') IS NOT NULL THEN
        ALTER TABLE voucher_payment_links DROP CONSTRAINT ck_voucher_link_payment;
        ALTER TABLE voucher_payment_links ADD CONSTRAINT ck_voucher_link_payment ${LINK_PAYMENT_CHECK('customer_due_vnd')};
        ALTER TABLE voucher_payment_links DROP CONSTRAINT ck_voucher_link_guarantee;
        ALTER TABLE voucher_payment_links DROP COLUMN guarantee_allocations;
        ALTER TABLE voucher_payment_links DROP COLUMN guarantee_vnd;
      END IF; END $$;
      ALTER TABLE quotations DROP COLUMN decline_acknowledged_at;
      ALTER TABLE quotations DROP COLUMN decline_reason;
      ALTER TABLE customer_wallet_transactions DROP CONSTRAINT customer_wallet_transactions_type_check;
      ALTER TABLE customer_wallet_transactions ADD CONSTRAINT customer_wallet_transactions_type_check
        CHECK (type IN ('top_up', 'invoice_payment', 'refund', 'adjustment_credit', 'adjustment_debit', 'withdrawal', 'withdrawal_refund'));
      DELETE FROM system_configs WHERE key IN ('booking_guarantee.enabled', 'booking_guarantee.amount_vnd',
        'booking_guarantee.cohort', 'booking_guarantee.technician_share_bps', 'invitation_contact.enabled');
    `);
    // PostgreSQL cannot drop an enum value; the two added ones stay, unused.
  }
}
