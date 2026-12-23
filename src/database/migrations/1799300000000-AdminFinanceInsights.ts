import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * PO 23/12/2026, admin:
 * - payments notify on change, so a VNPay attempt that is pending, failed or cancelled shows on the
 *   admin payments page without a reload. The payload carries the row id only, never an amount.
 * - the AI keys are now read by the code. The seeded values were never in force (the code waited
 *   30 s and had no hourly cap), so the untouched seed values move to what ran until today.
 */
export class AdminFinanceInsights1799300000000 implements MigrationInterface {
  name = 'AdminFinanceInsights1799300000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE OR REPLACE FUNCTION fixhome_payment_changed() RETURNS trigger
      LANGUAGE plpgsql AS $$
      BEGIN
        PERFORM pg_notify('fixhome_changes', json_build_object('t', 'payments', 'id', NEW.id)::text);
        RETURN NEW;
      END $$;
      REVOKE ALL ON FUNCTION fixhome_payment_changed() FROM PUBLIC;
    `);
    await queryRunner.query('DROP TRIGGER IF EXISTS payment_changed ON payments');
    await queryRunner.query(`CREATE TRIGGER payment_changed AFTER INSERT OR UPDATE ON payments
      FOR EACH ROW EXECUTE FUNCTION fixhome_payment_changed()`);
    await queryRunner.query(`UPDATE system_configs SET value = '30000', updated_at = now() WHERE key = 'ai.timeout_ms' AND value = '15000'`);
    await queryRunner.query(`UPDATE system_configs SET value = '1000', updated_at = now() WHERE key = 'ai.rate_limit_per_user_per_hour' AND value = '10'`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('DROP TRIGGER IF EXISTS payment_changed ON payments');
    await queryRunner.query('DROP FUNCTION IF EXISTS fixhome_payment_changed()');
    await queryRunner.query(`UPDATE system_configs SET value = '15000' WHERE key = 'ai.timeout_ms' AND value = '30000'`);
    await queryRunner.query(`UPDATE system_configs SET value = '10' WHERE key = 'ai.rate_limit_per_user_per_hour' AND value = '1000'`);
  }
}
