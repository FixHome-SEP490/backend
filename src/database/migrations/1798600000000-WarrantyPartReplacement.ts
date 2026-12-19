import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * A technician who swaps a part during a warranty visit records the new part as its own record
 * and the old record is kept, marked replaced and linked both ways (agreed 20/12/2026).
 * The record is still evidence only: no part warranty, `covered_part` stays off. Forward-only.
 */
export class WarrantyPartReplacement1798600000000 implements MigrationInterface {
  name = 'WarrantyPartReplacement1798600000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TYPE "part_declaration_status_enum" ADD VALUE IF NOT EXISTS 'replaced'`);
    await queryRunner.query(`
      ALTER TABLE order_part_declarations
        ADD COLUMN warranty_claim_id uuid REFERENCES warranty_claims(id) ON DELETE RESTRICT,
        ADD COLUMN replaces_id uuid REFERENCES order_part_declarations(id) ON DELETE RESTRICT,
        ADD COLUMN replaced_by_id uuid REFERENCES order_part_declarations(id) ON DELETE RESTRICT,
        ADD COLUMN replaced_at timestamptz;
      ALTER TABLE order_part_declarations DROP CONSTRAINT ck_part_declaration_one_source;
      ALTER TABLE order_part_declarations ADD CONSTRAINT ck_part_declaration_one_source
        CHECK (num_nonnulls(quotation_id, additional_cost_request_id, warranty_claim_id) = 1);
      CREATE INDEX ix_part_decl_replaces ON order_part_declarations (replaces_id) WHERE replaces_id IS NOT NULL;
      CREATE INDEX ix_part_decl_warranty_claim ON order_part_declarations (warranty_claim_id) WHERE warranty_claim_id IS NOT NULL;
    `);
  }

  public async down(): Promise<void> {
    throw new Error('WarrantyPartReplacement rollback requires a reviewed forward migration: replaced records are evidence.');
  }
}
