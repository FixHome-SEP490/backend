import { describe, expect, it, vi } from 'vitest';
import { AccountStatus, OnboardingStatus, Role, VerificationStatus } from '../../shared/enums';
import { TechnicianOnboardingService } from './technician-onboarding.service';
import { TechnicianProfile } from './entities/technician-profile.entity';
import { TechnicianSkill } from './entities/technician-skill.entity';
import { TechnicianServiceArea } from './entities/technician-service-area.entity';
import { TechnicianVerification } from '../technician-verifications/entities/technician-verification.entity';
import { OfficeVisit } from '../technician-office-visits/entities/office-visit.entity';
import { User } from '../users/entities/user.entity';
import { TECHNICIAN_DECLARATION_VERSION } from './technician-declaration';

const technicianId = 'tech-1';

function build(notifications: { createManyNotifications: ReturnType<typeof vi.fn> } | undefined) {
  const profile = { id: 'p1', userId: technicianId, onboardingStatus: OnboardingStatus.IN_PROGRESS, verificationStatus: VerificationStatus.PENDING, reviewAttemptId: null, reviewMode: null, reviewRevision: 0, onboardingStep: 4, fullAddress: 'address', yearsExperience: 3 };
  const userRepo = {
    findOne: vi.fn().mockResolvedValue({ id: technicianId, fullName: 'Thợ Thử', role: Role.TECHNICIAN, status: AccountStatus.ACTIVE, isActive: true, dateOfBirth: new Date('1990-01-01'), gender: 'male', citizenIdNumber: '079203001234' }),
    find: vi.fn().mockResolvedValue([{ id: 'sm-1' }, { id: 'sm-2' }]),
  };
  const profileRepo = { findOne: vi.fn().mockResolvedValue(profile), save: vi.fn(async (value) => Object.assign(profile, value)) };
  const skillRepo = { count: vi.fn().mockResolvedValue(1) };
  const areaRepo = { count: vi.fn().mockResolvedValue(1) };
  const verificationRepo = { findOne: vi.fn().mockResolvedValue({ id: 'kyc-1', status: VerificationStatus.PENDING, dateOfBirth: '1990-01-01' }) };
  const visitRepo = { find: vi.fn().mockResolvedValue([]) };
  const repositories = new Map<unknown, unknown>([
    [TechnicianProfile, profileRepo], [User, userRepo], [TechnicianVerification, verificationRepo],
    [OfficeVisit, visitRepo], [TechnicianSkill, skillRepo], [TechnicianServiceArea, areaRepo],
  ]);
  const manager = { transaction: async (callback: (m: unknown) => unknown) => callback(manager), getRepository: (entity: unknown) => repositories.get(entity) };
  Object.assign(profileRepo, { manager });
  const service = new TechnicianOnboardingService(
    profileRepo as never,
    skillRepo as never,
    areaRepo as never,
    userRepo as never,
    {} as never,
    verificationRepo as never,
    visitRepo as never,
    undefined,
    undefined,
    notifications as never,
  );
  vi.spyOn(service, 'getOnboardingStatus').mockResolvedValue({
    personalInfoCompleted: true, kycSubmitted: true, skillsSelected: true, addressSet: true,
  } as never);
  return { service, userRepo, profile };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

describe('submitting the onboarding tells the service managers', () => {
  it('notifies every active service manager, naming the technician', async () => {
    const createManyNotifications = vi.fn().mockResolvedValue([]);
    const { service, userRepo, profile } = build({ createManyNotifications });
    await service.submitOnboarding(technicianId, { declarationAccepted: true, declarationVersion: TECHNICIAN_DECLARATION_VERSION });
    await flush();
    expect(profile.onboardingStatus).toBe(OnboardingStatus.SUBMITTED);
    expect(profile.reviewAttemptId).toMatch(/^[0-9a-f-]{36}$/i);
    expect(profile.reviewMode).toBeNull();
    expect(profile.reviewRevision).toBe(1);
    expect(userRepo.find).toHaveBeenCalledWith(expect.objectContaining({ where: { role: Role.SERVICE_MANAGER, isActive: true, status: AccountStatus.ACTIVE } }));
    expect(createManyNotifications).toHaveBeenCalledWith([
      expect.objectContaining({ userId: 'sm-1', type: 'TECHNICIAN_PROFILE_SUBMITTED', referenceId: technicianId, message: expect.stringContaining('Thợ Thử') }),
      expect.objectContaining({ userId: 'sm-2' }),
    ]);
  });

  it('still submits when the notice cannot be written, or when there is no notification service', async () => {
    const failing = build({ createManyNotifications: vi.fn().mockRejectedValue(new Error('db down')) });
    await expect(failing.service.submitOnboarding(technicianId, { declarationAccepted: true, declarationVersion: TECHNICIAN_DECLARATION_VERSION })).resolves.toBeDefined();
    await flush();
    expect(failing.profile.onboardingStatus).toBe(OnboardingStatus.SUBMITTED);
    expect(failing.profile.reviewAttemptId).toBeTruthy();
    const bare = build(undefined);
    await expect(bare.service.submitOnboarding(technicianId, { declarationAccepted: true, declarationVersion: TECHNICIAN_DECLARATION_VERSION })).resolves.toBeDefined();
  });
});
