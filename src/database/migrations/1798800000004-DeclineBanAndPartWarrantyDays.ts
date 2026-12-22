import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * (1) A technician whose warranty decline a manager judged unjustified cannot take new jobs for `warranty.decline_ban_days`
 * (PO 22/12/2026). It is its own column, not `work_suspended_until`: warranty claims, the warranty calendar and
 * reassignment keep reaching that technician.
 * (2) The warranty days a technician promises for each part he declares. FixHome warrants labour only; this is kept as
 * evidence for disputes. Old declarations stay NULL ("not recorded").
 */
export class DeclineBanAndPartWarrantyDays1798800000004 implements MigrationInterface {
  name = 'DeclineBanAndPartWarrantyDays1798800000004';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE "technician_profiles" ADD COLUMN IF NOT EXISTS "new_job_banned_until" timestamptz`);
    await q.query(`ALTER TABLE "order_part_declarations"
      ADD COLUMN IF NOT EXISTS "warranty_days" int CHECK ("warranty_days" IS NULL OR "warranty_days" BETWEEN 0 AND 3650)`);
    await q.query(`INSERT INTO "system_configs" ("key", "value", "value_type", "description") VALUES
      ('warranty.decline_ban_days', '7', 'int', 'Số ngày kỹ thuật viên bị cấm nhận đơn mới khi từ chối bảo hành không chính đáng (0 = tắt). Bảo hành vẫn nhận bình thường'),
      ('warranty.customer_slot_expire_days', '7', 'int', 'Days a customer has to pick a new warranty session before the claim closes itself')
      ON CONFLICT ("key") DO NOTHING`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DELETE FROM "system_configs" WHERE "key" IN ('warranty.decline_ban_days', 'warranty.customer_slot_expire_days')`);
    await q.query(`ALTER TABLE "order_part_declarations" DROP COLUMN IF EXISTS "warranty_days"`);
    await q.query(`ALTER TABLE "technician_profiles" DROP COLUMN IF EXISTS "new_job_banned_until"`);
  }
}
