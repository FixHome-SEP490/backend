import { describe, expect, it } from 'vitest';
import { ConflictException } from '@nestjs/common';
import { OnboardingStatus, VerificationStatus } from '../../shared/enums';
import { OfficeVisit, OfficeVisitStatus } from './entities/office-visit.entity';
import { TechnicianProfile } from '../technicians/entities/technician-profile.entity';
import { TechnicianSkill } from '../technicians/entities/technician-skill.entity';
import { TechnicianSkillVerification } from '../technicians/entities/technician-skill-verification.entity';
import { VerificationDocument } from '../technician-verifications/entities/verification-document.entity';
import {
  assertReviewToken,
  createReviewToken,
  createSkillReviewVersion,
  currentAttemptVisits,
} from './review-attempt';

const profile = (extra: Partial<TechnicianProfile> = {}) => ({
  id: 'profile-1',
  reviewAttemptId: 'attempt-1',
  reviewMode: 'online' as const,
  reviewRevision: 0,
  onboardingStatus: OnboardingStatus.SUBMITTED,
  ...extra,
}) as TechnicianProfile;

describe('review attempt tokens and history', () => {
  it('accepts missing legacy tokens only for legacy profiles', () => {
    expect(() => assertReviewToken(profile({ reviewAttemptId: null, reviewMode: null }), null, undefined)).not.toThrow();
    expect(() => assertReviewToken(profile(), null, undefined)).toThrow(ConflictException);
  });

  it('changes review tokens when the attempt, KYC identity, or review revision changes', () => {
    const current = profile();
    const token = createReviewToken(current, 'kyc-1');
    expect(createReviewToken(current, 'kyc-2')).not.toBe(token);
    expect(createReviewToken(profile({ reviewRevision: 1 }), 'kyc-1')).not.toBe(token);
    expect(createReviewToken(profile({ reviewAttemptId: 'attempt-2' }), 'kyc-1')).not.toBe(token);
    expect(token).not.toContain('profile-1');
    expect(() => assertReviewToken(current, 'kyc-1', token)).not.toThrow();
    expect(() => assertReviewToken(current, 'kyc-1', 'stale-token')).toThrow(ConflictException);
  });

  it('counts only visits associated with the current attempt and preserves legacy null visits', () => {
    const rows = [
      { id: 'old', reviewAttemptId: 'attempt-old', status: OfficeVisitStatus.ATTENDED },
      { id: 'current', reviewAttemptId: 'attempt-1', status: OfficeVisitStatus.SCHEDULED },
    ] as OfficeVisit[];
    expect(currentAttemptVisits(profile(), rows).map((visit) => visit.id)).toEqual(['current']);
    expect(currentAttemptVisits(profile({ reviewAttemptId: null, reviewMode: null }), [
      { id: 'legacy', reviewAttemptId: null, status: OfficeVisitStatus.ATTENDED },
      { id: 'new', reviewAttemptId: 'attempt-new', status: OfficeVisitStatus.ATTENDED },
    ] as OfficeVisit[]).map((visit) => visit.id)).toEqual(['legacy']);
  });

  it('changes skill review versions when evidence changes but ignores staff supplements', () => {
    const skill = {
      id: 'skill-1',
      isActive: true,
      verificationStatus: VerificationStatus.PENDING,
      updatedAt: new Date('2026-12-01T00:00:00.000Z'),
    } as TechnicianSkill;
    const review = {
      id: 'review-1',
      status: VerificationStatus.PENDING,
      submittedAt: new Date('2026-12-01T00:00:00.000Z'),
      reviewedAt: null,
      updatedAt: new Date('2026-12-01T00:00:00.000Z'),
    } as TechnicianSkillVerification;
    const doc = {
      id: 'doc-1',
      updatedAt: new Date('2026-12-01T00:00:00.000Z'),
      isStaffSupplement: false,
    } as VerificationDocument;
    const version = createSkillReviewVersion(skill, review, [doc]);
    expect(createSkillReviewVersion(skill, review, [{ ...doc, updatedAt: new Date('2026-12-02T00:00:00.000Z') }])).not.toBe(version);
    expect(createSkillReviewVersion(skill, review, [{ ...doc, isStaffSupplement: true }])).toBe(createSkillReviewVersion(skill, review, []));
  });
});
