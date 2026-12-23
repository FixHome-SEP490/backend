import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * L02 (SM UAT closure 23/12/2026): tells a cancellation that knows which assignment held the order (or that none did)
 * from an older row that never recorded it. `technician_assignment_id` NULL alone cannot tell "no technician held the
 * order" from "not recorded"; rows written before this migration keep false and read as "Không có dữ liệu lịch sử".
 * Additive: one boolean column, no backfill, no change to existing values.
 */
export class CancellationAssignmentRecorded1799200000001 implements MigrationInterface {
  name = 'CancellationAssignmentRecorded1799200000001';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE "cancellations" ADD COLUMN IF NOT EXISTS "assignment_recorded" boolean NOT NULL DEFAULT false`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE "cancellations" DROP COLUMN IF EXISTS "assignment_recorded"`);
  }
}
