import { describe, expect, it, vi } from 'vitest';
import { ConflictException } from '@nestjs/common';
import { ROLES_KEY } from '../../common/decorators';
import { AccountStatus, OnboardingStatus, Role } from '../../shared/enums';
import { TechnicianProfile } from '../technicians/entities/technician-profile.entity';
import { TechnicianVerification } from '../technician-verifications/entities/technician-verification.entity';
import { Notification } from '../notifications/entities/notification.entity';
import { User } from '../users/entities/user.entity';
import { OfficeVisit, OfficeVisitStatus } from './entities/office-visit.entity';
import {
  AdminOfficeVisitsController,
  AdminProfileReviewsController,
  AdminVisitOfficesController,
} from './office-visit.controllers';
import { OfficeVisitsService } from './office-visits.service';
import { ProfileReviewService } from './profile-review.service';

const NOW = new Date('2026-11-10T08:00:00Z');

function sweepHarness(visits: Record<string, unknown>[], sent: Record<string, unknown>[] = []) {
  const notices = { find: vi.fn().mockResolvedValue(sent), insert: vi.fn() };
  const profile = { id: 'p1', userId: 't1', reviewAttemptId: null, reviewRevision: 0 };
  const visitRepo = {
    find: vi.fn().mockResolvedValue(visits),
    findOne: vi.fn(async ({ where }) => visits.find((v) => v.id === where.id) ?? null),
    update: vi.fn(async (where, changes) => {
      const rows = visits.filter((visit) => typeof where === 'string' ? visit.id === where : Object.entries(where).every(([key, value]) => visit[key] === value));
      for (const row of rows) Object.assign(row, changes);
      return { affected: rows.length };
    }),
    count: vi.fn().mockResolvedValue(1),
  };
  const users = { findOne: vi.fn().mockResolvedValue({ id: 't1', role: Role.TECHNICIAN, status: AccountStatus.ACTIVE, isActive: true }) };
  const profiles = { findOne: vi.fn().mockResolvedValue(profile), save: vi.fn(async (value) => value) };
  const kyc = { findOne: vi.fn().mockResolvedValue(null) };
  const repositories = new Map<unknown, unknown>([[Notification, notices], [OfficeVisit, visitRepo], [User, users], [TechnicianProfile, profiles], [TechnicianVerification, kyc]]);
  const manager = { transaction: async (callback: (m: unknown) => unknown) => callback(manager), getRepository: (entity: unknown) => repositories.get(entity) };
  Object.assign(visitRepo, { manager });
  const audit = { log: vi.fn(), logWithManagerStrict: vi.fn().mockResolvedValue(undefined) };
  const notifications = { createNotification: vi.fn() };
  const config = { getInt: vi.fn(async (_k: string, d: number) => d), getString: vi.fn(async (_k: string, d: string) => d) };
  const service = new OfficeVisitsService({} as never, visitRepo as never, profiles as never, config as never, audit as never, notifications as never);
  return { service, visitRepo, audit, notifications, notices };
}

describe('office visit sweep', () => {
  it('marks an overdue visit missed as the system and tells the technician', async () => {
    const h = sweepHarness([{ id: 'v1', technicianId: 't1', status: OfficeVisitStatus.SCHEDULED, office: { name: 'Q1' } }]);
    expect(await h.service.sweepMissed(NOW)).toBe(1);
    expect(h.visitRepo.update).toHaveBeenCalledWith({ id: 'v1', status: OfficeVisitStatus.SCHEDULED }, expect.objectContaining({ status: OfficeVisitStatus.MISSED }));
    expect(h.audit.logWithManagerStrict).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ actorUserId: null, actorRole: null, action: 'OFFICE_VISIT_MISSED' }));
    expect(h.notifications.createNotification).toHaveBeenCalledWith(expect.objectContaining({ userId: 't1' }));
  });

  it('skips a visit a manager handled in the meantime', async () => {
    const h = sweepHarness([{ id: 'v1', technicianId: 't1', status: OfficeVisitStatus.SCHEDULED }]);
    h.visitRepo.findOne.mockResolvedValue({ id: 'v1', technicianId: 't1', status: OfficeVisitStatus.ATTENDED });
    expect(await h.service.sweepMissed(NOW)).toBe(0);
    expect(h.visitRepo.update).not.toHaveBeenCalled();
  });

  it('reminds only visits within 24 hours that have no reminder yet', async () => {
    const at = (hours: number) => new Date(NOW.getTime() + hours * 3_600_000);
    const office = { name: 'Q1' };
    const h = sweepHarness(
      [
        { id: 'soon', technicianId: 't1', scheduledAt: at(5), office },
        { id: 'sent', technicianId: 't2', scheduledAt: at(6), office },
        { id: 'far', technicianId: 't3', scheduledAt: at(48), office },
      ],
      [{ referenceId: 'sent' }],
    );
    expect(await h.service.sweepReminders(NOW)).toBe(1);
    expect(h.notices.insert).toHaveBeenCalledWith([expect.objectContaining({ userId: 't1', referenceId: 'soon', type: 'OFFICE_VISIT_REMINDER' })]);
  });
});

describe('ProfileReviewService.reopen', () => {
  const build = (profile: Record<string, unknown> | null) => {
    const rows = [{ id: 'visit-old', technicianId: 't1', reviewAttemptId: null, status: OfficeVisitStatus.ATTENDED }];
    const profiles = { findOne: vi.fn().mockResolvedValue(profile), save: vi.fn(async (value) => value) };
    const visits = { find: vi.fn().mockResolvedValue(rows), update: vi.fn() };
    const userRepo = { findOne: vi.fn(async ({ where }) => where.id === 'admin-1'
      ? { id: 'admin-1', role: Role.SERVICE_MANAGER, status: AccountStatus.ACTIVE, isActive: true }
      : { id: 't1', role: Role.TECHNICIAN, status: AccountStatus.ACTIVE, isActive: true }) };
    const kycRepo = { findOne: vi.fn().mockResolvedValue(null) };
    const repos = new Map<unknown, unknown>([[TechnicianProfile, profiles], [OfficeVisit, visits], [User, userRepo], [TechnicianVerification, kycRepo]]);
    const manager = { transaction: async (cb: (m: unknown) => unknown) => cb(manager), getRepository: (entity: unknown) => repos.get(entity) };
    Object.assign(profiles, { manager });
    const audit = { log: vi.fn(), logWithManagerStrict: vi.fn().mockResolvedValue(undefined) };
    const notifications = { createNotification: vi.fn() };
    const service = new ProfileReviewService(
      profiles as never,
      visits as never,
      {} as never,
      {} as never,
      { get: vi.fn().mockReturnValue('false') } as never,
      audit as never,
      notifications as never,
    );
    return { service, profiles, visits, audit, notifications, rows };
  };

  it('preserves attended history and starts a new attempt on reopen', async () => {
    const h = build({ id: 'p1', onboardingStatus: OnboardingStatus.REJECTED, profileReviewRejectionReason: 'Thiếu bằng' });
    await h.service.reopen('t1', 'admin-1');
    expect(h.visits.update).not.toHaveBeenCalled();
    expect(h.rows[0]).toMatchObject({ status: OfficeVisitStatus.ATTENDED, reviewAttemptId: null });
    expect(h.profiles.save).toHaveBeenCalledWith(expect.objectContaining({
      onboardingStatus: OnboardingStatus.SUBMITTED,
      profileReviewRejectionReason: null,
      reviewAttemptId: expect.any(String),
      reviewMode: null,
    }));
    expect(h.notifications.createNotification).toHaveBeenCalledWith(expect.objectContaining({ type: 'OFFICE_VISIT_RESET' }));
  });

  it('refuses a profile that was not rejected at the profile review', async () => {
    const h = build({ id: 'p1', onboardingStatus: OnboardingStatus.SUBMITTED, profileReviewRejectionReason: null });
    await expect(h.service.reopen('t1', 'admin-1')).rejects.toThrow(ConflictException);
  });
});

describe('office visit roles', () => {
  const roles = (controller: object) => Reflect.getMetadata(ROLES_KEY, controller);
  it('lets service managers handle visits and the profile review, while offices stay with admin', () => {
    expect(roles(AdminOfficeVisitsController)).toEqual([Role.ADMIN, Role.SERVICE_MANAGER]);
    expect(roles(AdminVisitOfficesController)).toEqual([Role.ADMIN]);
    expect(roles(AdminProfileReviewsController)).toEqual([Role.ADMIN, Role.SERVICE_MANAGER]);
  });
});
