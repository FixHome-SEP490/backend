import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Additive fields for simplified Delivery workflow:
 * - SM shipping fee adjustment + customer/technician dual consent
 * - Dispatch verification photo before transitioning to DELIVERING
 * Preserves all existing PICKUP, WARRANTY, and historical W3 cohort records.
 */
export class DeliverySimplifiedQrPhotoFlow1795600000000 implements MigrationInterface {
  name = 'DeliverySimplifiedQrPhotoFlow1795600000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE part_requests
        ADD COLUMN IF NOT EXISTS delivery_fee_status varchar(24) NULL,
        ADD COLUMN IF NOT EXISTS delivery_proposed_shipping_fee bigint NULL,
        ADD COLUMN IF NOT EXISTS delivery_shipping_note text NULL,
        ADD COLUMN IF NOT EXISTS delivery_customer_consented_at timestamptz NULL,
        ADD COLUMN IF NOT EXISTS delivery_technician_consented_at timestamptz NULL,
        ADD COLUMN IF NOT EXISTS delivery_dispatch_photo_ref text NULL,
        ADD COLUMN IF NOT EXISTS delivery_courier_reference varchar(256) NULL,
        ADD COLUMN IF NOT EXISTS delivery_dispatched_at timestamptz NULL,
        ADD COLUMN IF NOT EXISTS delivery_dispatched_by uuid NULL
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE part_requests
        DROP COLUMN IF EXISTS delivery_dispatched_by,
        DROP COLUMN IF EXISTS delivery_dispatched_at,
        DROP COLUMN IF EXISTS delivery_courier_reference,
        DROP COLUMN IF EXISTS delivery_dispatch_photo_ref,
        DROP COLUMN IF EXISTS delivery_technician_consented_at,
        DROP COLUMN IF EXISTS delivery_customer_consented_at,
        DROP COLUMN IF EXISTS delivery_shipping_note,
        DROP COLUMN IF EXISTS delivery_proposed_shipping_fee,
        DROP COLUMN IF EXISTS delivery_fee_status
    `);
  }
}
