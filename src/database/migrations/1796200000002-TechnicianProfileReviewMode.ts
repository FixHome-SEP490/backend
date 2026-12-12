import { MigrationInterface, QueryRunner } from 'typeorm';

/** Additive per-attempt profile review mode and office-visit association. */
export class TechnicianProfileReviewMode1796200000002 implements MigrationInterface {
  name = 'TechnicianProfileReviewMode1796200000002';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "technician_profiles"
      ADD COLUMN "review_attempt_id" uuid,
      ADD COLUMN "review_mode" varchar(16),
      ADD COLUMN "review_revision" integer NOT NULL DEFAULT 0,
      ADD CONSTRAINT "ck_technician_profiles_review_mode"
        CHECK ("review_mode" IS NULL OR "review_mode" IN ('online', 'in_person'))`);
    await queryRunner.query(`ALTER TABLE "technician_office_visits" ADD COLUMN "review_attempt_id" uuid`);
    await queryRunner.query(`CREATE INDEX "idx_office_visits_review_attempt"
      ON "technician_office_visits" ("technician_id", "review_attempt_id", "status")`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX "idx_office_visits_review_attempt"`);
    await queryRunner.query(`ALTER TABLE "technician_office_visits" DROP COLUMN "review_attempt_id"`);
    await queryRunner.query(`ALTER TABLE "technician_profiles"
      DROP CONSTRAINT "ck_technician_profiles_review_mode",
      DROP COLUMN "review_revision",
      DROP COLUMN "review_mode",
      DROP COLUMN "review_attempt_id"`);
  }
}
