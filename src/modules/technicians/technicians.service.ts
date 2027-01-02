// src/modules/technicians/technicians.service.ts
import { availabilityNow, type AvailabilityNow } from './availability-now';
import { completedOrderEarnings, displayRating, earningGross, earningNet, earningPlatformFee, otherEarnings, pendingPlatformDues, vietnamDayStart } from './technician-earnings';
import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { TechnicianProfile } from './entities/technician-profile.entity';
import { TechnicianSkill } from './entities/technician-skill.entity';
import { TechnicianSkillVerification } from './entities/technician-skill-verification.entity';
import { TechnicianSchedule } from './entities/technician-schedule.entity';
import { TechnicianTimeOff } from './entities/technician-time-off.entity';
import { TechnicianServiceArea } from './entities/technician-service-area.entity';
import { TechnicianAssignment } from '../service-orders/entities/technician-assignment.entity';
import { ServiceOrder } from '../service-orders/entities/service-order.entity';
import { CommissionDue } from '../service-orders/entities/commission-due.entity';
import { maxLaborWarrantyDays } from '../service-orders/labor-warranty';
import {
  OnboardingStatus,
  ServicePricingMode,
  VerificationStatus,
} from '../../shared/enums';
import { ensurePendingSkillVerification } from './skill-verification-request';
import { ServicesService } from '../services/services.service';
import { Service } from '../services/entities/service.entity';
import {
  TechnicianServiceOfferingResponseDto,
  UpdateSkillPricingDto,
} from './dto';
import { formatVnDate } from '../../shared/utils/vn-time';
import { User } from '../users/entities/user.entity';
import { TechnicianVerification } from '../technician-verifications/entities/technician-verification.entity';
import { assertDeclaration, assertExperience, experienceLevel, maxExperienceYears, TECHNICIAN_DECLARATION_VERSION } from './technician-declaration';
import { initialRating } from './initial-rating';

export interface ScheduleItemDto {
  dayOfWeek: number;
  startTime: string;
  endTime: string;
}

export interface ServiceAreaItemDto {
  provinceCode: string;
  districtCode: string;
}

/** Both are "HH:mm", so text order is time order. */
function assertScheduleWindows(schedules: ScheduleItemDto[]): void {
  for (const s of schedules) {
    if (s.startTime >= s.endTime) {
      throw new BadRequestException(`Giờ bắt đầu phải trước giờ kết thúc (thứ ${s.dayOfWeek}: ${s.startTime}–${s.endTime})`);
    }
  }
}

/** Everything the profile screen shows. */
const PROFILE_RELATIONS = ['skills', 'skills.service', 'serviceAreas', 'schedules', 'timeOffs'];

@Injectable()
export class TechniciansService {
  private readonly profileRepo: Repository<TechnicianProfile>;
  private readonly skillRepo: Repository<TechnicianSkill>;
  private readonly scheduleRepo!: Repository<TechnicianSchedule>;
  private readonly timeOffRepo!: Repository<TechnicianTimeOff>;
  private readonly areaRepo!: Repository<TechnicianServiceArea>;
  private readonly assignmentRepo!: Repository<TechnicianAssignment>;
  private readonly orderRepo!: Repository<ServiceOrder>;
  private readonly commissionDueRepo!: Repository<CommissionDue>;
  private readonly servicesService!: ServicesService;
  private readonly skillVerificationRepo!: Repository<TechnicianSkillVerification>;

  constructor(
    @InjectRepository(TechnicianProfile)
    profileRepo: Repository<TechnicianProfile>,
    @InjectRepository(TechnicianSkill)
    skillRepo: Repository<TechnicianSkill>,
    @InjectRepository(TechnicianSchedule)
    @Optional()
    scheduleRepoOrServicesService?: Repository<TechnicianSchedule> | ServicesService,
    @InjectRepository(TechnicianTimeOff)
    @Optional()
    timeOffRepo?: Repository<TechnicianTimeOff>,
    @InjectRepository(TechnicianServiceArea)
    @Optional()
    areaRepo?: Repository<TechnicianServiceArea>,
    @InjectRepository(TechnicianAssignment)
    @Optional()
    assignmentRepo?: Repository<TechnicianAssignment>,
    @InjectRepository(ServiceOrder)
    @Optional()
    orderRepo?: Repository<ServiceOrder>,
    @InjectRepository(CommissionDue)
    @Optional()
    commissionDueRepo?: Repository<CommissionDue>,
    @Optional()
    servicesService?: ServicesService,
    @InjectRepository(TechnicianSkillVerification)
    @Optional()
    skillVerificationRepo?: Repository<TechnicianSkillVerification>,
  ) {
    this.profileRepo = profileRepo;
    this.skillRepo = skillRepo;
    if (skillVerificationRepo) this.skillVerificationRepo = skillVerificationRepo;

    if (
      scheduleRepoOrServicesService &&
      'findById' in (scheduleRepoOrServicesService as object) &&
      typeof (scheduleRepoOrServicesService as any).findById === 'function'
    ) {
      this.servicesService = scheduleRepoOrServicesService as ServicesService;
    } else {
      this.scheduleRepo = scheduleRepoOrServicesService as Repository<TechnicianSchedule>;
      if (timeOffRepo) this.timeOffRepo = timeOffRepo;
      if (areaRepo) this.areaRepo = areaRepo;
      if (assignmentRepo) this.assignmentRepo = assignmentRepo;
      if (orderRepo) this.orderRepo = orderRepo;
      if (commissionDueRepo) this.commissionDueRepo = commissionDueRepo;
      if (servicesService) this.servicesService = servicesService;
    }
  }

  /** Receiving jobs now, from the weekly schedule, the manual switch and time off (PO 08/10/2026). */
  async getMyAvailability(userId: string): Promise<AvailabilityNow> {
    const profile = await this.getMyProfile(userId, ['schedules', 'timeOffs']);
    const now = availabilityNow({
      manual: profile.isAvailable && profile.onboardingStatus === OnboardingStatus.APPROVED
        && profile.verificationStatus === VerificationStatus.VERIFIED
        && !(profile.workSuspendedUntil && profile.workSuspendedUntil > new Date()),
      schedules: profile.schedules ?? [],
      timeOff: (profile.timeOffs ?? []).map((t) => ({ startAt: t.startAt, endAt: t.endAt })),
    });
    // PO 22/12/2026: barred from new jobs (warranty claims still arrive), so "receiving" stays as the schedule says.
    const banned = profile.newJobBannedUntil && profile.newJobBannedUntil > new Date() ? profile.newJobBannedUntil : null;
    return { ...now, newJobBannedUntil: banned };
  }

  /**
   * The technician's profile with only the relations asked for (PO 14/10/2026: Supabase egress).
   * Every technician request used to load skills, areas, schedules and time off joined in one
   * statement; they multiply, so 34 skills x 22 areas x 7 schedule rows came back as 5,236 rows
   * (~2.5 MB) even when only the id was needed. Relations now load one query each, and callers
   * that need only the profile row pass [].
   */
  async getMyProfile(userId: string, relations: string[] = PROFILE_RELATIONS): Promise<TechnicianProfile> {
    let profile = await this.profileRepo.findOne({
      where: { userId },
      relations,
      relationLoadStrategy: 'query',
    });

    if (!profile) {
      profile = this.profileRepo.create({
        userId,
        isAvailable: false,
      });
      profile = await this.profileRepo.save(profile);
    }
    return profile;
  }

  async getMyProfileView(userId: string) {
    const profile = await this.getMyProfile(userId);
    const user = await this.profileRepo.manager.getRepository(User).findOne({ where: { id: userId } });
    const kyc = await this.profileRepo.manager.getRepository(TechnicianVerification).findOne({ where: { technicianId: userId }, order: { submittedAt: 'DESC' } });
    return Object.assign(profile, {
      initialRating: initialRating(profile, user),
      experienceLevel: experienceLevel(profile.yearsExperience),
      maxExperienceYears: maxExperienceYears(kyc && kyc.status !== VerificationStatus.REJECTED ? kyc.dateOfBirth ?? user?.dateOfBirth : null),
    });
  }

  async updateMyProfile(
    userId: string,
    dto: { bio?: string; isAvailable?: boolean; yearsExperience?: number; serviceRadiusKm?: number; autoAcceptInvitations?: boolean; declarationAccepted?: boolean; declarationVersion?: string },
  ): Promise<TechnicianProfile> {
    await this.profileRepo.manager.transaction(async (manager) => {
      const user = await manager.getRepository(User).findOne({ where: { id: userId }, lock: { mode: 'pessimistic_write' } });
      const profiles = manager.getRepository(TechnicianProfile);
      const profile = await profiles.findOne({ where: { userId }, lock: { mode: 'pessimistic_write' } });
      if (!profile) throw new NotFoundException('Technician profile not found');
      const experienceChanged = dto.yearsExperience !== undefined && dto.yearsExperience !== profile.yearsExperience;
      const declarationChanged = experienceChanged || (dto.bio !== undefined && dto.bio !== (profile.bio ?? ''));
      if (declarationChanged) {
        if (profile.onboardingStatus === OnboardingStatus.SUBMITTED) throw new BadRequestException('Hồ sơ đang chờ duyệt nên không thể thay đổi thông tin nghề nghiệp.');
        assertDeclaration(dto);
        if (experienceChanged) {
          const kyc = await manager.getRepository(TechnicianVerification).findOne({ where: { technicianId: userId }, order: { submittedAt: 'DESC' } });
          if (!kyc || kyc.status === VerificationStatus.REJECTED) throw new BadRequestException('Vui lòng hoàn tất hồ sơ xác minh danh tính trước khi thay đổi kinh nghiệm.');
          assertExperience(dto.yearsExperience!, kyc.dateOfBirth ?? user?.dateOfBirth);
        }
        profile.declarationAt = new Date();
        profile.declarationVersion = TECHNICIAN_DECLARATION_VERSION;
      }
      if (dto.bio !== undefined) profile.bio = dto.bio;
      if (dto.isAvailable === true && (profile.onboardingStatus !== OnboardingStatus.APPROVED || profile.verificationStatus !== VerificationStatus.VERIFIED)) {
        throw new ForbiddenException('Hồ sơ chưa được duyệt cuối cùng, chưa thể bật nhận việc.');
      }
      if (dto.isAvailable !== undefined) profile.isAvailable = dto.isAvailable;
      if (dto.yearsExperience !== undefined) profile.yearsExperience = dto.yearsExperience;
      if (dto.serviceRadiusKm !== undefined) profile.serviceRadiusKm = dto.serviceRadiusKm;
      if (dto.autoAcceptInvitations !== undefined) profile.autoAcceptInvitations = dto.autoAcceptInvitations;
      await profiles.save(profile);
    });
    return this.getMyProfileView(userId);
  }

  /**
   * The labor warranty the technician gives by default (PO 10/10/2026). Each
   * accepted order snapshots it: the service's own value first, then this.
   * applyToAllServices also overwrites every service they offer.
   */
  async setDefaultLaborWarranty(
    userId: string,
    dto: { days: number; applyToAllServices?: boolean },
  ): Promise<{ defaultLaborWarrantyDays: number; servicesUpdated: number }> {
    await this.assertWarrantyWithinMax(dto.days);
    const profile = await this.getMyProfile(userId, []);
    await this.profileRepo.update(profile.id, { defaultLaborWarrantyDays: dto.days });
    let servicesUpdated = 0;
    if (dto.applyToAllServices) {
      const result = await this.skillRepo.update({ technicianId: profile.id }, { typicalWarrantyDays: dto.days });
      servicesUpdated = result.affected ?? 0;
    }
    return { defaultLaborWarrantyDays: dto.days, servicesUpdated };
  }

  private async assertWarrantyWithinMax(days: number): Promise<void> {
    const manager = this.profileRepo.manager;
    if (!manager) return;
    const max = await maxLaborWarrantyDays(manager);
    if (days > max) throw new BadRequestException(`Bảo hành công tối đa ${max} ngày`);
  }

  /** Keep the last good GPS fix; a fix worse than 1 km is too coarse to match on. */
  async reportLocation(userId: string, dto: { lat: number; lng: number; accuracyMeters?: number }): Promise<{ recorded: boolean; at: string | null }> {
    const profile = await this.getMyProfile(userId, []);
    if (dto.accuracyMeters != null && dto.accuracyMeters > 1000) {
      return { recorded: false, at: profile.lastLocationAt ? new Date(profile.lastLocationAt).toISOString() : null };
    }
    const at = new Date();
    await this.profileRepo.update(profile.id, { lastLat: dto.lat, lastLng: dto.lng, lastLocationAt: at });
    return { recorded: true, at: at.toISOString() };
  }

  async getMySkills(
    userId: string,
  ): Promise<TechnicianServiceOfferingResponseDto[]> {
    const profile = await this.getMyProfile(userId, []);
    const skills = await this.skillRepo.find({
      where: { technicianId: profile.id },
      relations: ['service'],
    });
    return skills.map((skill) => this.toOfferingDto(skill));
  }

  async setSkillPricing(
    userId: string,
    serviceId: string,
    dto: UpdateSkillPricingDto,
  ): Promise<TechnicianServiceOfferingResponseDto> {
    const profile = await this.getMyProfile(userId, []);

    // Canonical Service existence check (404 when missing).
    const service = await this.servicesService.findById(serviceId);

    let skill = await this.skillRepo.findOne({
      where: { technicianId: profile.id, serviceId },
    });

    const wouldBeActive =
      dto.isActive !== undefined
        ? dto.isActive
        : (skill?.isActive ?? true);

    if (
      (!service.isActive ||
        (service.category && !service.category.isActive)) &&
      wouldBeActive
    ) {
      throw new BadRequestException(
        'Dịch vụ hoặc danh mục này đang tạm ngưng, chưa bật nhận việc được.',
      );
    }

    if (
      service.pricingMode === ServicePricingMode.FIXED_PRICE &&
      dto.listedLaborPrice !== undefined &&
      dto.listedLaborPrice !== null
    ) {
      throw new BadRequestException(
        'Dịch vụ giá cố định dùng giá của FixHome, bạn không đặt giá công riêng được.',
      );
    }

    // Once the profile is approved the level is FixHome's estimate from the evidence, not the technician's to set.
    const levelLocked =
      profile.onboardingStatus === OnboardingStatus.APPROVED ||
      skill?.verificationStatus === VerificationStatus.VERIFIED;
    if (levelLocked && dto.level !== undefined && dto.level.trim() !== skill?.level) {
      throw new BadRequestException('Cấp độ do FixHome xác định, bạn không tự đổi được.');
    }

    if (!skill) {
      skill = this.skillRepo.create({
        technicianId: profile.id,
        serviceId,
        level:
          dto.level !== undefined && !levelLocked ? dto.level.trim() : 'INTERMEDIATE',
        isActive: dto.isActive !== undefined ? dto.isActive : true,
      });
    }

    if (dto.listedLaborPrice !== undefined)
      skill.listedLaborPrice = dto.listedLaborPrice;
    if (dto.typicalWarrantyDays != null) await this.assertWarrantyWithinMax(dto.typicalWarrantyDays);
    if (dto.typicalWarrantyDays !== undefined)
      skill.typicalWarrantyDays = dto.typicalWarrantyDays;
    // A new offering starts from the technician's own default rather than the column's 30.
    else if (!skill.id && profile.defaultLaborWarrantyDays != null)
      skill.typicalWarrantyDays = profile.defaultLaborWarrantyDays;
    if (dto.level !== undefined) skill.level = dto.level.trim();
    if (dto.isActive !== undefined) skill.isActive = dto.isActive;

    if (service.pricingMode === ServicePricingMode.FIXED_PRICE) {
      skill.listedLaborPrice = null;
    }

    const saved = await this.skillRepo.save(skill);
    await this.ensurePendingSkillVerification(saved);
    return this.toOfferingDto(saved, service);
  }

  // A technician toggling a skill active never makes it bookable by itself —
  // it only (re)opens a verification request. The DB partial unique index
  // (idx_one_open_skill_verification) is the real guard against duplicates;
  // this check just avoids throwing on the common "already pending" path.
  private async ensurePendingSkillVerification(skill: TechnicianSkill): Promise<void> {
    if (!this.skillVerificationRepo || !skill.isActive) return;
    if (skill.verificationStatus === VerificationStatus.VERIFIED) return;

    const alreadyConfirmed = await this.skillVerificationRepo.exists({
      where: { technicianSkillId: skill.id, status: VerificationStatus.VERIFIED },
    });
    if (alreadyConfirmed) return;

    // The shared helper reuses an open request, carries a rejected skill's papers over to a new one and puts the skill back in review.
    await ensurePendingSkillVerification(this.skillVerificationRepo, skill);
    if (skill.verificationStatus !== VerificationStatus.PENDING) {
      skill.verificationStatus = VerificationStatus.PENDING;
      await this.skillRepo.update(skill.id, {
        verificationStatus: VerificationStatus.PENDING,
      });
    }
  }

  private toOfferingDto(
    skill: TechnicianSkill,
    service?: Service,
  ): TechnicianServiceOfferingResponseDto {
    const listedLaborPrice =
      skill.listedLaborPrice === undefined ||
      skill.listedLaborPrice === null ||
      (skill.listedLaborPrice as unknown as string) === ''
        ? null
        : Number(skill.listedLaborPrice);
    const typicalWarrantyDays =
      skill.typicalWarrantyDays === undefined ||
      skill.typicalWarrantyDays === null ||
      (skill.typicalWarrantyDays as unknown as string) === ''
        ? null
        : Number(skill.typicalWarrantyDays);

    const source = skill.service ?? service ?? null;
    const isFixedPrice =
      source?.pricingMode === ServicePricingMode.FIXED_PRICE;

    return {
      id: skill.id,
      serviceId: skill.serviceId,
      listedLaborPrice:
        isFixedPrice || listedLaborPrice === null || !Number.isFinite(listedLaborPrice)
          ? null
          : listedLaborPrice,
      typicalWarrantyDays:
        typicalWarrantyDays === null || !Number.isFinite(typicalWarrantyDays)
          ? null
          : typicalWarrantyDays,
      level: skill.level,
      verificationStatus: skill.verificationStatus ?? VerificationStatus.PENDING,
      isActive: skill.isActive,
      service: source
        ? {
            id: source.id,
            name: source.name,
            pricingMode: source.pricingMode,
            isActive: source.isActive,
          }
        : null,
    };
  }

  async getMySchedule(userId: string): Promise<TechnicianSchedule[]> {
    const profile = await this.getMyProfile(userId, []);
    return this.scheduleRepo.find({
      where: { technicianId: profile.id },
      order: { dayOfWeek: 'ASC', startTime: 'ASC' },
    });
  }

  async updateMySchedule(userId: string, schedules: ScheduleItemDto[]): Promise<TechnicianSchedule[]> {
    const profile = await this.getMyProfile(userId, []);

    for (const s of schedules) {
      if (s.dayOfWeek < 0 || s.dayOfWeek > 6) {
        throw new BadRequestException(`dayOfWeek must be between 0 and 6 (got ${s.dayOfWeek})`);
      }
      if (!s.startTime || !s.endTime) {
        throw new BadRequestException('startTime and endTime are required');
      }
    }
    assertScheduleWindows(schedules);

    // Replace in one transaction: deleting first and failing on the insert
    // used to leave the technician with no schedule at all.
    return this.scheduleRepo.manager.transaction(async (manager) => {
      const repo = manager.getRepository(TechnicianSchedule);
      await repo.delete({ technicianId: profile.id });
      if (schedules.length === 0) return [];
      return repo.save(schedules.map((s) => repo.create({
        technicianId: profile.id,
        dayOfWeek: s.dayOfWeek,
        startTime: s.startTime,
        endTime: s.endTime,
      })));
    });
  }

  async getMyTimeOff(userId: string): Promise<TechnicianTimeOff[]> {
    const profile = await this.getMyProfile(userId, []);
    return this.timeOffRepo.find({
      where: { technicianId: profile.id },
      order: { startAt: 'DESC' },
    });
  }

  async createTimeOff(
    userId: string,
    dto: { startAt: string | Date; endAt: string | Date; reason?: string },
  ): Promise<TechnicianTimeOff> {
    const profile = await this.getMyProfile(userId, []);
    const start = new Date(dto.startAt);
    const end = new Date(dto.endAt);

    if (isNaN(start.getTime()) || isNaN(end.getTime()) || end <= start) {
      throw new BadRequestException('Thời gian nghỉ không hợp lệ: giờ kết thúc phải sau giờ bắt đầu.');
    }
    // A time off that is already over blocks nothing and only clutters the list.
    if (end.getTime() <= Date.now()) {
      throw new BadRequestException('Thời gian nghỉ đã qua, hãy chọn thời gian từ bây giờ trở đi.');
    }
    // Bug 444: a time off over a job already accepted silently left the job without its technician,
    // and overlapping time offs piled up. One query checks both.
    const conflicts: Array<{ kind: string; code: string | null }> = await this.timeOffRepo.manager.query(
      `(SELECT 'order' AS kind, so.code AS code FROM technician_assignments ta
          JOIN service_orders so ON so.id = ta.service_order_id
          JOIN bookings b ON b.id = so.booking_id
         WHERE ta.technician_id = $1 AND ta.is_active = true
           AND so.status IN ('accepted', 'en_route', 'under_repair')
           AND b.preferred_start_at < $4 AND b.preferred_end_at > $3
         ORDER BY b.preferred_start_at LIMIT 3)
       UNION ALL
       (SELECT 'time_off' AS kind, NULL AS code FROM technician_time_off
         WHERE technician_id = $2 AND start_at < $4 AND end_at > $3 LIMIT 1)`,
      [userId, profile.id, start, end],
    );
    const orders = conflicts.filter((row) => row.kind === 'order').map((row) => row.code).filter(Boolean);
    if (orders.length) {
      throw new BadRequestException(
        `Khoảng nghỉ trùng với đơn đã nhận (${orders.join(', ')}). Hãy hoàn tất hoặc liên hệ FixHome để chuyển đơn trước khi khai nghỉ.`,
      );
    }
    if (conflicts.some((row) => row.kind === 'time_off')) {
      throw new BadRequestException('Khoảng nghỉ trùng với một khoảng nghỉ đã khai. Hãy sửa hoặc xoá khoảng cũ.');
    }

    const timeOff = this.timeOffRepo.create({
      technicianId: profile.id,
      startAt: start,
      endAt: end,
      reason: dto.reason || null,
    });

    return this.timeOffRepo.save(timeOff);
  }

  async deleteTimeOff(userId: string, timeOffId: string): Promise<{ success: boolean }> {
    const profile = await this.getMyProfile(userId, []);
    const item = await this.timeOffRepo.findOne({
      where: { id: timeOffId, technicianId: profile.id },
    });

    if (!item) {
      throw new NotFoundException('Time off record not found');
    }

    await this.timeOffRepo.remove(item);
    return { success: true };
  }

  async getMyServiceAreas(userId: string): Promise<TechnicianServiceArea[]> {
    const profile = await this.getMyProfile(userId, []);
    return this.areaRepo.find({
      where: { technicianId: profile.id },
    });
  }

  async updateMyServiceAreas(
    userId: string,
    areas: ServiceAreaItemDto[],
  ): Promise<TechnicianServiceArea[]> {
    const profile = await this.getMyProfile(userId, []);

    return this.areaRepo.manager.transaction(async (manager) => {
      const repo = manager.getRepository(TechnicianServiceArea);
      await repo.delete({ technicianId: profile.id });
      if (!areas || areas.length === 0) return [];
      return repo.save(areas.map((a) => repo.create({
        technicianId: profile.id,
        provinceCode: a.provinceCode,
        districtCode: a.districtCode,
      })));
    });
  }

  /** Current commission rate in basis points, as invoices snapshot it. */
  private async commissionRateBps(): Promise<number> {
    const rows: Array<{ value: string }> = await this.assignmentRepo.manager.query(`SELECT value FROM system_configs WHERE key = 'commission.rate_bps'`);
    const value = Number(rows[0]?.value);
    return Number.isFinite(value) ? value : 1000;
  }

  /**
   * `from`/`to` are Vietnam calendar dates, both inclusive (PO 12/10/2026: day, week, month filters).
   * Totals cover the whole range; `page`/`pageSize` only cut the list of orders.
   */
  async getMyEarnings(userId: string, query: { from?: string; to?: string; page?: number; pageSize?: number } = {}) {
    const profile = await this.getMyProfile(userId, ['user']);
    if (query.from && query.to && query.from > query.to) throw new BadRequestException('Ngày bắt đầu phải trước ngày kết thúc');
    const range = {
      from: query.from ? vietnamDayStart(query.from) : undefined,
      to: query.to ? new Date(vietnamDayStart(query.to).getTime() + 86_400_000) : undefined,
    };

    // #21: amounts come from the invoice snapshot, only for orders this
    // technician held to completion; parts never count as labour.
    const earnings = await completedOrderEarnings(this.assignmentRepo.manager, userId, range);
    // Bug 469: inspection fees and kept-guarantee shares, apart from the orders (PO 30/12/2026).
    const extras = await otherEarnings(this.assignmentRepo.manager, userId, range);
    // Bug 471: the whole platform due still to be taken, not the service fee alone.
    const pending = await pendingPlatformDues(this.assignmentRepo.manager, userId);

    let totalGrossLabor = 0;
    let totalCommission = 0;
    // Bug 429 (PO 26/12/2026): the service fee (commission on labour) and the parts fee, apart.
    let totalServiceFee = 0;
    let totalPartsFee = 0;
    let totalLabor = 0;
    let totalParts = 0;
    let totalShippingShare = 0;
    let totalOrderValue = 0;
    let paidOrders = 0;

    const allPayouts = earnings.map((row) => {
      totalGrossLabor += earningGross(row);
      totalCommission += earningPlatformFee(row);
      totalServiceFee += row.commission;
      totalPartsFee += row.partsOpsFee;
      totalLabor += row.laborTotal;
      totalParts += row.partsTotal;
      totalShippingShare += row.shippingShare;
      totalOrderValue += row.orderValue;
      if (row.paid) paidOrders += 1;
      return {
        orderId: row.orderId,
        orderCode: row.code ?? `#ORD-${row.orderId.slice(0, 8)}`,
        date: row.completedAt ? formatVnDate(row.completedAt) : null,
        completedAt: row.completedAt ? row.completedAt.toISOString() : null,
        customer: row.customerName ?? '',
        serviceName: row.serviceName ?? '',
        gross: earningGross(row),
        platformFee: earningPlatformFee(row),
        laborTotal: row.laborTotal,
        partsTotal: row.partsTotal,
        serviceFee: row.commission,
        partsFee: row.partsOpsFee,
        shippingShare: row.shippingShare,
        net: earningNet(row),
        orderValue: row.orderValue,
        paid: row.paid,
        status: 'COMPLETED',
      };
    });
    const paged = query.page != null || query.pageSize != null;
    const page = query.page ?? 1;
    const pageSize = query.pageSize ?? (paged ? 20 : Math.max(allPayouts.length, 1));
    const payouts = paged ? allPayouts.slice((page - 1) * pageSize, page * pageSize) : allPayouts;
    const commissionRateBps = await this.commissionRateBps();

    const inspection = extras.filter((row) => row.kind === 'INSPECTION_FEE');
    const compensation = extras.filter((row) => row.kind === 'GUARANTEE_COMPENSATION');
    const sum = (rows: typeof extras, pick: (row: (typeof extras)[number]) => number) => rows.reduce((acc, row) => acc + pick(row), 0);
    const ordersNet = totalGrossLabor - totalCommission - totalShippingShare;
    const extrasNet = sum(extras, (row) => row.net);

    return {
      from: query.from ?? null,
      to: query.to ?? null,
      totalCompletedOrders: allPayouts.length,
      totalGross: totalGrossLabor,
      totalCommission,
      /** Bug 429: totalGross is revenue (labour + parts); these split it and the fees. */
      totalLabor,
      totalParts,
      totalServiceFee,
      totalPartsFee,
      totalShippingShare,
      totalNet: ordersNet,
      /** Bug 469: own lines, never mixed into the completed-order totals above. */
      inspectionFees: { count: inspection.length, gross: sum(inspection, (r) => r.gross), serviceFee: sum(inspection, (r) => r.platformFee), net: sum(inspection, (r) => r.net) },
      guaranteeCompensation: { count: compensation.length, amount: sum(compensation, (r) => r.net) },
      totalNetWithOther: ordersNet + extrasNet,
      otherEarnings: extras.map((row) => ({
        kind: row.kind,
        referenceId: row.referenceId,
        orderCode: row.orderCode,
        date: row.at ? formatVnDate(row.at) : null,
        at: row.at ? row.at.toISOString() : null,
        customer: row.customerName ?? '',
        serviceName: row.serviceName ?? '',
        gross: row.gross,
        platformFee: row.platformFee,
        net: row.net,
      })),
      totalOrderValue,
      paidOrders,
      pendingDueCount: pending.count,
      pendingDueAmount: pending.amount,
      rating: displayRating(profile.averageRating, profile.ratingCount),
      initialRating: initialRating(profile, profile.user),
      ratingCount: profile.ratingCount || 0,
      reliability: profile.reliabilityScore ?? null,
      commissionRatePercent: commissionRateBps / 100,
      payouts,
      page,
      pageSize,
      total: allPayouts.length,
    };
  }
}
