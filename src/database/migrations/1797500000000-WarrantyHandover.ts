import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Warranty handover (lead approval 17/12/2026): a manager may hand a claim to another technician.
 * FixHome advances the new technician's pay: the original technician's wallet is charged at once
 * (refunded when a manager judges the reason valid) and the new technician is paid on completion,
 * or a fixed visit fee when the claim turns out not covered. Forward-only.
 */
export class WarrantyHandover1797500000000 implements MigrationInterface {
  name = 'WarrantyHandover1797500000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE warranty_claims ADD COLUMN handover_count int NOT NULL DEFAULT 0;

      CREATE TABLE warranty_handovers (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        warranty_claim_id uuid NOT NULL REFERENCES warranty_claims(id) ON DELETE RESTRICT,
        sequence int NOT NULL,
        from_technician_id uuid REFERENCES users(id) ON DELETE RESTRICT,
        to_technician_id uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
        manager_id uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
        reason_code varchar(32),
        advance_amount bigint NOT NULL DEFAULT 0 CHECK (advance_amount >= 0),
        charged boolean NOT NULL DEFAULT false,
        refunded_at timestamptz,
        created_at timestamptz NOT NULL DEFAULT now(),
        UNIQUE (warranty_claim_id, sequence)
      );

      INSERT INTO "system_configs" ("key", "value", "value_type", "description")
      VALUES
        ('warranty.replacement_labor_cap', '500000', 'bigint',
         'Trần tiền công (VND) trả cho kỹ thuật viên mới khi nhận bảo hành giao lại; cũng là mức ứng thu từ kỹ thuật viên gốc'),
        ('warranty.replacement_visit_fee', '100000', 'bigint',
         'Phí đi lại cố định (VND) trả cho kỹ thuật viên mới khi kết luận không thuộc bảo hành; khách không phải trả')
      ON CONFLICT ("key") DO NOTHING;
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM warranty_handovers) THEN
          RAISE EXCEPTION 'Warranty handovers exist; rollback requires a reviewed forward migration';
        END IF;
      END $$;
      DELETE FROM "system_configs" WHERE "key" IN ('warranty.replacement_labor_cap', 'warranty.replacement_visit_fee');
      DROP TABLE warranty_handovers;
      ALTER TABLE warranty_claims DROP COLUMN handover_count;
    `);
  }
}
