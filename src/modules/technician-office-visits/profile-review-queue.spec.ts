import { describe, expect, it, vi } from 'vitest';
import { OnboardingStatus, VerificationStatus } from '../../shared/enums';
import { PROFILE_REVIEW_PAGE, PROFILE_REVIEW_SCAN_MAX, ProfileReviewService } from './profile-review.service';

// V6 WEB-02: the review queue is read page by page, so counts and the stage filter stay exact past 200 rows.
function make(total: number | 'endless') {
  const profileAt = (i: number) => ({ id: `p-${i}`, userId: `t-${i}`, user: { fullName: `KTV ${i}`, email: '', phoneNumber: null },
    identityVerifiedAt: new Date(Date.UTC(2026, 11, 1, 0, 0, i)), verificationStatus: VerificationStatus.PENDING,
    onboardingStatus: OnboardingStatus.SUBMITTED, reviewMode: null, profileReviewRejectionReason: null });
  const profiles = {
    find: vi.fn(async ({ skip, take }: { skip: number; take: number }) => {
      const end = total === 'endless' ? skip + take : Math.min(total, skip + take);
      return Array.from({ length: Math.max(0, end - skip) }, (_, k) => profileAt(skip + k));
    }),
  };
  // Every third technician has a verified identity check: two stages in the queue.
  const verifications = { find: vi.fn(async ({ where }: { where: { technicianId: { _value: string[] } } }) =>
    where.technicianId._value.filter((id) => Number(id.slice(2)) % 3 === 0)
      .map((technicianId) => ({ technicianId, status: VerificationStatus.VERIFIED }))) };
  const service = new ProfileReviewService(profiles as never, { find: vi.fn(async () => []) } as never, verifications as never,
    { getInt: vi.fn(async () => 2) } as never, { get: vi.fn().mockReturnValue('false') } as never, {} as never);
  return { service, profiles };
}

describe('V6 WEB-02 profile review queue', () => {
  it('counts every stage over the whole queue (450 rows), and the first page is still 200', async () => {
    const { service } = make(450);
    const summary = await service.summary();
    expect(summary.state).toBe('ok');
    if (summary.state !== 'ok') return;
    expect(summary.total).toBe(450);
    expect(Object.values(summary.stages).reduce((a, b) => a + (b ?? 0), 0)).toBe(450);
    expect(Object.keys(summary.stages).length).toBeGreaterThanOrEqual(2);
    expect(await service.list()).toHaveLength(PROFILE_REVIEW_PAGE);
  });

  it('a stage filter reads past the first 200 candidates and returns only that stage', async () => {
    const { service } = make(450);
    const summary = await service.summary();
    if (summary.state !== 'ok') throw new Error('expected ok');
    const [stage, count] = Object.entries(summary.stages).sort((a, b) => (a[1] ?? 0) - (b[1] ?? 0))[0];
    const rows = await service.list(stage as never);
    expect(rows).toHaveLength(Math.min(count ?? 0, PROFILE_REVIEW_PAGE));
    expect(rows.every((row) => row.stage === stage)).toBe(true);
  });

  it('a queue larger than the scan limit is unavailable, never a low number', async () => {
    const { service, profiles } = make('endless');
    expect(await service.summary()).toEqual({ state: 'unavailable' });
    expect(await service.scanAll()).toBeNull();
    // Two scans (summary, then scanAll), each stopping at the limit.
    expect(profiles.find.mock.calls.length).toBe(2 * PROFILE_REVIEW_SCAN_MAX / PROFILE_REVIEW_PAGE);
  });
});
