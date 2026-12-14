import { describe, expect, it, vi } from 'vitest';
import { BadRequestException } from '@nestjs/common';
import { TechnicianOnboardingService } from './technician-onboarding.service';
import { AccountStatus, OnboardingStatus, Role, VerificationStatus } from '../../shared/enums';
import { TechnicianProfile } from './entities/technician-profile.entity';
import { TechnicianSkill } from './entities/technician-skill.entity';
import { TechnicianSkillVerification } from './entities/technician-skill-verification.entity';
import { TechnicianServiceArea } from './entities/technician-service-area.entity';
import { Service } from '../services/entities/service.entity';
import { TechnicianVerification } from '../technician-verifications/entities/technician-verification.entity';
import { OfficeVisit } from '../technician-office-visits/entities/office-visit.entity';
import { User } from '../users/entities/user.entity';

const userId = 'user-1';

function build(over: { profile?: Record<string, unknown>; kyc?: Record<string, unknown> | null; visits?: Record<string, unknown>[]; skills?: Record<string, unknown>[] } = {}) {
  const profile = {
    id: 'profile-1',
    userId,
    onboardingStatus: OnboardingStatus.SUBMITTED,
    verificationStatus: VerificationStatus.PENDING,
    onboardingStep: 5,
    yearsExperience: 3,
    identityVerifiedAt: null,
    profileReviewRejectionReason: null,
    ...over.profile,
  };
  const skills = over.skills ?? [];
  const profileRepo = { findOne: vi.fn().mockResolvedValue(profile), save: vi.fn(async (p) => p) };
  const skillRepo = {
    count: vi.fn().mockResolvedValue(skills.length),
    find: vi.fn().mockResolvedValue(skills),
    remove: vi.fn(),
    save: vi.fn(async (s) => s),
    create: vi.fn((s) => s),
  };
  const serviceRepo = {
    createQueryBuilder: vi.fn(() => ({
      where: vi.fn().mockReturnThis(),
      andWhere: vi.fn().mockReturnThis(),
      getMany: vi.fn().mockResolvedValue([{ id: 'svc-1' }, { id: 'svc-2' }]),
    })),
  };
  const skillVerificationRepo = {
    find: vi.fn().mockResolvedValue([]),
    create: vi.fn((v) => v),
    save: vi.fn(async (list: object[]) => list.map((v, i) => ({ id: `req-${i}`, ...v }))),
  };
  const userRepo = { findOne: vi.fn().mockResolvedValue({ id: userId, role: Role.TECHNICIAN, status: AccountStatus.ACTIVE, isActive: true, dateOfBirth: '1990-01-01', gender: 'male', citizenIdNumber: '079203001234' }) };
  const areaRepo = { find: vi.fn().mockResolvedValue([]) };
  const kycRepo = { findOne: vi.fn().mockResolvedValue(over.kyc === undefined ? { status: VerificationStatus.PENDING, dateOfBirth: '1990-01-01' } : over.kyc) };
  const visitRepo = { find: vi.fn().mockResolvedValue(over.visits ?? []) };
  const repositories = new Map<unknown, unknown>([
    [TechnicianProfile, profileRepo], [TechnicianSkill, skillRepo], [TechnicianServiceArea, areaRepo],
    [User, userRepo], [Service, serviceRepo], [TechnicianVerification, kycRepo], [OfficeVisit, visitRepo],
    [TechnicianSkillVerification, skillVerificationRepo],
  ]);
  const manager = { transaction: async (callback: (m: unknown) => unknown) => callback(manager), getRepository: (entity: unknown) => repositories.get(entity) };
  Object.assign(profileRepo, { manager });
  const service = new TechnicianOnboardingService(
    profileRepo as never,
    skillRepo as never,
    areaRepo as never,
    userRepo as never,
    serviceRepo as never,
    kycRepo as never,
    visitRepo as never,
    { getInt: vi.fn().mockResolvedValue(2), getString: vi.fn().mockResolvedValue('') } as never,
    skillVerificationRepo as never,
  );
  return { service, profile, profileRepo, skillRepo, skillVerificationRepo };
}

describe('technician onboarding review stages', () => {
  it('a verified KYC alone is the identity step and status reads do not mutate the profile', async () => {
    const { service, profile, profileRepo } = build({ kyc: { status: VerificationStatus.VERIFIED, reviewedAt: new Date('2026-11-09T01:00:00Z') } });
    const status = await service.getOnboardingStatus(userId);
    expect(status.onboardingStatus).toBe(OnboardingStatus.SUBMITTED);
    expect(status.verificationStatus).toBe(VerificationStatus.PENDING);
    expect(status.reviewStage).toBe('visit_required');
    expect(status.reviewMode).toBeNull();
    expect(status.reviewInstruction).toContain('thông báo bước tiếp theo');
    expect(profile.identityVerifiedAt).toBeNull();
    expect(profileRepo.save).not.toHaveBeenCalled();
  });

  it('does not reuse an older identity timestamp while the latest KYC is pending', async () => {
    const { service } = build({
      profile: { identityVerifiedAt: new Date('2026-11-01T00:00:00.000Z'), onboardingStatus: OnboardingStatus.REJECTED },
      kyc: { status: VerificationStatus.PENDING },
    });
    const status = await service.getOnboardingStatus(userId);
    expect(status.reviewStage).toBe('identity_review');
  });

  it('only the profile review (profile verified) makes the technician approved', async () => {
    const { service } = build({ profile: { verificationStatus: VerificationStatus.VERIFIED, onboardingStatus: OnboardingStatus.SUBMITTED } });
    const status = await service.getOnboardingStatus(userId);
    expect(status.onboardingStatus).toBe(OnboardingStatus.APPROVED);
    expect(status.reviewStage).toBe('approved');
  });

  it('reports the scheduled visit and the profile rejection reason separately from the identity result', async () => {
    const visit = { id: 'v1', officeId: 'o1', office: { name: 'Trụ sở Quận 1', address: '12 Lê Lợi' }, scheduledAt: new Date('2026-11-10T07:00:00Z'), status: 'scheduled' };
    const scheduled = build({ profile: { identityVerifiedAt: new Date() }, kyc: { status: VerificationStatus.VERIFIED }, visits: [visit] });
    const a = await scheduled.service.getOnboardingStatus(userId);
    expect(a.reviewStage).toBe('visit_scheduled');
    expect(a.officeVisit).toMatchObject({ officeName: 'Trụ sở Quận 1', scheduledAt: '2026-11-10T07:00:00.000Z' });

    const rejected = build({
      profile: { identityVerifiedAt: new Date(), onboardingStatus: OnboardingStatus.REJECTED, profileReviewRejectionReason: 'Bằng không rõ' },
      kyc: { status: VerificationStatus.VERIFIED },
    });
    const b = await rejected.service.getOnboardingStatus(userId);
    expect(b.reviewStage).toBe('profile_rejected');
    expect(b.rejectionReason).toBe('Bằng không rõ');
  });

  it('uses only visits linked to the current review attempt', async () => {
    const oldVisit = { id: 'old', officeId: 'old-office', office: { name: 'Old office', address: 'Old address' }, scheduledAt: new Date('2026-11-08T07:00:00Z'), status: 'attended', reviewAttemptId: 'attempt-old' };
    const currentVisit = { id: 'current', officeId: 'current-office', office: { name: 'Current office', address: 'Current address' }, scheduledAt: new Date('2026-11-10T07:00:00Z'), status: 'scheduled', reviewAttemptId: 'attempt-current' };
    const { service } = build({
      profile: { identityVerifiedAt: new Date(), reviewAttemptId: 'attempt-current', reviewMode: 'in_person' },
      kyc: { status: VerificationStatus.VERIFIED },
      visits: [oldVisit, currentVisit],
    });
    const status = await service.getOnboardingStatus(userId);
    expect(status.reviewStage).toBe('visit_scheduled');
    expect(status.officeVisit).toMatchObject({ id: 'current', officeName: 'Current office' });
  });

  it('shows the support phone only once the technician is blocked by missed visits', async () => {
    const missed = { id: 'm', officeId: 'o1', scheduledAt: new Date(), status: 'missed', office: null };
    const { service } = build({ profile: { identityVerifiedAt: new Date() }, kyc: { status: VerificationStatus.VERIFIED }, visits: [missed, { ...missed, id: 'm2' }] });
    const status = await service.getOnboardingStatus(userId);
    expect(status.reviewStage).toBe('visit_blocked');
  });
});

describe('technician onboarding declared skill levels', () => {
  const dto = (extra: object = {}) => ({ serviceIds: ['svc-1', 'svc-2'], yearsExperience: 3, ...extra });

  it('stores the declared level on new skills and defaults to INTERMEDIATE', async () => {
    const { service, skillRepo } = build({ profile: { onboardingStatus: OnboardingStatus.IN_PROGRESS, onboardingStep: 3 } });
    await service.saveSkills(userId, dto({ skills: [{ serviceId: 'svc-1', level: 'EXPERT' }] }) as never);
    const created = skillRepo.create.mock.calls.map((c) => c[0]);
    expect(created).toContainEqual(expect.objectContaining({ serviceId: 'svc-1', level: 'EXPERT', declaredLevel: 'EXPERT' }));
    expect(created).toContainEqual(expect.objectContaining({ serviceId: 'svc-2', level: 'INTERMEDIATE', declaredLevel: null }));
  });

  it('refuses a level for a service that is not selected', async () => {
    const { service } = build({ profile: { onboardingStatus: OnboardingStatus.IN_PROGRESS } });
    await expect(service.saveSkills(userId, dto({ skills: [{ serviceId: 'other', level: 'ADVANCED' }] }) as never)).rejects.toThrow(BadRequestException);
  });

  it('keeps a confirmed level when the technician edits their declaration', async () => {
    const confirmed = { id: 's1', serviceId: 'svc-1', level: 'ADVANCED', declaredLevel: 'BEGINNER', verificationStatus: VerificationStatus.VERIFIED };
    const waiting = { id: 's2', serviceId: 'svc-2', level: 'INTERMEDIATE', declaredLevel: null, verificationStatus: VerificationStatus.PENDING };
    const { service } = build({ profile: { onboardingStatus: OnboardingStatus.IN_PROGRESS }, skills: [confirmed, waiting] });
    await service.saveSkills(userId, dto({ skills: [{ serviceId: 'svc-1', level: 'EXPERT' }, { serviceId: 'svc-2', level: 'EXPERT' }] }) as never);
    expect(confirmed.level).toBe('ADVANCED');
    expect(waiting.level).toBe('EXPERT');
    expect(waiting.declaredLevel).toBe('EXPERT');
  });
});

describe('technician onboarding skill verification requests', () => {
  const dto = { serviceIds: ['svc-1', 'svc-2'], yearsExperience: 3 };

  it('opens a pending request for every skill waiting for review, and none for a confirmed one', async () => {
    const waiting = { id: 's1', serviceId: 'svc-1', isActive: true, verificationStatus: VerificationStatus.PENDING };
    const confirmed = { id: 's2', serviceId: 'svc-2', isActive: true, verificationStatus: VerificationStatus.VERIFIED };
    const { service, skillVerificationRepo } = build({ profile: { onboardingStatus: OnboardingStatus.IN_PROGRESS }, skills: [waiting, confirmed] });
    await service.saveSkills(userId, dto as never);
    expect(skillVerificationRepo.save).toHaveBeenCalledTimes(1);
    expect(skillVerificationRepo.save).toHaveBeenCalledWith([expect.objectContaining({ technicianSkillId: 's1', status: VerificationStatus.PENDING })]);
  });

  it('does not open a second request when one is already pending', async () => {
    const waiting = { id: 's1', serviceId: 'svc-1', isActive: true, verificationStatus: VerificationStatus.PENDING };
    const { service, skillVerificationRepo } = build({ profile: { onboardingStatus: OnboardingStatus.IN_PROGRESS }, skills: [waiting] });
    skillVerificationRepo.find.mockResolvedValue([{ id: 'req-1', technicianSkillId: 's1', status: VerificationStatus.PENDING }]);
    await service.saveSkills(userId, dto as never);
    expect(skillVerificationRepo.save).not.toHaveBeenCalled();
  });
});
