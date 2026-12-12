import { describe, expect, it, vi } from 'vitest';
import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import { AccountStatus, OnboardingStatus, Role, VerificationStatus } from '../../shared/enums';
import { TechnicianProfile } from '../technicians/entities/technician-profile.entity';
import { TechnicianSkill } from '../technicians/entities/technician-skill.entity';
import { TechnicianSkillVerification } from '../technicians/entities/technician-skill-verification.entity';
import { TechnicianServiceArea } from '../technicians/entities/technician-service-area.entity';
import { Service } from '../services/entities/service.entity';
import { TechnicianVerification } from '../technician-verifications/entities/technician-verification.entity';
import { VerificationDocument } from '../technician-verifications/entities/verification-document.entity';
import { User } from '../users/entities/user.entity';
import { Wallet } from '../wallet/entities/wallet.entity';
import { OfficeVisit, OfficeVisitStatus } from './entities/office-visit.entity';
import { VisitOffice } from './entities/visit-office.entity';
import { OfficeVisitsService } from './office-visits.service';
import { ProfileReviewService } from './profile-review.service';

const technicianId = 'tech-1';
const MONDAY_8AM = new Date('2026-11-09T01:00:00Z');
const office = {
  id: 'office-1', name: 'Trụ sở Quận 1', address: '12 Lê Lợi', phone: null, latitude: null, longitude: null, isActive: true,
  visitDays: [1, 2, 3, 4, 5], openTime: '08:00', closeTime: '17:00', lunchStart: '11:30', lunchEnd: '13:30', slotMinutes: 60, slotCapacity: 1,
};
const config = (over: Record<string, string | number> = {}) => ({
  getInt: vi.fn(async (key: string, d: number) => (over[key] as number) ?? d),
  getString: vi.fn(async (key: string, d: string) => (over[key] as string) ?? d),
});

function visitsHarness(opts: { profile?: Record<string, unknown>; existing?: Record<string, unknown>[] } = {}) {
  const profile = { id: 'p1', userId: technicianId, reviewAttemptId: null, reviewMode: null, reviewRevision: 0, identityVerifiedAt: new Date(), verificationStatus: VerificationStatus.PENDING, onboardingStatus: OnboardingStatus.SUBMITTED, ...opts.profile };
  const rows: Array<Record<string, unknown>> = (opts.existing ?? []).map((v, i) => ({ id: `v${i}`, technicianId, officeId: office.id, scheduledAt: new Date(), ...v }));
  const visitRepo = {
    exists: vi.fn(async ({ where }) => rows.some((r) => r.technicianId === where.technicianId && r.status === where.status)),
    count: vi.fn(async ({ where }) => rows.filter((r) => r.technicianId === where.technicianId && r.status === where.status).length),
    update: vi.fn(async (where, changes) => {
      const matches = rows.filter((row) => Object.entries(where).every(([key, value]) => row[key] === value));
      for (const row of matches) Object.assign(row, changes);
      return { affected: matches.length };
    }),
    find: vi.fn(async ({ where }) => rows.filter((r) => (!where.technicianId || r.technicianId === where.technicianId) && (!where.officeId || r.officeId === where.officeId) && (!where.status || (typeof where.status === 'string' ? r.status === where.status : [OfficeVisitStatus.SCHEDULED, OfficeVisitStatus.ATTENDED, OfficeVisitStatus.MISSED].includes(r.status as OfficeVisitStatus))))),
    create: vi.fn((v) => v),
    save: vi.fn(async (v) => { const row = { id: 'new-visit', ...v }; rows.push(row); return row; }),
    findOne: vi.fn(async ({ where }) => rows.find((r) => r.id === where.id) ?? null),
  };
  const officeRepo = { findOne: vi.fn().mockResolvedValue(office), find: vi.fn().mockResolvedValue([office]) };
  const userRepo = {
    findOne: vi.fn(async ({ where }) => where.id === technicianId
      ? { id: technicianId, role: Role.TECHNICIAN, status: AccountStatus.ACTIVE, isActive: true, fullName: 'Technician', dateOfBirth: new Date('1990-01-01'), gender: 'male', citizenIdNumber: '079203001234' }
      : { id: where.id, role: Role.SERVICE_MANAGER, status: AccountStatus.ACTIVE, isActive: true }),
  };
  const kycRepo = { findOne: vi.fn().mockResolvedValue({ id: 'kyc-1', status: VerificationStatus.VERIFIED }) };
  const profileRepo = { findOne: vi.fn().mockResolvedValue(profile), save: vi.fn(async (p) => p) };
  const manager = {
    transaction: async (cb: (m: unknown) => unknown) => cb(manager),
    getRepository: (entity: unknown) => entity === TechnicianProfile ? profileRepo
      : entity === User ? userRepo
      : entity === TechnicianVerification ? kycRepo
      : entity === VisitOffice ? officeRepo
      : visitRepo,
  };
  Object.assign(manager, {
    findOne: (_entity: unknown, options: { where: { id: string } }) => userRepo.findOne(options),
    find: vi.fn().mockResolvedValue([]),
    insert: vi.fn().mockResolvedValue(undefined),
  });
  const visitsWithManager = { ...visitRepo, manager };
  const notifications = { createNotification: vi.fn().mockResolvedValue(undefined) };
  const audit = { log: vi.fn(), logWithManagerStrict: vi.fn().mockResolvedValue(undefined) };
  const service = new OfficeVisitsService(
    officeRepo as never,
    visitsWithManager as never,
    profileRepo as never,
    config({ 'office.support_phone': '0900000000' }) as never,
    audit as never,
    notifications as never,
  );
  return { service, visitRepo, notifications, visitsWithManager, profile, rows, manager, audit };
}

describe('OfficeVisitsService.book', () => {
  vi.useFakeTimers({ now: MONDAY_8AM, toFake: ['Date'] });

  it('books a valid open slot and cancels only the current scheduled visit', async () => {
    const { service, visitRepo } = visitsHarness({ existing: [{ id: 'prior', status: OfficeVisitStatus.SCHEDULED }] });
    const view = await service.book(technicianId, { officeId: office.id, scheduledAt: '2026-11-09T07:00:00.000Z' }); // 14:00 giờ Việt Nam
    expect(visitRepo.update).toHaveBeenCalledWith({ id: 'prior', status: OfficeVisitStatus.SCHEDULED }, { status: OfficeVisitStatus.CANCELLED });
    expect(visitRepo.save).toHaveBeenCalledWith(expect.objectContaining({ reviewAttemptId: null }));
    expect(view).toMatchObject({ officeId: office.id, scheduledAt: '2026-11-09T07:00:00.000Z', status: OfficeVisitStatus.SCHEDULED });
  });

  it('emails the technician the appointment after booking', async () => {
    const mail = { sendOfficeVisitBooked: vi.fn().mockResolvedValue(undefined) };
    const { service, visitsWithManager } = visitsHarness();
    (visitsWithManager.manager as { findOne?: unknown }).findOne = vi.fn().mockResolvedValue({ id: technicianId, fullName: 'Thợ A', email: 'tech@example.com' });
    (service as unknown as { mail: unknown }).mail = mail;
    await service.book(technicianId, { officeId: office.id, scheduledAt: '2026-11-09T07:00:00.000Z' });
    await vi.waitFor(() => expect(mail.sendOfficeVisitBooked).toHaveBeenCalledWith('tech@example.com', expect.objectContaining({ officeName: office.name }), 'Thợ A'));
  });

  it('refuses before the identity is confirmed', async () => {
    const { service } = visitsHarness({ profile: { identityVerifiedAt: null } });
    await expect(service.book(technicianId, { officeId: office.id, scheduledAt: '2026-11-09T07:00:00.000Z' })).rejects.toThrow(ForbiddenException);
  });

  it('refuses a time that is not an open slot, or one that is already full', async () => {
    const { service } = visitsHarness({ existing: [{ officeId: office.id, scheduledAt: new Date('2026-11-09T08:00:00Z'), status: OfficeVisitStatus.SCHEDULED, technicianId: 'someone-else' }] });
    await expect(service.book(technicianId, { officeId: office.id, scheduledAt: '2026-11-09T07:10:00.000Z' })).rejects.toThrow(BadRequestException);
    await expect(service.book(technicianId, { officeId: office.id, scheduledAt: '2026-11-09T08:00:00.000Z' })).rejects.toThrow(BadRequestException); // 15:00, hết chỗ
  });

  it('allows one more booking after the first miss, then blocks and tells the technician who to call', async () => {
    const missed = (n: number) => Array.from({ length: n }, () => ({ status: OfficeVisitStatus.MISSED }));
    const once = visitsHarness({ existing: missed(1) });
    await expect(once.service.book(technicianId, { officeId: office.id, scheduledAt: '2026-11-09T07:00:00.000Z' })).resolves.toBeDefined();

    const twice = visitsHarness({ existing: missed(2) });
    await expect(twice.service.book(technicianId, { officeId: office.id, scheduledAt: '2026-11-09T07:00:00.000Z' })).rejects.toThrow(/0900000000/);
  });

  it('does not book once the technician has already met the office', async () => {
    const { service } = visitsHarness({ existing: [{ status: OfficeVisitStatus.ATTENDED }] });
    await expect(service.book(technicianId, { officeId: office.id, scheduledAt: '2026-11-09T07:00:00.000Z' })).rejects.toThrow(BadRequestException);
  });

  it('ignores attendance from an earlier attempt and links new bookings to the current in-person attempt', async () => {
    const { service, visitRepo } = visitsHarness({
      profile: { reviewAttemptId: 'attempt-current', reviewMode: 'in_person' },
      existing: [{ id: 'old-attendance', reviewAttemptId: 'attempt-old', status: OfficeVisitStatus.ATTENDED }],
    });
    await service.book(technicianId, { officeId: office.id, scheduledAt: '2026-11-09T07:00:00.000Z' });
    expect(visitRepo.save).toHaveBeenCalledWith(expect.objectContaining({ reviewAttemptId: 'attempt-current' }));
  });

  it('does not cancel or replace a scheduled visit from an earlier attempt', async () => {
    const { service, visitRepo } = visitsHarness({
      profile: { reviewAttemptId: 'attempt-current', reviewMode: 'in_person' },
      existing: [{ id: 'old-scheduled', reviewAttemptId: 'attempt-old', status: OfficeVisitStatus.SCHEDULED }],
    });
    await expect(service.book(technicianId, { officeId: office.id, scheduledAt: '2026-11-09T07:00:00.000Z' })).rejects.toThrow(ConflictException);
    expect(visitRepo.update).not.toHaveBeenCalled();
  });

  it('does not offer booking while a scheduled visit from an earlier attempt remains open', async () => {
    const { service } = visitsHarness({
      profile: { reviewAttemptId: 'attempt-current', reviewMode: 'in_person' },
      existing: [{ id: 'old-scheduled', reviewAttemptId: 'attempt-old', status: OfficeVisitStatus.SCHEDULED }],
    });
    expect((await service.getMine(technicianId)).canBook).toBe(false);
  });

  it('does not offer or accept office booking in online mode', async () => {
    const { service } = visitsHarness({ profile: { reviewAttemptId: 'attempt-current', reviewMode: 'online' } });
    expect((await service.getMine(technicianId)).canBook).toBe(false);
    await expect(service.book(technicianId, { officeId: office.id, scheduledAt: '2026-11-09T07:00:00.000Z' })).rejects.toThrow(ForbiddenException);
  });

  it('requires an explicit or new attempt to be submitted before booking', async () => {
    const { service, profile } = visitsHarness({
      profile: { reviewAttemptId: 'attempt-current', onboardingStatus: OnboardingStatus.REJECTED },
    });
    expect((await service.getMine(technicianId)).canBook).toBe(false);
    await expect(service.book(technicianId, { officeId: office.id, scheduledAt: '2026-11-09T07:00:00.000Z' })).rejects.toThrow(ConflictException);
    expect(profile.reviewRevision).toBe(0);
  });

  it('keeps null-mode attempts on the in-person path and preserves global missed history', async () => {
    const { service, visitRepo } = visitsHarness({
      profile: { reviewAttemptId: 'attempt-current', reviewMode: null },
      existing: [{ id: 'old-missed', reviewAttemptId: 'attempt-old', status: OfficeVisitStatus.MISSED }],
    });
    await expect(service.book(technicianId, { officeId: office.id, scheduledAt: '2026-11-09T07:00:00.000Z' })).resolves.toBeDefined();
    expect(visitRepo.save).toHaveBeenCalledWith(expect.objectContaining({ reviewAttemptId: 'attempt-current' }));

    const blocked = visitsHarness({
      profile: { reviewAttemptId: 'attempt-current', reviewMode: null },
      existing: [{ id: 'miss-1', reviewAttemptId: 'attempt-old', status: OfficeVisitStatus.MISSED }, { id: 'miss-2', reviewAttemptId: 'attempt-older', status: OfficeVisitStatus.MISSED }],
    });
    expect((await blocked.service.getMine(technicianId)).missedVisits).toBe(2);
    await expect(blocked.service.book(technicianId, { officeId: office.id, scheduledAt: '2026-11-09T07:00:00.000Z' })).rejects.toThrow(/0900000000/);
  });
});

describe('OfficeVisitsService.markMissed', () => {
  it('first miss invites a rebooking, the second blocks and notifies with the support phone', async () => {
    const first = visitsHarness({ existing: [{ id: 'cur', status: OfficeVisitStatus.SCHEDULED }] });
    await first.service.markMissed('cur', 'admin-1');
    expect(first.notifications.createNotification).toHaveBeenCalledWith(expect.objectContaining({ type: 'OFFICE_VISIT_MISSED', userId: technicianId }));

    const second = visitsHarness({ existing: [{ id: 'missed', status: OfficeVisitStatus.MISSED }, { id: 'cur', status: OfficeVisitStatus.SCHEDULED }] });
    const result = await second.service.markMissed('cur', 'admin-1');
    expect(result).toMatchObject({ blocked: true, missedVisits: 2 });
    expect(second.notifications.createNotification).toHaveBeenCalledWith(expect.objectContaining({ type: 'OFFICE_VISIT_BLOCKED', message: expect.stringContaining('0900000000') }));
  });

  it('cannot process the same appointment twice', async () => {
    const { service } = visitsHarness({ existing: [{ status: OfficeVisitStatus.ATTENDED }] });
    await expect(service.markMissed('v0', 'admin-1')).rejects.toThrow(ConflictException);
  });
});

describe('OfficeVisitsService.resetMissed', () => {
  it('advances review freshness even when there are no missed visits to clear', async () => {
    const { service, profile } = visitsHarness();
    await service.resetMissed(technicianId, 'admin-1');
    expect(profile.reviewRevision).toBe(1);
  });
});

function reviewHarness(opts: { attended: boolean; profile?: Record<string, unknown> }) {
  const profile = { id: 'p1', userId: technicianId, reviewAttemptId: null, reviewMode: null, reviewRevision: 0, identityVerifiedAt: new Date(), fullAddress: 'address', yearsExperience: 3, verificationStatus: VerificationStatus.PENDING, onboardingStatus: OnboardingStatus.SUBMITTED, ...opts.profile };
  const skills = [
    { id: 's1', technicianId: 'p1', level: 'INTERMEDIATE', verificationStatus: VerificationStatus.PENDING, service: { name: 'Sửa điều hòa' } },
    { id: 's2', technicianId: 'p1', level: 'INTERMEDIATE', verificationStatus: VerificationStatus.PENDING, service: { name: 'Sửa tủ lạnh' } },
  ];
  skills.forEach((skill, index) => Object.assign(skill, { serviceId: `svc-${index + 1}`, isActive: true, updatedAt: new Date() }));
  const skillSave = vi.fn(async (s) => s);
  const reviewRows = [
    { id: 'req-s1', technicianSkillId: 's1', status: VerificationStatus.PENDING, submittedAt: new Date('2026-12-10T09:00:00Z') },
    { id: 'req-s2', technicianSkillId: 's2', status: VerificationStatus.PENDING, submittedAt: new Date('2026-12-10T09:01:00Z') },
  ];
  const skillReviews = {
    find: vi.fn().mockResolvedValue(reviewRows),
    findOne: vi.fn().mockResolvedValue(null),
    update: vi.fn(async (id, changes) => { Object.assign(reviewRows.find((row) => row.id === id)!, changes); }),
    save: vi.fn(),
    create: vi.fn((v) => v),
  };
  const profileSave = vi.fn(async (p) => p);
  const walletInsert = { values: vi.fn().mockReturnThis(), orIgnore: vi.fn().mockReturnThis(), execute: vi.fn().mockResolvedValue(undefined) };
  const wallets = { createQueryBuilder: vi.fn(() => ({ insert: vi.fn().mockReturnThis(), values: walletInsert.values, orIgnore: walletInsert.orIgnore, execute: walletInsert.execute })) };
  const profileRepo = { findOne: vi.fn().mockResolvedValue(profile), save: profileSave };
  const userRepo = {
    findOne: vi.fn(async ({ where }) => where.id === technicianId
      ? { id: technicianId, role: Role.TECHNICIAN, status: AccountStatus.ACTIVE, isActive: true, dateOfBirth: new Date('1990-01-01'), gender: 'male', citizenIdNumber: '079203001234' }
      : { id: where.id, role: Role.SERVICE_MANAGER, status: AccountStatus.ACTIVE, isActive: true }),
  };
  const kycRepo = { findOne: vi.fn().mockResolvedValue({ id: 'kyc-1', status: VerificationStatus.VERIFIED }) };
  const visitRepo = { find: vi.fn().mockResolvedValue(opts.attended ? [{ id: 'visit-1', technicianId, reviewAttemptId: null, status: OfficeVisitStatus.ATTENDED }] : []) };
  const skillRepo = { find: vi.fn().mockResolvedValue(skills), save: skillSave };
  const serviceRepo = { find: vi.fn().mockResolvedValue([{ id: 'svc-1', name: 'SVC 1' }, { id: 'svc-2', name: 'SVC 2' }]) };
  const areaRepo = { find: vi.fn().mockResolvedValue([{ id: 'area-1' }]) };
  const documentRepo = { find: vi.fn().mockResolvedValue([
    { id: 'paper-s1', skillVerificationId: 'req-s1', issuedById: null, isStaffSupplement: false, storageObjectPath: `kyc/${technicianId}/s1.jpg`, reviewStatus: 'pending' },
    { id: 'paper-s2', skillVerificationId: 'req-s2', issuedById: null, isStaffSupplement: false, storageObjectPath: `kyc/${technicianId}/s2.jpg`, reviewStatus: 'pending' },
  ]) };
  const repos = new Map<unknown, unknown>([
    [TechnicianProfile, profileRepo],
    [User, userRepo],
    [TechnicianVerification, kycRepo],
    [OfficeVisit, visitRepo],
    [TechnicianSkill, skillRepo],
    [TechnicianSkillVerification, skillReviews],
    [TechnicianServiceArea, areaRepo],
    [Service, serviceRepo],
    [VerificationDocument, documentRepo],
    [Wallet, wallets],
  ]);
  const manager = { transaction: async (cb: (m: unknown) => unknown) => cb(manager), getRepository: (e: unknown) => repos.get(e) };
  const notifications = { createNotification: vi.fn().mockResolvedValue(undefined) };
  const audit = { logWithManagerStrict: vi.fn(), log: vi.fn() };
  const service = new ProfileReviewService(
    Object.assign(profileRepo, { manager }) as never,
    {} as never,
    {} as never,
    config() as never,
    { get: vi.fn().mockReturnValue('false') } as never,
    audit as never,
    notifications as never,
  );
  return { service, profile, skills, skillReviews, wallets, walletInsert, notifications };
}

describe('ProfileReviewService.approve', () => {
  const decisions = { skills: [{ skillId: 's1', level: 'ADVANCED', approved: true }, { skillId: 's2', level: 'BEGINNER', approved: false, reason: 'Bằng chưa rõ cấp độ' }] };

  it('approves only after the office visit, confirming the level per skill and creating the wallet', async () => {
    const { service, profile, skills, skillReviews, wallets, walletInsert, notifications } = reviewHarness({ attended: true });
    await service.approve(technicianId, 'admin-1', decisions);
    expect(profile.verificationStatus).toBe(VerificationStatus.VERIFIED);
    expect(profile.onboardingStatus).toBe(OnboardingStatus.APPROVED);
    expect(skills[0]).toMatchObject({ level: 'ADVANCED', verificationStatus: VerificationStatus.VERIFIED });
    expect(skills[1]).toMatchObject({ level: 'BEGINNER', verificationStatus: VerificationStatus.REJECTED });
    expect(skillReviews.update).toHaveBeenCalledTimes(2);
    expect(wallets.createQueryBuilder).toHaveBeenCalled();
    expect(walletInsert.execute).toHaveBeenCalled();
    expect(notifications.createNotification).toHaveBeenCalledWith(expect.objectContaining({ type: 'WALLET_TOPUP_REQUIRED' }));
  });

  it('records why a skill was not confirmed and tells the technician in a notice of its own', async () => {
    const partial = reviewHarness({ attended: true });
    await partial.service.approve(technicianId, 'admin-1', decisions);
    expect(partial.skillReviews.update).toHaveBeenCalledWith('req-s2', expect.objectContaining({ status: VerificationStatus.REJECTED, rejectionReason: 'Bằng chưa rõ cấp độ' }));
    expect(partial.skillReviews.update).toHaveBeenCalledWith('req-s1', expect.objectContaining({ status: VerificationStatus.VERIFIED, rejectionReason: null }));
    expect(partial.notifications.createNotification).toHaveBeenCalledWith(expect.objectContaining({ type: 'SKILL_NOT_CONFIRMED', message: 'SVC 2: Bằng chưa rõ cấp độ', referenceType: 'technician_profile' }));
    const all = reviewHarness({ attended: true });
    await all.service.approve(technicianId, 'admin-1', { skills: decisions.skills.map((d) => ({ ...d, approved: true })) });
    expect(all.notifications.createNotification).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'SKILL_NOT_CONFIRMED' }));
  });

  it('needs a reason for every skill left unconfirmed, and saves nothing without it', async () => {
    const { service, profile, skillReviews } = reviewHarness({ attended: true });
    await expect(service.approve(technicianId, 'admin-1', { skills: [{ skillId: 's1', level: 'ADVANCED', approved: true }, { skillId: 's2', level: 'BEGINNER', approved: false, reason: 'ngắn' }] })).rejects.toThrow(/lý do/);
    expect(skillReviews.save).not.toHaveBeenCalled();
    expect(profile.verificationStatus).toBe(VerificationStatus.PENDING);
  });

  it('refuses to approve before the technician has met the office', async () => {
    const { service, profile } = reviewHarness({ attended: false });
    await expect(service.approve(technicianId, 'admin-1', decisions)).rejects.toThrow(BadRequestException);
    expect(profile.verificationStatus).toBe(VerificationStatus.PENDING);
  });

  it('needs at least one confirmed skill, and refuses a profile whose identity is not confirmed', async () => {
    const { service } = reviewHarness({ attended: true });
    await expect(service.approve(technicianId, 'admin-1', { skills: [{ skillId: 's1', level: 'ADVANCED', approved: false }] })).rejects.toThrow(BadRequestException);
    const noIdentity = reviewHarness({ attended: true, profile: { identityVerifiedAt: null } });
    await expect(noIdentity.service.approve(technicianId, 'admin-1', decisions)).rejects.toThrow(BadRequestException);
  });

  it('refuses a skill that does not belong to the technician', async () => {
    const { service } = reviewHarness({ attended: true });
    await expect(service.approve(technicianId, 'admin-1', { skills: [{ skillId: 'foreign', level: 'ADVANCED', approved: true }] })).rejects.toThrow(BadRequestException);
  });
});
