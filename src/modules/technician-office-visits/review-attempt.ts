import { createHash, randomUUID } from 'node:crypto';
import { ConflictException, ForbiddenException } from '@nestjs/common';
import { EntityManager, In } from 'typeorm';
import { AccountStatus, Role } from '../../shared/enums';
import { TechnicianProfile } from '../technicians/entities/technician-profile.entity';
import { TechnicianSkill } from '../technicians/entities/technician-skill.entity';
import { TechnicianSkillVerification } from '../technicians/entities/technician-skill-verification.entity';
import { VerificationDocument } from '../technician-verifications/entities/verification-document.entity';
import { TechnicianVerification } from '../technician-verifications/entities/technician-verification.entity';
import { User } from '../users/entities/user.entity';
import { OfficeVisit } from './entities/office-visit.entity';
import { OfficeVisitStatus } from './entities/office-visit.entity';

export function newReviewAttemptId(): string {
  return randomUUID();
}

export async function lockActiveTechnician(manager: EntityManager, technicianId: string): Promise<User> {
  const technician = await manager.getRepository(User).findOne({
    where: { id: technicianId },
    lock: { mode: 'for_no_key_update' },
  });
  if (!technician || technician.role !== Role.TECHNICIAN || technician.status !== AccountStatus.ACTIVE || !technician.isActive) {
    throw new ForbiddenException('Active technician account required');
  }
  return technician;
}

export async function lockActiveReviewer(
  manager: EntityManager,
  reviewerId: string,
  roles: Role[] = [Role.SERVICE_MANAGER],
): Promise<User> {
  const reviewer = await manager.getRepository(User).findOne({
    where: { id: reviewerId },
    lock: { mode: 'pessimistic_read' },
  });
  if (!reviewer || !roles.includes(reviewer.role) || reviewer.status !== AccountStatus.ACTIVE || !reviewer.isActive) {
    throw new ForbiddenException('Active reviewer account required');
  }
  return reviewer;
}

export async function lockLatestKyc(manager: EntityManager, technicianId: string): Promise<TechnicianVerification | null> {
  return manager.getRepository(TechnicianVerification).findOne({
    where: { technicianId },
    order: { submittedAt: 'DESC', createdAt: 'DESC', id: 'DESC' },
    lock: { mode: 'pessimistic_write' },
  });
}

export async function lockTechnicianProfile(manager: EntityManager, technicianId: string): Promise<TechnicianProfile | null> {
  return manager.getRepository(TechnicianProfile).findOne({
    where: { userId: technicianId },
    lock: { mode: 'pessimistic_write' },
  });
}

/** Lock current and historical review visits in deterministic ID order after profile and any office capacity lock. */
export async function lockReviewVisits(manager: EntityManager, technicianId: string): Promise<OfficeVisit[]> {
  return manager.getRepository(OfficeVisit).find({
    where: { technicianId, status: In([OfficeVisitStatus.SCHEDULED, OfficeVisitStatus.ATTENDED, OfficeVisitStatus.MISSED]) },
    order: { id: 'ASC' },
    lock: { mode: 'pessimistic_write' },
  });
}

/** Opaque versioned token; it contains identifiers and a revision, never identity data or notes. */
export function createReviewToken(profile: TechnicianProfile, latestKycId: string | null): string {
  const source = [profile.id, profile.reviewAttemptId ?? 'legacy', latestKycId ?? 'none', profile.reviewRevision ?? 0].join(':');
  return `r1.${createHash('sha256').update(source).digest('base64url')}`;
}

export function assertReviewToken(
  profile: TechnicianProfile,
  latestKycId: string | null,
  expected: string | undefined,
): void {
  if (!expected && profile.reviewAttemptId == null && profile.reviewMode == null) return;
  if (!expected || expected !== createReviewToken(profile, latestKycId)) {
    throw new ConflictException('Hồ sơ đã thay đổi. Vui lòng tải lại trước khi tiếp tục.');
  }
}

export function currentAttemptVisits(profile: TechnicianProfile, visits: OfficeVisit[]): OfficeVisit[] {
  return visits.filter((visit) => (visit.reviewAttemptId ?? null) === (profile.reviewAttemptId ?? null));
}

type ReviewDocumentVersion = Pick<VerificationDocument, 'id' | 'updatedAt' | 'isStaffSupplement'>;
type SkillVersionSource = Pick<TechnicianSkill, 'id' | 'isActive' | 'verificationStatus' | 'updatedAt'>;
type VerificationVersionSource = Pick<TechnicianSkillVerification, 'id' | 'status' | 'submittedAt' | 'reviewedAt' | 'updatedAt'> | null;

/** Stable, opaque CAS token over the skill, latest decision and reviewed document timestamps. */
export function createSkillReviewVersion(
  skill: SkillVersionSource,
  verification: VerificationVersionSource,
  documents: ReviewDocumentVersion[],
): string {
  const material = [
    skill.id,
    skill.isActive,
    skill.verificationStatus,
    skill.updatedAt?.toISOString() ?? null,
    verification?.id ?? null,
    verification?.status ?? null,
    verification?.submittedAt?.toISOString() ?? null,
    verification?.reviewedAt?.toISOString() ?? null,
    verification?.updatedAt?.toISOString() ?? null,
    documents
      .filter((document) => document.isStaffSupplement !== true)
      .map((document) => [document.id, document.updatedAt?.toISOString() ?? null])
      .sort(([a], [b]) => String(a).localeCompare(String(b))),
  ];
  return `s1.${createHash('sha256').update(JSON.stringify(material)).digest('base64url')}`;
}

export function latestVerificationBySkill(
  verifications: TechnicianSkillVerification[],
): Map<string, TechnicianSkillVerification> {
  const ordered = [...verifications].sort((a, b) =>
    (b.submittedAt?.getTime() ?? 0) - (a.submittedAt?.getTime() ?? 0) ||
    (b.createdAt?.getTime() ?? 0) - (a.createdAt?.getTime() ?? 0) ||
    b.id.localeCompare(a.id),
  );
  const latest = new Map<string, TechnicianSkillVerification>();
  for (const verification of ordered) {
    if (!latest.has(verification.technicianSkillId)) latest.set(verification.technicianSkillId, verification);
  }
  return latest;
}
