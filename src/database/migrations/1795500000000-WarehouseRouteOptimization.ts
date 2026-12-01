import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Additive W2 route distance snapshot + realtime NOTIFY trigger for warehouse allocations.
 * Preserves all existing allocations and returns behavior.
 */
export class WarehouseRouteOptimization1795500000000 implements MigrationInterface {
  name = 'WarehouseRouteOptimization1795500000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE part_request_warehouse_allocations
        ADD COLUMN IF NOT EXISTS origin_to_warehouse_km numeric(8, 2) NULL,
        ADD COLUMN IF NOT EXISTS warehouse_to_customer_km numeric(8, 2) NULL,
        ADD COLUMN IF NOT EXISTS total_estimated_km numeric(8, 2) NULL,
        ADD COLUMN IF NOT EXISTS selection_mode varchar(32) NULL
    `);

    await queryRunner.query(`
      CREATE OR REPLACE FUNCTION fixhome_notify_warehouse_allocation_change() RETURNS trigger
      LANGUAGE plpgsql AS $$
      DECLARE
        row_now jsonb;
        row_before jsonb;
        order_id text;
        payload jsonb;
      BEGIN
        row_now := to_jsonb(CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END);
        IF TG_OP = 'UPDATE' THEN
          row_before := to_jsonb(OLD);
          IF row_now = row_before THEN
            RETURN NULL;
          END IF;
        END IF;
        SELECT pr.service_order_id::text INTO order_id
          FROM part_requests pr
         WHERE pr.id = (row_now->>'part_request_id')::uuid;
        payload := jsonb_strip_nulls(jsonb_build_object(
          't', 'part_request_warehouse_allocations',
          'op', lower(TG_OP),
          'id', row_now->>'part_request_id',
          'so', order_id,
          'tech', row_now->>'technician_id'
        ));
        PERFORM pg_notify('fixhome_changes', payload::text);
        RETURN NULL;
      END
      $$
    `);

    await queryRunner.query(`
      DROP TRIGGER IF EXISTS "trg_realtime_part_request_warehouse_allocations"
        ON "part_request_warehouse_allocations"
    `);
    await queryRunner.query(`
      CREATE TRIGGER "trg_realtime_part_request_warehouse_allocations"
        AFTER INSERT OR UPDATE OR DELETE ON "part_request_warehouse_allocations"
        FOR EACH ROW EXECUTE FUNCTION fixhome_notify_warehouse_allocation_change()
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DROP TRIGGER IF EXISTS "trg_realtime_part_request_warehouse_allocations"
        ON "part_request_warehouse_allocations"
    `);
    await queryRunner.query(`DROP FUNCTION IF EXISTS fixhome_notify_warehouse_allocation_change()`);
    await queryRunner.query(`
      ALTER TABLE part_request_warehouse_allocations
        DROP COLUMN IF EXISTS selection_mode,
        DROP COLUMN IF EXISTS total_estimated_km,
        DROP COLUMN IF EXISTS warehouse_to_customer_km,
        DROP COLUMN IF EXISTS origin_to_warehouse_km
    `);
  }
}
