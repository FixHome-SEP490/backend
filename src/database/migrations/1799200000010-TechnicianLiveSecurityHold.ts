import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * FH-13 (PO 25/12/2026): live security holds use technician_security_holds with ledger 'LIVE' (already allowed by its
 * CHECK). The "one HELD hold per technician" index becomes "one per technician and ledger", so a sandbox hold still open
 * (fake money) can neither block nor stand in for a live one. Same index name; no row is changed, no config is touched.
 */
export class TechnicianLiveSecurityHold1799200000010 implements MigrationInterface {
  name = 'TechnicianLiveSecurityHold1799200000010';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DROP INDEX IF EXISTS uq_technician_security_holds_active;
      CREATE UNIQUE INDEX uq_technician_security_holds_active ON technician_security_holds (technician_id, ledger) WHERE state = 'HELD';
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM technician_security_holds WHERE ledger = 'LIVE' AND state = 'HELD') THEN
          RAISE EXCEPTION 'Live security holds are open; rollback requires a reviewed forward migration';
        END IF;
      END $$;
      DROP INDEX IF EXISTS uq_technician_security_holds_active;
      CREATE UNIQUE INDEX uq_technician_security_holds_active ON technician_security_holds (technician_id) WHERE state = 'HELD';
    `);
  }
}
