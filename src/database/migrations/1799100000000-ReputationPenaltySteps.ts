import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * The admin sets the three reputation penalty steps (PO 23/12/2026). Data only: six system_configs rows holding the
 * values the code used until now (below 70 -> 72 hours, below 40 -> 7 days, 20 or less -> 30 days); 0 points still locks.
 */
export const REPUTATION_PENALTY_STEP_ROWS: Array<[string, string, string]> = [
  ['reputation.penalty_1_below_points', '70', 'Điểm uy tín dưới mức này thì tạm khoá đặt lịch hoặc nhận việc (mức 1)'],
  ['reputation.penalty_1_hours', '72', 'Số giờ tạm khoá ở mức 1'],
  ['reputation.penalty_2_below_points', '40', 'Điểm uy tín dưới mức này thì tạm khoá lâu hơn (mức 2)'],
  ['reputation.penalty_2_hours', '168', 'Số giờ tạm khoá ở mức 2'],
  ['reputation.penalty_3_at_most_points', '20', 'Điểm uy tín từ mức này trở xuống thì tạm khoá dài nhất (mức 3); hết điểm thì khoá tài khoản'],
  ['reputation.penalty_3_hours', '720', 'Số giờ tạm khoá ở mức 3'],
];

export class ReputationPenaltySteps1799100000000 implements MigrationInterface {
  name = 'ReputationPenaltySteps1799100000000';

  public async up(q: QueryRunner): Promise<void> {
    for (const [key, value, description] of REPUTATION_PENALTY_STEP_ROWS) {
      await q.query(
        `INSERT INTO "system_configs" ("key", "value", "value_type", "description") VALUES ($1, $2, 'int', $3) ON CONFLICT ("key") DO NOTHING`,
        [key, value, description],
      );
    }
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DELETE FROM "system_configs" WHERE "key" = ANY($1)`, [REPUTATION_PENALTY_STEP_ROWS.map(([key]) => key)]);
  }
}
