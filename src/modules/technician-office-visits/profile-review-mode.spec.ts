import { describe, expect, it, vi } from 'vitest';
import { ConflictException, BadRequestException } from '@nestjs/common';
import { AccountStatus, OnboardingStatus, Role, VerificationStatus } from '../../shared/enums';
import { TechnicianProfile } from '../technicians/entities/technician-profile.entity';
import { TechnicianVerification } from '../technician-verifications/entities/technician-verification.entity';
import { User } from '../users/entities/user.entity';
import { OfficeVisit, OfficeVisitStatus } from './entities/office-visit.entity';
import { createReviewToken } from './review-attempt';
import { ProfileReviewService } from './profile-review.service';

function build(
  scheduled = false,
  notifications?: { createNotification: ReturnType<typeof vi.fn> },
  onlineReviewEnabled = false,
) {
  const profile = {
    id: 'profile-1', userId: 'tech-1', reviewAttemptId: 'attempt-1', reviewMode: null,
    reviewRevision: 0, onboardingStatus: OnboardingStatus.SUBMITTED,
    verificationStatus: VerificationStatus.PENDING, identityVerifiedAt: new Date(),
  };
  const visitRows = scheduled
    ? [{ id: 'visit-1', technicianId: 'tech-1', reviewAttemptId: 'attempt-1', status: OfficeVisitStatus.SCHEDULED }]
    : [];
  const userRepo = {
    findOne: vi.fn(async ({ where }) => where.id === 'sm-1'
      ? { id: 'sm-1', role: Role.SERVICE_MANAGER, status: AccountStatus.ACTIVE, isActive: true }
      : { id: 'tech-1', role: Role.TECHNICIAN, status: AccountStatus.ACTIVE, isActive: true }),
  };
  const kycRepo = { findOne: vi.fn().mockResolvedValue({ id: 'kyc-current', status: VerificationStatus.VERIFIED }) };
  const profileRepo = { findOne: vi.fn().mockResolvedValue(profile), save: vi.fn(async (value) => Object.assign(profile, value)) };
  const visitRepo = { find: vi.fn().mockResolvedValue(visitRows) };
  const repos = new Map<unknown, unknown>([
    [User, userRepo], [TechnicianVerification, kycRepo], [TechnicianProfile, profileRepo], [OfficeVisit, visitRepo],
  ]);
  const transactionState = { committed: false };
  const transaction = vi.fn(async (callback: (m: unknown) => unknown) => {
      const result = await callback(manager);
      transactionState.committed = true;
      return result;
    });
  const manager = {
    transaction,
    getRepository: (entity: unknown) => repos.get(entity),
  };
  Object.assign(profileRepo, { manager });
  const audit = { logWithManagerStrict: vi.fn().mockResolvedValue(undefined) };
  const service = new ProfileReviewService(
    profileRepo as never,
    visitRepo as never,
    kycRepo as never,
    { getInt: vi.fn().mockResolvedValue(2) } as never,
    { get: vi.fn().mockReturnValue(onlineReviewEnabled ? 'true' : 'false') } as never,
    audit as never,
    notifications as never,
  );
  return { service, profile, profileRepo, audit, visitRows, transactionState, transaction };
}

describe('ProfileReviewService.setReviewMode', () => {
  it('sets online mode with a current token and returns a fresh token and profile stage', async () => {
    const h = build(false, undefined, true);
    const token = createReviewToken(h.profile as never, 'kyc-current');
    const result = await h.service.setReviewMode('tech-1', 'sm-1', {
      mode: 'online', expectedReviewToken: token,
    });
    expect(result).toMatchObject({ reviewMode: 'online', stage: 'profile_review' });
    expect(result.reviewToken).not.toBe(token);
    expect(h.profile.reviewRevision).toBe(1);
    expect(h.audit.logWithManagerStrict).toHaveBeenCalled();
  });

  it('rejects stale review tokens without saving or auditing', async () => {
    const h = build(false, undefined, true);
    await expect(h.service.setReviewMode('tech-1', 'sm-1', {
      mode: 'online', expectedReviewToken: 'stale',
    })).rejects.toThrow(ConflictException);
    expect(h.profileRepo.save).not.toHaveBeenCalled();
    expect(h.audit.logWithManagerStrict).not.toHaveBeenCalled();
  });

  it('does not notify when the review-mode transaction rolls back', async () => {
    const notifications = { createNotification: vi.fn() };
    const h = build(false, notifications, true);
    h.audit.logWithManagerStrict.mockRejectedValue(new Error('audit failed'));
    const token = createReviewToken(h.profile as never, 'kyc-current');

    await expect(h.service.setReviewMode('tech-1', 'sm-1', {
      mode: 'online', expectedReviewToken: token,
    })).rejects.toThrow('audit failed');

    expect(h.transactionState.committed).toBe(false);
    expect(notifications.createNotification).not.toHaveBeenCalled();
  });

  it('treats the same mode with the current token as a no-op', async () => {
    const notifications = { createNotification: vi.fn() };
    const h = build(false, notifications, true);
    h.profile.reviewMode = 'online';
    const token = createReviewToken(h.profile as never, 'kyc-current');
    const result = await h.service.setReviewMode('tech-1', 'sm-1', {
      mode: 'online', expectedReviewToken: token,
    });
    expect(result.reviewToken).toBe(token);
    expect(h.profile.reviewRevision).toBe(0);
    expect(h.profileRepo.save).not.toHaveBeenCalled();
    expect(h.audit.logWithManagerStrict).not.toHaveBeenCalled();
    expect(notifications.createNotification).not.toHaveBeenCalled();
  });

  it('requires a reason for in-person mode and will not switch online with a scheduled visit', async () => {
    const noReason = build();
    const token = createReviewToken(noReason.profile as never, 'kyc-current');
    await expect(noReason.service.setReviewMode('tech-1', 'sm-1', {
      mode: 'in_person', expectedReviewToken: token,
    })).rejects.toThrow(BadRequestException);

    const withVisit = build(true, undefined, true);
    const scheduledToken = createReviewToken(withVisit.profile as never, 'kyc-current');
    await expect(withVisit.service.setReviewMode('tech-1', 'sm-1', {
      mode: 'online', expectedReviewToken: scheduledToken,
    })).rejects.toThrow(ConflictException);
    expect(withVisit.profileRepo.save).not.toHaveBeenCalled();
  });

  it('keeps online selection dark with no transaction, write, audit, or notification', async () => {
    const notifications = { createNotification: vi.fn() };
    const h = build(false, notifications);
    const token = createReviewToken(h.profile as never, 'kyc-current');

    await expect(h.service.setReviewMode('tech-1', 'sm-1', {
      mode: 'online', expectedReviewToken: token,
    })).rejects.toThrow(ConflictException);

    expect(h.profileRepo.save).not.toHaveBeenCalled();
    expect(h.audit.logWithManagerStrict).not.toHaveBeenCalled();
    expect(notifications.createNotification).not.toHaveBeenCalled();
    expect(h.transaction).not.toHaveBeenCalled();
  });

  it('reports online review disabled in staff detail by default', async () => {
    const h = build();
    await expect(h.service.get('tech-1')).resolves.toMatchObject({ onlineReviewEnabled: false });
  });

  it('reports online review enabled in staff detail when explicitly configured', async () => {
    const h = build(false, undefined, true);
    await expect(h.service.get('tech-1')).resolves.toMatchObject({ onlineReviewEnabled: true });
  });

  it('blocks an already-online approval while dark without writing', async () => {
    const h = build();
    h.profile.reviewMode = 'online';
    await expect(h.service.approve('tech-1', 'sm-1', {
      skills: [{ skillId: 'skill-1', level: 'ADVANCED', approved: true }],
    })).rejects.toThrow(ConflictException);

    expect(h.profileRepo.save).not.toHaveBeenCalled();
    expect(h.audit.logWithManagerStrict).not.toHaveBeenCalled();
    expect(h.transactionState.committed).toBe(false);
  });

  it('notifies the applicant once after a real mode change without exposing the internal reason', async () => {
    const notifications = { createNotification: vi.fn() };
    const h = build(false, notifications, true);
    const token = createReviewToken(h.profile as never, 'kyc-current');
    const reason = 'Bản giấy cần được đối chiếu trực tiếp.';

    await h.service.setReviewMode('tech-1', 'sm-1', { mode: 'in_person', reason, expectedReviewToken: token });

    expect(h.transactionState.committed).toBe(true);
    expect(notifications.createNotification).toHaveBeenCalledOnce();
    const notice = notifications.createNotification.mock.calls[0][0];
    expect(notice).toMatchObject({
      userId: 'tech-1',
      type: 'KYC_IDENTITY_APPROVED',
      referenceType: 'technician_verification',
      referenceId: 'kyc-current',
    });
    expect(notice.message).toContain('gặp trực tiếp');
    expect(notice.message).not.toContain(reason);
  });
});
