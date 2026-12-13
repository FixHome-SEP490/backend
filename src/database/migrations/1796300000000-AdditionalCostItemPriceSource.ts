import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Extra-cost labour lines are either picked from the catalog (the server sets the price) or written by the
 * technician (price typed by them, needs evidence). Old lines were all typed by the technician, so they default to 'custom'.
 */
export class AdditionalCostItemPriceSource1796300000000 implements MigrationInterface {
  name = 'AdditionalCostItemPriceSource1796300000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE "additional_cost_items"
      ADD COLUMN IF NOT EXISTS "price_source" varchar(10) NOT NULL DEFAULT 'custom',
      ADD COLUMN IF NOT EXISTS "service_id" uuid,
      ADD COLUMN IF NOT EXISTS "variant_code" varchar(20),
      ADD COLUMN IF NOT EXISTS "scope_snapshot" text`);
    await q.query(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_additional_cost_items_price_source') THEN
      ALTER TABLE "additional_cost_items" ADD CONSTRAINT "chk_additional_cost_items_price_source" CHECK ("price_source" IN ('catalog', 'custom')); END IF; END $$`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE "additional_cost_items" DROP CONSTRAINT IF EXISTS "chk_additional_cost_items_price_source"`);
    await q.query(`ALTER TABLE "additional_cost_items"
      DROP COLUMN IF EXISTS "scope_snapshot", DROP COLUMN IF EXISTS "variant_code",
      DROP COLUMN IF EXISTS "service_id", DROP COLUMN IF EXISTS "price_source"`);
  }
}
