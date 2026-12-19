import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Warranty exceptions (lead approval 17/12/2026): a technician is reminded after 12 hours and a
 * manager told after 24, a technician who cannot come reports a reason a manager judges, and a
 * valid reason sends the customer back to pick a new session with the same technician.
 * Forward-only; nullable or defaulted additions.
 */
export class WarrantyUnavailableAndRemind1797300000000 implements MigrationInterface {
  name = 'WarrantyUnavailableAndRemind1797300000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE warranty_claims
        ADD COLUMN tech_reminded_at timestamptz,
        ADD COLUMN customer_slot_required boolean NOT NULL DEFAULT false,
        ADD COLUMN decline_evidence_refs jsonb;

      INSERT INTO "system_configs" ("key", "value", "value_type", "description")
      VALUES
        ('warranty.tech_remind_hours', '12', 'int',
         'Giờ sau khi yêu cầu bảo hành được giao mà thợ chưa nhận thì nhắc thợ một lần'),
        ('warranty.unavailable_review_hours', '12', 'int',
         'Giờ quản lý phải xem xét lý do thợ không đến được hoặc không phản hồi; quá hạn thì nhắc quản lý')
      ON CONFLICT ("key") DO NOTHING;

      UPDATE "system_configs"
         SET "value" = '24',
             "description" = 'Giờ thợ phải nhận hoặc từ chối yêu cầu bảo hành; quá hạn thì báo quản lý xem xét và giao lại'
       WHERE "key" = 'warranty.tech_response_hours' AND "value" = '48';
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      UPDATE "system_configs" SET "value" = '48' WHERE "key" = 'warranty.tech_response_hours' AND "value" = '24';
      DELETE FROM "system_configs" WHERE "key" IN ('warranty.tech_remind_hours', 'warranty.unavailable_review_hours');
      ALTER TABLE warranty_claims
        DROP COLUMN decline_evidence_refs,
        DROP COLUMN customer_slot_required,
        DROP COLUMN tech_reminded_at;
    `);
  }
}
