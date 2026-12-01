import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * The customer picks the warranty visit session from the technician's free calendar when filing the claim
 * (PO 29/11/2026), and the session is held for the technician until the claim ends.
 */
export class WarrantyClaimPreferredSlot1795300000000 implements MigrationInterface {
  name = 'WarrantyClaimPreferredSlot1795300000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "warranty_claims"
        ADD COLUMN IF NOT EXISTS "preferred_date" date,
        ADD COLUMN IF NOT EXISTS "preferred_slot" varchar(10),
        ADD COLUMN IF NOT EXISTS "customer_reschedule_count" int NOT NULL DEFAULT 0,
        ADD CONSTRAINT "ck_warranty_claims_preferred_slot"
          CHECK ("preferred_slot" IS NULL OR "preferred_slot" IN ('morning', 'afternoon', 'evening'))
    `);
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "ix_warranty_claims_tech_slot"
        ON "warranty_claims" ("technician_id", "preferred_date", "preferred_slot")
        WHERE "preferred_slot" IS NOT NULL
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX IF EXISTS "ix_warranty_claims_tech_slot"`);
    await queryRunner.query(`
      ALTER TABLE "warranty_claims"
        DROP CONSTRAINT IF EXISTS "ck_warranty_claims_preferred_slot",
        DROP COLUMN IF EXISTS "customer_reschedule_count",
        DROP COLUMN IF EXISTS "preferred_slot",
        DROP COLUMN IF EXISTS "preferred_date"
    `);
  }
}
