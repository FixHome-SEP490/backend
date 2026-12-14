import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Part records (PO 11/12/2026). Parts are still agreed and paid outside FixHome, but the technician declares them
 * in the quotation or extra-cost request, photographs each one and the customer approves the list. The record is
 * evidence for workmanship warranty only: nothing here touches money, invoices or commission.
 */
export class PartRecords1796200000000 implements MigrationInterface {
  name = 'PartRecords1796200000000';

  public async up(q: QueryRunner): Promise<void> {
    const enums: Array<[string, string]> = [
      ['part_declaration_source_enum', "'technician_bought', 'customer_supplied'"],
      ['part_declaration_status_enum', "'declared', 'approved', 'installed', 'not_used'"],
      ['old_part_disposition_enum', "'customer_kept', 'technician_took'"],
    ];
    for (const [name, values] of enums) {
      await q.query(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = '${name}') THEN CREATE TYPE "${name}" AS ENUM (${values}); END IF; END $$`);
    }
    for (const value of ['part_old', 'part_new', 'part_installed', 'part_receipt']) {
      await q.query(`ALTER TYPE "evidence_type_enum" ADD VALUE IF NOT EXISTS '${value}'`);
    }

    await q.query(`CREATE TABLE IF NOT EXISTS "order_part_declarations" (
      "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      "service_order_id" uuid NOT NULL REFERENCES "service_orders"("id") ON DELETE CASCADE,
      "quotation_id" uuid REFERENCES "quotations"("id") ON DELETE CASCADE,
      "additional_cost_request_id" uuid REFERENCES "additional_cost_requests"("id") ON DELETE CASCADE,
      "name" varchar(200) NOT NULL,
      "brand_model" varchar(200),
      "quantity" int NOT NULL CHECK ("quantity" BETWEEN 1 AND 100),
      "source" "part_declaration_source_enum" NOT NULL,
      "reference_price_vnd" bigint NOT NULL CHECK ("reference_price_vnd" >= 0),
      "note" text,
      "status" "part_declaration_status_enum" NOT NULL DEFAULT 'declared',
      "serial" varchar(120),
      "no_serial" boolean NOT NULL DEFAULT false,
      "no_old_part" boolean NOT NULL DEFAULT false,
      "no_old_part_reason" varchar(500),
      "old_part_disposition" "old_part_disposition_enum",
      "receipt_amount_vnd" bigint,
      "not_used_reason" varchar(500),
      "installed_at" timestamptz,
      "created_at" timestamptz NOT NULL DEFAULT now(),
      "updated_at" timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT "ck_part_declaration_one_source" CHECK (("quotation_id" IS NULL) <> ("additional_cost_request_id" IS NULL))
    )`);
    await q.query(`CREATE INDEX IF NOT EXISTS "ix_part_decl_order" ON "order_part_declarations" ("service_order_id")`);
    await q.query(`CREATE INDEX IF NOT EXISTS "ix_part_decl_quotation" ON "order_part_declarations" ("quotation_id")`);
    await q.query(`CREATE INDEX IF NOT EXISTS "ix_part_decl_cost" ON "order_part_declarations" ("additional_cost_request_id")`);
    await q.query(`CREATE INDEX IF NOT EXISTS "ix_part_decl_serial" ON "order_part_declarations" (upper(btrim("serial"))) WHERE "status" = 'installed'`);

    await q.query(`ALTER TABLE "repair_evidences" ADD COLUMN IF NOT EXISTS "part_declaration_id" uuid REFERENCES "order_part_declarations"("id") ON DELETE CASCADE`);
    await q.query(`CREATE INDEX IF NOT EXISTS "ix_evidence_part_decl" ON "repair_evidences" ("part_declaration_id")`);
    await q.query(`ALTER TABLE "service_orders" ADD COLUMN IF NOT EXISTS "customer_reported_parts_paid_vnd" bigint`);
    await q.query(`ALTER TABLE "warranty_visits" ADD COLUMN IF NOT EXISTS "part_checks" jsonb`);

    await q.query(`INSERT INTO "system_configs" ("key", "value", "value_type", "description") VALUES
      ('parts.receipt_required_from_vnd', '500000', 'int', 'Linh kiện kỹ thuật viên mua hộ có giá tham khảo từ mức này phải có ảnh hóa đơn và số tiền trên hóa đơn'),
      ('parts.markup_flag_pct', '30', 'int', 'Giá tham khảo cao hơn hóa đơn quá tỷ lệ % này thì gắn cờ cho quản lý dịch vụ'),
      ('parts.reference_ratio_flag', '3', 'int', 'Tổng giá linh kiện cao hơn tiền công quá số lần này thì gắn cờ cho quản lý dịch vụ'),
      ('parts.customer_paid_mismatch_pct', '10', 'int', 'Số tiền linh kiện khách báo đã trả lệch với khai báo quá tỷ lệ % này thì gắn cờ cho quản lý dịch vụ')
      ON CONFLICT ("key") DO NOTHING`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DELETE FROM "system_configs" WHERE "key" IN ('parts.receipt_required_from_vnd', 'parts.markup_flag_pct', 'parts.reference_ratio_flag', 'parts.customer_paid_mismatch_pct')`);
    await q.query(`ALTER TABLE "warranty_visits" DROP COLUMN IF EXISTS "part_checks"`);
    await q.query(`ALTER TABLE "service_orders" DROP COLUMN IF EXISTS "customer_reported_parts_paid_vnd"`);
    // A Postgres enum value cannot be dropped; the photos become plain "additional" evidence instead.
    await q.query(`UPDATE "repair_evidences" SET "type" = 'additional', "part_declaration_id" = NULL WHERE "type"::text LIKE 'part\\_%'`);
    await q.query(`ALTER TABLE "repair_evidences" DROP COLUMN IF EXISTS "part_declaration_id"`);
    await q.query(`DROP TABLE IF EXISTS "order_part_declarations"`);
    for (const name of ['old_part_disposition_enum', 'part_declaration_status_enum', 'part_declaration_source_enum']) {
      await q.query(`DROP TYPE IF EXISTS "${name}"`);
    }
  }
}
