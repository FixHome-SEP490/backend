import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * R442 proactive technician dispatch: two additive markers.
 *
 * `booking_invitations.manual_accept_only` marks a staff-sent invitation that
 * auto-accept (the technician's "tự nhận việc" switch and the matching sweep)
 * must never take on the technician's behalf.
 *
 * `booking_invitation_groups.exhausted_at` records, atomically with the CLOSED
 * transition, that a customer round truly ran out of candidates. A legacy
 * CLOSED booking without the marker stays read-only for the service manager.
 *
 * Existing rows keep the safe default (false / NULL); no backfill runs.
 */
export class SmProactiveInvitationMarkers1797100000000 implements MigrationInterface {
  name = 'SmProactiveInvitationMarkers1797100000000';

  private async targetSchema(queryRunner: QueryRunner): Promise<{ quoted: string }> {
    const rows = await queryRunner.query('SELECT current_schema() AS target_schema');
    const name: unknown = rows?.[0]?.target_schema;
    if (typeof name !== 'string' || name.length === 0 || name.includes('\0')) {
      throw new Error('No current schema; refusing proactive invitation migration');
    }
    return { quoted: `"${name.replace(/"/g, '""')}"` };
  }

  async up(queryRunner: QueryRunner): Promise<void> {
    const schema = await this.targetSchema(queryRunner);
    await queryRunner.query(`
      ALTER TABLE ${schema.quoted}."booking_invitations"
      ADD COLUMN "manual_accept_only" boolean NOT NULL DEFAULT false
    `);
    await queryRunner.query(`
      ALTER TABLE ${schema.quoted}."booking_invitation_groups"
      ADD COLUMN "exhausted_at" timestamptz NULL
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    const schema = await this.targetSchema(queryRunner);
    await queryRunner.query(`
      ALTER TABLE ${schema.quoted}."booking_invitation_groups"
      DROP COLUMN "exhausted_at"
    `);
    await queryRunner.query(`
      ALTER TABLE ${schema.quoted}."booking_invitations"
      DROP COLUMN "manual_accept_only"
    `);
  }
}
