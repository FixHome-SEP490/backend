import { applyDateRange, applyPersonSearch } from '../../shared/utils/queue-filters';
import { BadRequestException, ConflictException, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { ConfigService } from '@nestjs/config';
import { In, IsNull, Not, Repository } from 'typeorm';
import { OnboardingStatus, SkillEvidenceReviewStatus, VerificationStatus } from '../../shared/enums';
import { AuditLogService } from '../audit-log/audit-log.service';
import { NotificationsService } from '../notifications/notifications.service';
import { BusinessConfigService } from '../system-config/business-config.service';
import { TechnicianProfile } from '../technicians/entities/technician-profile.entity';
import { TechnicianSkill } from '../technicians/entities/technician-skill.entity';
import { TechnicianSkillVerification } from '../technicians/entities/technician-skill-verification.entity';
import { TechnicianServiceArea } from '../technicians/entities/technician-service-area.entity';
import { Service } from '../services/entities/service.entity';
import { TechnicianVerification } from '../technician-verifications/entities/technician-verification.entity';
import { VerificationDocument } from '../technician-verifications/entities/verification-document.entity';
import { Wallet } from '../wallet/entities/wallet.entity';
import { ageInYearsOnVnToday } from '../../shared/utils/vn-time';
import { ApproveProfileDto, RejectProfileDto, ReopenProfileDto, SetProfileReviewModeDto } from './dto/office-visit.dto';
import { OfficeVisit, OfficeVisitStatus } from './entities/office-visit.entity';
import { deriveReviewStage, type ReviewStage } from './office-visit-rules';
import {
  assertReviewToken,
  createReviewToken,
  createSkillReviewVersion,
  currentAttemptVisits,
  latestVerificationBySkill,
  lockActiveReviewer,
  lockActiveTechnician,
  lockLatestKyc,
  lockReviewVisits,
  lockTechnicianProfile,
  newReviewAttemptId,
} from './review-attempt';

const MIN_REASON = 5;
/** V6 WEB-02: one page of the review queue, and how far a full count may read before it says unavailable. */
export const PROFILE_REVIEW_PAGE = 200;
/** FINAL F09: optional narrowing of the review queue (person search, identity-confirmed date range). */
export interface ProfileReviewFilter { search?: string; dateFrom?: string; dateTo?: string; hasVisit?: boolean }
export const PROFILE_REVIEW_SCAN_MAX = 5000;

function isCurrentApplicantSkillEvidence(
  document: VerificationDocument,
  technicianId: string,
  skillVerificationId: string,
): boolean {
  const path = document.storageObjectPath?.trim();
  const segments = path?.split('/') ?? [];
  return document.skillVerificationId === skillVerificationId &&
    document.issuedById == null &&
    document.isStaffSupplement !== true &&
    segments.length >= 3 &&
    segments[0] === 'kyc' &&
    segments[1] === technicianId &&
    segments.slice(2).every((segment) => segment.length > 0 && segment !== '.' && segment !== '..') &&
    document.reviewStatus !== SkillEvidenceReviewStatus.INVALID &&
    document.reviewStatus !== SkillEvidenceReviewStatus.NEED_MORE;
}

/**
 * Duyệt hồ sơ cuối (Admin): sau khi danh tính đã được xác nhận và thợ đã gặp trực tiếp, admin kiểm bản công chứng,
 * xác nhận cấp độ từng kỹ năng rồi chuyển hồ sơ sang APPROVED (PO 09/11/2026).
 */
@Injectable()
export class ProfileReviewService {
  constructor(
    @InjectRepository(TechnicianProfile) private readonly profiles: Repository<TechnicianProfile>,
    @InjectRepository(OfficeVisit) private readonly visits: Repository<OfficeVisit>,
    @InjectRepository(TechnicianVerification) private readonly verifications: Repository<TechnicianVerification>,
    private readonly config: BusinessConfigService,
    private readonly env: ConfigService,
    private readonly audit: AuditLogService,
    @Optional() private readonly notifications?: NotificationsService,
  ) {}

  private onlineReviewEnabled(): boolean {
    return this.env.get<string>('TECHNICIAN_ONLINE_REVIEW_ENABLED', 'false') === 'true';
  }

  private async stageOf(profile: TechnicianProfile, visits: OfficeVisit[], latestKyc: TechnicianVerification | null): Promise<ReviewStage | null> {
    const maxMissed = await this.config.getInt('office.max_missed_visits', 2);
    const currentVisits = currentAttemptVisits(profile, visits);
    return deriveReviewStage({
      onboardingStatus: profile.onboardingStatus,
      profileVerified: profile.verificationStatus === VerificationStatus.VERIFIED,
      identityVerified: !!profile.identityVerifiedAt && latestKyc?.status === VerificationStatus.VERIFIED,
      kycRejected: latestKyc?.status === VerificationStatus.REJECTED,
      profileRejectionReason: profile.profileReviewRejectionReason ?? null,
      reviewMode: profile.reviewMode ?? null,
      hasScheduledVisit: currentVisits.some((v) => v.status === OfficeVisitStatus.SCHEDULED),
      hasAttendedVisit: currentVisits.some((v) => v.status === OfficeVisitStatus.ATTENDED),
      missedVisits: visits.filter((v) => v.status === OfficeVisitStatus.MISSED).length,
      maxMissedVisits: maxMissed,
    });
  }

  /**
   * Candidates of the review queue, newest identity check first (stable order: time, then id). FINAL F09: the same
   * query narrowed by name / email / phone and by when the identity was confirmed; the count uses this very query.
   */
  private candidatesQuery(filter: ProfileReviewFilter = {}) {
    const qb = this.profiles.createQueryBuilder('p')
      .leftJoinAndSelect('p.user', 'user')
      .where('p.identityVerifiedAt IS NOT NULL')
      .andWhere('p.verificationStatus <> :verified', { verified: VerificationStatus.VERIFIED })
      .andWhere('p.onboardingStatus IN (:...onboarding)', { onboarding: [OnboardingStatus.SUBMITTED, OnboardingStatus.REJECTED] });
    applyPersonSearch(qb, 'user', filter.search);
    applyDateRange(qb, 'p.identity_verified_at', filter);
    if (filter.hasVisit !== undefined) {
      // The same visit `rowsFor` shows: scheduled or attended, of the profile's current review attempt.
      qb.andWhere(`${filter.hasVisit ? '' : 'NOT '}EXISTS (SELECT 1 FROM technician_office_visits ov
        WHERE ov.technician_id = p.user_id AND ov.status IN (:...hasVisitStatuses)
          AND ov.review_attempt_id IS NOT DISTINCT FROM p.review_attempt_id)`,
      { hasVisitStatuses: [OfficeVisitStatus.SCHEDULED, OfficeVisitStatus.ATTENDED] });
    }
    return qb.orderBy('p.identityVerifiedAt', 'DESC').addOrderBy('p.id', 'DESC');
  }

  private candidates(skip: number, take: number, filter: ProfileReviewFilter = {}) {
    if (filter.search?.trim() || filter.dateFrom || filter.dateTo) return this.candidatesQuery(filter).skip(skip).take(take).getMany();
    // No filter: the V6 read, unchanged.
    return this.profiles.find({
      where: {
        identityVerifiedAt: Not(IsNull()),
        verificationStatus: Not(VerificationStatus.VERIFIED),
        onboardingStatus: In([OnboardingStatus.SUBMITTED, OnboardingStatus.REJECTED]),
      },
      relations: ['user'],
      order: { identityVerifiedAt: 'DESC', id: 'DESC' },
      skip,
      take,
    });
  }

  /**
   * Thợ đã được xác nhận danh tính nhưng chưa được duyệt hồ sơ: the first page (200), as before. V6 WEB-02: with `stage`,
   * the queue is read page by page until 200 rows of that stage (the stage the cards and filters use), so a stage past
   * the first 200 candidates is still listed. FINAL F09: `filter` narrows the candidates first.
   */
  async list(stage?: ReviewStage, filter: ProfileReviewFilter = {}) {
    if (!stage) return this.rowsFor(await this.candidates(0, PROFILE_REVIEW_PAGE, filter));
    const out: Awaited<ReturnType<ProfileReviewService['rowsFor']>> = [];
    for (let skip = 0; skip < PROFILE_REVIEW_SCAN_MAX && out.length < PROFILE_REVIEW_PAGE; skip += PROFILE_REVIEW_PAGE) {
      const page = await this.candidates(skip, PROFILE_REVIEW_PAGE, filter);
      out.push(...(await this.rowsFor(page)).filter((row) => row.stage === stage));
      if (page.length < PROFILE_REVIEW_PAGE) break;
    }
    return out.slice(0, PROFILE_REVIEW_PAGE);
  }

  /**
   * FINAL F09: one page of the (filtered) queue with the total of that same filter. Without a stage the database pages
   * and counts; with a stage (computed per row) the filtered queue is read whole, up to the scan limit, then paged:
   * `meta.complete` is false only if it was larger than that (the total is then a lower bound).
   */
  async listPage(query: ProfileReviewFilter & { stage?: ReviewStage; page?: number; limit?: number }) {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const filter = { search: query.search, dateFrom: query.dateFrom, dateTo: query.dateTo, hasVisit: query.hasVisit };
    if (!query.stage) {
      const qb = this.candidatesQuery(filter);
      const total = await qb.getCount();
      const data = await this.rowsFor(await qb.skip((page - 1) * limit).take(limit).getMany());
      return { data, meta: { total, page, limit, totalPages: Math.ceil(total / limit), complete: true } };
    }
    const rows: Awaited<ReturnType<ProfileReviewService['rowsFor']>> = [];
    let complete = false;
    for (let skip = 0; skip < PROFILE_REVIEW_SCAN_MAX; skip += PROFILE_REVIEW_PAGE) {
      const chunk = await this.candidatesQuery(filter).skip(skip).take(PROFILE_REVIEW_PAGE).getMany();
      rows.push(...(await this.rowsFor(chunk)).filter((row) => row.stage === query.stage));
      if (chunk.length < PROFILE_REVIEW_PAGE) { complete = true; break; }
    }
    const total = rows.length;
    return { data: rows.slice((page - 1) * limit, page * limit), meta: { total, page, limit, totalPages: Math.ceil(total / limit), complete } };
  }

  /**
   * V6 WEB-02: every candidate with its stage, read page by page; null when the queue is larger than the scan limit
   * (callers then say "unavailable", never a low number).
   */
  async scanAll(): Promise<Awaited<ReturnType<ProfileReviewService['rowsFor']>> | null> {
    const out: Awaited<ReturnType<ProfileReviewService['rowsFor']>> = [];
    for (let skip = 0; ; skip += PROFILE_REVIEW_PAGE) {
      if (skip >= PROFILE_REVIEW_SCAN_MAX) return null;
      const page = await this.candidates(skip, PROFILE_REVIEW_PAGE);
      out.push(...(await this.rowsFor(page)));
      if (page.length < PROFILE_REVIEW_PAGE) return out;
    }
  }

  /** V6 WEB-02: exact counts per stage for the cards and the badge (same stage as the filters), or unavailable. */
  async summary(): Promise<{ state: 'ok'; total: number; stages: Partial<Record<ReviewStage, number>> } | { state: 'unavailable' }> {
    const rows = await this.scanAll();
    if (!rows) return { state: 'unavailable' };
    const stages: Partial<Record<ReviewStage, number>> = {};
    for (const row of rows) if (row.stage) stages[row.stage] = (stages[row.stage] ?? 0) + 1;
    return { state: 'ok', total: rows.length, stages };
  }

  private async rowsFor(profiles: TechnicianProfile[]) {
    const technicianIds = profiles.map((profile) => profile.userId);
    const [visits, kycRows] = technicianIds.length
      ? await Promise.all([
          this.visits.find({
            where: { technicianId: In(technicianIds), status: In([OfficeVisitStatus.SCHEDULED, OfficeVisitStatus.ATTENDED, OfficeVisitStatus.MISSED]) },
            relations: ['office'],
            order: { scheduledAt: 'DESC', id: 'DESC' },
          }),
          this.verifications.find({
            where: { technicianId: In(technicianIds) },
            order: { submittedAt: 'DESC', createdAt: 'DESC', id: 'DESC' },
          }),
        ])
      : [[], []];
    const latestKycByTechnician = new Map<string, TechnicianVerification>();
    for (const kyc of kycRows) {
      if (!latestKycByTechnician.has(kyc.technicianId)) latestKycByTechnician.set(kyc.technicianId, kyc);
    }
    return Promise.all(
      profiles.map(async (profile) => {
        const history = visits.filter((v) => v.technicianId === profile.userId);
        const own = currentAttemptVisits(profile, history);
        const next = own.find((v) => v.status === OfficeVisitStatus.SCHEDULED) ?? own.find((v) => v.status === OfficeVisitStatus.ATTENDED) ?? null;
        const latestKyc = latestKycByTechnician.get(profile.userId);
        return {
          technicianId: profile.userId,
          fullName: profile.user?.fullName ?? '',
          email: profile.user?.email ?? '',
          phoneNumber: profile.user?.phoneNumber ?? null,
          identityVerifiedAt: profile.identityVerifiedAt?.toISOString() ?? null,
          reviewMode: profile.reviewMode ?? null,
          stage: await this.stageOf(profile, history, latestKyc ?? null),
          visit: next ? { id: next.id, status: next.status, scheduledAt: next.scheduledAt.toISOString(), officeName: next.office?.name ?? '' } : null,
          missedVisits: history.filter((v) => v.status === OfficeVisitStatus.MISSED).length,
        };
      }),
    );
  }

  /**
   * The papers still waiting on the technician's skills, one entry per stored file: a paper attached to a whole
   * category is saved as one document row per skill, so the rows are folded by file and list the skills they cover.
   */
  private async openEvidence(skills: TechnicianSkill[]) {
    if (skills.length === 0) return [];
    const requests = await this.profiles.manager.getRepository(TechnicianSkillVerification).find({
      where: { technicianSkillId: In(skills.map((s) => s.id)), status: VerificationStatus.PENDING },
      relations: ['documents'],
    });
    const byFile = new Map<string, { verificationId: string; document: VerificationDocument; skillIds: string[] }>();
    for (const request of requests) {
      for (const document of request.documents ?? []) {
        if (document.isStaffSupplement === true) continue;
        const key = document.storageObjectPath ?? document.id;
        const entry = byFile.get(key) ?? { verificationId: request.id, document, skillIds: [] };
        entry.skillIds.push(request.technicianSkillId);
        byFile.set(key, entry);
      }
    }
    return [...byFile.values()].map(({ verificationId, document: d, skillIds }) => ({
      verificationId,
      documentId: d.id,
      fileName: d.fileName,
      mimeType: d.mimeType,
      evidenceType: d.evidenceType ?? null,
      evidenceGroup: d.evidenceGroup ?? null,
      issuer: d.issuer ?? null,
      referenceNumber: d.referenceNumber ?? null,
      issuedAt: d.issuedAt ?? null,
      expiresAt: d.expiresAt ?? null,
      claimedYears: d.claimedYears ?? null,
      skillIds,
    }));
  }

  private missingRequirements(profile: TechnicianProfile, latestKyc: TechnicianVerification | null): string[] {
    const missing: string[] = [];
    if (profile.onboardingStatus !== OnboardingStatus.SUBMITTED) missing.push('profile_not_submitted');
    if (!profile.identityVerifiedAt || latestKyc?.status !== VerificationStatus.VERIFIED) missing.push('identity_not_verified');
    const user = profile.user;
    if (!user?.dateOfBirth) missing.push('date_of_birth_missing');
    if (!user?.gender) missing.push('gender_missing');
    if (!user?.citizenIdNumber) missing.push('citizen_id_missing');
    if (!profile.fullAddress) missing.push('address_missing');
    if (!(profile.serviceAreas ?? []).length) missing.push('service_area_missing');
    if (!(profile.skills ?? []).some((skill) => skill.isActive)) missing.push('active_skill_missing');
    return missing;
  }

  async get(technicianId: string) {
    const profile = await this.profiles.findOne({
      where: { userId: technicianId },
      relations: ['user', 'skills', 'skills.service', 'skills.service.category', 'serviceAreas'],
      relationLoadStrategy: 'query',
    });
    if (!profile) throw new NotFoundException('Technician profile not found');
    const [visits, kyc] = await Promise.all([
      this.visits.find({ where: { technicianId }, relations: ['office'], order: { scheduledAt: 'DESC' } }),
      this.verifications.findOne({
        where: { technicianId },
        relations: ['documents'],
        order: { submittedAt: 'DESC', createdAt: 'DESC', id: 'DESC' },
      }),
    ]);
    const skillIds = (profile.skills ?? []).map((skill) => skill.id);
    const skillVerifications = skillIds.length
      ? await this.profiles.manager.getRepository(TechnicianSkillVerification).find({
          where: { technicianSkillId: In(skillIds) },
          relations: ['documents'],
          order: { submittedAt: 'DESC', createdAt: 'DESC', id: 'DESC' },
        })
      : [];
    const latestSkillReviews = latestVerificationBySkill(skillVerifications);
    const documentsByReview = new Map(skillVerifications.map((review) => [review.id, review.documents ?? []]));
    const dob = profile.user?.dateOfBirth;
    const age = dob ? ageInYearsOnVnToday(dob instanceof Date ? dob.toISOString().slice(0, 10) : String(dob).slice(0, 10)) : Number.NaN;
    const missingRequirements = this.missingRequirements(profile, kyc);
    return {
      technicianId,
      stage: await this.stageOf(profile, visits, kyc ?? null),
      reviewMode: profile.reviewMode ?? null,
      onlineReviewEnabled: this.onlineReviewEnabled(),
      reviewToken: createReviewToken(profile, kyc?.id ?? null),
      experienceExceedsAge: Number.isFinite(age) && profile.yearsExperience > age,
      missingRequirements,
      technician: {
        fullName: profile.user?.fullName ?? '',
        email: profile.user?.email ?? '',
        phoneNumber: profile.user?.phoneNumber ?? null,
        citizenIdNumber: profile.user?.citizenIdNumber ?? null,
      },
      profile: {
        yearsExperience: profile.yearsExperience,
        bio: profile.bio ?? null,
        fullAddress: profile.fullAddress ?? null,
        serviceRadiusKm: profile.serviceRadiusKm,
        serviceAreas: (profile.serviceAreas ?? []).map((a) => ({ provinceCode: a.provinceCode, districtCode: a.districtCode })),
        rejectionReason: profile.profileReviewRejectionReason ?? null,
      },
      skills: (profile.skills ?? []).map((s) => ({
        id: s.id,
        serviceName: s.service?.name ?? '',
        categoryId: s.service?.categoryId ?? '',
        categoryName: s.service?.category?.name ?? 'Khác',
        declaredLevel: s.declaredLevel ?? null,
        level: s.level,
        verificationStatus: s.verificationStatus,
        isActive: s.isActive,
        reviewVersion: createSkillReviewVersion(
          s,
          latestSkillReviews.get(s.id) ?? null,
          documentsByReview.get(latestSkillReviews.get(s.id)?.id ?? '') ?? [],
        ),
      })),
      evidence: await this.openEvidence(profile.skills ?? []),
      // Ảnh bản công chứng nộp cùng hồ sơ xác minh (`certificate`); xem qua endpoint truy cập tài liệu của hồ sơ xác minh.
      verificationId: kyc?.id ?? null,
      faceMatchScore: kyc?.faceMatchScore ?? null,
      documents: (kyc?.documents ?? []).filter((d) => d.isStaffSupplement !== true).map((d) => ({ id: d.id, documentType: d.documentType, fileName: d.fileName })),
      visits: visits.map((v) => ({
        id: v.id,
        reviewAttemptId: v.reviewAttemptId ?? null,
        isCurrentAttempt: (v.reviewAttemptId ?? null) === (profile.reviewAttemptId ?? null),
        status: v.status,
        scheduledAt: v.scheduledAt.toISOString(),
        officeName: v.office?.name ?? '',
        note: v.note,
      })),
    };
  }

  async setReviewMode(technicianId: string, reviewerId: string, dto: SetProfileReviewModeDto) {
    if (dto.mode === 'online' && !this.onlineReviewEnabled()) {
      throw new ConflictException('Duyệt trực tuyến hiện chưa được mở.');
    }
    const reason = dto.reason?.trim() ?? '';
    if (dto.mode === 'in_person' && reason.length < MIN_REASON) {
      throw new BadRequestException('Cần ghi lý do nội bộ (ít nhất 5 ký tự) khi yêu cầu gặp trực tiếp.');
    }
    if (reason && (reason.length < MIN_REASON || reason.length > 500)) {
      throw new BadRequestException('Lý do nội bộ phải từ 5 đến 500 ký tự.');
    }

    const transition = await this.profiles.manager.transaction(async (manager) => {
      const reviewer = await lockActiveReviewer(manager, reviewerId);
      await lockActiveTechnician(manager, technicianId);
      const kyc = await lockLatestKyc(manager, technicianId);
      const profile = await lockTechnicianProfile(manager, technicianId);
      if (!profile) throw new NotFoundException('Technician profile not found');
      const visits = await lockReviewVisits(manager, technicianId);
      assertReviewToken(profile, kyc?.id ?? null, dto.expectedReviewToken);
      if (profile.onboardingStatus !== OnboardingStatus.SUBMITTED || profile.verificationStatus === VerificationStatus.VERIFIED) {
        throw new ConflictException('Chỉ thay đổi phương thức cho hồ sơ đang chờ duyệt.');
      }
      if (!profile.identityVerifiedAt || kyc?.status !== VerificationStatus.VERIFIED) {
        throw new BadRequestException('Danh tính chưa được xác nhận.');
      }
      if (dto.mode === 'online' && visits.some((visit) => visit.status === OfficeVisitStatus.SCHEDULED)) {
        throw new ConflictException('Hồ sơ đang có lịch hẹn chưa xử lý. Hãy xử lý lịch hiện tại trước khi chọn duyệt trực tuyến.');
      }
      if (profile.reviewMode === dto.mode) {
        return {
          changed: false,
          result: {
            technicianId,
            reviewMode: profile.reviewMode,
            stage: await this.stageOf(profile, visits, kyc),
            reviewToken: createReviewToken(profile, kyc?.id ?? null),
          },
        };
      }

      const before = profile.reviewMode ?? null;
      profile.reviewMode = dto.mode;
      profile.reviewRevision = (profile.reviewRevision ?? 0) + 1;
      await manager.getRepository(TechnicianProfile).save(profile);
      await this.audit.logWithManagerStrict(manager, {
        actorUserId: reviewerId,
        actorRole: reviewer.role,
        action: 'TECHNICIAN_PROFILE_REVIEW_MODE_SET',
        resourceType: 'technician_profile',
        resourceId: technicianId,
        before: { reviewMode: before, reviewAttemptId: profile.reviewAttemptId ?? null },
        after: { reviewMode: dto.mode, reviewAttemptId: profile.reviewAttemptId ?? null, reason: reason || null },
      });
      return {
        changed: true,
        result: {
          technicianId,
          reviewMode: profile.reviewMode,
          stage: await this.stageOf(profile, visits, kyc),
          reviewToken: createReviewToken(profile, kyc?.id ?? null),
        },
        notificationReferenceId: kyc.id,
      };
    });
    if (transition.changed && this.notifications) {
      const message = dto.mode === 'online'
        ? 'Danh tính đã được xác nhận. FixHome đang xét duyệt hồ sơ và sẽ thông báo kết quả.'
        : 'FixHome sẽ hướng dẫn bạn đặt lịch gặp trực tiếp.';
      void Promise.resolve(this.notifications.createNotification({
        userId: technicianId,
        title: 'Cập nhật phương thức xét duyệt hồ sơ',
        message,
        type: 'KYC_IDENTITY_APPROVED',
        referenceType: 'technician_verification',
        referenceId: transition.notificationReferenceId,
      })).catch(() => undefined);
    }
    return transition.result;
  }

  async approve(technicianId: string, adminId: string, dto: ApproveProfileDto) {
    if (!dto.skills?.length || !dto.skills.some((skill) => skill.approved)) throw new BadRequestException('Cần xác nhận ít nhất một kỹ năng.');
    if (dto.skills.some((skill) => !skill.approved && (skill.reason?.trim().length ?? 0) < MIN_REASON)) {
      throw new BadRequestException(`Cần ghi lý do (ít nhất ${MIN_REASON} ký tự) cho mỗi kỹ năng chưa xác nhận.`);
    }
    const notConfirmed: { name: string; reason: string }[] = [];
    const result = await this.profiles.manager.transaction(async (manager) => {
      const reviewer = await lockActiveReviewer(manager, adminId);
      const target = await lockActiveTechnician(manager, technicianId);
      const kyc = await lockLatestKyc(manager, technicianId);
      const profile = await lockTechnicianProfile(manager, technicianId);
      if (!profile) throw new NotFoundException('Technician profile not found');
      if (profile.reviewMode === 'online' && !this.onlineReviewEnabled()) {
        throw new ConflictException('Duyệt trực tuyến hiện chưa được mở. Hãy chuyển hồ sơ sang gặp trực tiếp trước khi duyệt.');
      }
      assertReviewToken(profile, kyc?.id ?? null, dto.expectedReviewToken);
      if (profile.onboardingStatus !== OnboardingStatus.SUBMITTED) throw new ConflictException('Hồ sơ không còn ở trạng thái chờ duyệt.');
      if (profile.verificationStatus === VerificationStatus.VERIFIED) throw new ConflictException('Hồ sơ đã được duyệt.');
      if (!profile.identityVerifiedAt || kyc?.status !== VerificationStatus.VERIFIED) throw new BadRequestException('Danh tính chưa được xác nhận.');
      if (!target.dateOfBirth || !target.gender || !target.citizenIdNumber || !profile.fullAddress) {
        throw new BadRequestException('Hồ sơ còn thiếu thông tin cá nhân hoặc địa chỉ.');
      }

      const visits = await lockReviewVisits(manager, technicianId);
      if (visits.some((visit) => visit.status === OfficeVisitStatus.SCHEDULED)) {
        throw new ConflictException('Hồ sơ đang có lịch hẹn chưa xử lý. Hãy xử lý lịch hiện tại trước khi duyệt.');
      }
      const currentVisits = currentAttemptVisits(profile, visits);
      if (profile.reviewMode !== 'online' && !currentVisits.some((visit) => visit.status === OfficeVisitStatus.ATTENDED)) {
        throw new BadRequestException('Chỉ duyệt hồ sơ sau khi đã gặp trực tiếp trong lượt hiện tại.');
      }

      const areaRepo = manager.getRepository(TechnicianServiceArea);
      const serviceAreas = await areaRepo.find({ where: { technicianId: profile.id }, order: { id: 'ASC' } });
      if (serviceAreas.length === 0) throw new BadRequestException('Hồ sơ chưa có khu vực phục vụ.');

      const skillsRepo = manager.getRepository(TechnicianSkill);
      const skillIds = (await skillsRepo.find({ where: { technicianId: profile.id }, select: { id: true }, order: { id: 'ASC' } })).map((skill) => skill.id);
      const skillReviewRepo = manager.getRepository(TechnicianSkillVerification);
      const reviewRows = skillIds.length
        ? await skillReviewRepo.find({
            where: { technicianSkillId: In(skillIds) },
            order: { id: 'ASC' },
            lock: { mode: 'pessimistic_write' },
          })
        : [];
      const reviewIds = reviewRows.map((review) => review.id);
      const documents = reviewIds.length
        ? await manager.getRepository(VerificationDocument).find({
            where: { skillVerificationId: In(reviewIds) },
            order: { id: 'ASC' },
            lock: { mode: 'pessimistic_write' },
          })
        : [];
      const documentsByReview = new Map<string, VerificationDocument[]>();
      for (const document of documents) {
        if (!document.skillVerificationId) continue;
        const list = documentsByReview.get(document.skillVerificationId) ?? [];
        list.push(document);
        documentsByReview.set(document.skillVerificationId, list);
      }
      const latestReviews = latestVerificationBySkill(reviewRows);
      const skills = await skillsRepo.find({
        where: { technicianId: profile.id },
        order: { id: 'ASC' },
        lock: { mode: 'pessimistic_write' },
      });
      const activeSkills = skills.filter((skill) => skill.isActive);
      if (activeSkills.length === 0) throw new BadRequestException('Hồ sơ chưa có kỹ năng đang hoạt động.');
      const decisionsById = new Map(dto.skills.map((decision) => [decision.skillId, decision]));
      if (decisionsById.size !== dto.skills.length || decisionsById.size !== activeSkills.length || activeSkills.some((skill) => !decisionsById.has(skill.id))) {
        throw new BadRequestException('Quyết định phải bao gồm mỗi kỹ năng đang hoạt động đúng một lần.');
      }
      const legacy = profile.reviewAttemptId == null && profile.reviewMode == null;
      for (const skill of activeSkills) {
        const decision = decisionsById.get(skill.id);
        if (!decision) throw new BadRequestException('Có kỹ năng không thuộc hồ sơ của thợ này.');
        const latest = latestReviews.get(skill.id) ?? null;
        const version = createSkillReviewVersion(skill, latest, documentsByReview.get(latest?.id ?? '') ?? []);
        if (decision.expectedSkillReviewVersion) {
          if (decision.expectedSkillReviewVersion !== version) throw new ConflictException('Bằng chứng kỹ năng đã thay đổi. Vui lòng tải lại hồ sơ.');
        } else if (!legacy) {
          throw new ConflictException('Thiếu phiên bản bằng chứng kỹ năng. Vui lòng tải lại hồ sơ.');
        }
      }

      const serviceIds = [...new Set(activeSkills.map((skill) => skill.serviceId))];
      const services = serviceIds.length
        ? await manager.getRepository(Service).find({ where: { id: In(serviceIds), isActive: true }, select: { id: true, name: true } })
        : [];
      if (services.length !== serviceIds.length) throw new BadRequestException('Một số dịch vụ không tồn tại hoặc đã bị vô hiệu hóa.');
      const serviceNames = new Map(services.map((service) => [service.id, service.name]));
      const decisions = activeSkills.map((skill) => {
        const decision = decisionsById.get(skill.id)!;
        const latest = latestReviews.get(skill.id) ?? null;
        const evidence = latest ? documentsByReview.get(latest.id) ?? [] : [];
        if (decision.approved) {
          if (skill.verificationStatus === VerificationStatus.VERIFIED && latest?.status === VerificationStatus.VERIFIED) {
            if (decision.level !== skill.level) {
              throw new ConflictException('Kỹ năng đã xác nhận không thể đổi cấp độ trong lượt này.');
            }
            return { skill, decision, latest, carryForward: true };
          }
          if (skill.verificationStatus === VerificationStatus.VERIFIED && latest?.status !== VerificationStatus.PENDING) {
            throw new ConflictException('Lịch sử kỹ năng đã thay đổi; yêu cầu thành viên gửi lại minh chứng hiện hành.');
          }
          if (latest?.status !== VerificationStatus.PENDING) {
            throw new BadRequestException('Mỗi kỹ năng được xác nhận phải có yêu cầu đang chờ và minh chứng hợp lệ.');
          }
          if (!evidence.some((document) => isCurrentApplicantSkillEvidence(document, technicianId, latest.id))) {
            throw new BadRequestException('Mỗi kỹ năng được xác nhận phải có minh chứng hiện hành do thành viên cung cấp.');
          }
          return { skill, decision, latest, carryForward: false };
        }
        if (latest?.status === VerificationStatus.VERIFIED ||
          (skill.verificationStatus === VerificationStatus.VERIFIED && latest?.status !== VerificationStatus.PENDING)) {
          throw new ConflictException('Kỹ năng đã xác nhận không thể bị thay đổi trong lượt này.');
        }
        return { skill, decision, latest, carryForward: false };
      });
      if (!decisions.some(({ decision, carryForward }) => decision.approved && carryForward) &&
        !decisions.some(({ decision, latest }) => decision.approved && latest?.status === VerificationStatus.PENDING)) {
        throw new BadRequestException('Cần ít nhất một kỹ năng đủ minh chứng để xác nhận.');
      }
      const now = new Date();
      for (const skill of activeSkills) {
        const decision = decisionsById.get(skill.id)!;
        const reviewDecision = decisions.find((candidate) => candidate.skill.id === skill.id)!;
        if (reviewDecision.carryForward) continue;
        const status = decision.approved ? VerificationStatus.VERIFIED : VerificationStatus.REJECTED;
        const rejectionReason = decision.approved ? null : (decision.reason?.trim() ?? null);
        if (!decision.approved) notConfirmed.push({ name: serviceNames.get(skill.serviceId) ?? 'Dịch vụ', reason: rejectionReason ?? '' });
        skill.level = decision.level;
        skill.verificationStatus = status;
        await skillsRepo.save(skill);

        const latest = reviewDecision.latest;
        if (latest?.status === VerificationStatus.PENDING) {
          await skillReviewRepo.update(latest.id, { status, reviewedById: adminId, reviewedAt: now, rejectionReason });
        } else {
          if (decision.approved) throw new BadRequestException('Minh chứng kỹ năng hiện hành không còn hợp lệ.');
          await skillReviewRepo.save(skillReviewRepo.create({
            technicianSkillId: skill.id,
            status,
            reviewedById: adminId,
            reviewedAt: now,
            rejectionReason,
          }));
        }
      }

      const before = { onboardingStatus: profile.onboardingStatus, verificationStatus: profile.verificationStatus };
      profile.verificationStatus = VerificationStatus.VERIFIED;
      profile.onboardingStatus = OnboardingStatus.APPROVED;
      profile.profileReviewRejectionReason = null;
      profile.reviewRevision = (profile.reviewRevision ?? 0) + 1;
      await manager.getRepository(TechnicianProfile).save(profile);

      await manager.getRepository(Wallet).createQueryBuilder()
        .insert()
        .values({ technicianId, balance: 0 })
        .orIgnore()
        .execute();

      await this.audit.logWithManagerStrict(manager, {
        actorUserId: adminId,
        actorRole: reviewer.role,
        action: 'TECHNICIAN_PROFILE_APPROVED',
        resourceType: 'technician_profile',
        resourceId: technicianId,
        before,
        after: {
          onboardingStatus: OnboardingStatus.APPROVED,
          verificationStatus: VerificationStatus.VERIFIED,
          reviewAttemptId: profile.reviewAttemptId ?? null,
          reviewMode: profile.reviewMode ?? null,
          skills: dto.skills.map(({ skillId, level, approved, reason }) => ({ skillId, level, approved, reason: reason?.trim() ?? null })),
        },
      });
      return { technicianId, onboardingStatus: OnboardingStatus.APPROVED };
    });
    void this.notifications?.createNotification({
      userId: technicianId,
      title: 'Hồ sơ đã được duyệt - Nạp tiền ví để nhận việc',
      message: 'Chúc mừng bạn đã trở thành Đối tác Kỹ thuật viên FixHome! Vui lòng nạp tối thiểu 200.000 ₫ vào ví để bắt đầu tiếp nhận các đơn sửa chữa từ khách hàng.',
      type: 'WALLET_TOPUP_REQUIRED',
      referenceType: 'wallet',
      referenceId: technicianId,
    });
    if (notConfirmed.length > 0) {
      void this.notifications?.createNotification({
        userId: technicianId,
        title: 'Có kỹ năng chưa được xác nhận',
        message: notConfirmed.map(({ name, reason }) => `${name}: ${reason}`).join('; '),
        type: 'SKILL_NOT_CONFIRMED',
        referenceType: 'technician_profile',
        referenceId: technicianId,
      });
    }
    return result;
  }

  async reject(technicianId: string, adminId: string, dto: RejectProfileDto) {
    const result = await this.profiles.manager.transaction(async (manager) => {
      const reviewer = await lockActiveReviewer(manager, adminId);
      await lockActiveTechnician(manager, technicianId);
      const kyc = await lockLatestKyc(manager, technicianId);
      const profile = await lockTechnicianProfile(manager, technicianId);
      if (!profile) throw new NotFoundException('Technician profile not found');
      assertReviewToken(profile, kyc?.id ?? null, dto.expectedReviewToken);
      if (profile.onboardingStatus !== OnboardingStatus.SUBMITTED || profile.verificationStatus === VerificationStatus.VERIFIED) {
        throw new ConflictException('Hồ sơ không còn ở trạng thái chờ duyệt.');
      }
      if (!profile.identityVerifiedAt || kyc?.status !== VerificationStatus.VERIFIED) throw new BadRequestException('Danh tính chưa được xác nhận.');
      const visits = await lockReviewVisits(manager, technicianId);
      const before = { onboardingStatus: profile.onboardingStatus, reviewAttemptId: profile.reviewAttemptId ?? null };
      profile.onboardingStatus = OnboardingStatus.REJECTED;
      profile.profileReviewRejectionReason = dto.reason.trim();
      profile.reviewRevision = (profile.reviewRevision ?? 0) + 1;
      await manager.getRepository(TechnicianProfile).save(profile);
      await this.audit.logWithManagerStrict(manager, {
        actorUserId: adminId,
        actorRole: reviewer.role,
        action: 'TECHNICIAN_PROFILE_REJECTED',
        resourceType: 'technician_profile',
        resourceId: technicianId,
        before,
        after: { onboardingStatus: OnboardingStatus.REJECTED, reviewAttemptId: profile.reviewAttemptId ?? null, reason: dto.reason.trim(), scheduledVisitIds: visits.filter((visit) => visit.status === OfficeVisitStatus.SCHEDULED).map((visit) => visit.id) },
      });
      return { technicianId, onboardingStatus: OnboardingStatus.REJECTED };
    });
    void this.notifications?.createNotification({
      userId: technicianId,
      title: 'Hồ sơ cần bổ sung',
      message: `Hồ sơ của bạn chưa đạt yêu cầu. Lý do: ${dto.reason.trim()}.`,
      type: 'PROFILE_REJECTED',
      referenceType: 'technician_profile',
      referenceId: technicianId,
    });
    return result;
  }

  async reopen(technicianId: string, adminId: string, dto: ReopenProfileDto = {}) {
    const result = await this.profiles.manager.transaction(async (manager) => {
      const reviewer = await lockActiveReviewer(manager, adminId);
      await lockActiveTechnician(manager, technicianId);
      const kyc = await lockLatestKyc(manager, technicianId);
      const profile = await lockTechnicianProfile(manager, technicianId);
      if (!profile) throw new NotFoundException('Technician profile not found');
      assertReviewToken(profile, kyc?.id ?? null, dto.expectedReviewToken);
      if (profile.onboardingStatus !== OnboardingStatus.REJECTED || !profile.profileReviewRejectionReason) {
        throw new ConflictException('Chỉ mở lại được hồ sơ đã bị từ chối ở bước duyệt hồ sơ.');
      }
      const visits = await lockReviewVisits(manager, technicianId);
      if (visits.some((visit) => visit.status === OfficeVisitStatus.SCHEDULED)) {
        throw new ConflictException('Hồ sơ còn lịch hẹn chưa xử lý. Hãy xử lý lịch trước khi mở lượt duyệt mới.');
      }
      const before = { onboardingStatus: profile.onboardingStatus, reviewAttemptId: profile.reviewAttemptId ?? null, reviewMode: profile.reviewMode ?? null };
      profile.onboardingStatus = OnboardingStatus.SUBMITTED;
      profile.profileReviewRejectionReason = null;
      profile.reviewAttemptId = newReviewAttemptId();
      profile.reviewMode = null;
      profile.reviewRevision = (profile.reviewRevision ?? 0) + 1;
      await manager.getRepository(TechnicianProfile).save(profile);
      await this.audit.logWithManagerStrict(manager, {
        actorUserId: adminId,
        actorRole: reviewer.role,
        action: 'TECHNICIAN_PROFILE_REOPENED',
        resourceType: 'technician_profile',
        resourceId: technicianId,
        before,
        after: { onboardingStatus: OnboardingStatus.SUBMITTED, reviewAttemptId: profile.reviewAttemptId },
      });
      return { technicianId, onboardingStatus: OnboardingStatus.SUBMITTED };
    });
    void this.notifications?.createNotification({
      userId: technicianId,
      title: 'Hồ sơ được mở lại',
      message: 'FixHome đã mở lại hồ sơ của bạn. Chúng tôi sẽ thông báo bước tiếp theo sau khi chọn phương thức xét duyệt.',
      type: 'OFFICE_VISIT_RESET',
      referenceType: 'technician_profile',
      referenceId: technicianId,
    });
    return result;
  }
}
