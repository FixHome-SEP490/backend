// src/modules/technicians/technician-onboarding.service.ts
import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { TechnicianProfile } from './entities/technician-profile.entity';
import { TechnicianSkill } from './entities/technician-skill.entity';
import { TechnicianSkillVerification } from './entities/technician-skill-verification.entity';
import { ensurePendingSkillVerifications } from './skill-verification-request';
import { TechnicianServiceArea } from './entities/technician-service-area.entity';
import { User } from '../users/entities/user.entity';
import { Address } from '../users/entities/address.entity';
import { resolveServiceArea } from '../../shared/utils/administrative-areas';
import { Service } from '../services/entities/service.entity';
import { TechnicianVerification } from '../technician-verifications/entities/technician-verification.entity';
import { NotificationsService } from '../notifications/notifications.service';
import {
  AccountStatus,
  Gender,
  OnboardingStatus,
  Role,
  VerificationStatus,
} from '../../shared/enums';
import { OfficeVisit, OfficeVisitStatus } from '../technician-office-visits/entities/office-visit.entity';
import { deriveReviewStage } from '../technician-office-visits/office-visit-rules';
import { currentAttemptVisits, lockActiveTechnician, lockLatestKyc, lockReviewVisits, lockTechnicianProfile, newReviewAttemptId } from '../technician-office-visits/review-attempt';
import { BusinessConfigService } from '../system-config/business-config.service';
import {
  SavePersonalInfoDto,
  SaveSkillsDto,
  SaveAddressDto,
  OnboardingStatusResponseDto,
} from './dto';
import { ageInYearsOnVnToday } from '../../shared/utils/vn-time';
import { normalizePhone } from '../../shared/validation/input.transforms';
import { assertDeclaration, assertExperience, birthDate, experienceLevel, maxExperienceYears, TECHNICIAN_DECLARATION_VERSION, TECHNICIAN_DECLARATION_TEXT } from './technician-declaration';
import { TechnicianDeclarationDto } from './dto/onboarding.dto';

@Injectable()
export class TechnicianOnboardingService {
  constructor(
    @InjectRepository(TechnicianProfile)
    private readonly profileRepo: Repository<TechnicianProfile>,
    @InjectRepository(TechnicianSkill)
    private readonly skillRepo: Repository<TechnicianSkill>,
    @InjectRepository(TechnicianServiceArea)
    private readonly areaRepo: Repository<TechnicianServiceArea>,
    @InjectRepository(User)
    private readonly userRepo: Repository<User>,
    @InjectRepository(Service)
    private readonly serviceRepo: Repository<Service>,
    @InjectRepository(TechnicianVerification)
    private readonly verificationRepo: Repository<TechnicianVerification>,
    @Optional()
    @InjectRepository(OfficeVisit)
    private readonly visitRepo?: Repository<OfficeVisit>,
    @Optional() private readonly configService?: BusinessConfigService,
    @Optional()
    @InjectRepository(TechnicianSkillVerification)
    private readonly skillVerificationRepo?: Repository<TechnicianSkillVerification>,
    @Optional() private readonly notifications?: NotificationsService,
    @Optional()
    @InjectRepository(Address)
    private readonly addressRepo?: Repository<Address>,
  ) {}

  private readonly logger = new Logger(TechnicianOnboardingService.name);

  // ── Helpers ────────────────────────────────────────────────────────────

  private async getProfileOrFail(userId: string): Promise<TechnicianProfile> {
    const profile = await this.profileRepo.findOne({ where: { userId } });
    if (!profile) {
      throw new NotFoundException('Technician profile not found');
    }
    return profile;
  }

  private assertOnboardingAllowed(profile: TechnicianProfile): void {
    if (profile.onboardingStatus === OnboardingStatus.APPROVED) {
      throw new BadRequestException(
        'Onboarding is already completed and approved.',
      );
    }
    // Waiting for review: editing would push the profile back to IN_PROGRESS and out of the review queue.
    if (profile.onboardingStatus === OnboardingStatus.SUBMITTED) {
      throw new BadRequestException(
        'Hồ sơ đang chờ xét duyệt, không thể chỉnh sửa lúc này.',
      );
    }
  }

  // ── GET Status ─────────────────────────────────────────────────────────

  async getOnboardingStatus(userId: string): Promise<OnboardingStatusResponseDto> {
    // Independent reads go out together: each one is a round trip to the remote database.
    const [user, profile, latestKyc, visits, maxMissed] = await Promise.all([
      this.userRepo.findOne({ where: { id: userId } }),
      this.getProfileOrFail(userId).catch((error: unknown) => error as Error),
      this.verificationRepo.findOne({ where: { technicianId: userId }, order: { submittedAt: 'DESC', createdAt: 'DESC', id: 'DESC' } }),
      this.loadReviewVisits(userId),
      this.configService?.getInt('office.max_missed_visits', 2) ?? 2,
    ]);
    if (!user || user.role !== Role.TECHNICIAN) {
      throw new ForbiddenException('Technician account required');
    }
    if (profile instanceof Error) throw profile;

    const [skills, areas] = await Promise.all([
      this.skillRepo.find({ where: { technicianId: profile.id } }),
      this.areaRepo.find({ where: { technicianId: profile.id } }),
    ]);

    // Check each section completion
    const personalInfoCompleted = !!(
      user.dateOfBirth &&
      user.gender &&
      user.citizenIdNumber
    );
    const kycSubmitted = !!latestKyc;
    const experienceLimit = maxExperienceYears(latestKyc && latestKyc.status !== VerificationStatus.REJECTED ? latestKyc.dateOfBirth ?? user.dateOfBirth : user.dateOfBirth);
    const skillsSelected = skills.length > 0 && (profile.onboardingStatus === OnboardingStatus.APPROVED ||
      (experienceLimit !== null && Number.isInteger(profile.yearsExperience) && profile.yearsExperience >= 0 && profile.yearsExperience <= experienceLimit));
    const addressSet = !!profile.fullAddress;

    let rejectionReason: string | null = null;
    let onboardingStatus = profile.onboardingStatus;
    let verificationStatus = profile.verificationStatus;
    let identityVerifiedAt = profile.identityVerifiedAt ?? null;

    // Project legacy status from persisted KYC/profile state. GET remains read-only; submit/review
    // actions own all writes to the onboarding state.
    if (profile.verificationStatus === VerificationStatus.VERIFIED) {
      onboardingStatus = OnboardingStatus.APPROVED;
    } else if (latestKyc?.status === VerificationStatus.VERIFIED) {
      // Identity confirmed, waiting for the office visit and the profile review.
      verificationStatus = VerificationStatus.PENDING;
      identityVerifiedAt ??= latestKyc.reviewedAt ?? null;
      if (onboardingStatus === OnboardingStatus.REJECTED) {
        rejectionReason = profile.profileReviewRejectionReason ?? null;
      }
    } else if (latestKyc?.status === VerificationStatus.PENDING) {
      verificationStatus = VerificationStatus.PENDING;
      rejectionReason = null;
    } else if (
      profile.verificationStatus === VerificationStatus.REJECTED ||
      latestKyc?.status === VerificationStatus.REJECTED
    ) {
      if (onboardingStatus !== OnboardingStatus.SUBMITTED) {
        rejectionReason = latestKyc?.rejectionReason || null;
        if (
          onboardingStatus !== OnboardingStatus.REJECTED &&
          onboardingStatus !== OnboardingStatus.IN_PROGRESS
        ) {
          onboardingStatus = OnboardingStatus.REJECTED;
        }
      }
    }

    if (onboardingStatus === OnboardingStatus.REJECTED && !rejectionReason) {
      rejectionReason = latestKyc?.rejectionReason || null;
    }

    const projectedProfile = { ...profile, onboardingStatus, verificationStatus, identityVerifiedAt };
    const review = await this.reviewInfo(projectedProfile, latestKyc, visits, maxMissed);

    let formattedDob: string | undefined;
    if (user.dateOfBirth) {
      formattedDob =
        user.dateOfBirth instanceof Date
          ? user.dateOfBirth.toISOString().slice(0, 10)
          : String(user.dateOfBirth).slice(0, 10);
    }

    return {
      onboardingStatus,
      verificationStatus,
      currentStep: profile.onboardingStep,
      rejectionReason,
      personalInfoCompleted,
      kycSubmitted,
      skillsSelected,
      addressSet,
      fullAddress: profile.fullAddress,
      latitude: profile.latitude ? Number(profile.latitude) : undefined,
      longitude: profile.longitude ? Number(profile.longitude) : undefined,
      serviceRadiusKm: profile.serviceRadiusKm ? Number(profile.serviceRadiusKm) : undefined,
      serviceAreas: areas.map((a) => ({
        provinceCode: a.provinceCode,
        districtCode: a.districtCode,
      })),
      fullName: user.fullName || undefined,
      dateOfBirth: formattedDob,
      gender: (user.gender as Gender) || undefined,
      citizenIdNumber: user.citizenIdNumber || undefined,
      phoneNumber: user.phoneNumber || undefined,
      phoneVerified: user.isPhoneVerified === true,
      yearsExperience: profile.yearsExperience,
      experienceLevel: experienceLevel(profile.yearsExperience),
      maxExperienceYears: maxExperienceYears(latestKyc && latestKyc.status !== VerificationStatus.REJECTED ? latestKyc.dateOfBirth ?? formattedDob : formattedDob),
      declarationVersion: TECHNICIAN_DECLARATION_VERSION,
      declarationText: TECHNICIAN_DECLARATION_TEXT,
      personalDeclarationAt: profile.personalDeclarationAt?.toISOString(),
      declarationAt: profile.declarationAt?.toISOString(),
      bio: profile.bio || undefined,
      selectedServiceIds: skills.map((s) => s.serviceId),
      skills: skills.map((s) => ({
        serviceId: s.serviceId,
        declaredLevel: s.declaredLevel ?? null,
        level: s.level,
        verificationStatus: s.verificationStatus,
      })),
      ...review,
    };
  }

  /** Giai đoạn xét duyệt và lịch hẹn lên trụ sở, tính từ dữ liệu hiện có (xem `deriveReviewStage`). */
  private async loadReviewVisits(userId: string): Promise<OfficeVisit[]> {
    return this.visitRepo
      ? this.visitRepo.find({
          where: { technicianId: userId, status: In([OfficeVisitStatus.SCHEDULED, OfficeVisitStatus.ATTENDED, OfficeVisitStatus.MISSED]) },
          relations: ['office'],
          order: { scheduledAt: 'DESC', id: 'DESC' },
        })
      : [];
  }

  private async reviewInfo(
    profile: TechnicianProfile,
    latestKyc: TechnicianVerification | null,
    visits: OfficeVisit[],
    maxMissed: number,
  ): Promise<Partial<OnboardingStatusResponseDto>> {
    const currentVisits = currentAttemptVisits(profile, visits);
    const scheduled = currentVisits.find((v) => v.status === OfficeVisitStatus.SCHEDULED) ?? null;
    const missedVisits = visits.filter((v) => v.status === OfficeVisitStatus.MISSED).length;
    const reviewStage = deriveReviewStage({
      onboardingStatus: profile.onboardingStatus,
      profileVerified: profile.verificationStatus === VerificationStatus.VERIFIED,
      identityVerified: !!profile.identityVerifiedAt && latestKyc?.status === VerificationStatus.VERIFIED,
      kycRejected: latestKyc?.status === VerificationStatus.REJECTED,
      profileRejectionReason: profile.profileReviewRejectionReason ?? null,
      reviewMode: profile.reviewMode ?? null,
      hasScheduledVisit: !!scheduled,
      hasAttendedVisit: currentVisits.some((v) => v.status === OfficeVisitStatus.ATTENDED),
      missedVisits,
      maxMissedVisits: maxMissed,
    });
    return {
      reviewStage,
      reviewMode: profile.reviewMode ?? null,
      reviewInstruction: this.reviewInstruction(reviewStage, profile.reviewMode ?? null),
      identityVerifiedAt: profile.identityVerifiedAt?.toISOString(),
      profileRejectionReason: profile.profileReviewRejectionReason ?? undefined,
      officeVisit: scheduled
        ? {
            id: scheduled.id,
            officeId: scheduled.officeId,
            officeName: scheduled.office?.name ?? '',
            officeAddress: scheduled.office?.address ?? '',
            scheduledAt: scheduled.scheduledAt.toISOString(),
          }
        : null,
      supportPhone:
        reviewStage === 'visit_blocked' ? ((await this.configService?.getString('office.support_phone', '')) || undefined) : undefined,
    };
  }

  private reviewInstruction(stage: string | null, reviewMode: TechnicianProfile['reviewMode']): string {
    if (stage === 'approved') return 'Hồ sơ của bạn đã được duyệt.';
    if (stage === 'identity_rejected') return 'Vui lòng bổ sung giấy tờ xác thực theo hướng dẫn trong ứng dụng.';
    if (stage === 'profile_rejected') return 'Vui lòng cập nhật hồ sơ theo thông báo trong ứng dụng.';
    if (stage === 'visit_scheduled') return 'Vui lòng đến trụ sở theo lịch hẹn.';
    if (stage === 'profile_review') return 'FixHome đang xét duyệt hồ sơ.';
    if (stage === 'visit_blocked') return 'Vui lòng liên hệ quản lý dịch vụ để được hỗ trợ đặt lịch.';
    if (stage === 'visit_required' && reviewMode === 'in_person') return 'FixHome sẽ hướng dẫn bạn đặt lịch gặp trực tiếp.';
    if (stage === 'identity_review') return 'FixHome đang xác nhận danh tính và sẽ thông báo bước tiếp theo.';
    return 'FixHome sẽ thông báo bước tiếp theo trong ứng dụng.';
  }

  // ── Step 1: Personal Info ──────────────────────────────────────────────

  async savePersonalInfo(userId: string, dto: SavePersonalInfoDto): Promise<OnboardingStatusResponseDto> {
    const phone = dto.phoneNumber ? normalizePhone(dto.phoneNumber) : undefined;
    try {
      await this.profileRepo.manager.transaction(async (manager) => {
        const self = await lockActiveTechnician(manager, userId);
        const latestKyc = await lockLatestKyc(manager, userId);
        const profile = await lockTechnicianProfile(manager, userId);
        if (!profile) throw new NotFoundException('Technician profile not found');
        this.assertOnboardingAllowed(profile);
        assertDeclaration(dto);
        if (!birthDate(dto.dateOfBirth)) throw new BadRequestException('Ngày sinh không hợp lệ.');

        // Once identity papers are submitted (pending or confirmed) the personal info must keep matching them.
        const userRepo = manager.getRepository(User);
        const existingCccd = await userRepo.findOne({ where: { citizenIdNumber: dto.citizenIdNumber } });
        const existingPhone = phone ? await userRepo.findOne({ where: { phoneNumber: phone } }) : null;
        // A phone confirmed by OTP stays as it is; a different number must be confirmed again.
        const phoneChanged = !!phone && phone !== (self.phoneNumber ? normalizePhone(self.phoneNumber) : null);
        if (phoneChanged && self.isPhoneVerified) {
          throw new BadRequestException('Số điện thoại đã xác thực bằng OTP nên không thể đổi ở bước này.');
        }
        if (latestKyc && latestKyc.status !== VerificationStatus.REJECTED) {
          throw new BadRequestException(
            'Giấy tờ xác minh đã được nộp, thông tin cá nhân không thể thay đổi.',
          );
        }

        // Birth date is a calendar date; "today" is today in Vietnam, not on the server.
        const dob = new Date(dto.dateOfBirth);
        const effectiveAge = ageInYearsOnVnToday(dto.dateOfBirth);
        if (!(effectiveAge >= 18)) {
          throw new BadRequestException('Phải đủ 18 tuổi trở lên để đăng ký làm thợ.');
        }
        if (existingCccd && existingCccd.id !== userId) {
          throw new BadRequestException('Số CCCD này đã được sử dụng bởi tài khoản khác.');
        }
        if (existingPhone && existingPhone.id !== userId) {
          throw new BadRequestException('Số điện thoại này đã được sử dụng bởi tài khoản khác.');
        }

        await userRepo.update(userId, {
          fullName: dto.fullName.trim(),
          dateOfBirth: dob,
          gender: dto.gender,
          citizenIdNumber: dto.citizenIdNumber,
          ...(phone ? { phoneNumber: phone } : {}),
          ...(phoneChanged ? { isPhoneVerified: false } : {}),
        });
        if (profile.onboardingStep < 2) profile.onboardingStep = 2;
        profile.onboardingStatus = OnboardingStatus.IN_PROGRESS;
        profile.personalDeclarationAt = new Date();
        profile.personalDeclarationVersion = TECHNICIAN_DECLARATION_VERSION;
        profile.declarationAt = null;
        profile.declarationVersion = null;
        await manager.getRepository(TechnicianProfile).save(profile);
      });
    } catch (err) {
      // The unique indexes remain the final guard against another account claiming the same identifier concurrently.
      if ((err as { code?: string })?.code === '23505') {
        throw new BadRequestException(
          'Số CCCD hoặc số điện thoại đã được sử dụng bởi tài khoản khác.',
        );
      }
      throw err;
    }
    return this.getOnboardingStatus(userId);
  }

  // ── Step 3: Skills Selection ───────────────────────────────────────────

  async saveSkills(userId: string, dto: SaveSkillsDto): Promise<OnboardingStatusResponseDto> {
    await this.profileRepo.manager.transaction(async (manager) => {
      const user = await lockActiveTechnician(manager, userId);
      const latestKyc = await lockLatestKyc(manager, userId);
      const profile = await lockTechnicianProfile(manager, userId);
      if (!profile) throw new NotFoundException('Technician profile not found');
      this.assertOnboardingAllowed(profile);

      if (!latestKyc || latestKyc.status === VerificationStatus.REJECTED) {
        throw new BadRequestException('Vui lòng nộp hồ sơ xác minh danh tính trước khi khai kinh nghiệm.');
      }
      assertExperience(dto.yearsExperience, latestKyc.dateOfBirth ?? user.dateOfBirth);

      const skillsRepo = manager.getRepository(TechnicianSkill);
      const serviceRepo = manager.getRepository(Service);
      const services = await serviceRepo
        .createQueryBuilder('s')
        .where('s.id IN (:...ids)', { ids: dto.serviceIds })
        .andWhere('s.is_active = true')
        .getMany();
      if (services.length !== dto.serviceIds.length) {
        throw new BadRequestException('Một số dịch vụ không tồn tại hoặc đã bị vô hiệu hóa.');
      }
      const declared = new Map((dto.skills ?? []).map((item) => [item.serviceId, item.level]));
      if ([...declared.keys()].some((id) => !dto.serviceIds.includes(id))) {
        throw new BadRequestException('Cấp độ chỉ được khai cho kỹ năng đã chọn.');
      }

      const existingSkillIds = (await skillsRepo.find({
        where: { technicianId: profile.id }, select: { id: true }, order: { id: 'ASC' },
      })).map((skill) => skill.id);
      const skillVerificationsRepo = this.skillVerificationRepo
        ? manager.getRepository(TechnicianSkillVerification)
        : null;
      if (skillVerificationsRepo && existingSkillIds.length > 0) {
        await skillVerificationsRepo.find({
          where: { technicianSkillId: In(existingSkillIds) },
          order: { id: 'ASC' },
          lock: { mode: 'pessimistic_write' },
        });
      }
      const existingSkills = await skillsRepo.find({
        where: { technicianId: profile.id }, order: { id: 'ASC' }, lock: { mode: 'pessimistic_write' },
      });

      const existingServiceIds = new Set(existingSkills.map((s) => s.serviceId));
      const newServiceIds = new Set(dto.serviceIds);
      const toRemove = existingSkills.filter((s) => !newServiceIds.has(s.serviceId));
      const toAdd = dto.serviceIds.filter((id) => !existingServiceIds.has(id));
      let added: TechnicianSkill[] = [];
      if (toRemove.length > 0) await skillsRepo.remove(toRemove);
      if (toAdd.length > 0) {
        const newSkills = toAdd.map((serviceId) =>
          skillsRepo.create({
            technicianId: profile.id,
            serviceId,
            level: declared.get(serviceId) ?? 'INTERMEDIATE',
            declaredLevel: declared.get(serviceId) ?? null,
            isActive: true,
          }),
        );
        added = await skillsRepo.save(newSkills);
      }

      const toUpdate = existingSkills.filter(
        (s) => newServiceIds.has(s.serviceId) && declared.has(s.serviceId) && s.verificationStatus !== VerificationStatus.VERIFIED,
      );
      for (const skill of toUpdate) {
        skill.declaredLevel = declared.get(skill.serviceId) ?? null;
        skill.level = declared.get(skill.serviceId) ?? skill.level;
      }
      if (toUpdate.length > 0) await skillsRepo.save(toUpdate);

      if (skillVerificationsRepo) {
        const current = [...existingSkills.filter((s) => newServiceIds.has(s.serviceId)), ...added];
        await ensurePendingSkillVerifications(
          skillVerificationsRepo,
          current.filter((s) => s.verificationStatus === VerificationStatus.PENDING),
        );
      }

      profile.yearsExperience = dto.yearsExperience;
      profile.declarationAt = null;
      profile.declarationVersion = null;
      if (dto.bio !== undefined) profile.bio = dto.bio || null;
      if (profile.onboardingStep < 4) profile.onboardingStep = 4;
      profile.onboardingStatus = OnboardingStatus.IN_PROGRESS;
      await manager.getRepository(TechnicianProfile).save(profile);
    });
    return this.getOnboardingStatus(userId);
  }

  // ── Step 4: Address & Service Area ─────────────────────────────────────

  async saveAddress(userId: string, dto: SaveAddressDto): Promise<OnboardingStatusResponseDto> {
    await this.profileRepo.manager.transaction(async (manager) => {
      await lockActiveTechnician(manager, userId);
      await lockLatestKyc(manager, userId);
      const profile = await lockTechnicianProfile(manager, userId);
      if (!profile) throw new NotFoundException('Technician profile not found');
      this.assertOnboardingAllowed(profile);

      profile.declarationAt = null;
      profile.declarationVersion = null;
      profile.fullAddress = dto.fullAddress;
      if (dto.latitude !== undefined) profile.latitude = dto.latitude;
      if (dto.longitude !== undefined) profile.longitude = dto.longitude;
      if (dto.serviceRadiusKm !== undefined) profile.serviceRadiusKm = dto.serviceRadiusKm;

      const areaRepo = manager.getRepository(TechnicianServiceArea);
      await areaRepo.delete({ technicianId: profile.id });
      if (dto.serviceAreas.length > 0) {
        const areas = dto.serviceAreas.map((a) =>
          areaRepo.create({
            technicianId: profile.id,
            provinceCode: a.provinceCode,
            districtCode: a.districtCode,
          }),
        );
        await areaRepo.save(areas);
      }

      if (profile.onboardingStep < 5) profile.onboardingStep = 5;
      profile.onboardingStatus = OnboardingStatus.IN_PROGRESS;
      await manager.getRepository(TechnicianProfile).save(profile);

      const first = dto.serviceAreas[0];
      if (this.addressRepo && first && profile.latitude != null && profile.longitude != null) {
        const addressRepo = manager.getRepository(Address);
        const area = resolveServiceArea({ provinceCode: first.provinceCode, districtCode: first.districtCode });
        const fields = {
          line1: dto.fullAddress, lat: profile.latitude, lng: profile.longitude,
          province: area.provinceName, district: area.districtName,
          provinceCode: area.provinceCode, districtCode: area.districtCode,
        };
        const current = await addressRepo.findOneBy({ userId, isDefault: true });
        await addressRepo.save(current ? Object.assign(current, fields) : addressRepo.create({ ...fields, userId, isDefault: true }));
      }
    });
    return this.getOnboardingStatus(userId);
  }

  // ── Step 5: Submit for Review ──────────────────────────────────────────

  async submitOnboarding(userId: string, declaration?: TechnicianDeclarationDto): Promise<OnboardingStatusResponseDto> {
    let submitted = false;
    await this.profileRepo.manager.transaction(async (manager) => {
      const user = await lockActiveTechnician(manager, userId);
      const latestKyc = await lockLatestKyc(manager, userId);
      const profile = await lockTechnicianProfile(manager, userId);
      if (!profile) throw new NotFoundException('Technician profile not found');
      assertDeclaration(declaration);
      if (profile.onboardingStatus === OnboardingStatus.SUBMITTED && profile.declarationAt && profile.declarationVersion === TECHNICIAN_DECLARATION_VERSION) {
        return;
      }
      this.assertOnboardingAllowed(profile);
      const visits = await lockReviewVisits(manager, userId);
      if (visits.some((visit) => visit.status === OfficeVisitStatus.SCHEDULED)) {
        throw new BadRequestException('Hồ sơ còn lịch hẹn chưa xử lý. Vui lòng xử lý lịch hiện tại trước khi gửi lượt xét duyệt mới.');
      }

      if (!user.dateOfBirth || !user.gender || !user.citizenIdNumber) {
        throw new BadRequestException('Vui lòng hoàn tất thông tin cá nhân (Bước 1).');
      }
      if (!latestKyc) throw new BadRequestException('Vui lòng nộp ảnh xác minh danh tính (Bước 2).');
      // A rejected KYC stays on record with who rejected it and why. Resubmitting
      // needs new documents (step 2 creates a new PENDING verification).
      if (latestKyc.status === VerificationStatus.REJECTED) {
        throw new BadRequestException(
          `Hồ sơ xác minh trước đã bị từ chối${latestKyc.rejectionReason ? ` (${latestKyc.rejectionReason})` : ''}. Vui lòng tải lại giấy tờ ở Bước 2 rồi gửi lại.`,
        );
      }
      const activeSkills = await manager.getRepository(TechnicianSkill).count({ where: { technicianId: profile.id, isActive: true } });
      if (activeSkills === 0) throw new BadRequestException('Vui lòng chọn ít nhất 1 kỹ năng chuyên môn (Bước 3).');
      const serviceAreas = await manager.getRepository(TechnicianServiceArea).count({ where: { technicianId: profile.id } });
      if (!profile.fullAddress || serviceAreas === 0) {
        throw new BadRequestException('Vui lòng cập nhật địa chỉ và khu vực phục vụ (Bước 4).');
      }

      assertExperience(profile.yearsExperience, latestKyc.dateOfBirth ?? user.dateOfBirth);

      profile.declarationAt = new Date();
      profile.declarationVersion = TECHNICIAN_DECLARATION_VERSION;
      profile.onboardingStatus = OnboardingStatus.SUBMITTED;
      profile.verificationStatus = VerificationStatus.PENDING;
      profile.profileReviewRejectionReason = null;
      profile.reviewAttemptId = newReviewAttemptId();
      profile.reviewMode = null;
      profile.reviewRevision = (profile.reviewRevision ?? 0) + 1;
      profile.onboardingStep = 5;
      await manager.getRepository(TechnicianProfile).save(profile);
      submitted = true;
    });

    if (submitted) void this.notifyManagersOfSubmission(userId).catch((error: unknown) =>
      this.logger.warn(`profile submission notice failed: ${error instanceof Error ? error.message : String(error)}`));

    return this.getOnboardingStatus(userId);
  }

  /** Quản lý dịch vụ đang hoạt động nhận thông báo khi thợ gửi hồ sơ, để vào Duyệt danh tính. */
  private async notifyManagersOfSubmission(technicianId: string): Promise<void> {
    if (!this.notifications) return;
    const [technician, managers] = await Promise.all([
      this.userRepo.findOne({ where: { id: technicianId }, select: { id: true, fullName: true } }),
      this.userRepo.find({ where: { role: Role.SERVICE_MANAGER, isActive: true, status: AccountStatus.ACTIVE }, select: { id: true } }),
    ]);
    await this.notifications.createManyNotifications(
      managers.map((manager) => ({
        userId: manager.id,
        title: 'Có hồ sơ kỹ thuật viên chờ duyệt',
        message: `${technician?.fullName ?? 'Kỹ thuật viên'} vừa gửi hồ sơ đăng ký, cần xác nhận danh tính.`,
        type: 'TECHNICIAN_PROFILE_SUBMITTED',
        referenceId: technicianId,
        referenceType: 'technician_profile',
      })),
    );
  }
}
