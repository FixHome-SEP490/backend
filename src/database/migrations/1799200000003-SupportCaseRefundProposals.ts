import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * D3 (SM UAT closure 23/12/2026, DECISIONS_R4 C): a service manager proposes a wallet refund on a support case and
 * another service manager with `refund:approve` approves (the refund runs then) or rejects it. One new table; nothing
 * existing changes. One pending and one executed proposal per case at most. Approval and execution happen in one
 * transaction, so there is no "approved but not executed" state. Row level security is on with no policy.
 */
export class SupportCaseRefundProposals1799200000003 implements MigrationInterface {
  name = 'SupportCaseRefundProposals1799200000003';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS support_case_refund_proposals (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        case_id uuid NOT NULL REFERENCES support_cases(id),
        service_order_id uuid NOT NULL REFERENCES service_orders(id),
        invoice_id uuid NOT NULL REFERENCES invoices(id),
        customer_id uuid NOT NULL REFERENCES users(id),
        status varchar(16) NOT NULL CONSTRAINT ck_support_case_refund_proposals_status
          CHECK (status IN ('PENDING', 'EXECUTED', 'REJECTED', 'WITHDRAWN', 'EXPIRED', 'FAILED')),
        amount_vnd bigint NOT NULL,
        gross_refund_vnd bigint NULL,
        funded boolean NOT NULL DEFAULT false,
        liable_party varchar(16) NOT NULL CONSTRAINT ck_support_case_refund_proposals_liable
          CHECK (liable_party IN ('technician', 'customer', 'platform', 'shared')),
        reason varchar(2000) NOT NULL,
        evidence_refs jsonb NULL,
        invoice_grand_total_vnd bigint NOT NULL,
        refunded_before_vnd bigint NOT NULL,
        case_workflow_version int NOT NULL,
        proposed_by uuid NOT NULL REFERENCES users(id),
        proposed_at timestamptz NOT NULL DEFAULT now(),
        propose_command_id uuid NOT NULL CONSTRAINT uq_support_case_refund_proposals_propose UNIQUE,
        propose_fingerprint char(64) NOT NULL,
        expires_at timestamptz NOT NULL,
        decided_by uuid NULL REFERENCES users(id),
        decided_at timestamptz NULL,
        decision_command_id uuid NULL CONSTRAINT uq_support_case_refund_proposals_decision UNIQUE,
        decision_fingerprint char(64) NULL,
        decision_note varchar(500) NULL,
        failure_code varchar(64) NULL,
        customer_wallet_transaction_id uuid NULL REFERENCES customer_wallet_transactions(id),
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        -- C6: a funded refund may net 0 to the customer; an ordinary one is always positive.
        CONSTRAINT ck_support_case_refund_proposals_amount CHECK (
          amount_vnd >= 0 AND (gross_refund_vnd IS NULL OR gross_refund_vnd > 0)
          AND (funded = (gross_refund_vnd IS NOT NULL)) AND (funded OR amount_vnd > 0)),
        -- C5: whoever approves, rejects or fails a proposal is never the one who proposed it (a withdrawal is).
        CONSTRAINT ck_support_case_refund_proposals_four_eyes CHECK (
          status NOT IN ('EXECUTED', 'REJECTED', 'FAILED') OR (decided_by IS NOT NULL AND decided_by <> proposed_by)),
        CONSTRAINT ck_support_case_refund_proposals_decided CHECK (
          (status = 'PENDING' AND decided_at IS NULL AND decision_command_id IS NULL)
          OR (status <> 'PENDING' AND decided_at IS NOT NULL)),
        CONSTRAINT ck_support_case_refund_proposals_failure CHECK (status <> 'FAILED' OR failure_code IS NOT NULL)
      );
      CREATE UNIQUE INDEX IF NOT EXISTS uq_support_case_refund_proposals_pending
        ON support_case_refund_proposals (case_id) WHERE status = 'PENDING';
      CREATE UNIQUE INDEX IF NOT EXISTS uq_support_case_refund_proposals_executed
        ON support_case_refund_proposals (case_id) WHERE status = 'EXECUTED';
      CREATE INDEX IF NOT EXISTS ix_support_case_refund_proposals_queue
        ON support_case_refund_proposals (status, proposed_at);
      CREATE INDEX IF NOT EXISTS ix_support_case_refund_proposals_order
        ON support_case_refund_proposals (service_order_id) WHERE status = 'PENDING';

      ALTER TABLE support_case_refund_proposals ENABLE ROW LEVEL SECURITY;
      REVOKE ALL ON support_case_refund_proposals FROM PUBLIC;
      DO $$ DECLARE role_name text; BEGIN FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated'] LOOP
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
          EXECUTE format('REVOKE ALL ON support_case_refund_proposals FROM %I', role_name);
        END IF;
      END LOOP; END $$;
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DO $$ BEGIN
        IF to_regclass('public.support_case_refund_proposals') IS NOT NULL
          AND EXISTS (SELECT 1 FROM support_case_refund_proposals) THEN
          RAISE EXCEPTION 'Refund proposals exist; rollback requires a reviewed forward migration';
        END IF;
      END $$;
      DROP TABLE IF EXISTS support_case_refund_proposals;
    `);
  }
}
