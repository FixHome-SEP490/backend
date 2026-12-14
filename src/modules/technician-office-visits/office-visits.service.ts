import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, LessThan, MoreThan, Repository } from 'typeorm';
import { startBackgroundJob } from '../../common/background-job';
import { AccountStatus, OnboardingStatus, Role, VerificationStatus } from '../../shared/enums';
import { VN_OFFSET_MS } from '../../shared/utils/vn-time';
import { AuditLogService } from '../audit-log/audit-log.service';
import { MailService } from '../mail/mail.service';
import { Notification } from '../notifications/entities/notification.entity';
import { NotificationsService } from '../notifications/notifications.service';
import { BusinessConfigService } from '../system-config/business-config.service';
import { TechnicianProfile } from '../technicians/entities/technician-profile.entity';
import { TechnicianVerification } from '../technician-verifications/entities/technician-verification.entity';
import { User } from '../users/entities/user.entity';
import {
  BookOfficeVisitDto,
  CreateVisitOfficeDto,
  MarkOfficeVisitDto,
  QueryOfficeVisitsDto,
  UpdateVisitOfficeDto,
} from './dto/office-visit.dto';
import { OfficeVisit, OfficeVisitStatus } from './entities/office-visit.entity';
import { VisitOffice } from './entities/visit-office.entity';
import { computeSlots, isBookableSlot, rankOfficesByDistance } from './office-visit-rules';
import {
  currentAttemptVisits,
  lockActiveReviewer,
  lockActiveTechnician,
  lockLatestKyc,
  lockReviewVisits,
  lockTechnicianProfile,
} from './review-attempt';

const minutes = (time: string | null | undefined): number | null => {
  if (!time) return null;
  const [h, m] = time.split(':').map(Number);
  return h * 60 + m;
};

@Injectable()
export class OfficeVisitsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(OfficeVisitsService.name);
  private timer: NodeJS.Timeout | null = null;

  constructor(
    @InjectRepository(VisitOffice) private readonly offices: Repository<VisitOffice>,
    @InjectRepository(OfficeVisit) private readonly visits: Repository<OfficeVisit>,
    @InjectRepository(TechnicianProfile) private readonly profiles: Repository<TechnicianProfile>,
    private readonly config: BusinessConfigService,
    private readonly audit: AuditLogService,
    @Optional() private readonly notifications?: NotificationsService,
    @Optional() private readonly mail?: MailService,
  ) {}

  onModuleInit(): void {
    this.timer = startBackgroundJob('office visit sweep', this.logger, async () => { await this.sweep(); });
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  // ── Cấu hình ───────────────────────────────────────────────────────────

  private async settings() {
    const [maxMissed, daysAhead, minNoticeHours, supportPhone] = await Promise.all([
      this.config.getInt('office.max_missed_visits', 2),
      this.config.getInt('office.visit_days_ahead', 7),
      this.config.getInt('office.min_notice_hours', 2),
      this.config.getString('office.support_phone', ''),
    ]);
    return { maxMissed, daysAhead, minNoticeHours, supportPhone };
  }

  // ── Trụ sở (admin) ─────────────────────────────────────────────────────

  listOffices(): Promise<VisitOffice[]> {
    return this.offices.find({ order: { name: 'ASC' } });
  }

  async createOffice(dto: CreateVisitOfficeDto): Promise<VisitOffice> {
    const office = this.offices.create({ ...dto, latitude: dto.latitude ?? null, longitude: dto.longitude ?? null, phone: dto.phone ?? null });
    this.assertSchedule(office);
    return this.offices.save(office);
  }

  async updateOffice(id: string, dto: UpdateVisitOfficeDto): Promise<VisitOffice> {
    const office = await this.offices.findOne({ where: { id } });
    if (!office) throw new NotFoundException('Không tìm thấy trụ sở');
    Object.assign(office, dto);
    this.assertSchedule(office);
    return this.offices.save(office);
  }

  private assertSchedule(office: VisitOffice): void {
    const open = minutes(office.openTime ?? '08:00') as number;
    const close = minutes(office.closeTime ?? '17:00') as number;
    if (open >= close) throw new BadRequestException('Giờ mở cửa phải trước giờ đóng cửa');
    const lunchStart = minutes(office.lunchStart);
    const lunchEnd = minutes(office.lunchEnd);
    if ((lunchStart === null) !== (lunchEnd === null)) throw new BadRequestException('Nghỉ trưa cần cả giờ bắt đầu và giờ kết thúc');
    if (lunchStart !== null && lunchEnd !== null && (lunchStart >= lunchEnd || lunchStart < open || lunchEnd > close)) {
      throw new BadRequestException('Giờ nghỉ trưa phải nằm trong giờ làm việc');
    }
    if ((office.latitude === null) !== (office.longitude === null)) throw new BadRequestException('Vị trí cần cả vĩ độ và kinh độ');
  }

  // ── Thợ ────────────────────────────────────────────────────────────────

  private async profileOrFail(userId: string): Promise<TechnicianProfile> {
    const profile = await this.profiles.findOne({ where: { userId } });
    if (!profile) throw new NotFoundException('Technician profile not found');
    return profile;
  }

  /** Lịch hiện tại, trụ sở sắp theo khoảng cách (gần nhất được gợi ý) và các lượt còn trống của từng trụ sở. */
  async getMine(userId: string) {
    const profile = await this.profileOrFail(userId);
    const cfg = await this.settings();
    const [allReviews, kyc, activeOffices] = await Promise.all([
      this.visits.find({ where: { technicianId: userId, status: In([OfficeVisitStatus.SCHEDULED, OfficeVisitStatus.ATTENDED, OfficeVisitStatus.MISSED]) } }),
      this.visits.manager.getRepository(TechnicianVerification).findOne({
        where: { technicianId: userId },
        order: { submittedAt: 'DESC', createdAt: 'DESC', id: 'DESC' },
      }),
      this.offices.find({ where: { isActive: true } }),
    ]);
    const ownVisits = currentAttemptVisits(profile, allReviews);
    const missed = allReviews.filter((visit) => visit.status === OfficeVisitStatus.MISSED).length;
    const currentRow = ownVisits.find((visit) => visit.status === OfficeVisitStatus.SCHEDULED) ?? null;
    const current = currentRow ? await this.visits.findOne({ where: { id: currentRow.id }, relations: ['office'] }) : null;
    const attended = ownVisits.some((visit) => visit.status === OfficeVisitStatus.ATTENDED);
    const earlierScheduled = allReviews.some((visit) => visit.status === OfficeVisitStatus.SCHEDULED && !ownVisits.includes(visit));
    const blocked = missed >= cfg.maxMissed;
    const canBook = !!profile.identityVerifiedAt && kyc?.status === VerificationStatus.VERIFIED &&
      (profile.reviewAttemptId == null && profile.reviewMode == null || profile.onboardingStatus === OnboardingStatus.SUBMITTED) &&
      profile.reviewMode !== 'online' && !blocked && !attended && !earlierScheduled && profile.verificationStatus !== VerificationStatus.VERIFIED;

    const now = new Date();
    const upcoming = await this.visits.find({ where: { officeId: In(activeOffices.map((o) => o.id)), status: OfficeVisitStatus.SCHEDULED } });
    const ranked = rankOfficesByDistance(activeOffices, { latitude: profile.latitude ?? null, longitude: profile.longitude ?? null });
    return {
      canBook,
      blocked,
      missedVisits: missed,
      maxMissedVisits: cfg.maxMissed,
      supportPhone: blocked ? cfg.supportPhone || null : null,
      current: current ? this.view(current) : null,
      offices: ranked.map((office) => ({
        id: office.id,
        name: office.name,
        address: office.address,
        phone: office.phone,
        latitude: office.latitude,
        longitude: office.longitude,
        distanceKm: office.distanceKm,
        recommended: office.recommended,
        slots: canBook
          ? computeSlots(office, {
              now,
              daysAhead: cfg.daysAhead,
              minNoticeHours: cfg.minNoticeHours,
              // Lượt của chính thợ không chiếm chỗ khi thợ đổi giờ.
              booked: upcoming.filter((v) => v.officeId === office.id && v.id !== current?.id).map((v) => v.scheduledAt),
            })
          : [],
      })),
    };
  }

  private view(visit: OfficeVisit) {
    return {
      id: visit.id,
      officeId: visit.officeId,
      officeName: visit.office?.name ?? '',
      officeAddress: visit.office?.address ?? '',
      officePhone: visit.office?.phone ?? null,
      scheduledAt: visit.scheduledAt.toISOString(),
      status: visit.status,
    };
  }

  /** Đặt hoặc đổi lịch (đổi giờ hay đổi trụ sở): hủy lượt đang chờ rồi tạo lượt mới trong một transaction. */
  async book(userId: string, dto: BookOfficeVisitDto) {
    const cfg = await this.settings();
    const at = new Date(dto.scheduledAt);
    const result = await this.visits.manager.transaction(async (manager) => {
      await lockActiveTechnician(manager, userId);
      const kyc = await lockLatestKyc(manager, userId);
      const profile = await lockTechnicianProfile(manager, userId);
      if (!profile) throw new NotFoundException('Technician profile not found');
      if (!profile.identityVerifiedAt || kyc?.status !== VerificationStatus.VERIFIED) throw new ForbiddenException('Danh tính chưa được xác nhận nên chưa đặt lịch được.');
      if (profile.verificationStatus === VerificationStatus.VERIFIED || profile.onboardingStatus === OnboardingStatus.APPROVED) {
        throw new BadRequestException('Hồ sơ đã được duyệt.');
      }
      if ((profile.reviewAttemptId != null || profile.reviewMode != null) && profile.onboardingStatus !== OnboardingStatus.SUBMITTED) {
        throw new ConflictException('Hồ sơ phải ở trạng thái chờ duyệt trước khi đặt lịch cho lượt xét duyệt hiện tại.');
      }
      if (profile.reviewMode === 'online') throw new ForbiddenException('Hồ sơ đang được xét duyệt trực tuyến.');
      // Khóa trụ sở để hai thợ không cùng chiếm lượt cuối.
      const office = await manager.getRepository(VisitOffice).findOne({ where: { id: dto.officeId, isActive: true }, lock: { mode: 'pessimistic_write' } });
      if (!office) throw new NotFoundException('Không tìm thấy trụ sở');
      const visits = manager.getRepository(OfficeVisit);
      const lockedVisits = await lockReviewVisits(manager, userId);
      const ownVisits = currentAttemptVisits(profile, lockedVisits);
      if (lockedVisits.some((visit) => visit.status === OfficeVisitStatus.SCHEDULED && !ownVisits.includes(visit))) {
        throw new ConflictException('Có lịch hẹn thuộc lượt xét duyệt trước chưa xử lý. Vui lòng liên hệ quản lý dịch vụ.');
      }
      if (ownVisits.some((visit) => visit.status === OfficeVisitStatus.ATTENDED)) {
        throw new BadRequestException('Bạn đã gặp trực tiếp, hồ sơ đang chờ duyệt.');
      }
      const missed = lockedVisits.filter((visit) => visit.status === OfficeVisitStatus.MISSED).length;
      if (missed >= cfg.maxMissed) {
        throw new ForbiddenException(
          `Bạn đã vắng ${missed} lần.${cfg.supportPhone ? ` Vui lòng liên hệ quản lý dịch vụ qua số ${cfg.supportPhone} để được hỗ trợ.` : ' Vui lòng liên hệ quản lý dịch vụ để được hỗ trợ.'}`,
        );
      }
      const scheduled = ownVisits.filter((visit) => visit.status === OfficeVisitStatus.SCHEDULED);
      if (scheduled.length > 1) throw new ConflictException('Có nhiều lịch hẹn đang chờ xử lý. Vui lòng liên hệ quản lý dịch vụ.');
      for (const prior of scheduled) {
        const cancelled = await visits.update({ id: prior.id, status: OfficeVisitStatus.SCHEDULED }, { status: OfficeVisitStatus.CANCELLED });
        if (cancelled.affected !== 1) throw new ConflictException('Lịch hẹn đã thay đổi. Vui lòng tải lại.');
      }
      const booked = (await visits.find({ where: { officeId: office.id, status: OfficeVisitStatus.SCHEDULED } })).map((v) => v.scheduledAt);
      if (!isBookableSlot(office, at, { now: new Date(), daysAhead: cfg.daysAhead, minNoticeHours: cfg.minNoticeHours, booked })) {
        throw new BadRequestException('Giờ hẹn không hợp lệ hoặc đã hết chỗ. Vui lòng chọn giờ khác.');
      }
      const saved = await visits.save(visits.create({ technicianId: userId, reviewAttemptId: profile.reviewAttemptId ?? null, officeId: office.id, scheduledAt: at, status: OfficeVisitStatus.SCHEDULED }));
      profile.reviewRevision = (profile.reviewRevision ?? 0) + 1;
      await manager.getRepository(TechnicianProfile).save(profile);
      return { ...saved, office };
    });
    void this.notifyManagersOfBooking(userId, result as OfficeVisit).catch((error: unknown) =>
      this.logger.warn(`office visit booking notice failed: ${error instanceof Error ? error.message : String(error)}`));
    void this.emailTechnicianOfBooking(userId, result as OfficeVisit).catch((error: unknown) =>
      this.logger.warn(`office visit booking email failed: ${error instanceof Error ? error.message : String(error)}`));
    return this.view(result as OfficeVisit);
  }

  /** Gửi thợ email xác nhận lịch kèm nhắc mang bản công chứng bằng cấp. Lỗi mail không làm hỏng việc đặt lịch. */
  private async emailTechnicianOfBooking(technicianId: string, visit: OfficeVisit): Promise<void> {
    if (!this.mail) return;
    const technician = await this.visits.manager.findOne(User, { where: { id: technicianId }, select: { id: true, fullName: true, email: true } });
    if (!technician?.email) return;
    await this.mail.sendOfficeVisitBooked(technician.email, {
      officeName: visit.office.name,
      officeAddress: visit.office.address,
      officePhone: visit.office.phone ?? null,
      when: visit.scheduledAt.toLocaleString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh', hour12: false }),
    }, technician.fullName);
  }

  /** Quản lý dịch vụ đang hoạt động nhận thông báo khi có lịch hẹn mới hoặc đổi lịch. */
  private async notifyManagersOfBooking(technicianId: string, visit: OfficeVisit): Promise<void> {
    const manager = this.visits.manager;
    const [technician, recipients] = await Promise.all([
      manager.findOne(User, { where: { id: technicianId }, select: { id: true, fullName: true } }),
      manager.find(User, { where: { role: Role.SERVICE_MANAGER, isActive: true, status: AccountStatus.ACTIVE }, select: { id: true } }),
    ]);
    if (!recipients.length) return;
    const when = visit.scheduledAt.toLocaleString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh', hour12: false });
    await manager.insert(Notification, recipients.map((r) => ({
      userId: r.id,
      title: 'Có lịch hẹn lên trụ sở',
      message: `${technician?.fullName ?? 'Kỹ thuật viên'} hẹn gặp tại ${visit.office.name} lúc ${when}.`,
      type: 'OFFICE_VISIT_BOOKED',
      referenceId: visit.id,
      referenceType: 'technician_office_visit',
      isRead: false,
    })));
  }

  // ── Admin: lịch hẹn ────────────────────────────────────────────────────

  async listVisits(query: QueryOfficeVisitsDto) {
    const qb = this.visits
      .createQueryBuilder('v')
      .leftJoinAndSelect('v.office', 'office')
      .leftJoinAndSelect('v.technician', 'technician')
      .orderBy('v.scheduledAt', 'ASC')
      .take(300);
    if (query.status) qb.andWhere('v.status = :status', { status: query.status });
    if (query.officeId) qb.andWhere('v.officeId = :officeId', { officeId: query.officeId });
    if (query.date) {
      const startUtc = new Date(new Date(`${query.date}T00:00:00Z`).getTime() - VN_OFFSET_MS);
      qb.andWhere('v.scheduledAt >= :from AND v.scheduledAt < :to', { from: startUtc, to: new Date(startUtc.getTime() + 86_400_000) });
    }
    const rows = await qb.getMany();
    return rows.map((v) => ({
      ...this.view(v),
      technicianId: v.technicianId,
      technicianName: v.technician?.fullName ?? '',
      technicianPhone: v.technician?.phoneNumber ?? null,
      note: v.note,
      attendedAt: v.attendedAt?.toISOString() ?? null,
    }));
  }

  private async scheduledVisitOrFail(id: string): Promise<OfficeVisit> {
    const visit = await this.visits.findOne({ where: { id }, relations: ['office'] });
    if (!visit) throw new NotFoundException('Không tìm thấy lịch hẹn');
    if (visit.status !== OfficeVisitStatus.SCHEDULED) throw new ConflictException('Lịch hẹn này đã được xử lý');
    return visit;
  }

  async markAttended(id: string, adminId: string, dto: MarkOfficeVisitDto = {}, _actorRole: Role = Role.ADMIN) {
    const identifiedVisit = await this.scheduledVisitOrFail(id);
    const result = await this.visits.manager.transaction(async (manager) => {
      const reviewer = await lockActiveReviewer(manager, adminId, [Role.SERVICE_MANAGER]);
      const technician = await manager.getRepository(User).findOne({
        where: { id: identifiedVisit.technicianId },
        lock: { mode: 'for_no_key_update' },
      });
      if (!technician || technician.role !== Role.TECHNICIAN) throw new NotFoundException('Technician not found');
      await lockLatestKyc(manager, identifiedVisit.technicianId);
      const profile = await lockTechnicianProfile(manager, identifiedVisit.technicianId);
      if (!profile) throw new NotFoundException('Technician profile not found');
      const visits = await lockReviewVisits(manager, identifiedVisit.technicianId);
      const visit = currentAttemptVisits(profile, visits).find((row) => row.id === id && row.status === OfficeVisitStatus.SCHEDULED);
      if (!visit) throw new ConflictException('Lịch hẹn không thuộc lượt xét duyệt hiện tại hoặc đã được xử lý.');
      const now = new Date();
      const update = await manager.getRepository(OfficeVisit).update(
        { id, status: OfficeVisitStatus.SCHEDULED },
        { status: OfficeVisitStatus.ATTENDED, attendedAt: now, attendedById: adminId, note: dto.note ?? null },
      );
      if (update.affected !== 1) throw new ConflictException('Lịch hẹn đã thay đổi. Vui lòng tải lại.');
      profile.reviewRevision = (profile.reviewRevision ?? 0) + 1;
      await manager.getRepository(TechnicianProfile).save(profile);
      await this.audit.logWithManagerStrict(manager, {
        actorUserId: adminId, actorRole: reviewer.role, action: 'OFFICE_VISIT_ATTENDED', resourceType: 'technician_office_visit', resourceId: id,
        before: { status: visit.status, reviewAttemptId: visit.reviewAttemptId ?? null },
        after: { status: OfficeVisitStatus.ATTENDED, reviewAttemptId: visit.reviewAttemptId ?? null },
      });
      return { id, technicianId: identifiedVisit.technicianId, status: OfficeVisitStatus.ATTENDED };
    });
    void this.notifications?.createNotification({
      userId: result.technicianId,
      title: 'Đã ghi nhận buổi gặp trực tiếp',
      message: 'FixHome đã ghi nhận buổi gặp. Hồ sơ của bạn đang được duyệt, bạn sẽ nhận thông báo khi có kết quả.',
      type: 'OFFICE_VISIT_ATTENDED',
      referenceType: 'technician_office_visit',
      referenceId: id,
    });
    return { id, status: result.status };
  }

  /** Vắng: lần đầu cho đặt lại, đủ `office.max_missed_visits` lần thì khóa đặt lịch và báo số hỗ trợ. */
  async markMissed(id: string, adminId: string | null, dto: MarkOfficeVisitDto = {}, actorRole: Role | null = Role.ADMIN) {
    const identifiedVisit = await this.scheduledVisitOrFail(id);
    const cfg = await this.settings();
    const result = await this.visits.manager.transaction(async (manager) => {
      const reviewer = adminId
        ? await lockActiveReviewer(manager, adminId, [Role.SERVICE_MANAGER])
        : null;
      const technician = await manager.getRepository(User).findOne({
        where: { id: identifiedVisit.technicianId },
        lock: { mode: 'for_no_key_update' },
      });
      if (!technician || technician.role !== Role.TECHNICIAN) throw new NotFoundException('Technician not found');
      await lockLatestKyc(manager, identifiedVisit.technicianId);
      const profile = await lockTechnicianProfile(manager, identifiedVisit.technicianId);
      if (!profile) throw new NotFoundException('Technician profile not found');
      const visits = await lockReviewVisits(manager, identifiedVisit.technicianId);
      const visit = currentAttemptVisits(profile, visits).find((row) => row.id === id && row.status === OfficeVisitStatus.SCHEDULED);
      if (!visit) throw new ConflictException('Lịch hẹn không thuộc lượt xét duyệt hiện tại hoặc đã được xử lý.');
      const priorMissed = visits.filter((row) => row.status === OfficeVisitStatus.MISSED).length;
      const update = await manager.getRepository(OfficeVisit).update(
        { id, status: OfficeVisitStatus.SCHEDULED },
        { status: OfficeVisitStatus.MISSED, note: dto.note ?? null },
      );
      if (update.affected !== 1) throw new ConflictException('Lịch hẹn đã thay đổi. Vui lòng tải lại.');
      profile.reviewRevision = (profile.reviewRevision ?? 0) + 1;
      await manager.getRepository(TechnicianProfile).save(profile);
      const missed = priorMissed + 1;
      const blocked = missed >= cfg.maxMissed;
      await this.audit.logWithManagerStrict(manager, {
        actorUserId: adminId, actorRole: reviewer?.role ?? actorRole, action: 'OFFICE_VISIT_MISSED', resourceType: 'technician_office_visit', resourceId: id,
        before: { status: visit.status, reviewAttemptId: visit.reviewAttemptId ?? null },
        after: { status: OfficeVisitStatus.MISSED, reviewAttemptId: visit.reviewAttemptId ?? null, missed, blocked },
      });
      return { technicianId: identifiedVisit.technicianId, missed, blocked };
    });
    const { missed, blocked } = result;
    void this.notifications?.createNotification({
      userId: result.technicianId,
      title: blocked ? 'Bạn đã vắng buổi hẹn nhiều lần - Liên hệ quản lý dịch vụ' : 'Bạn đã vắng buổi hẹn - Vui lòng đặt lại lịch',
      message: blocked
        ? `Bạn đã vắng ${missed} lần nên chưa đặt lịch được nữa.${cfg.supportPhone ? ` Vui lòng liên hệ quản lý dịch vụ qua số ${cfg.supportPhone} để được hỗ trợ.` : ' Vui lòng liên hệ quản lý dịch vụ để được hỗ trợ.'}`
        : `Bạn đã vắng buổi hẹn. Bạn còn ${cfg.maxMissed - missed} lần đặt lại lịch, vui lòng chọn giờ khác.`,
      type: blocked ? 'OFFICE_VISIT_BLOCKED' : 'OFFICE_VISIT_MISSED',
      referenceType: 'technician_office_visit',
      referenceId: id,
    });
    return { id, status: OfficeVisitStatus.MISSED, missedVisits: missed, blocked };
  }

  /** Sau khi đã hỗ trợ thợ bị khóa: các lượt vắng không còn tính, thợ đặt lại được. */
  async resetMissed(technicianId: string, adminId: string, _actorRole: Role = Role.ADMIN) {
    const cleared = await this.visits.manager.transaction(async (manager) => {
      const reviewer = await lockActiveReviewer(manager, adminId, [Role.SERVICE_MANAGER]);
      const technician = await manager.getRepository(User).findOne({ where: { id: technicianId }, lock: { mode: 'for_no_key_update' } });
      if (!technician || technician.role !== Role.TECHNICIAN) throw new NotFoundException('Technician not found');
      await lockLatestKyc(manager, technicianId);
      const profile = await lockTechnicianProfile(manager, technicianId);
      if (!profile) throw new NotFoundException('Technician profile not found');
      const visits = await lockReviewVisits(manager, technicianId);
      const missedVisits = visits.filter((visit) => visit.status === OfficeVisitStatus.MISSED);
      let count = 0;
      for (const visit of missedVisits) {
        const update = await manager.getRepository(OfficeVisit).update(
          { id: visit.id, status: OfficeVisitStatus.MISSED },
          { status: OfficeVisitStatus.CANCELLED, note: 'Quản lý cho phép đặt lại' },
        );
        if (update.affected !== 1) throw new ConflictException('Lượt vắng đã thay đổi. Vui lòng tải lại.');
        count += 1;
      }
      profile.reviewRevision = (profile.reviewRevision ?? 0) + 1;
      await manager.getRepository(TechnicianProfile).save(profile);
      await this.audit.logWithManagerStrict(manager, {
        actorUserId: adminId, actorRole: reviewer.role, action: 'OFFICE_VISIT_RESET', resourceType: 'technician_profile', resourceId: technicianId,
        before: { cleared: count, reviewAttemptId: profile.reviewAttemptId ?? null },
        after: { reviewAttemptId: profile.reviewAttemptId ?? null },
      });
      return count;
    });
    void this.notifications?.createNotification({
      userId: technicianId,
      title: 'Bạn có thể đặt lại lịch lên trụ sở',
      message: 'FixHome đã cho phép bạn đặt lại lịch gặp trực tiếp. Vui lòng chọn trụ sở và giờ hẹn.',
      type: 'OFFICE_VISIT_RESET',
      referenceType: 'technician_profile',
      referenceId: technicianId,
    });
    return { cleared };
  }

  // ── Tác vụ nền ─────────────────────────────────────────────────────────

  /** Một bước hỏng không làm dừng bước còn lại. */
  async sweep(now = new Date()): Promise<void> {
    for (const [name, step] of [['auto-missed', () => this.sweepMissed(now)], ['reminders', () => this.sweepReminders(now)]] as const) {
      await step().catch((error: unknown) => this.logger.warn(`office visit ${name} failed: ${error instanceof Error ? error.message : String(error)}`));
    }
  }

  /** Lịch quá giờ hẹn `office.auto_missed_grace_minutes` (mặc định 120) mà chưa ai xử lý thì tính là vắng. */
  async sweepMissed(now = new Date()): Promise<number> {
    const grace = await this.config.getInt('office.auto_missed_grace_minutes', 120);
    const overdue = await this.visits.find({
      where: { status: OfficeVisitStatus.SCHEDULED, scheduledAt: LessThan(new Date(now.getTime() - grace * 60_000)) },
      take: 100,
    });
    let done = 0;
    for (const visit of overdue) {
      // Lượt vừa được xử lý tay sẽ ném Conflict, bỏ qua.
      await this.markMissed(visit.id, null, { note: 'Tự ghi nhận: quá giờ hẹn mà chưa được xử lý' }, null)
        .then(() => { done += 1; })
        .catch(() => undefined);
    }
    return done;
  }

  /** Nhắc thợ một lần khi lịch hẹn còn trong 24 giờ tới. */
  async sweepReminders(now = new Date()): Promise<number> {
    const upcoming = await this.visits.find({
      where: { status: OfficeVisitStatus.SCHEDULED, scheduledAt: MoreThan(now) },
      relations: ['office'],
      order: { scheduledAt: 'ASC' },
      take: 200,
    });
    const due = upcoming.filter((v) => v.scheduledAt.getTime() - now.getTime() <= 24 * 3_600_000);
    if (!due.length) return 0;
    const notices = this.visits.manager.getRepository(Notification);
    const sent = await notices.find({ where: { type: 'OFFICE_VISIT_REMINDER', referenceId: In(due.map((v) => v.id)) }, select: { referenceId: true } });
    const already = new Set(sent.map((n) => n.referenceId));
    const fresh = due.filter((v) => !already.has(v.id));
    if (!fresh.length) return 0;
    await notices.insert(fresh.map((v) => ({
      userId: v.technicianId,
      title: 'Nhắc lịch lên trụ sở',
      message: `Bạn có lịch gặp tại ${v.office.name} lúc ${v.scheduledAt.toLocaleString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh', hour12: false })}. Nhớ mang bản công chứng bằng cấp.`,
      type: 'OFFICE_VISIT_REMINDER',
      referenceId: v.id,
      referenceType: 'technician_office_visit',
      isRead: false,
    })));
    return fresh.length;
  }
}
