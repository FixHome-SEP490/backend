import { describe, expect, it, vi } from 'vitest';
import { BadRequestException } from '@nestjs/common';
import { AccountStatus, OnboardingStatus, Role, VerificationStatus } from '../../shared/enums';
import { Service } from '../services/entities/service.entity';
import { TechnicianProfile } from '../technicians/entities/technician-profile.entity';
import { TechnicianServiceArea } from '../technicians/entities/technician-service-area.entity';
import { TechnicianSkill } from '../technicians/entities/technician-skill.entity';
import { TechnicianSkillVerification } from '../technicians/entities/technician-skill-verification.entity';
import { TechnicianVerification } from '../technician-verifications/entities/technician-verification.entity';
import { VerificationDocument } from '../technician-verifications/entities/verification-document.entity';
import { Wallet } from '../wallet/entities/wallet.entity';
import { User } from '../users/entities/user.entity';
import { ProfileReviewService } from './profile-review.service';
import { OfficeVisit } from './entities/office-visit.entity';
import { createReviewToken, createSkillReviewVersion } from './review-attempt';

const doc = (id: string, path: string, extra: object = {}) => ({ id, storageObjectPath: path, fileName: `${id}.jpg`, mimeType: 'image/jpeg', evidenceType: 'social_insurance', issuer: 'BHXH', ...extra });
const skill = (id: string, categoryId: string, categoryName: string) => ({
  id, level: 'INTERMEDIATE', declaredLevel: 'INTERMEDIATE', verificationStatus: VerificationStatus.PENDING,
  service: { name: `Dịch vụ ${id}`, categoryId, category: { name: categoryName } },
});

function harness(requests: object[], kyc: object | null = null) {
  const profile = {
    id: 'p1', userId: 't1', user: { fullName: 'Thợ', email: 't@x.vn' }, yearsExperience: 3, serviceRadiusKm: 10, serviceAreas: [],
    onboardingStatus: OnboardingStatus.SUBMITTED, verificationStatus: VerificationStatus.PENDING, identityVerifiedAt: new Date(),
    skills: [skill('s1', 'c1', 'Điều hòa'), skill('s2', 'c1', 'Điều hòa'), skill('s3', 'c2', 'Tủ lạnh')],
  };
  const requestRepo = { find: vi.fn().mockResolvedValue(requests) };
  const manager = { getRepository: (entity: unknown) => (entity === TechnicianSkillVerification ? requestRepo : undefined) };
  const profileRepo = { manager, findOne: vi.fn().mockResolvedValue(profile), find: vi.fn().mockResolvedValue([]) };
  const visitRepo = { find: vi.fn().mockResolvedValue([]) };
  const verificationRepo = { findOne: vi.fn().mockResolvedValue(kyc), find: vi.fn().mockResolvedValue([]) };
  const service = new ProfileReviewService(
    profileRepo as never,
    visitRepo as never,
    verificationRepo as never,
    { getInt: vi.fn().mockResolvedValue(2) } as never,
    { get: vi.fn().mockReturnValue('false') } as never,
    {} as never,
    undefined,
  );
  return { service, requestRepo, profileRepo, visitRepo };
}

describe('ProfileReviewService.get: skills and papers', () => {
  it('names the category of every skill', async () => {
    const { service } = harness([]);
    const result = await service.get('t1');
    expect(result.skills.map((s) => [s.id, s.categoryId, s.categoryName])).toEqual([['s1', 'c1', 'Điều hòa'], ['s2', 'c1', 'Điều hòa'], ['s3', 'c2', 'Tủ lạnh']]);
    expect(result.evidence).toEqual([]);
  });

  it('folds the rows of one stored paper into one entry that lists the skills it covers', async () => {
    const { service, requestRepo } = harness([
      { id: 'r1', technicianSkillId: 's1', documents: [doc('d1', 'kyc/a.jpg', { claimedYears: 5 })] },
      { id: 'r2', technicianSkillId: 's2', documents: [doc('d2', 'kyc/a.jpg', { claimedYears: 5 })] },
      { id: 'r3', technicianSkillId: 's3', documents: [doc('d3', 'kyc/b.jpg')] },
    ]);
    const { evidence } = await service.get('t1');
    expect(requestRepo.find).toHaveBeenCalledWith(expect.objectContaining({ relations: ['documents'] }));
    expect(evidence).toHaveLength(2);
    expect(evidence[0]).toMatchObject({ verificationId: 'r1', documentId: 'd1', evidenceType: 'social_insurance', issuer: 'BHXH', claimedYears: 5, skillIds: ['s1', 's2'] });
    expect(evidence[1]).toMatchObject({ documentId: 'd3', skillIds: ['s3'] });
    expect(JSON.stringify(evidence)).not.toContain('kyc/');
  });

  it('keeps staff supplements out of the legacy documents projection', async () => {
    const { service } = harness([], {
      id: 'kyc-current',
      status: VerificationStatus.VERIFIED,
      documents: [
        { id: 'legacy-doc', documentType: 'certificate', fileName: 'certificate.pdf' },
        { id: 'staff-doc', documentType: 'other', isStaffSupplement: true, fileName: 'supplement.pdf' },
      ],
    });
    const result = await service.get('t1');
    expect(result.documents).toEqual([{ id: 'legacy-doc', documentType: 'certificate', fileName: 'certificate.pdf' }]);
    expect(result).not.toHaveProperty('supplementalDocuments');
  });

  it('keeps a profile in identity review until the latest KYC is verified', async () => {
    const { service } = harness([], { id: 'kyc-new', status: VerificationStatus.PENDING, documents: [] });
    const result = await service.get('t1');
    expect(result.stage).toBe('identity_review');
    expect(result.missingRequirements).toContain('identity_not_verified');
  });
});

describe('ProfileReviewService.list: submitted profile reviews', () => {
  it('filters drafts before the existing cap while keeping submitted and rejected review history', async () => {
    const submittedAt = new Date('2026-12-10T09:00:00.000Z');
    const rejectedAt = new Date('2026-12-09T09:00:00.000Z');
    const h = harness([]);
    h.profileRepo.find.mockResolvedValue([
      {
        id: 'p-submitted', userId: 'tech-submitted', onboardingStatus: OnboardingStatus.SUBMITTED,
        verificationStatus: VerificationStatus.PENDING, identityVerifiedAt: submittedAt,
        user: { fullName: 'Synthetic Submitted', email: 'submitted@example.test', phoneNumber: null },
      },
      {
        id: 'p-rejected', userId: 'tech-rejected', onboardingStatus: OnboardingStatus.REJECTED,
        verificationStatus: VerificationStatus.PENDING, identityVerifiedAt: rejectedAt,
        user: { fullName: 'Synthetic Rejected', email: 'rejected@example.test', phoneNumber: '0900000000' },
      },
    ] as never);

    const result = await h.service.list();

    const criteria = h.profileRepo.find.mock.calls[0][0];
    expect(criteria.take).toBe(200);
    expect(criteria.where).toMatchObject({
      identityVerifiedAt: expect.objectContaining({ _type: 'not' }),
      verificationStatus: expect.objectContaining({ _type: 'not' }),
    });
    const onboardingStatus = criteria.where.onboardingStatus as { value: unknown[] } | undefined;
    expect(onboardingStatus).toBeDefined();
    expect(onboardingStatus?.value).toEqual([OnboardingStatus.SUBMITTED, OnboardingStatus.REJECTED]);
    expect(result.map((row) => row.technicianId)).toEqual(['tech-submitted', 'tech-rejected']);
    expect(Object.keys(result[0]).sort()).toEqual([
      'technicianId', 'fullName', 'email', 'phoneNumber', 'identityVerifiedAt', 'reviewMode', 'stage', 'visit', 'missedVisits',
    ].sort());
    expect(result[1]).toMatchObject({
      technicianId: 'tech-rejected', fullName: 'Synthetic Rejected',
      identityVerifiedAt: rejectedAt.toISOString(), missedVisits: 0,
    });
    expect(h.visitRepo.find).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ technicianId: expect.objectContaining({ _type: 'in' }) }),
      relations: ['office'],
    }));
  });
});

function approvalHarness(options: {
  skillStatus?: VerificationStatus;
  reviewStatus?: VerificationStatus;
  documents?: Record<string, unknown>[];
  reviewerAt?: Date | null;
  skillLevel?: string;
  extraSkills?: Record<string, unknown>[];
  extraRequests?: Record<string, unknown>[];
} = {}) {
  const updatedAt = new Date('2026-12-11T09:00:00.000Z');
  const profile = {
    id: 'profile-1', userId: 'tech-1', reviewAttemptId: 'attempt-1', reviewMode: 'online', reviewRevision: 0,
    onboardingStatus: OnboardingStatus.SUBMITTED, verificationStatus: VerificationStatus.PENDING,
    identityVerifiedAt: new Date('2026-12-10T09:00:00.000Z'), profileReviewRejectionReason: null,
    fullAddress: 'Synthetic address', yearsExperience: 3,
  };
  const skill = {
    id: 'skill-1', technicianId: profile.id, serviceId: 'service-1', level: options.skillLevel ?? 'INTERMEDIATE',
    verificationStatus: options.skillStatus ?? VerificationStatus.PENDING, declaredLevel: 'INTERMEDIATE', isActive: true, updatedAt,
  };
  const request = {
    id: 'request-1', technicianSkillId: skill.id, status: options.reviewStatus ?? VerificationStatus.PENDING,
    submittedAt: new Date('2026-12-10T09:00:00.000Z'), createdAt: updatedAt, updatedAt,
    reviewedAt: options.reviewerAt ?? null, reviewedById: options.reviewerAt ? 'sm-previous' : null,
    rejectionReason: null,
  };
  const documents = options.documents ?? [];
  const allSkills = [skill, ...(options.extraSkills ?? [])];
  const allRequests = [request, ...(options.extraRequests ?? [])];
  const reviewer = { id: 'sm-1', role: Role.SERVICE_MANAGER, status: AccountStatus.ACTIVE, isActive: true };
  const technician = { id: 'tech-1', role: Role.TECHNICIAN, status: AccountStatus.ACTIVE, isActive: true, dateOfBirth: '1990-01-01', gender: 'male', citizenIdNumber: '079203001234' };
  const profileRepo = { findOne: vi.fn().mockResolvedValue(profile), save: vi.fn(async (value) => Object.assign(profile, value)) };
  const skillRepo = {
    find: vi.fn().mockResolvedValue(allSkills),
    save: vi.fn(async (value) => value),
  };
  const requestRepo = {
    find: vi.fn().mockResolvedValue(allRequests),
    update: vi.fn(async (_where, update) => { Object.assign(request, update); return { affected: 1 }; }),
    create: vi.fn((value) => value),
    save: vi.fn(async (value) => value),
  };
  const documentRepo = { find: vi.fn().mockResolvedValue(documents) };
  const serviceAreaRepo = { find: vi.fn().mockResolvedValue([{ id: 'area-1', technicianId: profile.id }]) };
  const serviceRepo = { find: vi.fn().mockResolvedValue(allSkills.map((row) => ({ id: row.serviceId, name: 'Điều hòa' }))) };
  const userRepo = { findOne: vi.fn(async ({ where }) => where.id === reviewer.id ? reviewer : technician) };
  const kyc = { id: 'kyc-1', technicianId: technician.id, status: VerificationStatus.VERIFIED };
  const kycRepo = { findOne: vi.fn().mockResolvedValue(kyc) };
  const visitRepo = { find: vi.fn().mockResolvedValue([]) };
  const walletInsert = { values: vi.fn().mockReturnThis(), orIgnore: vi.fn().mockReturnThis(), execute: vi.fn().mockResolvedValue(undefined) };
  const walletRepo = { createQueryBuilder: vi.fn(() => ({ insert: vi.fn(() => walletInsert) })) };
  const repos = new Map<unknown, unknown>([
    [User, userRepo], [TechnicianVerification, kycRepo], [TechnicianProfile, profileRepo],
    [TechnicianSkill, skillRepo], [TechnicianSkillVerification, requestRepo], [VerificationDocument, documentRepo],
    [TechnicianServiceArea, serviceAreaRepo], [Service, serviceRepo], [Wallet, walletRepo], [OfficeVisit, visitRepo],
  ]);
  const manager = {
    transaction: async (callback: (transaction: unknown) => unknown) => callback(manager),
    getRepository: (entity: unknown) => repos.get(entity),
  };
  Object.assign(profileRepo, { manager });
  const audit = { logWithManagerStrict: vi.fn().mockResolvedValue(undefined) };
  const serviceUnderTest = new ProfileReviewService(
    profileRepo as never,
    visitRepo as never,
    {} as never,
    { getInt: vi.fn().mockResolvedValue(2) } as never,
    { get: vi.fn().mockReturnValue('true') } as never,
    audit as never,
  );
  const versionFor = (selectedDocuments = documents) => createSkillReviewVersion(
    skill as never,
    request as never,
    selectedDocuments.filter((document) => document.skillVerificationId === request.id) as never,
  );
  const approval = (approved = true, level = 'ADVANCED') => ({
    expectedReviewToken: createReviewToken(profile as never, kyc.id),
    skills: [{ skillId: skill.id, level, approved, ...(approved ? {} : { reason: 'Không đủ căn cứ xác nhận.' }), expectedSkillReviewVersion: versionFor() }],
  });
  return { service: serviceUnderTest, profile, skill, request, documents, requestRepo, documentRepo, skillRepo, profileRepo, walletInsert, audit, approval, versionFor };
}

describe('ProfileReviewService.approve: current skill evidence', () => {
  it('refuses a pending skill approval when its current request has no documentary file', async () => {
    const h = approvalHarness();

    await expect(h.service.approve('tech-1', 'sm-1', h.approval() as never)).rejects.toBeInstanceOf(BadRequestException);

    expect(h.skillRepo.save).not.toHaveBeenCalled();
    expect(h.requestRepo.update).not.toHaveBeenCalled();
    expect(h.walletInsert.execute).not.toHaveBeenCalled();
    expect(h.profileRepo.save).not.toHaveBeenCalled();
  });

  it('approves a pending skill only with a current, owner-scoped document linked to its pending request', async () => {
    const currentDocument = doc('current-doc', 'kyc/tech-1/skill.jpg', { skillVerificationId: 'request-1', issuedById: null, isStaffSupplement: false, reviewStatus: 'pending', updatedAt: new Date('2026-12-11T10:00:00.000Z') });
    const h = approvalHarness({ documents: [currentDocument] });
    const result = await h.service.approve('tech-1', 'sm-1', h.approval() as never);

    expect(result).toMatchObject({ onboardingStatus: OnboardingStatus.APPROVED });
    expect(h.skill.verificationStatus).toBe(VerificationStatus.VERIFIED);
    expect(h.request.status).toBe(VerificationStatus.VERIFIED);
    expect(h.walletInsert.execute).toHaveBeenCalledOnce();
  });

  it.each([
    ['foreign storage path', doc('foreign-doc', 'kyc/another-tech/skill.jpg', { skillVerificationId: 'request-1', issuedById: null })],
    ['staff-issued certificate', doc('staff-doc', 'kyc/tech-1/certificate.jpg', { skillVerificationId: 'request-1', issuedById: 'sm-previous' })],
    ['invalid document review', doc('invalid-doc', 'kyc/tech-1/invalid.jpg', { skillVerificationId: 'request-1', issuedById: null, reviewStatus: 'invalid' })],
    ['document that needs more information', doc('need-more-doc', 'kyc/tech-1/need-more.jpg', { skillVerificationId: 'request-1', issuedById: null, reviewStatus: 'need_more' })],
    ['manual claimed years without an uploaded file', doc('manual-doc', 'kyc/tech-1/manual.jpg', { skillVerificationId: 'request-1', issuedById: null, storageObjectPath: null, claimedYears: 7 })],
    ['unrelated old request', doc('old-doc', 'kyc/tech-1/old.jpg', { skillVerificationId: 'request-old', issuedById: null })],
  ])('does not treat %s as current approval evidence', async (_label, paper) => {
    const h = approvalHarness({ documents: [paper as Record<string, unknown>] });

    await expect(h.service.approve('tech-1', 'sm-1', h.approval() as never)).rejects.toThrow();

    expect(h.walletInsert.execute).not.toHaveBeenCalled();
    expect(h.profileRepo.save).not.toHaveBeenCalled();
  });

  it('does not approve from a rejected latest skill request even if an older document is present', async () => {
    const h = approvalHarness({ reviewStatus: VerificationStatus.REJECTED });

    await expect(h.service.approve('tech-1', 'sm-1', h.approval() as never)).rejects.toBeInstanceOf(BadRequestException);

    expect(h.skillRepo.save).not.toHaveBeenCalled();
    expect(h.requestRepo.update).not.toHaveBeenCalled();
    expect(h.walletInsert.execute).not.toHaveBeenCalled();
  });

  it('carries forward a verified skill and preserves its finalized review record unchanged', async () => {
    const reviewedAt = new Date('2026-12-09T10:00:00.000Z');
    const h = approvalHarness({ skillStatus: VerificationStatus.VERIFIED, reviewStatus: VerificationStatus.VERIFIED, reviewerAt: reviewedAt, skillLevel: 'ADVANCED' });
    const beforeRequest = { ...h.request };

    await h.service.approve('tech-1', 'sm-1', h.approval(true, 'ADVANCED') as never);

    expect(h.skillRepo.save).not.toHaveBeenCalled();
    expect(h.requestRepo.update).not.toHaveBeenCalled();
    expect(h.requestRepo.save).not.toHaveBeenCalled();
    expect(h.request).toEqual(beforeRequest);
    expect(h.walletInsert.execute).toHaveBeenCalledOnce();
  });

  it('keeps an explicit rejection available alongside an independently evidenced approval', async () => {
    const h = approvalHarness({
      documents: [doc('current-doc', 'kyc/tech-1/skill.jpg', { skillVerificationId: 'request-1', issuedById: null, reviewStatus: 'pending' })],
    });
    const extraSkill = { ...h.skill, id: 'skill-2', serviceId: 'service-2', updatedAt: new Date('2026-12-11T09:01:00.000Z') };
    const pendingSecond = { ...h.request, id: 'request-2', technicianSkillId: 'skill-2' };
    const secondVersion = createSkillReviewVersion(extraSkill as never, pendingSecond as never, []);
    const secondDoclessDecision = { skillId: extraSkill.id, level: 'INTERMEDIATE', approved: false, reason: 'Thiếu thông tin đào tạo.', expectedSkillReviewVersion: secondVersion };

    const twoSkills = approvalHarness({
      documents: [doc('current-doc', 'kyc/tech-1/skill.jpg', { skillVerificationId: 'request-1', issuedById: null, reviewStatus: 'pending' })],
      extraSkills: [extraSkill], extraRequests: [pendingSecond],
    });
    await expect(twoSkills.service.approve('tech-1', 'sm-1', {
      expectedReviewToken: createReviewToken(h.profile as never, 'kyc-1'),
      skills: [
        { skillId: twoSkills.skill.id, level: 'ADVANCED', approved: true, expectedSkillReviewVersion: twoSkills.versionFor() },
        secondDoclessDecision,
      ],
    } as never)).resolves.toMatchObject({ onboardingStatus: OnboardingStatus.APPROVED });
  });
});
