import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Parts join the invoice (PO 21/12/2026). The prices a technician declares in a quotation or extra-cost request are
 * billed with the labour so the customer pays once; a warranty-operations fee (1-2%, admin config) is withheld from the
 * technician's payout; commission stays labour-only. Old declarations keep `billed = false` and are never charged.
 * A customer may ask the technician to update the declared parts at handover; the unpaid invoice is then reissued in
 * place, which the immutability trigger allows only inside a transaction that sets `app.invoice_reissue`.
 */
export class PartsInInvoice1798800000003 implements MigrationInterface {
  name = 'PartsInInvoice1798800000003';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`INSERT INTO "system_configs" ("key", "value", "value_type", "description") VALUES
      ('parts.warranty_ops_fee_bps', '150', 'int', 'Phí vận hành bảo hành thu trên tiền linh kiện, trừ vào tiền kỹ thuật viên nhận (150 = 1,5%)')
      ON CONFLICT ("key") DO NOTHING`);

    await q.query(`ALTER TABLE "invoices"
      ADD COLUMN IF NOT EXISTS "parts_warranty_ops_fee" bigint NOT NULL DEFAULT 0 CHECK ("parts_warranty_ops_fee" >= 0),
      ADD COLUMN IF NOT EXISTS "parts_warranty_ops_rate_snapshot" numeric(5,4) NOT NULL DEFAULT 0 CHECK ("parts_warranty_ops_rate_snapshot" BETWEEN 0 AND 1)`);
    await q.query(`ALTER TABLE "order_part_declarations" ADD COLUMN IF NOT EXISTS "billed" boolean NOT NULL DEFAULT false`);
    await q.query(`ALTER TABLE "service_orders"
      ADD COLUMN IF NOT EXISTS "handover_update_requested_at" timestamptz,
      ADD COLUMN IF NOT EXISTS "handover_update_note" text`);
    await q.query(`ALTER TABLE "warranty_handovers" ADD COLUMN IF NOT EXISTS "platform_covered_amount" bigint NOT NULL DEFAULT 0 CHECK ("platform_covered_amount" >= 0)`);

    // The technician says the item cannot be fixed; a manager hands the claim to another technician before any refund.
    await q.query(`ALTER TABLE "warranty_claims"
      ADD COLUMN IF NOT EXISTS "unfixable_reported_at" timestamptz,
      ADD COLUMN IF NOT EXISTS "unfixable_note" text,
      ADD COLUMN IF NOT EXISTS "unfixable_evidence_refs" text[]`);

    // Same immutability as before plus the two new columns; a reissue of an unpaid invoice may pass when the flag is set.
    await q.query(`CREATE OR REPLACE FUNCTION protect_invoice_financial_snapshot() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF TG_OP = 'DELETE' THEN
          RAISE EXCEPTION 'Invoice financial history cannot be deleted';
        END IF;
        IF ROW(NEW.service_order_id, NEW.labor_total, NEW.parts_total, NEW.fixhome_parts_total,
          NEW.technician_parts_total, NEW.technician_part_warranty_fee_total, NEW.shipping_fee,
          NEW.grand_total, NEW.commission_base, NEW.commission_rate_snapshot, NEW.commission_amount,
          NEW.shipping_policy_version, NEW.customer_shipping_share, NEW.technician_shipping_share,
          NEW.parts_warranty_ops_fee, NEW.parts_warranty_ops_rate_snapshot)
          IS DISTINCT FROM ROW(OLD.service_order_id, OLD.labor_total, OLD.parts_total, OLD.fixhome_parts_total,
          OLD.technician_parts_total, OLD.technician_part_warranty_fee_total, OLD.shipping_fee,
          OLD.grand_total, OLD.commission_base, OLD.commission_rate_snapshot, OLD.commission_amount,
          OLD.shipping_policy_version, OLD.customer_shipping_share, OLD.technician_shipping_share,
          OLD.parts_warranty_ops_fee, OLD.parts_warranty_ops_rate_snapshot) THEN
          IF coalesce(current_setting('app.invoice_reissue', true), '') = 'on'
            AND OLD.payment_status::text = 'unpaid' AND NEW.payment_status::text = 'unpaid'
            AND NEW.service_order_id = OLD.service_order_id THEN
            RETURN NEW;
          END IF;
          RAISE EXCEPTION 'Invoice financial snapshot is immutable';
        END IF;
        RETURN NEW;
      END $$`);
  }

  public async down(): Promise<void> {
    throw new Error('Forward-only: invoices may already carry parts and the warranty-operations fee; preserve financial history');
  }
}
