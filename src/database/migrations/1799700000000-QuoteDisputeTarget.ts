import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * request 27/12/2026 (SM-03): an additional cost can be disputed through the same quote dispute flow.
 * Additive: every existing row stays the dispute of its quotation (`INITIAL_QUOTATION`). A row has exactly one target, and
 * an additional cost has at most one dispute; a revised cost is a new row, so the unique key is per proposal version.
 */
export class QuoteDisputeTarget1799700000000 implements MigrationInterface {
  name = 'QuoteDisputeTarget1799700000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE quote_disputes ADD COLUMN IF NOT EXISTS target_type varchar(24) NOT NULL DEFAULT 'INITIAL_QUOTATION';
      ALTER TABLE quote_disputes ADD COLUMN IF NOT EXISTS additional_cost_request_id uuid NULL;
      ALTER TABLE quote_disputes ALTER COLUMN quotation_id DROP NOT NULL;
      ALTER TABLE quote_disputes DROP CONSTRAINT IF EXISTS fk_quote_disputes_additional_cost;
      ALTER TABLE quote_disputes ADD CONSTRAINT fk_quote_disputes_additional_cost
        FOREIGN KEY (additional_cost_request_id) REFERENCES additional_cost_requests(id);
      ALTER TABLE quote_disputes DROP CONSTRAINT IF EXISTS uq_quote_disputes_additional_cost;
      ALTER TABLE quote_disputes ADD CONSTRAINT uq_quote_disputes_additional_cost UNIQUE (additional_cost_request_id);
      ALTER TABLE quote_disputes DROP CONSTRAINT IF EXISTS ck_quote_disputes_target;
      ALTER TABLE quote_disputes ADD CONSTRAINT ck_quote_disputes_target CHECK (
        (target_type = 'INITIAL_QUOTATION' AND quotation_id IS NOT NULL AND additional_cost_request_id IS NULL)
        OR (target_type = 'ADDITIONAL_COST' AND additional_cost_request_id IS NOT NULL AND quotation_id IS NULL));
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM quote_disputes WHERE target_type <> 'INITIAL_QUOTATION') THEN
          RAISE EXCEPTION 'Additional cost disputes exist; rollback requires a reviewed forward migration';
        END IF;
      END $$;
      ALTER TABLE quote_disputes DROP CONSTRAINT IF EXISTS ck_quote_disputes_target;
      ALTER TABLE quote_disputes DROP CONSTRAINT IF EXISTS uq_quote_disputes_additional_cost;
      ALTER TABLE quote_disputes DROP CONSTRAINT IF EXISTS fk_quote_disputes_additional_cost;
      ALTER TABLE quote_disputes ALTER COLUMN quotation_id SET NOT NULL;
      ALTER TABLE quote_disputes DROP COLUMN IF EXISTS additional_cost_request_id;
      ALTER TABLE quote_disputes DROP COLUMN IF EXISTS target_type;
    `);
  }
}
