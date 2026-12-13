import { describe, expect, it, vi } from 'vitest';
import { ForbiddenException } from '@nestjs/common';
import { TechniciansService } from './technicians.service';
import { TechnicianProfile } from './entities/technician-profile.entity';

function setup(overrides = {}) {
  const profile = { onboardingStatus: 'approved', verificationStatus: 'verified', isAvailable: false, schedules: Array.from({ length: 7 }, (_, i) => ({ dayOfWeek: i, startTime: '00:00', endTime: '24:00' })), timeOffs: [], workSuspendedUntil: null, ...overrides };
  const repo = { findOne: vi.fn().mockResolvedValue(profile), create: vi.fn((v) => v), save: vi.fn(async (v) => v), manager: {} as any };
  const manager = { getRepository: (entity: unknown) => entity === TechnicianProfile ? repo : { findOne: vi.fn().mockResolvedValue({ id: 'tech' }) } };
  repo.manager = { transaction: async (fn: (m: typeof manager) => unknown) => fn(manager) };
  const service = new TechniciansService(repo as never, {} as never);
  vi.spyOn(service, 'getMyProfileView').mockResolvedValue(profile as never);
  return { service, profile, repo };
}
describe('technician workspace availability boundary', () => {
  it.each(['not_started', 'in_progress', 'submitted', 'rejected'])('refuses enable before final approval (%s)', async (onboardingStatus) => {
    const { service, repo } = setup({ onboardingStatus });
    await expect(service.updateMyProfile('tech', { isAvailable: true })).rejects.toBeInstanceOf(ForbiddenException);
    expect(repo.save).not.toHaveBeenCalled();
  });
  it('creates a missing profile paused', async () => {
    const { service, repo } = setup(); repo.findOne.mockResolvedValue(null);
    expect(await service.getMyProfile('tech')).toMatchObject({ isAvailable: false });
  });
  it('rejects enable when profile is missing', async () => {
    const { service, repo } = setup(); repo.findOne.mockResolvedValue(null);
    await expect(service.updateMyProfile('tech', { isAvailable: true })).rejects.toThrow('Technician profile not found');
  });
  it('keeps approved technicians paused until explicitly enabled', async () => {
    const { service, profile } = setup();
    await service.updateMyProfile('tech', {});
    expect(profile.isAvailable).toBe(false);
    await service.updateMyProfile('tech', { isAvailable: true });
    expect(profile.isAvailable).toBe(true);
    await service.updateMyProfile('tech', {});
    expect(profile.isAvailable).toBe(true);
  });
  it.each([{ onboardingStatus: 'submitted' }, { workSuspendedUntil: new Date('2099-01-01') }])('does not report effective receiving for %j', async (overrides) => {
    const { service, profile } = setup({ isAvailable: true, ...overrides });
    expect((await service.getMyAvailability('tech')).receiving).toBe(false);
    expect(profile.isAvailable).toBe(true);
  });
  it('preserves receiving for an approved enabled technician in working hours', async () => {
    const { service } = setup({ isAvailable: true });
    expect((await service.getMyAvailability('tech')).receiving).toBe(true);
  });
});
