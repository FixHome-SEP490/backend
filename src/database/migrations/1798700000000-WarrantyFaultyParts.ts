import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * A warranty conclusion names the faulty parts: the part records of the original job the technician found
 * faulty, each replaced with a new record before the re-service is reported done (agreed 20/12/2026).
 * Warranty still covers labour only. Forward-only, nullable.
 */
export class WarrantyFaultyParts1798700000000 implements MigrationInterface {
  name = 'WarrantyFaultyParts1798700000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE warranty_visits ADD COLUMN faulty_part_ids jsonb`);
  }

  public async down(): Promise<void> {
    throw new Error('WarrantyFaultyParts rollback requires a reviewed forward migration: the faulty parts are part of the conclusion.');
  }
}
