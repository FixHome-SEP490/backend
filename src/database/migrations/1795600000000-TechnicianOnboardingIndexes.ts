import { MigrationInterface, QueryRunner } from 'typeorm';

/** Registration status reads: the latest KYC and the office visits of one technician, both filtered by technician_id. */
export class TechnicianOnboardingIndexes1795600000000 implements MigrationInterface {
  name = 'TechnicianOnboardingIndexes1795600000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE INDEX IF NOT EXISTS "idx_technician_verifications_tech_submitted" ON "technician_verifications" ("technician_id", "submitted_at" DESC)`);
    await queryRunner.query(`CREATE INDEX IF NOT EXISTS "idx_office_visits_technician_status" ON "technician_office_visits" ("technician_id", "status", "scheduled_at" DESC)`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX IF EXISTS "idx_office_visits_technician_status"`);
    await queryRunner.query(`DROP INDEX IF EXISTS "idx_technician_verifications_tech_submitted"`);
  }
}
