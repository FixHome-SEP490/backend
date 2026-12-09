import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * A warranty claim is for the order, not for one coverage line: the customer does not know what is faulty, the technician
 * finds out at the inspection. The lines the technician found faulty (and a manager confirmed) go to covered_coverage_ids.
 */
export class WarrantyClaimOrderLevel1795900000000 implements MigrationInterface {
  name = 'WarrantyClaimOrderLevel1795900000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "warranty_claims" ALTER COLUMN "warranty_coverage_id" DROP NOT NULL`);
    await queryRunner.query(`ALTER TABLE "warranty_claims" ADD COLUMN IF NOT EXISTS "covered_coverage_ids" uuid[]`);
    // A claim already past the inspection keeps the line it was filed on, so the money of a running claim does not change.
    await queryRunner.query(`
      UPDATE "warranty_claims" SET "covered_coverage_ids" = ARRAY["warranty_coverage_id"]
      WHERE "warranty_coverage_id" IS NOT NULL AND "covered_coverage_ids" IS NULL
        AND "status"::text IN ('inspected', 'in_progress', 'awaiting_customer', 'disputed')`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "warranty_claims" DROP COLUMN IF EXISTS "covered_coverage_ids"`);
    // warranty_coverage_id stays nullable: claims filed at order level have no line to put back.
  }
}
