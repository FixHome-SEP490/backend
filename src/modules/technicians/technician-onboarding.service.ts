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

  /** Same user lock as KYC submission: identity, experience and consent cannot race. */
  private async writeLocked(userId: string, action: (service: TechnicianOnboardingService) => Promise<OnboardingStatusResponseDto>) {
    return this.userRepo.manager.transaction(async (manager) => {
      await manager.getRepository(User).findOne({ where: { id: userId }, lock: { mode: 'pessimistic_write' } });
      await manager.getRepository(TechnicianProfile).findOne({ where: { userId }, lock: { mode: 'pessimistic_write' } });
      const scoped = new TechnicianOnboardingService(
        manager.getRepository(TechnicianProfile), manager.getRepository(TechnicianSkill),
        manager.getRepository(TechnicianServiceArea), manager.getRepository(User),
        manager.getRepository(Service), manager.getRepository(TechnicianVerification),
        manager.getRepository(OfficeVisit), this.configService,
        manager.getRepository(TechnicianSkillVerification), this.notifications, manager.getRepository(Address),
      );
      return action(scoped);
    });
  }

  async savePersonalInfo(userId: string, dto: SavePersonalInfoDto) {
    return this.writeLocked(userId, (service) => service.persistPersonalInfo(userId, dto));
  }

  async saveSkills(userId: string, dto: SaveSkillsDto) {
    return this.writeLocked(userId, (service) => service.persistSkills(userId, dto));
  }

  async saveAddress(userId: string, dto: SaveAddressDto) {
    return this.writeLocked(userId, (service) => service.persistAddress(userId, dto));
  }

  async submitOnboarding(userId: string, dto?: TechnicianDeclarationDto) {
    let submitted = false;
    const result = await this.writeLocked(userId, async (service) => {
      const profile = await service.getProfileOrFail(userId);
      assertDeclaration(dto);
      if (profile.onboardingStatus === OnboardingStatus.SUBMITTED && profile.declarationAt && profile.declarationVersion === TECHNICIAN_DECLARATION_VERSION) return service.getOnboardingStatus(userId);
      const status = await service.persistSubmission(userId);
      submitted = true;
      return status;
    });
    if (submitted) void this.notifyManagersOfSubmission(userId).catch((error: unknown) =>
      this.logger.warn(`profile submission notice failed: ${error instanceof Error ? error.message : String(error)}`));
    return result;
  }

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
      this.verificationRepo.findOne({ where: { technicianId: userId }, order: { submittedAt: 'DESC' } }),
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
    let shouldSave = false;

    // Self-heal and sync onboarding status. Only the final profile review makes a technician approved
    // (profile.verificationStatus); a verified KYC alone is just the identity step (PO 09/11/2026).
    if (profile.verificationStatus === VerificationStatus.VERIFIED) {
      if (profile.onboardingStatus !== OnboardingStatus.APPROVED) {
        profile.onboardingStatus = OnboardingStatus.APPROVED;
        shouldSave = true;
      }
    } else if (latestKyc?.status === VerificationStatus.VERIFIED) {
      // Identity confirmed, waiting for the office visit and the profile review.
      if (profile.verificationStatus !== VerificationStatus.PENDING) {
        profile.verificationStatus = VerificationStatus.PENDING;
        shouldSave = true;
      }
      if (!profile.identityVerifiedAt) {
        profile.identityVerifiedAt = latestKyc.reviewedAt ?? new Date();
        shouldSave = true;
      }
      if (profile.onboardingStatus === OnboardingStatus.REJECTED) {
        rejectionReason = profile.profileReviewRejectionReason ?? null;
      }
    } else if (latestKyc?.status === VerificationStatus.PENDING) {
      if (profile.verificationStatus !== VerificationStatus.PENDING) {
        profile.verificationStatus = VerificationStatus.PENDING;
        shouldSave = true;
      }
      rejectionReason = null;
    } else if (
      profile.verificationStatus === VerificationStatus.REJECTED ||
      latestKyc?.status === VerificationStatus.REJECTED
    ) {
      if (profile.onboardingStatus !== OnboardingStatus.SUBMITTED) {
        rejectionReason = latestKyc?.rejectionReason || null;
        if (
          profile.onboardingStatus !== OnboardingStatus.REJECTED &&
          profile.onboardingStatus !== OnboardingStatus.IN_PROGRESS
        ) {
          profile.onboardingStatus = OnboardingStatus.REJECTED;
          shouldSave = true;
        }
      }
    }

    if (profile.onboardingStatus === OnboardingStatus.REJECTED && !rejectionReason) {
      rejectionReason = latestKyc?.rejectionReason || null;
    }

    if (shouldSave) {
      await this.profileRepo.save(profile);
    }

    const review = await this.reviewInfo(profile, latestKyc, visits, maxMissed);

    let formattedDob: string | undefined;
    if (user.dateOfBirth) {
      formattedDob =
        user.dateOfBirth instanceof Date
          ? user.dateOfBirth.toISOString().slice(0, 10)
          : String(user.dateOfBirth).slice(0, 10);
    }

    return {
      onboardingStatus: profile.onboardingStatus,
      verificationStatus: profile.verificationStatus,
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
          order: { scheduledAt: 'DESC' },
        })
      : [];
  }

  private async reviewInfo(
    profile: TechnicianProfile,
    latestKyc: TechnicianVerification | null,
    visits: OfficeVisit[],
    maxMissed: number,
  ): Promise<Partial<OnboardingStatusResponseDto>> {
    const scheduled = visits.find((v) => v.status === OfficeVisitStatus.SCHEDULED) ?? null;
    const missedVisits = visits.filter((v) => v.status === OfficeVisitStatus.MISSED).length;
    const reviewStage = deriveReviewStage({
      onboardingStatus: profile.onboardingStatus,
      profileVerified: profile.verificationStatus === VerificationStatus.VERIFIED,
      identityVerified: !!profile.identityVerifiedAt || latestKyc?.status === VerificationStatus.VERIFIED,
      kycRejected: latestKyc?.status === VerificationStatus.REJECTED,
      profileRejectionReason: profile.profileReviewRejectionReason ?? null,
      hasScheduledVisit: !!scheduled,
      hasAttendedVisit: visits.some((v) => v.status === OfficeVisitStatus.ATTENDED),
      missedVisits,
      maxMissedVisits: maxMissed,
    });
    return {
      reviewStage,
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

  // ── Step 1: Personal Info ──────────────────────────────────────────────

  private async persistPersonalInfo(userId: string, dto: SavePersonalInfoDto): Promise<OnboardingStatusResponseDto> {
    const profile = await this.getProfileOrFail(userId);
    this.assertOnboardingAllowed(profile);

    // Once identity papers are submitted (pending or confirmed) the personal info must keep matching them.
    const phone = dto.phoneNumber ? normalizePhone(dto.phoneNumber) : undefined;
    const [latestKyc, existingCccd, existingPhone, self] = await Promise.all([
      this.verificationRepo.findOne({ where: { technicianId: userId }, order: { submittedAt: 'DESC' } }),
      this.userRepo.findOne({ where: { citizenIdNumber: dto.citizenIdNumber } }),
      phone ? this.userRepo.findOne({ where: { phoneNumber: phone } }) : null,
      this.userRepo.findOne({ where: { id: userId }, select: { id: true, phoneNumber: true, isPhoneVerified: true } }),
    ]);
    // A phone confirmed by OTP stays as it is; a different number must be confirmed again.
    const phoneChanged = !!phone && phone !== (self?.phoneNumber ? normalizePhone(self.phoneNumber) : null);
    if (phoneChanged && self?.isPhoneVerified) {
      throw new BadRequestException('Số điện thoại đã xác thực bằng OTP nên không thể đổi ở bước này.');
    }
    if (latestKyc && latestKyc.status !== VerificationStatus.REJECTED) {
      throw new BadRequestException(
        'Giấy tờ xác minh đã được nộp, thông tin cá nhân không thể thay đổi.',
      );
    }

    assertDeclaration(dto);
    if (!birthDate(dto.dateOfBirth)) throw new BadRequestException('Ngày sinh không hợp lệ.');
    // Validate age >= 18
    const dob = new Date(dto.dateOfBirth);
    // Birth date is a calendar date; "today" is today in Vietnam, not on the server.
    const effectiveAge = ageInYearsOnVnToday(dto.dateOfBirth);
    if (!(effectiveAge >= 18)) {
      throw new BadRequestException('Phải đủ 18 tuổi trở lên để đăng ký làm thợ.');
    }

    // Check CCCD uniqueness
    if (existingCccd && existingCccd.id !== userId) {
      throw new BadRequestException('Số CCCD này đã được sử dụng bởi tài khoản khác.');
    }

    if (existingPhone && existingPhone.id !== userId) {
      throw new BadRequestException('Số điện thoại này đã được sử dụng bởi tài khoản khác.');
    }

    // Update user fields
    try {
      await this.userRepo.update(userId, {
        fullName: dto.fullName.trim(),
        dateOfBirth: dob,
        gender: dto.gender,
        citizenIdNumber: dto.citizenIdNumber,
        ...(phone ? { phoneNumber: phone } : {}),
        ...(phoneChanged ? { isPhoneVerified: false } : {}),
      });
    } catch (err) {
      // Two requests racing past the checks above hit the unique index.
      if ((err as { code?: string })?.code === '23505') {
        throw new BadRequestException(
          'Số CCCD hoặc số điện thoại đã được sử dụng bởi tài khoản khác.',
        );
      }
      throw err;
    }

    profile.personalDeclarationAt = new Date();
    profile.personalDeclarationVersion = TECHNICIAN_DECLARATION_VERSION;
    profile.declarationAt = null;
    profile.declarationVersion = null;
    // Advance onboarding step
    if (profile.onboardingStep < 2) {
      profile.onboardingStep = 2;
    }
    profile.onboardingStatus = OnboardingStatus.IN_PROGRESS;
    await this.profileRepo.save(profile);

    return this.getOnboardingStatus(userId);
  }

  // ── Step 3: Skills Selection ───────────────────────────────────────────

  private async persistSkills(userId: string, dto: SaveSkillsDto): Promise<OnboardingStatusResponseDto> {
    const profile = await this.getProfileOrFail(userId);
    this.assertOnboardingAllowed(profile);

    const kyc = await this.verificationRepo.findOne({ where: { technicianId: userId }, order: { submittedAt: 'DESC' } });
    if (!kyc || kyc.status === VerificationStatus.REJECTED) throw new BadRequestException('Vui lòng nộp hồ sơ xác minh danh tính trước khi khai kinh nghiệm.');
    const user = await this.userRepo.findOne({ where: { id: userId } });
    assertExperience(dto.yearsExperience, kyc.dateOfBirth ?? user?.dateOfBirth);

    // Validate all service IDs exist and are active (read together with the current skills)
    const [services, existingSkills] = await Promise.all([
      this.serviceRepo
        .createQueryBuilder('s')
        .where('s.id IN (:...ids)', { ids: dto.serviceIds })
        .andWhere('s.is_active = true')
        .getMany(),
      this.skillRepo.find({ where: { technicianId: profile.id } }),
    ]);

    if (services.length !== dto.serviceIds.length) {
      throw new BadRequestException(
        'Một số dịch vụ không tồn tại hoặc đã bị vô hiệu hóa.',
      );
    }
    const declared = new Map((dto.skills ?? []).map((item) => [item.serviceId, item.level]));
    if ([...declared.keys()].some((id) => !dto.serviceIds.includes(id))) {
      throw new BadRequestException('Cấp độ chỉ được khai cho kỹ năng đã chọn.');
    }

    // Upsert skills (delete old ones not in new list, create new ones)
    const existingServiceIds = new Set(existingSkills.map((s) => s.serviceId));
    const newServiceIds = new Set(dto.serviceIds);

    // Remove skills not in new list
    const toRemove = existingSkills.filter((s) => !newServiceIds.has(s.serviceId));
    // Add new skills
    const toAdd = dto.serviceIds.filter((id) => !existingServiceIds.has(id));
    let added: TechnicianSkill[] = [];
    const removing = toRemove.length > 0 ? this.skillRepo.remove(toRemove) : null;
    if (toAdd.length > 0) {
      const newSkills = toAdd.map((serviceId) =>
        this.skillRepo.create({
          technicianId: profile.id,
          serviceId,
          level: declared.get(serviceId) ?? 'INTERMEDIATE',
          declaredLevel: declared.get(serviceId) ?? null,
          isActive: true,
        }),
      );
      added = await this.skillRepo.save(newSkills);
    }
    await removing;

    // A skill still waiting for review follows the latest self-declared level; a confirmed one keeps the confirmed level.
    const toUpdate = existingSkills.filter(
      (s) => newServiceIds.has(s.serviceId) && declared.has(s.serviceId) && s.verificationStatus !== VerificationStatus.VERIFIED,
    );
    for (const skill of toUpdate) {
      skill.declaredLevel = declared.get(skill.serviceId) ?? null;
      skill.level = declared.get(skill.serviceId) ?? skill.level;
    }
    if (toUpdate.length > 0) await this.skillRepo.save(toUpdate);

    // Every skill waiting for review gets a pending request so the technician can attach evidence right after saving.
    if (this.skillVerificationRepo) {
      const current = [...existingSkills.filter((s) => newServiceIds.has(s.serviceId)), ...added];
      await ensurePendingSkillVerifications(
        this.skillVerificationRepo,
        current.filter((s) => s.verificationStatus === VerificationStatus.PENDING),
      );
    }

    // Update profile
    profile.declarationAt = null;
    profile.declarationVersion = null;
    profile.yearsExperience = dto.yearsExperience;
    if (dto.bio !== undefined) {
      profile.bio = dto.bio || null;
    }
    if (profile.onboardingStep < 4) {
      profile.onboardingStep = 4;
    }
    profile.onboardingStatus = OnboardingStatus.IN_PROGRESS;
    await this.profileRepo.save(profile);

    return this.getOnboardingStatus(userId);
  }

  // ── Step 4: Address & Service Area ─────────────────────────────────────

  private async persistAddress(userId: string, dto: SaveAddressDto): Promise<OnboardingStatusResponseDto> {
    const profile = await this.getProfileOrFail(userId);
    this.assertOnboardingAllowed(profile);

    profile.declarationAt = null;
    profile.declarationVersion = null;
    profile.fullAddress = dto.fullAddress;
    if (dto.latitude !== undefined) profile.latitude = dto.latitude;
    if (dto.longitude !== undefined) profile.longitude = dto.longitude;
    if (dto.serviceRadiusKm !== undefined) profile.serviceRadiusKm = dto.serviceRadiusKm;

    // Replace service areas
    await this.areaRepo.delete({ technicianId: profile.id });
    if (dto.serviceAreas.length > 0) {
      const areas = dto.serviceAreas.map((a) =>
        this.areaRepo.create({
          technicianId: profile.id,
          provinceCode: a.provinceCode,
          districtCode: a.districtCode,
        }),
      );
      await this.areaRepo.save(areas);
    }

    if (profile.onboardingStep < 5) {
      profile.onboardingStep = 5;
    }
    profile.onboardingStatus = OnboardingStatus.IN_PROGRESS;
    await this.profileRepo.save(profile);

    // Booking search reads the technician's origin from the default `addresses` row, so mirror the registered address there.
    const first = dto.serviceAreas[0];
    if (this.addressRepo && first && profile.latitude != null && profile.longitude != null) {
      const area = resolveServiceArea({ provinceCode: first.provinceCode, districtCode: first.districtCode });
      const fields = {
        line1: dto.fullAddress, lat: profile.latitude, lng: profile.longitude,
        province: area.provinceName, district: area.districtName,
        provinceCode: area.provinceCode, districtCode: area.districtCode,
      };
      const current = await this.addressRepo.findOneBy({ userId, isDefault: true });
      await this.addressRepo.save(current ? Object.assign(current, fields) : this.addressRepo.create({ ...fields, userId, isDefault: true }));
    }

    return this.getOnboardingStatus(userId);
  }

  // ── Step 5: Submit for Review ──────────────────────────────────────────

  private async persistSubmission(userId: string): Promise<OnboardingStatusResponseDto> {
    const profile = await this.getProfileOrFail(userId);
    this.assertOnboardingAllowed(profile);

    // Validate all steps are completed
    const [status, latestKyc] = await Promise.all([
      this.getOnboardingStatus(userId),
      this.verificationRepo.findOne({ where: { technicianId: userId }, order: { submittedAt: 'DESC' } }),
    ]);

    if (!status.personalInfoCompleted) {
      throw new BadRequestException('Vui lòng hoàn tất thông tin cá nhân (Bước 1).');
    }
    if (!status.kycSubmitted) {
      throw new BadRequestException('Vui lòng nộp ảnh xác minh danh tính (Bước 2).');
    }
    if (!status.skillsSelected) {
      throw new BadRequestException('Vui lòng chọn ít nhất 1 kỹ năng chuyên môn (Bước 3).');
    }
    if (!status.addressSet) {
      throw new BadRequestException('Vui lòng cập nhật địa chỉ và khu vực phục vụ (Bước 4).');
    }

    // A rejected KYC stays on record with who rejected it and why. Resubmitting
    // needs new documents (step 2 creates a new PENDING verification); flipping
    // the rejected row back to PENDING sent the same papers to review again and
    // erased the rejection.
    if (latestKyc && latestKyc.status === VerificationStatus.REJECTED) {
      throw new BadRequestException(
        `Hồ sơ xác minh trước đã bị từ chối${latestKyc.rejectionReason ? ` (${latestKyc.rejectionReason})` : ''}. Vui lòng tải lại giấy tờ ở Bước 2 rồi gửi lại.`,
      );
    }

    assertExperience(profile.yearsExperience, latestKyc?.dateOfBirth ?? status.dateOfBirth);
    profile.declarationAt = new Date();
    profile.declarationVersion = TECHNICIAN_DECLARATION_VERSION;
    profile.onboardingStatus = OnboardingStatus.SUBMITTED;
    profile.verificationStatus = VerificationStatus.PENDING;
    profile.profileReviewRejectionReason = null;
    profile.onboardingStep = 5;
    await this.profileRepo.save(profile);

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
