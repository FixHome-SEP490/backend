import { MigrationInterface, QueryRunner } from 'typeorm';

/** What the technician did again for each faulty labour line, with its own photos (PO 23/12/2026). Old visits stay NULL. */
export class WarrantyLineCompletions1799000000002 implements MigrationInterface {
  name = 'WarrantyLineCompletions1799000000002';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE "warranty_visits" ADD COLUMN IF NOT EXISTS "line_completions" jsonb`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE "warranty_visits" DROP COLUMN IF EXISTS "line_completions"`);
  }
}
