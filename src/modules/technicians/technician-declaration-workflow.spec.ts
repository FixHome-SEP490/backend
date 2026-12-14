import { afterEach, describe, expect, it, vi } from 'vitest';
import { TechnicianOnboardingService } from './technician-onboarding.service';
import { TechniciansService } from './technicians.service';
import { User } from '../users/entities/user.entity';
import { TechnicianProfile } from './entities/technician-profile.entity';
import { TechnicianSkill } from './entities/technician-skill.entity';
import { TechnicianVerification } from '../technician-verifications/entities/technician-verification.entity';
import { Service } from '../services/entities/service.entity';
import { TECHNICIAN_DECLARATION_VERSION } from './technician-declaration';

const consent = { declarationAccepted: true, declarationVersion: TECHNICIAN_DECLARATION_VERSION };
const personal = { ...consent, fullName: 'Nguyễn Văn An', dateOfBirth: '2004-06-15', gender: 'male', citizenIdNumber: '079204001234' };

function setup() {
  vi.useFakeTimers().setSystemTime(new Date('2026-06-15T00:00:00Z'));
  const user = { id: 'u1', role: 'technician', fullName: personal.fullName, dateOfBirth: personal.dateOfBirth, gender: 'male', citizenIdNumber: personal.citizenIdNumber, status: 'active', isActive: true };
  const profile = { id: 'p1', userId: 'u1', yearsExperience: 7, onboardingStatus: 'in_progress', onboardingStep: 5, verificationStatus: 'pending', fullAddress: 'Địa chỉ thử nghiệm', declarationAt: null as Date | null, declarationVersion: null as string | null };
  const skill = { id: 's1', technicianId: 'p1', serviceId: 'svc1', level: 'ADVANCED', declaredLevel: 'BEGINNER', verificationStatus: 'verified' };
  let kyc: Record<string, unknown> | null = { id: 'k1', status: 'pending', dateOfBirth: '2004-06-15' };
  const users = {
    findOne: vi.fn(async ({ where }: { where: Record<string, unknown> }) => where.id || where.citizenIdNumber === user.citizenIdNumber ? user : null),
    find: vi.fn().mockResolvedValue([]), update: vi.fn(async (_id, values) => Object.assign(user, values)),
  };
  const profiles = { findOne: vi.fn(async () => profile), save: vi.fn(async (p) => p) };
  const skills = { find: vi.fn(async () => [skill]), save: vi.fn(async (s) => s), create: vi.fn((s) => s), remove: vi.fn() };
  const verifications = { findOne: vi.fn(async () => kyc) };
  const services = { createQueryBuilder: () => ({ where() { return this; }, andWhere() { return this; }, getMany: async () => [{ id: 'svc1' }] }) };
  const empty = { find: vi.fn().mockResolvedValue([]), save: vi.fn(async (v) => v), count: vi.fn().mockResolvedValue(1) };
  const manager = { getRepository: vi.fn((entity) => {
    if (entity === User) return users;
    if (entity === TechnicianProfile) return profiles;
    if (entity === TechnicianSkill) return Object.assign(skills, { count: vi.fn().mockResolvedValue(1) });
    if (entity === TechnicianVerification) return Object.assign(verifications, { findOne: vi.fn(async () => kyc) });
    if (entity === Service) return services;
    return empty;
  }) };
  // A serial transaction boundary, so tests exercise scoped repositories and replays.
  let queue = Promise.resolve<unknown>(undefined);
  const transaction = vi.fn((work) => { const next = queue.then(() => work(manager)); queue = next.catch(() => undefined); return next; });
  Object.assign(users, { manager: { transaction } });
  Object.assign(profiles, { manager: { ...manager, transaction } });
  const onboarding = new TechnicianOnboardingService(profiles as never, skills as never, empty as never, users as never, services as never, verifications as never);
  const technicians = new TechniciansService(profiles as never, skills as never);
  return { onboarding, technicians, user, profile, skill, profiles, users, skills, transaction, setKyc: (value: typeof kyc) => { kyc = value; } };
}
afterEach(() => vi.useRealTimers());

describe('authoritative experience and consent writes', () => {
  it('uses the submitted KYC date, not a spoofed user DOB or client limit', async () => {
    const ctx = setup(); ctx.user.dateOfBirth = '1980-01-01';
    await expect(ctx.onboarding.saveSkills('u1', { serviceIds: ['svc1'], yearsExperience: 8 })).rejects.toThrow();
    expect(ctx.profile.yearsExperience).toBe(7);
    expect(ctx.skills.save).not.toHaveBeenCalled();
  });
  it('persists seven years and keeps verified skill levels', async () => {
    const ctx = setup();
    await ctx.onboarding.saveSkills('u1', { serviceIds: ['svc1'], yearsExperience: 7, skills: [{ serviceId: 'svc1', level: 'EXPERT' }] });
    expect(ctx.skill.level).toBe('ADVANCED');
    expect(ctx.skill.declaredLevel).toBe('BEGINNER');
    expect(ctx.users.findOne).toHaveBeenCalledWith(expect.objectContaining({ lock: { mode: 'for_no_key_update' } }));
    expect(ctx.transaction).toHaveBeenCalledTimes(1);
  });
  it.each([null, { status: 'rejected' }, { status: 'pending', dateOfBirth: '2004-02-30' }])('refuses unavailable/invalid KYC for experience', async (kyc) => {
    const ctx = setup(); ctx.setKyc(kyc);
    await expect(ctx.onboarding.saveSkills('u1', { serviceIds: ['svc1'], yearsExperience: 0 })).rejects.toThrow();
  });
  it('refuses direct personal-info API without consent; stores version and server time on success', async () => {
    const ctx = setup(); ctx.setKyc(null);
    await expect(ctx.onboarding.savePersonalInfo('u1', { ...personal, declarationAccepted: false } as never)).rejects.toThrow();
    expect(ctx.users.update).not.toHaveBeenCalled();
    const result = await ctx.onboarding.savePersonalInfo('u1', personal as never);
    expect(result.personalDeclarationAt).toBe('2026-06-15T00:00:00.000Z');
    expect(result.declarationVersion).toBe(TECHNICIAN_DECLARATION_VERSION);
  });
  it('cannot edit submitted or verified DOB', async () => {
    const ctx = setup();
    await expect(ctx.onboarding.savePersonalInfo('u1', { ...personal, dateOfBirth: '1980-01-01' } as never)).rejects.toThrow();
    expect(ctx.user.dateOfBirth).toBe('2004-06-15');
  });
  it('valid DOB correction after rejection retains old experience and requires fixing it', async () => {
    const ctx = setup(); ctx.setKyc({ status: 'rejected' });
    const result = await ctx.onboarding.savePersonalInfo('u1', { ...personal, dateOfBirth: '2008-06-15' } as never);
    expect(ctx.profile.yearsExperience).toBe(7);
    expect(result.skillsSelected).toBe(false);
    expect(result.maxExperienceYears).toBe(3);
  });
  it('requires final consent covering experience; repeated submissions keep the original timestamp', async () => {
    const ctx = setup();
    await expect(ctx.onboarding.submitOnboarding('u1')).rejects.toThrow();
    expect(ctx.profile.onboardingStatus).toBe('in_progress');
    await Promise.all([ctx.onboarding.submitOnboarding('u1', consent), ctx.onboarding.submitOnboarding('u1', consent)]);
    expect(ctx.profile.onboardingStatus).toBe('submitted');
    expect(ctx.profile.declarationAt?.toISOString()).toBe('2026-06-15T00:00:00.000Z');
    expect(ctx.profiles.save).toHaveBeenCalledTimes(1);
  });
  it('editing skills invalidates a previous final declaration', async () => {
    const ctx = setup(); ctx.profile.declarationAt = new Date(); ctx.profile.declarationVersion = consent.declarationVersion;
    await ctx.onboarding.saveSkills('u1', { serviceIds: ['svc1'], yearsExperience: 6 });
    expect(ctx.profile.declarationAt).toBeNull();
    expect(ctx.profile.declarationVersion).toBeNull();
  });
  it('profile PATCH cannot bypass experience validation or re-consent', async () => {
    const ctx = setup(); ctx.profile.onboardingStatus = 'approved'; ctx.profile.verificationStatus = 'verified';
    await expect(ctx.technicians.updateMyProfile('u1', { yearsExperience: 8, ...consent })).rejects.toThrow();
    await expect(ctx.technicians.updateMyProfile('u1', { yearsExperience: 6 })).rejects.toThrow();
    await ctx.technicians.updateMyProfile('u1', { yearsExperience: 6, ...consent });
    expect(ctx.profile.yearsExperience).toBe(6);
    expect(ctx.profile.verificationStatus).toBe('verified');
    expect(ctx.skill.level).toBe('ADVANCED');
  });
  it('does not reset or block unrelated changes on old approved profiles with out-of-range experience', async () => {
    const ctx = setup(); ctx.profile.onboardingStatus = 'approved'; ctx.profile.verificationStatus = 'verified'; ctx.profile.yearsExperience = 40;
    await ctx.technicians.updateMyProfile('u1', { isAvailable: false, yearsExperience: 40 });
    expect(ctx.profile.yearsExperience).toBe(40);
    expect(ctx.profile.declarationAt).toBeNull();
  });
});
