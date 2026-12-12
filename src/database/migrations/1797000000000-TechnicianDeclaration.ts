import { MigrationInterface, QueryRunner } from 'typeorm';

export class TechnicianDeclaration1797000000000 implements MigrationInterface {
  // Every migration declares its name: the DEV cash/reputation gate sorts the image's migrations by it.
  name = 'TechnicianDeclaration1797000000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE technician_profiles
      ADD COLUMN personal_declaration_at timestamptz,
      ADD COLUMN personal_declaration_version varchar(32),
      ADD COLUMN declaration_at timestamptz,
      ADD COLUMN declaration_version varchar(32)`);
    await queryRunner.query('ALTER TABLE technician_verifications ADD COLUMN date_of_birth date');
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('ALTER TABLE technician_verifications DROP COLUMN date_of_birth');
    await queryRunner.query(`ALTER TABLE technician_profiles
      DROP COLUMN personal_declaration_at, DROP COLUMN personal_declaration_version,
      DROP COLUMN declaration_at, DROP COLUMN declaration_version`);
  }
}
