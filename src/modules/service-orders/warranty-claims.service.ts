import { ForbiddenException, Injectable, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, In, IsNull, Not, Repository } from 'typeorm';
import { BusinessException } from '../../common/exceptions/business.exception';
import { ErrorCodes } from '../../shared/constants/error-codes';
import {
  AccountStatus,
  ServiceOrderStatus,
  WARRANTY_CLAIM_ACTIVE_STATUSES,
  WarrantyClaimStatus,
  WarrantyCustomerPrompt,
  WarrantyStatus,
  WarrantyVisitStatus,
} from '../../shared/enums';
import { User } from '../users/entities/user.entity';
import {
  CreateWarrantyClaimDto,
  RescheduleWarrantyClaimDto,
  RespondWarrantyClaimDto,
  WarrantyClaimViewDto,
} from './dto/warranty-claim.dto';
import { TechnicianAssignment } from './entities/technician-assignment.entity';
import { WarrantyClaim } from './entities/warranty-claim.entity';
import { WarrantyCoverage } from './entities/warranty-coverage.entity';
import { WarrantyVisit } from './entities/warranty-visit.entity';
import { authorizeOrder, type OrderActor } from './order-access';
import { toCustomerClaimView } from './warranty-claim.mapper';
import { PartRecordsService } from './part-records.service';
import { presentCoverages } from './warranty-coverage-status';
import { Booking } from '../bookings/entities/booking.entity';
import { ServiceOrder } from './entities/service-order.entity';
import { WarrantyNotifier } from './warranty-notifier.service';
import { WarrantyVisitProofService } from './warranty-visit-proof.service';
import { WarrantySlotsService } from './warranty-slots.service';
import { BusinessConfigService } from '../system-config/business-config.service';
import { slotWindow } from '../bookings/booking-slots';

@Injectable()
export class WarrantyClaimsService {
  constructor(
    private readonly dataSource: DataSource,
    @InjectRepository(WarrantyClaim)
    private readonly claimRepo: Repository<WarrantyClaim>,
    private readonly notifier: WarrantyNotifier,
    @Optional() private readonly proof?: WarrantyVisitProofService,
    @Optional() private readonly slots?: WarrantySlotsService,
    @Optional() private readonly config?: BusinessConfigService,
    @Optional() private readonly partRecords?: PartRecordsService,
  ) {}

  async create(
    orderId: string,
    dto: CreateWarrantyClaimDto,
    customer: OrderActor,
  ): Promise<WarrantyClaimViewDto> {
    const order = await authorizeOrder(this.dataSource.manager, orderId, customer, 'customer');
    if (order.status !== ServiceOrderStatus.COMPLETED) {
      throw new BusinessException(
        ErrorCodes.ORDER_INVALID_TRANSITION,
        'Chỉ đơn sửa chữa đã hoàn thành mới được yêu cầu bảo hành.',
      );
    }

    const saved = await this.dataSource.transaction('READ COMMITTED', async (manager) => {
      // A claim is for the whole order (the customer does not know what is faulty; the technician names the lines at the inspection).
      // Lock the order, so two requests cannot both open a claim; READ COMMITTED lets a waiter see the winner's claim afterwards.
      await manager.getRepository(ServiceOrder).findOne({ where: { id: orderId }, lock: { mode: 'pessimistic_write' } });
      const now = new Date();
      const inWarranty = (await manager.getRepository(WarrantyCoverage).find({ where: { serviceOrderId: orderId } }))
        .some((c) => c.status !== WarrantyStatus.VOIDED && new Date(c.expiresAt).getTime() > now.getTime());
      if (!inWarranty) {
        throw new BusinessException(ErrorCodes.VALIDATION_FAILED, 'Đơn này không còn hạng mục nào trong thời hạn bảo hành.');
      }

      const claims = manager.getRepository(WarrantyClaim);
      const openClaim = await claims.findOne({
        where: {
          serviceOrderId: orderId,
          status: In([...WARRANTY_CLAIM_ACTIVE_STATUSES]),
        },
      });
      if (openClaim) {
        throw new BusinessException(
          ErrorCodes.CONFLICT,
          'Đơn này đang có một yêu cầu bảo hành chưa xử lý xong.',
        );
      }

      // The technician who did the job handles the claim by default.
      const assignment = await manager.getRepository(TechnicianAssignment).findOne({
        where: { serviceOrderId: orderId },
        order: { assignedAt: 'DESC' },
      });
      // A technician who has since left or been locked cannot take the claim; a manager assigns it.
      const original = assignment?.technicianId
        ? await manager.getRepository(User).findOne({ where: { id: assignment.technicianId, status: AccountStatus.ACTIVE, isActive: true }, select: ['id'] })
        : null;
      // The session is held for the technician from now on: a clash means someone took it a moment ago.
      if (dto.preferredSlot && this.slots) {
        await this.slots.reserve(manager, orderId, original?.id ?? null, dto.preferredDate, dto.preferredSlot);
      }
      return claims.save(claims.create({
        serviceOrderId: orderId,
        preferredDate: dto.preferredDate ?? null,
        preferredSlot: dto.preferredSlot ?? null,
        warrantyCoverageId: null,
        customerId: customer.id,
        technicianId: original?.id ?? null,
        description: dto.description,
        evidenceRefs: dto.evidenceRefs?.length ? dto.evidenceRefs : null,
        status: WarrantyClaimStatus.SUBMITTED,
        submittedAfterExpiry: false,
        submittedAt: now,
      }));
    });

    // WarrantyNotifier is best-effort; notify only after the claim is committed.
    if (!saved.technicianId) {
      await this.notifier.toManagers(
        'Yêu cầu bảo hành chưa có kỹ thuật viên',
        `Kỹ thuật viên của đơn ${order.code} không còn hoạt động. Vui lòng phân công kỹ thuật viên cho yêu cầu bảo hành.`,
        'WARRANTY_REASSIGN_NEEDED',
        orderId, saved.id,
      );
    }
    await this.notifier.toUser(
      saved.technicianId,
      'Yêu cầu bảo hành mới',
      `Khách hàng vừa gửi yêu cầu bảo hành cho đơn ${order.code}. Vui lòng xem chi tiết và phản hồi.`,
      'WARRANTY_CLAIM_SUBMITTED',
      orderId, saved.id,
    );
    return this.viewById(saved.id);
  }

  async list(orderId: string, actor: OrderActor): Promise<WarrantyClaimViewDto[]> {
    await authorizeOrder(this.dataSource.manager, orderId, actor);
    const claims = await this.claimRepo.find({
      where: { serviceOrderId: orderId },
      relations: ['technician'],
      order: { submittedAt: 'DESC' },
    });
    return this.customerViews(claims);
  }

  async tracking(claimId: string, customer: OrderActor): Promise<{
    technicianLocation: { lat: number; lng: number; updatedAt: string | null } | null;
    destination: { lat: number; lng: number } | null;
  }> {
    const claim = await this.claimRepo.findOne({ where: { id: claimId } });
    if (!claim || claim.customerId !== customer.id) {
      throw new BusinessException(ErrorCodes.NOT_FOUND, 'Không tìm thấy yêu cầu bảo hành.');
    }
    const visits = await this.latestVisits([claim.id]);
    const visit = visits.get(claim.id) ?? null;
    return {
      technicianLocation: this.proof ? this.proof.trackingOf(visit, claim) : null,
      destination: this.proof ? await this.proof.siteOf(claim.serviceOrderId) : null,
    };
  }

  /**
   * The customer's warranties page: coverages and claims of several of their own orders in one read
   * (the page used to ask two endpoints per order). Each order comes back exactly as
   * GET /service-orders/:id/warranties and GET /service-orders/:id/warranty-claims return it; an id that
   * is not one of this customer's orders is refused, as those endpoints refuse it.
   */
  async customerWarranties(orderIds: string[], customer: OrderActor) {
    const ids = [...new Set(orderIds.map(id => id.toLowerCase()))];
    if (!ids.length) return [];
    const manager = this.dataSource.manager;
    const owned = await manager.createQueryBuilder(ServiceOrder, 'o')
      .innerJoin(Booking, 'b', 'b.id = o.bookingId AND b.customerId = :customerId', { customerId: customer.id })
      .where('o.id IN (:...ids)', { ids }).select('o.id', 'id').getRawMany<{ id: string }>();
    if (owned.length !== ids.length) throw new ForbiddenException('Order not found or access denied');
    const [coverages, claims] = await Promise.all([
      manager.find(WarrantyCoverage, { where: { serviceOrderId: In(ids) }, order: { expiresAt: 'ASC' } }),
      this.claimRepo.find({ where: { serviceOrderId: In(ids) }, relations: ['technician'], order: { submittedAt: 'DESC' } }),
    ]);
    const [views, claimViews] = await Promise.all([presentCoverages(manager, coverages), this.customerViews(claims)]);
    return ids.map(orderId => ({
      orderId,
      coverages: views.filter(view => view.serviceOrderId === orderId),
      claims: claimViews.filter(claim => claim.serviceOrderId === orderId),
    }));
  }

  async respond(
    orderId: string,
    claimId: string,
    dto: RespondWarrantyClaimDto,
    customer: OrderActor,
  ): Promise<WarrantyClaimViewDto> {
    const order = await authorizeOrder(this.dataSource.manager, orderId, customer, 'customer');
    const claim = await this.claimRepo.findOne({ where: { id: claimId, serviceOrderId: orderId } });
    if (!claim || claim.customerId !== customer.id) {
      throw new BusinessException(ErrorCodes.NOT_FOUND, 'Không tìm thấy yêu cầu bảo hành.');
    }
    if (claim.status !== WarrantyClaimStatus.AWAITING_CUSTOMER || claim.customerResponse) {
      throw new BusinessException(
        ErrorCodes.CONFLICT,
        'Yêu cầu bảo hành này không còn chờ phản hồi của bạn.',
      );
    }

    const now = new Date();
    if (dto.decision === 'agree') {
      // Agreeing closes the claim the way the question implies; without a known question a manager closes it.
      const prompt = claim.awaitingPrompt;
      const fixed = prompt === WarrantyCustomerPrompt.COMPLETION;
      await this.claimRepo.manager.transaction(async (manager) => {
        const result = await manager.getRepository(WarrantyClaim).update(
          { id: claim.id, status: WarrantyClaimStatus.AWAITING_CUSTOMER, customerResponse: IsNull() },
          prompt
            ? {
                status: fixed ? WarrantyClaimStatus.RESOLVED : WarrantyClaimStatus.REJECTED,
                outcomeCode: fixed ? 'fixed' : 'rejected',
                customerResponse: 'agreed', customerRespondedAt: now,
                awaitingPrompt: null, awaitingSince: null, resolvedAt: now,
              }
            : { customerResponse: 'agreed', customerRespondedAt: now },
        );
        if (result.affected !== 1) {
          throw new BusinessException(ErrorCodes.CONFLICT, 'Yêu cầu bảo hành vừa thay đổi, vui lòng tải lại.');
        }
      });
      if (prompt) {
        await this.notifier.toUser(claim.technicianId, 'Yêu cầu bảo hành đã đóng', 'Khách hàng đã đồng ý, yêu cầu bảo hành đã đóng.', 'WARRANTY_DECISION_MADE', claim.serviceOrderId, claim.id);
      } else {
        await this.notifier.toManagers(
          'Khách hàng đã đồng ý kết quả bảo hành',
          'Khách hàng đã đồng ý với kết quả xử lý. Vui lòng đóng yêu cầu bảo hành.',
          'WARRANTY_CUSTOMER_RESPONSE_NEEDED',
          claim.serviceOrderId, claim.id,
        );
      }
    } else {
      const result = await this.claimRepo.update(
        { id: claim.id, status: WarrantyClaimStatus.AWAITING_CUSTOMER, customerResponse: IsNull() },
        { status: WarrantyClaimStatus.DISPUTED, customerResponse: 'disputed', customerRespondedAt: now, customerResponseNote: dto.note as string },
      );
      if (result.affected !== 1) {
        throw new BusinessException(ErrorCodes.CONFLICT, 'Yêu cầu bảo hành vừa thay đổi, vui lòng tải lại.');
      }
      await this.notifier.toManagers(
        'Khách hàng khiếu nại kết quả bảo hành',
        'Khách hàng không đồng ý với kết quả bảo hành. Vui lòng xem lý do và xử lý yêu cầu.',
        'WARRANTY_CUSTOMER_RESPONSE_NEEDED',
        claim.serviceOrderId, claim.id,
      );
    }
    return this.viewById(claim.id);
  }

  /** The customer withdraws a claim nobody has started on yet. */
  async cancel(orderId: string, claimId: string, customer: OrderActor): Promise<WarrantyClaimViewDto> {
    await authorizeOrder(this.dataSource.manager, orderId, customer, 'customer');
    const claim = await this.claimRepo.findOne({ where: { id: claimId, serviceOrderId: orderId } });
    if (!claim || claim.customerId !== customer.id) {
      throw new BusinessException(ErrorCodes.NOT_FOUND, 'Không tìm thấy yêu cầu bảo hành.');
    }
    // Up to the moment the technician sets out: after that he is on his way and the visit stands.
    const visit = claim.status === WarrantyClaimStatus.ACCEPTED ? (await this.latestVisits([claim.id])).get(claim.id) : undefined;
    if (claim.status === WarrantyClaimStatus.ACCEPTED && (!visit || visit.status !== WarrantyVisitStatus.SCHEDULED || visit.enRouteAt)) {
      throw new BusinessException(ErrorCodes.CONFLICT, 'Kỹ thuật viên đã xuất phát, không thể hủy yêu cầu.');
    }
    const closed = {
      status: WarrantyClaimStatus.REJECTED, outcomeCode: 'rejected' as const, resolutionNotes: 'Khách hàng đã hủy yêu cầu.', resolvedAt: new Date(),
      declineReview: null, customerSlotRequired: false, awaitingSince: null,
    };
    const affected = visit
      ? await this.dataSource.transaction(async (manager) => {
        const result = await manager.getRepository(WarrantyClaim).update({ id: claim.id, status: WarrantyClaimStatus.ACCEPTED }, closed);
        if (result.affected === 1) {
          const cancelled = await manager.getRepository(WarrantyVisit).update({ id: visit.id, status: WarrantyVisitStatus.SCHEDULED, enRouteAt: IsNull() }, { status: WarrantyVisitStatus.CANCELLED });
          if (cancelled.affected !== 1) throw new BusinessException(ErrorCodes.CONFLICT, 'Kỹ thuật viên đã xuất phát, không thể hủy yêu cầu.');
        }
        return result.affected;
      })
      : (await this.claimRepo.update({ id: claim.id, status: WarrantyClaimStatus.SUBMITTED }, closed)).affected;
    if (affected !== 1) {
      throw new BusinessException(ErrorCodes.CONFLICT, 'Yêu cầu bảo hành đã được tiếp nhận, không thể hủy.');
    }
    await this.notifier.toUser(claim.technicianId, 'Yêu cầu bảo hành đã hủy', 'Khách hàng đã hủy yêu cầu bảo hành.', 'WARRANTY_DECISION_MADE', claim.serviceOrderId, claim.id);
    return this.viewById(claim.id);
  }

  private async viewById(id: string): Promise<WarrantyClaimViewDto> {
    const claim = await this.claimRepo.findOneOrFail({ where: { id }, relations: ['technician'] });
    return (await this.customerViews([claim]))[0];
  }

  /** Every customer-facing list and detail goes through here, so they always show a claim the same way. */
  private async customerViews(claims: WarrantyClaim[]): Promise<WarrantyClaimViewDto[]> {
    if (!claims.length) return [];
    const visits = await this.latestVisits(claims.map((claim) => claim.id));
    const proofs = this.proof ? await this.proof.customerProofsOf(claims, visits) : new Map();
    const orderIds = [...new Set(claims.map((claim) => claim.serviceOrderId))];
    const [parts, replaced, max, hours] = await Promise.all([
      this.partRecords?.installedByOrder(orderIds), this.partRecords?.replacedByOrder(orderIds), this.maxReschedules(),
      this.config ? this.config.getInt('warranty.customer_response_hours', 72) : 72,
    ]);
    return claims.map((claim) => ({
      ...toCustomerClaimView(claim, visits.get(claim.id), proofs.get(claim.id), parts?.get(claim.serviceOrderId) ?? [], replaced?.get(claim.serviceOrderId) ?? []),
      canReschedule: this.canReschedule(claim, visits.get(claim.id), max),
      handoverCount: claim.handoverCount ?? 0,
      unfixableReview: !!claim.unfixableReportedAt && claim.status === WarrantyClaimStatus.IN_PROGRESS,
      customerResponseDeadline: claim.status === WarrantyClaimStatus.AWAITING_CUSTOMER && !claim.customerResponse && claim.awaitingSince
        ? new Date(new Date(claim.awaitingSince).getTime() + hours * 3_600_000) : null,
    }));
  }

  private async maxReschedules(): Promise<number> {
    return this.config ? this.config.getInt('warranty.customer_reschedule.max_count', 1) : 1;
  }

  /** The customer may move a visit the technician has not set out for yet, a limited number of times. */
  private canReschedule(claim: WarrantyClaim, visit: WarrantyVisit | undefined | null, max: number): boolean {
    // A manager accepted the technician's reason: the customer picks again, outside the limit.
    if (claim.customerSlotRequired) return claim.status === WarrantyClaimStatus.SUBMITTED;
    if (!claim.preferredSlot || claim.customerRescheduleCount >= max) return false;
    if (claim.status === WarrantyClaimStatus.SUBMITTED) return true;
    return claim.status === WarrantyClaimStatus.ACCEPTED && !!visit && visit.status === WarrantyVisitStatus.SCHEDULED && !visit.enRouteAt;
  }

  /** One claim of the customer, with the order it is about (the warranty page opens on it). */
  async get(claimId: string, customer: OrderActor): Promise<WarrantyClaimViewDto> {
    const claim = await this.claimRepo.findOne({ where: { id: claimId } });
    if (!claim || claim.customerId !== customer.id) {
      throw new BusinessException(ErrorCodes.NOT_FOUND, 'Không tìm thấy yêu cầu bảo hành.');
    }
    const order = await this.claimRepo.manager.findOneBy(ServiceOrder, { id: claim.serviceOrderId });
    const booking = order ? await this.claimRepo.manager.findOneBy(Booking, { id: order.bookingId }) : null;
    return { ...(await this.viewById(claim.id)), order: order ? { id: order.id, code: order.code, serviceName: booking?.serviceNameSnapshot ?? '' } : null };
  }

  /** Free and busy sessions of the technician who did the job, same shape as a booking's calendar. */
  async availableSlots(orderId: string, customer: OrderActor, days: number, excludeClaimId?: string) {
    if (!this.slots) throw new BusinessException(ErrorCodes.NOT_FOUND, 'Không tìm thấy lịch.');
    return this.slots.availableSessions(orderId, customer, days, excludeClaimId);
  }

  /** The customer moves the visit to another free session; the held session follows. */
  async customerReschedule(claimId: string, dto: RescheduleWarrantyClaimDto, customer: OrderActor): Promise<WarrantyClaimViewDto> {
    const claim = await this.claimRepo.findOne({ where: { id: claimId } });
    if (!claim || claim.customerId !== customer.id) {
      throw new BusinessException(ErrorCodes.NOT_FOUND, 'Không tìm thấy yêu cầu bảo hành.');
    }
    const visit = (await this.latestVisits([claim.id])).get(claim.id);
    const max = await this.maxReschedules();
    if (!this.canReschedule(claim, visit, max)) {
      throw new BusinessException(ErrorCodes.CONFLICT, claim.customerRescheduleCount >= max ? 'Bạn đã hết lượt đổi lịch bảo hành.' : 'Không thể đổi lịch ở trạng thái này.');
    }
    const window = slotWindow(dto.date, dto.slot);
    if (!window || !this.slots) throw new BusinessException(ErrorCodes.VALIDATION_FAILED, 'Ngày hẹn không hợp lệ');
    const scheduledAt = new Date(Math.max(window.start.getTime(), Date.now() + 10 * 60_000));
    const free = claim.customerSlotRequired; // the visit was cancelled by the manager's verdict; nothing to move, no lượt consumed
    await this.dataSource.transaction('READ COMMITTED', async (manager) => {
      await this.slots!.reserve(manager, claim.serviceOrderId, claim.technicianId, dto.date, dto.slot, claim.id);
      const moved = await manager.getRepository(WarrantyClaim).update(
        { id: claim.id, customerRescheduleCount: claim.customerRescheduleCount, status: claim.status, customerSlotRequired: claim.customerSlotRequired },
        {
          preferredDate: dto.date, preferredSlot: dto.slot, customerSlotRequired: false, ...(free ? { awaitingSince: null, lastReminderAt: null } : {}),
          customerRescheduleCount: free ? claim.customerRescheduleCount : claim.customerRescheduleCount + 1,
        },
      );
      if (moved.affected !== 1) throw new BusinessException(ErrorCodes.CONFLICT, 'Yêu cầu bảo hành vừa thay đổi, vui lòng tải lại.');
      if (visit && !free) {
        const visitMoved = await manager.getRepository(WarrantyVisit).update(
          { id: visit.id, status: WarrantyVisitStatus.SCHEDULED, enRouteAt: IsNull() },
          { scheduledAt },
        );
        if (visitMoved.affected !== 1) throw new BusinessException(ErrorCodes.CONFLICT, 'Kỹ thuật viên đã xuất phát, không thể đổi lịch.');
      }
    });
    await this.notifier.toUser(
      claim.technicianId, free ? 'Khách đã chọn buổi hẹn bảo hành mới' : 'Khách đổi lịch bảo hành',
      free ? 'Khách hàng đã chọn buổi hẹn mới. Vui lòng nhận và xác nhận lịch.' : 'Khách hàng vừa đổi buổi hẹn bảo hành. Vui lòng xem lịch mới.',
      'WARRANTY_RESCHEDULED', claim.serviceOrderId, claim.id,
    );
    return this.viewById(claim.id);
  }

  /** The newest visit per claim, for the customer's view (inspection time and, once decided, the result). */
  private async latestVisits(claimIds: string[]): Promise<Map<string, WarrantyVisit>> {
    if (!claimIds.length) return new Map();
    const visits = await this.claimRepo.manager.find(WarrantyVisit, {
      // A visit a handover or a cancellation ended is not the customer's visit any more: its time and photos are not shown.
      where: { warrantyClaimId: In(claimIds), status: Not(WarrantyVisitStatus.CANCELLED) },
      order: { createdAt: 'ASC' },
    });
    return new Map(visits.map((visit) => [visit.warrantyClaimId, visit]));
  }
}
