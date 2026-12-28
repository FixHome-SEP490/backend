import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * The reason and photos a technician gives for each warranty line (labour) and each part found faulty at a warranty visit
 * (PO 23/12/2026). Old visits stay NULL and keep their single shared finding.
 */
export class WarrantyLineFindings1799000000001 implements MigrationInterface {
  name = 'WarrantyLineFindings1799000000001';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE "warranty_visits" ADD COLUMN IF NOT EXISTS "line_findings" jsonb`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE "warranty_visits" DROP COLUMN IF EXISTS "line_findings"`);
  }
}
