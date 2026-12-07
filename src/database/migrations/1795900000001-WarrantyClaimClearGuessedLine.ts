import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Claims filed before claims became order-level carry a warranty line the customer never knew about (the app picked the
 * longest-covered one). While a claim is still open and not inspected, that line is only a guess, so it is cleared: the
 * technician names the faulty lines at the inspection. Closed claims keep their line, their refund was settled on it.
 */
export class WarrantyClaimClearGuessedLine1795900000001 implements MigrationInterface {
  name = 'WarrantyClaimClearGuessedLine1795900000001';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      UPDATE "warranty_claims" SET "warranty_coverage_id" = NULL
      WHERE "status"::text IN ('submitted', 'accepted') AND "covered_coverage_ids" IS NULL AND "warranty_coverage_id" IS NOT NULL`);
  }

  public async down(): Promise<void> {
    // The cleared line was a guess and is not stored anywhere else; nothing to restore.
  }
}
