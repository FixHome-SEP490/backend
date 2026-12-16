import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Two decisions are tied to the exact technician assignment they were made for:
 * - `service_orders.delay_wait_until` / `delay_wait_assignment_id`: the customer agreed to wait for
 *   this assignment until this time, so the departure sweep does not act on the earlier appointment;
 * - `cancellations.technician_assignment_id`: who held the order when it was cancelled, so a Priority
 *   Boost reaches that technician and never the latest one.
 * Additive and nullable. No backfill: an old row has no proven assignment and stays NULL.
 */
export class AssignmentScopedDecisions1797400000000 implements MigrationInterface {
  name = 'AssignmentScopedDecisions1797400000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "service_orders"
        ADD COLUMN "delay_wait_until" timestamptz NULL,
        ADD COLUMN "delay_wait_assignment_id" uuid NULL
          CONSTRAINT "fk_order_delay_wait_assignment" REFERENCES "technician_assignments"("id") ON DELETE SET NULL`);
    await queryRunner.query(`
      ALTER TABLE "cancellations"
        ADD COLUMN "technician_assignment_id" uuid NULL
          CONSTRAINT "fk_cancellation_assignment" REFERENCES "technician_assignments"("id") ON DELETE SET NULL`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "cancellations" DROP COLUMN "technician_assignment_id"`);
    await queryRunner.query(`ALTER TABLE "service_orders" DROP COLUMN "delay_wait_assignment_id", DROP COLUMN "delay_wait_until"`);
  }
}
