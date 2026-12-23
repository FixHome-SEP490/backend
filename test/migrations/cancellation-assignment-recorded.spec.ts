import { describe, expect, it, vi } from 'vitest';
import type { QueryRunner } from 'typeorm';
import { CancellationAssignmentRecorded1799200000001 } from '../../src/database/migrations/1799200000001-CancellationAssignmentRecorded';

// L02 (SM UAT closure 23/12/2026): additive flag, no backfill; older rows read as "not recorded".
describe('CancellationAssignmentRecorded1799200000001', () => {
  it('adds one boolean column, false for every existing row, and touches nothing else', async () => {
    const runner = { query: vi.fn(async (_sql: string) => []) };
    await new CancellationAssignmentRecorded1799200000001().up(runner as unknown as QueryRunner);
    expect(runner.query).toHaveBeenCalledTimes(1);
    expect(runner.query.mock.calls[0][0]).toBe('ALTER TABLE "cancellations" ADD COLUMN IF NOT EXISTS "assignment_recorded" boolean NOT NULL DEFAULT false');
  });

  it('rolls back by dropping only that column', async () => {
    const runner = { query: vi.fn(async (_sql: string) => []) };
    await new CancellationAssignmentRecorded1799200000001().down(runner as unknown as QueryRunner);
    expect(runner.query.mock.calls.map((call) => call[0])).toEqual(['ALTER TABLE "cancellations" DROP COLUMN IF EXISTS "assignment_recorded"']);
  });

  it('keeps the name the dev release records', () => {
    expect(new CancellationAssignmentRecorded1799200000001().name).toBe('CancellationAssignmentRecorded1799200000001');
  });
});
