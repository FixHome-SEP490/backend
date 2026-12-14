import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Inspection fee (INSPECTION-FEE-PROPOSAL bản 5). No new table: the inspection
 * receipt is the existing VALID check-in + sent/REJECTED quotation + audit, and
 * the money is an ordinary invoice whose kind is INSPECTION.
 *
 * - invoices.kind: REPAIR (every existing row) or INSPECTION; never changes.
 * - An INSPECTION invoice is one LABOR line, no parts/shipping/warranty, > 0 ₫,
 *   only on a CANCELLED order that never requested completion.
 * - bookings.inspection_fee_terms: the policy the customer agreed to, immutable.
 * - One INSPECTION_FEE line per scope (visit group or solo booking).
 * - Seeds the feature OFF; W3 triggers are left untouched.
 */
export class InspectionFee1797300000000 implements MigrationInterface {
  name = 'InspectionFee1797300000000';

  async up(q: QueryRunner): Promise<void> {
    await q.query(`
      ALTER TABLE invoices ADD COLUMN kind varchar(16) NOT NULL DEFAULT 'REPAIR';
      ALTER TABLE invoices ADD CONSTRAINT ck_invoice_kind CHECK (kind IN ('REPAIR', 'INSPECTION'));
      ALTER TABLE invoices ADD CONSTRAINT ck_invoice_inspection_shape CHECK (
        kind <> 'INSPECTION' OR (
          parts_total = 0 AND fixhome_parts_total = 0 AND technician_parts_total = 0
          AND technician_part_warranty_fee_total = 0 AND shipping_fee = 0
          AND shipping_shipments IS NULL AND shipping_policy_version = 'LEGACY_100_0'
          AND grand_total = labor_total AND grand_total > 0 AND commission_base = 'LABOR'));

      ALTER TABLE invoice_items ADD CONSTRAINT ck_invoice_item_inspection_fee CHECK (
        source_type <> 'INSPECTION_FEE' OR (
          type::text = 'labor' AND quantity = 1 AND unit_price = line_total AND line_total > 0
          AND warranty_days_snapshot = 0 AND part_source IS NULL AND part_warranty_option IS NULL
          AND warranty_fee IS NULL AND source_item_id IS NOT NULL));
      CREATE UNIQUE INDEX ux_invoice_items_inspection_scope ON invoice_items(source_item_id)
        WHERE source_type = 'INSPECTION_FEE';

      CREATE FUNCTION inspection_fee_terms_valid(t jsonb) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
        SELECT t IS NULL OR (
          jsonb_typeof(t) = 'object'
          AND jsonb_typeof(t->'enabled') = 'boolean'
          AND jsonb_typeof(t->'policyVersion') = 'string' AND length(t->>'policyVersion') BETWEEN 1 AND 32
          AND jsonb_typeof(t->'acceptedAt') = 'string'
          AND CASE WHEN jsonb_typeof(t->'amountVnd') = 'number'
            THEN (t->>'amountVnd')::numeric >= 0 AND (t->>'amountVnd')::numeric = trunc((t->>'amountVnd')::numeric)
            ELSE false END)
      $$;
      ALTER TABLE bookings ADD COLUMN inspection_fee_terms jsonb NULL;
      ALTER TABLE bookings ADD CONSTRAINT ck_booking_inspection_fee_terms CHECK (inspection_fee_terms_valid(inspection_fee_terms));

      CREATE FUNCTION inspection_fee_terms_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.inspection_fee_terms IS DISTINCT FROM OLD.inspection_fee_terms THEN
          RAISE EXCEPTION 'Booking inspection fee terms are immutable';
        END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER inspection_fee_terms_immutable BEFORE UPDATE ON bookings
        FOR EACH ROW EXECUTE FUNCTION inspection_fee_terms_immutable();

      CREATE FUNCTION inspection_invoice_insert_guard() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.kind = 'INSPECTION' AND NOT EXISTS (
          SELECT 1 FROM service_orders o WHERE o.id = NEW.service_order_id
            AND o.status::text = 'cancelled' AND o.completion_requested_at IS NULL) THEN
          RAISE EXCEPTION 'INSPECTION_INVOICE_ORDER_NOT_ELIGIBLE';
        END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER inspection_invoice_insert_guard BEFORE INSERT ON invoices
        FOR EACH ROW EXECUTE FUNCTION inspection_invoice_insert_guard();

      CREATE FUNCTION inspection_invoice_kind_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.kind IS DISTINCT FROM OLD.kind THEN RAISE EXCEPTION 'Invoice kind is immutable'; END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER inspection_invoice_kind_immutable BEFORE UPDATE ON invoices
        FOR EACH ROW EXECUTE FUNCTION inspection_invoice_kind_immutable();

      CREATE FUNCTION inspection_invoice_items_guard() RETURNS trigger LANGUAGE plpgsql AS $$
      DECLARE parent invoices%ROWTYPE;
      BEGIN
        IF TG_OP IN ('UPDATE', 'DELETE') THEN
          SELECT * INTO parent FROM invoices WHERE id = OLD.invoice_id;
          IF OLD.source_type = 'INSPECTION_FEE' OR parent.kind = 'INSPECTION' THEN
            RAISE EXCEPTION 'Inspection invoice lines are immutable';
          END IF;
          IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
        END IF;
        SELECT * INTO parent FROM invoices WHERE id = NEW.invoice_id;
        IF NEW.source_type = 'INSPECTION_FEE' AND parent.kind IS DISTINCT FROM 'INSPECTION' THEN
          RAISE EXCEPTION 'An inspection fee line belongs to an INSPECTION invoice only';
        END IF;
        IF parent.kind = 'INSPECTION' THEN
          IF NEW.source_type IS DISTINCT FROM 'INSPECTION_FEE' OR NEW.line_total IS DISTINCT FROM parent.labor_total
            OR EXISTS (SELECT 1 FROM invoice_items WHERE invoice_id = NEW.invoice_id AND id IS DISTINCT FROM NEW.id) THEN
            RAISE EXCEPTION 'An INSPECTION invoice holds exactly its one inspection fee line';
          END IF;
        END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER inspection_invoice_items_guard BEFORE INSERT OR UPDATE OR DELETE ON invoice_items
        FOR EACH ROW EXECUTE FUNCTION inspection_invoice_items_guard();

      CREATE FUNCTION inspection_invoice_has_one_item() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.kind = 'INSPECTION' AND (SELECT count(*) FROM invoice_items WHERE invoice_id = NEW.id) <> 1 THEN
          RAISE EXCEPTION 'An INSPECTION invoice must commit with exactly one line';
        END IF;
        RETURN NULL;
      END $$;
      CREATE CONSTRAINT TRIGGER inspection_invoice_has_one_item AFTER INSERT ON invoices
        DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION inspection_invoice_has_one_item();
    `);
    await q.query(`INSERT INTO "system_configs" ("key", "value", "value_type", "description") VALUES
      ('inspection_fee.enabled', 'false', 'boolean', 'Thu phí kiểm tra khi khách từ chối báo giá dịch vụ cần kiểm tra (true/false). Chỉ áp dụng cho yêu cầu đặt lịch tạo sau khi bật'),
      ('inspection_fee.amount_vnd', '50000', 'int', 'Mức phí kiểm tra mỗi lượt (₫). Khách đồng ý mức tại thời điểm đặt lịch; đổi mức không ảnh hưởng yêu cầu đã đặt')
      ON CONFLICT ("key") DO NOTHING`);
  }

  async down(q: QueryRunner): Promise<void> {
    await q.query(`DO $$ BEGIN
      IF EXISTS (SELECT 1 FROM invoices WHERE kind = 'INSPECTION')
        OR EXISTS (SELECT 1 FROM bookings WHERE inspection_fee_terms IS NOT NULL) THEN
        RAISE EXCEPTION 'Refusing to discard inspection fee financial history';
      END IF;
    END $$`);
    await q.query(`
      DROP TRIGGER inspection_invoice_has_one_item ON invoices;
      DROP TRIGGER inspection_invoice_items_guard ON invoice_items;
      DROP TRIGGER inspection_invoice_kind_immutable ON invoices;
      DROP TRIGGER inspection_invoice_insert_guard ON invoices;
      DROP TRIGGER inspection_fee_terms_immutable ON bookings;
      DROP FUNCTION inspection_invoice_has_one_item();
      DROP FUNCTION inspection_invoice_items_guard();
      DROP FUNCTION inspection_invoice_kind_immutable();
      DROP FUNCTION inspection_invoice_insert_guard();
      DROP FUNCTION inspection_fee_terms_immutable();
      ALTER TABLE bookings DROP CONSTRAINT ck_booking_inspection_fee_terms;
      ALTER TABLE bookings DROP COLUMN inspection_fee_terms;
      DROP FUNCTION inspection_fee_terms_valid(jsonb);
      DROP INDEX ux_invoice_items_inspection_scope;
      ALTER TABLE invoice_items DROP CONSTRAINT ck_invoice_item_inspection_fee;
      ALTER TABLE invoices DROP CONSTRAINT ck_invoice_inspection_shape;
      ALTER TABLE invoices DROP CONSTRAINT ck_invoice_kind;
      ALTER TABLE invoices DROP COLUMN kind;
    `);
    await q.query(`DELETE FROM "system_configs" WHERE "key" IN ('inspection_fee.enabled', 'inspection_fee.amount_vnd')`);
  }
}
