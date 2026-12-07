import { MigrationInterface, QueryRunner } from 'typeorm';

/** Khách phải xác thực SĐT mới đặt lịch, thợ mới nhận việc; tài khoản có sẵn coi như đã xác thực. */
export class RequirePhoneVerified1795700000000 implements MigrationInterface {
  name = 'RequirePhoneVerified1795700000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      INSERT INTO "system_configs" ("key", "value", "value_type", "description")
      VALUES ('auth.require_phone_verified', '1', 'int',
              'Bắt buộc xác thực số điện thoại trước khi khách đặt lịch và kỹ thuật viên nhận việc')
      ON CONFLICT ("key") DO NOTHING
    `);
    await queryRunner.query(`UPDATE "users" SET "is_phone_verified" = true WHERE "phone_number" IS NOT NULL AND "phone_number" <> ''`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DELETE FROM "system_configs" WHERE "key" = 'auth.require_phone_verified'`);
  }
}
