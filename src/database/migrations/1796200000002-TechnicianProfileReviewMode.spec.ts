import { describe, expect, it, vi } from 'vitest';
import { TechnicianProfileReviewMode1796200000002 } from './1796200000002-TechnicianProfileReviewMode';

describe('TechnicianProfileReviewMode1796200000002', () => {
  it('adds nullable attempt/mode fields, revision validation, and visit association', async () => {
    const runner = { query: vi.fn().mockResolvedValue(undefined) };
    await new TechnicianProfileReviewMode1796200000002().up(runner as never);
    expect(runner.query).toHaveBeenCalledTimes(3);
    expect(runner.query.mock.calls.map(([sql]) => String(sql)).join('\n')).toContain('ADD COLUMN "review_attempt_id" uuid');
    expect(runner.query.mock.calls.map(([sql]) => String(sql)).join('\n')).toContain('ADD COLUMN "review_mode" varchar(16)');
    expect(runner.query.mock.calls.map(([sql]) => String(sql)).join('\n')).toContain('CHECK ("review_mode" IS NULL OR "review_mode" IN (\'online\', \'in_person\'))');
    expect(runner.query.mock.calls.map(([sql]) => String(sql)).join('\n')).toContain('"technician_id", "review_attempt_id", "status"');
  });

  it('rolls back only the columns and index introduced by this migration', async () => {
    const runner = { query: vi.fn().mockResolvedValue(undefined) };
    await new TechnicianProfileReviewMode1796200000002().down(runner as never);
    expect(runner.query).toHaveBeenCalledTimes(3);
    expect(String(runner.query.mock.calls[0][0])).toContain('DROP INDEX "idx_office_visits_review_attempt"');
    expect(String(runner.query.mock.calls[1][0])).toContain('DROP COLUMN "review_attempt_id"');
    expect(String(runner.query.mock.calls[2][0])).toContain('DROP CONSTRAINT "ck_technician_profiles_review_mode"');
  });
});
