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
import { TECHNICIAN_DECLARATION_VERSION } from './technician-declaration';

const userId = 'user-1';
const info = {
  declarationAccepted: true,
  declarationVersion: TECHNICIAN_DECLARATION_VERSION,
  fullName: 'Le Quoc Bao',
  dateOfBirth: '1992-03-15',
  gender: 'male',
  citizenIdNumber: '079092012345',
  phoneNumber: '0901000102',
};

function build(over: {
  onboardingStatus?: OnboardingStatus;
  kyc?: { id?: string; status: VerificationStatus } | null;
  phoneOwner?: { id: string } | null;
  self?: { phoneNumber: string; isPhoneVerified: boolean };
  updateError?: unknown;
  fullAddress?: string | null;
  serviceAreas?: Record<string, unknown>[];
  serial?: boolean;
} = {}) {
  const profile = {
    id: 'profile-1',
    userId,
    onboardingStatus: over.onboardingStatus ?? OnboardingStatus.IN_PROGRESS,
    verificationStatus: VerificationStatus.PENDING,
    yearsExperience: 3,
    onboardingStep: over.fullAddress ? 4 : 1,
    fullAddress: over.fullAddress ?? null,
    latitude: null,
    longitude: null,
    serviceRadiusKm: 10,
  };
  const technician = {
    id: userId, role: Role.TECHNICIAN, status: AccountStatus.ACTIVE, isActive: true,
    phoneNumber: over.self?.phoneNumber ?? info.phoneNumber,
    isPhoneVerified: over.self?.isPhoneVerified ?? false,
    dateOfBirth: new Date('1992-03-15'), gender: 'male', citizenIdNumber: info.citizenIdNumber,
  };
  const areaRows = [...(over.serviceAreas ?? [])];
  const userRepo = {
    // Citizen id lookup returns nothing; phone lookup returns the configured owner.
    findOne: vi.fn(async ({ where }: { where: Record<string, string> }) => {
      if (where.id === userId) return technician;
      if (where.phoneNumber) return over.phoneOwner ?? null;
      return null;
    }),
    find: vi.fn().mockResolvedValue([]),
    update: vi.fn(async () => {
      if (over.updateError) throw over.updateError;
    }),
  };
  const profileRepo = {
    findOne: vi.fn().mockResolvedValue(profile),
    save: vi.fn(async (value) => Object.assign(profile, value)),
  };
  const kycRepo = { findOne: vi.fn().mockResolvedValue(over.kyc ?? null) };
  const skillRepo = {
    count: vi.fn().mockResolvedValue(1),
    find: vi.fn().mockResolvedValue([]),
    create: vi.fn((value) => value),
    save: vi.fn(async (value) => value),
    remove: vi.fn(async (value) => value),
  };
  const areaRepo = {
    count: vi.fn(async () => areaRows.length),
    delete: vi.fn(async () => { areaRows.splice(0); }),
    create: vi.fn((value) => value),
    save: vi.fn(async (value: Record<string, unknown>[]) => { areaRows.push(...value); return value; }),
  };
  const serviceRepo = { createQueryBuilder: vi.fn(() => ({ where: vi.fn().mockReturnThis(), andWhere: vi.fn().mockReturnThis(), getMany: vi.fn().mockResolvedValue([]) })) };
  const visitRepo = { find: vi.fn().mockResolvedValue([]) };
  const skillVerificationRepo = { find: vi.fn().mockResolvedValue([]), save: vi.fn().mockResolvedValue([]) };
  const repositories = new Map<unknown, unknown>([
    [User, userRepo], [TechnicianProfile, profileRepo], [TechnicianVerification, kycRepo],
    [OfficeVisit, visitRepo], [TechnicianSkill, skillRepo], [TechnicianServiceArea, areaRepo],
    [TechnicianSkillVerification, skillVerificationRepo], [Service, serviceRepo],
  ]);
  let transactionTail = Promise.resolve();
  const manager = {
    transaction: (callback: (transaction: unknown) => unknown) => {
      if (!over.serial) return Promise.resolve().then(() => callback(manager));
      const run = transactionTail.then(() => callback(manager));
      transactionTail = run.then(() => undefined, () => undefined);
      return run;
    },
    getRepository: (entity: unknown) => repositories.get(entity),
  };
  Object.assign(profileRepo, { manager });
  const service = new TechnicianOnboardingService(
    profileRepo as never,
    skillRepo as never,
    areaRepo as never,
    userRepo as never,
    serviceRepo as never,
    kycRepo as never,
    visitRepo as never,
    undefined,
    skillVerificationRepo as never,
    undefined,
    undefined,
  );
  vi.spyOn(service, 'getOnboardingStatus').mockResolvedValue({} as never);
  return { service, userRepo, profile, profileRepo, areaRepo, areaRows };
}

describe('technician onboarding edit guards', () => {
  it('refuses any edit while the profile waits for review', async () => {
    const { service, userRepo } = build({ onboardingStatus: OnboardingStatus.SUBMITTED });
    await expect(service.savePersonalInfo(userId, info as never)).rejects.toThrow(BadRequestException);
    expect(userRepo.update).not.toHaveBeenCalled();
  });

  it.each([VerificationStatus.PENDING, VerificationStatus.VERIFIED])('locks personal info once identity papers are %s', async (status) => {
    const { service, userRepo } = build({ kyc: { status } });
    await expect(service.savePersonalInfo(userId, info as never)).rejects.toThrow(/không thể thay đổi/);
    expect(userRepo.update).not.toHaveBeenCalled();
  });

  it('allows editing again after the identity papers were rejected', async () => {
    const { service, userRepo } = build({ kyc: { status: VerificationStatus.REJECTED } });
    await service.savePersonalInfo(userId, info as never);
    expect(userRepo.update).toHaveBeenCalled();
  });

  it('rejects a phone number that belongs to another account', async () => {
    const { service, userRepo } = build({ phoneOwner: { id: 'someone-else' } });
    await expect(service.savePersonalInfo(userId, info as never)).rejects.toThrow(/Số điện thoại/);
    expect(userRepo.update).not.toHaveBeenCalled();
  });

  it('keeps a phone confirmed by OTP: another number is refused, the same one (+84 form) is accepted', async () => {
    const self = { phoneNumber: '0901000102', isPhoneVerified: true };
    const refused = build({ self });
    await expect(refused.service.savePersonalInfo(userId, { ...info, phoneNumber: '0912345678' } as never)).rejects.toThrow(/OTP/);
    expect(refused.userRepo.update).not.toHaveBeenCalled();
    const same = build({ self });
    await same.service.savePersonalInfo(userId, { ...info, phoneNumber: '+84901000102' } as never);
    expect(same.userRepo.update).toHaveBeenCalledWith(userId, expect.not.objectContaining({ isPhoneVerified: false }));
  });

  it('lets an unconfirmed phone change and marks the new number as not verified', async () => {
    const { service, userRepo } = build({ self: { phoneNumber: '0901000102', isPhoneVerified: false } });
    await service.savePersonalInfo(userId, { ...info, phoneNumber: '0912345678' } as never);
    expect(userRepo.update).toHaveBeenCalledWith(userId, expect.objectContaining({ phoneNumber: '0912345678', isPhoneVerified: false }));
  });

  it('turns a unique-index race into a 400 instead of a 500', async () => {
    const { service } = build({ updateError: { code: '23505' } });
    await expect(service.savePersonalInfo(userId, info as never)).rejects.toThrow(BadRequestException);
  });

  it('serializes an address edit before submission and submits the updated address areas', async () => {
    const h = build({
      fullAddress: 'Old address',
      serviceAreas: [{ technicianId: 'profile-1', provinceCode: '01', districtCode: '001' }],
      kyc: { id: 'kyc-1', status: VerificationStatus.PENDING },
      serial: true,
    });
    const address = { fullAddress: 'New address', serviceAreas: [{ provinceCode: '79', districtCode: '760' }] };

    await Promise.all([
      h.service.saveAddress(userId, address as never),
      h.service.submitOnboarding(userId, { declarationAccepted: true, declarationVersion: TECHNICIAN_DECLARATION_VERSION }),
    ]);

    expect(h.profile.fullAddress).toBe('New address');
    expect(h.areaRows).toEqual([expect.objectContaining({ provinceCode: '79', districtCode: '760' })]);
    expect(h.profile.onboardingStatus).toBe(OnboardingStatus.SUBMITTED);
  });

  it('rejects a late address edit after submission without overwriting the profile or service areas', async () => {
    const h = build({
      fullAddress: 'Submitted address',
      serviceAreas: [{ technicianId: 'profile-1', provinceCode: '01', districtCode: '001' }],
      kyc: { id: 'kyc-1', status: VerificationStatus.PENDING },
      serial: true,
    });
    const lateAddress = { fullAddress: 'Late overwrite', serviceAreas: [{ provinceCode: '79', districtCode: '760' }] };

    const submission = h.service.submitOnboarding(userId, { declarationAccepted: true, declarationVersion: TECHNICIAN_DECLARATION_VERSION });
    const lateSave = h.service.saveAddress(userId, lateAddress as never);
    await submission;
    await expect(lateSave).rejects.toThrow(BadRequestException);

    expect(h.profile.fullAddress).toBe('Submitted address');
    expect(h.areaRows).toEqual([expect.objectContaining({ provinceCode: '01', districtCode: '001' })]);
    expect(h.areaRepo.delete).not.toHaveBeenCalled();
  });
});
