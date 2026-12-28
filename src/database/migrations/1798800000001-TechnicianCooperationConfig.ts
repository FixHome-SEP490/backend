import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * V3 C03 (decisions 21/12/2026): three new keys, safe defaults. Exit stays off, the reserve amount is 0 (D01 open) and no
 * real money is held. Kept apart from wallet.minimum_balance. Existing values are never overwritten.
 */
export class TechnicianCooperationConfig1798800000001 implements MigrationInterface {
  name = 'TechnicianCooperationConfig1798800000001';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      INSERT INTO system_configs (key, value, value_type, description)
      VALUES
        ('technician.cooperation_exit_enabled', 'off', 'enum', 'Cho phép kỹ thuật viên tạo lần dừng hợp tác mới (on/off). Tắt không đảo lần dừng đã có.'),
        ('wallet.technician_cooperation_security_reserve_vnd', '0', 'bigint', 'Khoản bảo đảm khi kỹ thuật viên dừng hợp tác (VND). Tách khỏi mức tối thiểu nhận việc.'),
        ('technician.cooperation_reserve_live', 'off', 'enum', 'Giữ tiền thật cho khoản bảo đảm (on/off). Tắt thì chỉ hiển thị, không giữ tiền.')
      ON CONFLICT (key) DO NOTHING;
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DELETE FROM system_configs WHERE key IN ('technician.cooperation_exit_enabled',
        'wallet.technician_cooperation_security_reserve_vnd', 'technician.cooperation_reserve_live');
    `);
  }
}
