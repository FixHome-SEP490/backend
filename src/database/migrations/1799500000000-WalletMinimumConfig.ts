import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * PO 26/12/2026 (bugs 432, 449). wallet.minimum_balance was only in the seed, so a database built from migrations had no
 * row and the admin could not set it (404). It is added here with the value the code already fell back to; an existing
 * value is never overwritten. The exit security reserve is gone: its rows stay (a release check counts them) but are
 * switched off and set to 0, and nothing reads them any more.
 */
export class WalletMinimumConfig1799500000000 implements MigrationInterface {
  name = 'WalletMinimumConfig1799500000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      INSERT INTO system_configs (key, value, value_type, description)
      VALUES ('wallet.minimum_balance', '200000', 'bigint', 'Số dư tối thiểu trong ví để kỹ thuật viên được nhận đơn (VND). Phần này không rút được khi còn hợp tác.')
      ON CONFLICT (key) DO NOTHING;
    `);
    await queryRunner.query(`
      UPDATE system_configs SET value = CASE key WHEN 'wallet.technician_cooperation_security_reserve_vnd' THEN '0' ELSE 'off' END,
        description = 'Đã bỏ (PO 26/12/2026): không còn khoản bảo đảm khi dừng hợp tác.'
      WHERE key IN ('wallet.technician_cooperation_security_reserve_vnd', 'technician.cooperation_reserve_live',
        'technician.cooperation_reserve_sandbox');
    `);
  }

  public async down(): Promise<void> {
    // Nothing to undo: the minimum keeps whatever the admin set, and the reserve stays retired.
  }
}
