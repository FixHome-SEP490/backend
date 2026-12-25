import { snapshotLaborWarranty } from '../service-orders/labor-warranty';
import { Injectable, ForbiddenException, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { customerHighRiskMap } from '../customer-risk/customer-risk';
import { ServiceOrderStateMachine } from '../service-orders/service-order-state-machine';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, EntityManager, Repository } from 'typeorm';
import { withInvitedTechnicians } from './invited-technician';
import { BookingInvitation } from './entities/booking-invitation.entity';
import { BookingInvitationGroup } from './entities/booking-invitation-group.entity';
import { Booking } from './entities/booking.entity';
import { ServiceOrder } from '../service-orders/entities/service-order.entity';
import { TechnicianAssignment } from '../service-orders/entities/technician-assignment.entity';
import { OrderStatusHistory } from '../service-orders/entities/order-status-history.entity';
import { User } from '../users/entities/user.entity';
import { TechnicianProfile } from '../technicians/entities/technician-profile.entity';
import { BusinessException } from '../../common/exceptions/business.exception';
import { ErrorCodes } from '../../shared/constants';
import { InvitationStatus, BookingStatus, ServiceOrderStatus, Role } from '../../shared/enums';
import { BusinessConfigService } from '../system-config/business-config.service';
import { AuditLogService } from '../audit-log/audit-log.service';
import { MessagingService } from '../messaging/messaging.service';
import { NotificationsService } from '../notifications/notifications.service';
import { Optional } from '@nestjs/common';
import { activateNextInvitation, invitationActivatedHook } from './activate-next-invitation';
import { eligibilityErrorCode, technicianEligibility } from './technician-eligibility';
import { groupSiblings, mirrorGroupStatus, refuseLoneGroupedBookingAction, visitDevicesOf } from './visit-group-guard';
import { newOrderCode } from '../service-orders/order-code';
import { startBackgroundJob } from '../../common/background-job';
import { randomUUID } from 'crypto';
import { TechnicianInvitationPreviewDto, toTechnicianInvitationPreview } from './booking-privacy.dto';
import { technicianDistances } from './technician-distance';
import { AcceptGreetingPublisher } from '../messaging/accept-greeting.publisher';
import { checkPendingVisitQuota, lockPendingVisitCustomer } from './pending-visit-quota';
import { technicianGuarantees, UNKNOWN_GUARANTEE } from '../booking-guarantee/booking-guarantee';
import { linkConsentedRebookOrder } from '../support-cases/rebook-consent';
import { invitationContactEnabled } from './invitation-contact.service';
import { notifyHighRiskUnmatched } from './high-risk-unmatched';

type ManualNotice = Parameters<NotificationsService['createNotification']>[0];

@Injectable()
export class InvitationsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(InvitationsService.name);
  private sweepTimer: NodeJS.Timeout | null = null;

  constructor(
    @InjectRepository(BookingInvitation) private readonly invitationRepo: Repository<BookingInvitation>,
    @InjectRepository(Booking) private readonly bookingRepo: Repository<Booking>,
    private readonly dataSource: DataSource,
    private readonly configService: BusinessConfigService,
    private readonly auditLogService: AuditLogService,
    private readonly messagingService: MessagingService,
    @Optional() private readonly notificationsService?: NotificationsService,
    @Optional() private readonly acceptGreeting?: AcceptGreetingPublisher,
  ) {}

  onModuleInit(): void {
    this.sweepTimer = startBackgroundJob('matching sweep', this.logger, () => this.sweepMatching());
  }

  onModuleDestroy(): void {
    if (this.sweepTimer) clearInterval(this.sweepTimer);
  }

  /**
   * #33: an expired invitation used to move on only when someone opened a
   * screen, so a booking whose customer left the matching page stood still.
   * Every minute, each matching booking whose current invitation has expired,
   * or that has a technician on standby and nobody invited, is advanced.
   */
  async sweepMatching(): Promise<void> {
    const rows: Array<{ bookingId: string }> = await this.dataSource.query(
      `SELECT DISTINCT i.booking_id AS "bookingId"
         FROM booking_invitations i
         JOIN bookings b ON b.id = i.booking_id
        WHERE b.status = $1
          AND ((i.status = $2 AND i.expires_at <= now())
            OR (i.status = $3 AND NOT EXISTS (
                  SELECT 1 FROM booking_invitations p WHERE p.booking_id = i.booking_id AND p.status = $2)))`,
      [BookingStatus.MATCHING, InvitationStatus.PENDING, InvitationStatus.STANDBY],
    );
    for (const { bookingId } of rows) {
      try {
        await this.refreshMatching(bookingId);
      } catch (error) {
        this.logger.warn(`matching sweep skipped booking ${bookingId}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    // Invitations activated on paths outside this service (a rematch after a withdrawal) or
    // waiting when the technician switched "tự nhận việc" on.
    const waiting: Array<{ bookingId: string }> = await this.dataSource.query(
      `SELECT DISTINCT i.booking_id AS "bookingId"
         FROM booking_invitations i
         JOIN bookings b ON b.id = i.booking_id
         JOIN technician_profiles tp ON tp.user_id = i.technician_id
        WHERE b.status = $1 AND i.status = $2 AND i.expires_at > now() AND i.manual_accept_only IS FALSE AND tp.auto_accept_invitations`,
      [BookingStatus.MATCHING, InvitationStatus.PENDING],
    );
    for (const { bookingId } of waiting) await this.autoAcceptPending(bookingId);
    await this.closeUnsentPastWindow();
    // "SM hỗ trợ khách có nhãn rủi ro": tell the dispatching managers once about a high-risk request left without a technician.
    try {
      await notifyHighRiskUnmatched(this.dataSource);
    } catch (error) {
      this.logger.warn(`high-risk unmatched notice skipped: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * A request no technician was ever sent (no one was found, the customer left) used to hang in
   * "Chờ kỹ thuật viên" until the customer cancelled it by hand. Once its time window is over
   * (or a day has passed when it has none) it is closed and the customer told, in one statement.
   */
  async closeUnsentPastWindow(): Promise<number> {
    const rows: Array<{ id: string }> = await this.dataSource.query(
      `WITH closed AS (
         UPDATE bookings b SET status = $2, updated_at = now()
          WHERE b.status = $1
            AND COALESCE(b.preferred_end_at, b.created_at + interval '1 day') < now()
            AND NOT EXISTS (SELECT 1 FROM booking_invitations i WHERE i.booking_id = b.id AND i.status IN ($3, $4))
          RETURNING b.id, b.customer_id, b.service_name_snapshot, b.visit_group_id
       ), lead AS (
         SELECT DISTINCT ON (COALESCE(visit_group_id, id)) * FROM closed ORDER BY COALESCE(visit_group_id, id), id
       ), told AS (
         INSERT INTO notifications (user_id, title, message, type, is_read, reference_id, reference_type)
         SELECT customer_id, 'Yêu cầu sửa chữa đã tự đóng',
                'Đã qua khung giờ hẹn mà chưa có kỹ thuật viên nhận' || COALESCE(' yêu cầu ' || service_name_snapshot, '') || '. Bạn có thể đặt lại với khung giờ khác.',
                'BOOKING_CLOSED', false, id, 'BOOKING'
           FROM lead
       )
       SELECT id FROM closed`,
      [BookingStatus.SUBMITTED, BookingStatus.CLOSED, InvitationStatus.PENDING, InvitationStatus.STANDBY],
    );
    if (rows.length) this.logger.log(`closed ${rows.length} unsent request(s) past their window`);
    return rows.length;
  }

  /**
   * "Tự nhận việc" (PO 10/10/2026): the pending invitation of a booking is accepted for its
   * technician when they switched it on, through the same respond() as their own Accept, so
   * every rule of accepting applies. When it cannot be accepted (a clash, no longer eligible)
   * the invitation stays with the technician to answer by hand. Called after the transaction
   * that activated the invitation has committed.
   */
  async autoAcceptPending(bookingId: string): Promise<boolean> {
    const rows: Array<{ id: string; technicianId: string }> = await this.dataSource.query(
      `SELECT i.id, i.technician_id AS "technicianId"
         FROM booking_invitations i
         JOIN technician_profiles tp ON tp.user_id = i.technician_id
        WHERE i.booking_id = $1 AND i.status = $2 AND i.expires_at > now() AND i.manual_accept_only IS FALSE AND tp.auto_accept_invitations`,
      [bookingId, InvitationStatus.PENDING],
    );
    let accepted = false;
    for (const row of rows) {
      try {
        const { serviceOrder } = await this.respond(row.id, 'ACCEPT', { id: row.technicianId, role: Role.TECHNICIAN }, { auto: true });
        accepted ||= !!serviceOrder;
        if (serviceOrder && this.notificationsService) {
          await this.notificationsService.createNotification({
            userId: row.technicianId,
            title: 'Đã tự nhận đơn mới',
            message: `Hệ thống đã nhận đơn #${serviceOrder.code} cho bạn theo chế độ tự nhận việc. Xem lịch hẹn và chuẩn bị đi làm nhé.`,
            type: 'INVITATION_AUTO_ACCEPTED',
            referenceId: serviceOrder.id,
            referenceType: 'SERVICE_ORDER',
          }).catch(() => undefined);
        }
      } catch (error) {
        this.logger.warn(`auto-accept left invitation ${row.id} to the technician: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return accepted;
  }

  /**
   * `asVisit`: the visit-group endpoint shortlists on the lead booking of a visit
   * (PO 21/10/2026); the booking endpoint never may, so a device is not matched alone.
   */
  async createShortlist(bookingId: string, technicianIds: string[], customer: { id: string; role: string }, opts: { asVisit?: boolean } = {}): Promise<BookingInvitation[]> {
    const invitations = await this.openShortlist(bookingId, technicianIds, customer, opts);
    const current = await this.autoAcceptPending(bookingId)
      ? await this.invitationRepo.find({ where: { bookingId }, order: { priorityOrder: 'ASC' } }) : invitations;
    // FH-08: the customer reads back whom they invited, for one booking and for a visit.
    return withInvitedTechnicians(this.dataSource.manager, current);
  }

  private async openShortlist(bookingId: string, technicianIds: string[], customer: { id: string; role: string }, opts: { asVisit?: boolean } = {}): Promise<BookingInvitation[]> {
    if (customer.role !== Role.CUSTOMER) throw new ForbiddenException('Customer role required');
    if (!Array.isArray(technicianIds) || technicianIds.length < 1 || technicianIds.length > 2 || new Set(technicianIds).size !== technicianIds.length) throw new BusinessException(ErrorCodes.SHORTLIST_LIMIT_EXCEEDED, 'Select 1 or 2 distinct technicians in priority order');
    const notices: ManualNotice[] = [];
    const result = await this.dataSource.transaction(async manager => {
      await lockPendingVisitCustomer(manager, customer.id);
      const booking = await manager.findOne(Booking, { where: { id: bookingId, customerId: customer.id }, lock: { mode: 'pessimistic_write' } });
      if (!booking) throw new ForbiddenException('Booking not found');
      if (!opts.asVisit) refuseLoneGroupedBookingAction(booking);
      if (![BookingStatus.SUBMITTED, BookingStatus.MATCHING, BookingStatus.CLOSED].includes(booking.status)) throw new BusinessException(ErrorCodes.ORDER_INVALID_TRANSITION, 'Booking cannot be shortlisted');
      // The lead booking's lock guards the whole visit; the other devices follow its status.
      const siblings = await groupSiblings(manager, booking, true);
      if (siblings.some(sibling => ![BookingStatus.SUBMITTED, BookingStatus.MATCHING, BookingStatus.CLOSED].includes(sibling.status))) throw new BusinessException(ErrorCodes.ORDER_INVALID_TRANSITION, 'Booking cannot be shortlisted');
      if ([booking, ...siblings].some(b => b.preferredEndAt && b.preferredEndAt > new Date())) {
        await checkPendingVisitQuota(manager, customer.id, booking.visitGroupId ?? booking.id);
      }
      const existing = await manager.findOneBy(ServiceOrder, { bookingId });
      if (existing && (![ServiceOrderStatus.ACCEPTED, ServiceOrderStatus.EN_ROUTE].includes(existing.status) || await manager.count(TechnicianAssignment, { where: { serviceOrderId: existing.id, isActive: true } }))) throw new BusinessException(ErrorCodes.ORDER_INVALID_TRANSITION, 'Order already has an active technician');
      const previous = await manager.find(BookingInvitation, { where: { bookingId } });
      if (previous.some(i => [InvitationStatus.PENDING, InvitationStatus.STANDBY].includes(i.status))) throw new BusinessException(ErrorCodes.CONFLICT, 'Current matching round is still active');
      for (const id of technicianIds) {
        const eligibility = await technicianEligibility(manager, id, booking);
        if (!eligibility.eligible) throw new BusinessException(eligibilityErrorCode(eligibility.reason), eligibility.reason!);
      }
      const offset = Math.max(0, ...previous.map(i => i.priorityOrder));
      const group = manager.create(BookingInvitationGroup, { id: randomUUID(), bookingId });
      await manager.save(group);
      const invitations = technicianIds.map((technicianId, i) => manager.create(BookingInvitation, { groupId: group.id, bookingId, technicianId, priorityOrder: offset + i + 1, status: InvitationStatus.STANDBY, invitedAt: new Date(), expiresAt: null }));
      await manager.save(invitations);
      booking.status = BookingStatus.MATCHING;
      await manager.save(booking);
      await mirrorGroupStatus(manager, booking, BookingStatus.MATCHING);
      await this.activateNext(manager, booking, notices);
      await this.auditLogService.logWithManager(manager, { actorUserId: customer.id, actorRole: customer.role, action: 'SHORTLIST_CREATE', resourceType: 'booking', resourceId: bookingId, after: { technicianIds } });
      return manager.find(BookingInvitation, { where: { bookingId }, order: { priorityOrder: 'ASC' } });
    });
    this.sendNotices(notices);
    return result;
  }

  /** Request-time expiration: customer matching poll and technician inbox both advance the queue. */
  async refreshMatching(bookingId: string): Promise<void> {
    const notices: ManualNotice[] = [];
    await this.dataSource.transaction(async manager => {
      const booking = await manager.findOne(Booking, { where: { id: bookingId }, lock: { mode: 'pessimistic_write' } });
      if (!booking || booking.status !== BookingStatus.MATCHING) return;
      const pending = await manager.find(BookingInvitation, { where: { bookingId, status: InvitationStatus.PENDING } });
      const now = new Date();
      let hasActive = false;
      for (const invitation of pending) {
        if (invitation.expiresAt && invitation.expiresAt > now) {
          hasActive = true;
          continue;
        }
        await manager.update(BookingInvitation, invitation.id, { status: InvitationStatus.EXPIRED, respondedAt: now });
      }
      if (hasActive) return;
      await this.activateNext(manager, booking, notices);
    });
    this.sendNotices(notices);
    await this.autoAcceptPending(bookingId);
  }

  async getMyInvitations(technicianId: string): Promise<TechnicianInvitationPreviewDto[]> {
    const awaiting = await this.invitationRepo.find({ where: [{ technicianId, status: InvitationStatus.PENDING }, { technicianId, status: InvitationStatus.STANDBY }] });
    for (const bookingId of new Set(awaiting.map(i => i.bookingId))) await this.refreshMatching(bookingId);
    const invitations = await this.invitationRepo.find({
      where: { technicianId, status: InvitationStatus.PENDING },
      // Photos and videos come too (PO 18/10/2026); a separate query keeps the rows from multiplying.
      relations: ['booking', 'booking.media'],
      relationLoadStrategy: 'query',
      order: { invitedAt: 'DESC' },
    });
    const now = new Date();
    const live = invitations.filter(invitation =>
      invitation.booking &&
      invitation.booking.status === BookingStatus.MATCHING &&
      invitation.status === InvitationStatus.PENDING &&
      invitation.expiresAt != null &&
      invitation.expiresAt > now,
    );
    const distances = await technicianDistances(this.dataSource.manager, technicianId, live.map(i => i.booking));
    const devices = await visitDevicesOf(this.dataSource.manager, live.map(i => i.booking));
    // PO 24/12/2026: one batch for every customer on the list; a failure reads as false.
    const risk = await customerHighRiskMap(this.dataSource.manager, live.map(i => i.booking.customerId));
    const guarantees = await technicianGuarantees(this.dataSource.manager, live.map(i => i.booking));
    const contactAvailable = await invitationContactEnabled(this.configService);
    return live.map(invitation => toTechnicianInvitationPreview(invitation, {
      distanceKm: distances.get(invitation.bookingId) ?? null,
      visitDevices: devices.get(invitation.bookingId),
      customerHighRisk: risk.get(invitation.booking.customerId) === true,
      guarantee: guarantees.get(invitation.booking.id) ?? UNKNOWN_GUARANTEE,
      contactAvailable,
    }));
  }

  async respond(invitationId: string, action: 'ACCEPT' | 'DECLINE', technician: { id: string; role: string }, opts: { auto?: boolean } = {}): Promise<{ invitation: BookingInvitation; serviceOrder?: ServiceOrder }> {
    if (technician.role !== Role.TECHNICIAN) throw new ForbiddenException('Technician role required');
    if (!['ACCEPT', 'DECLINE'].includes(action)) throw new BusinessException(ErrorCodes.VALIDATION_FAILED, 'Invalid invitation action');
    const ref = await this.invitationRepo.findOneBy({ id: invitationId, technicianId: technician.id });
    if (!ref) throw new ForbiddenException('Invitation not found');
    if (action === 'ACCEPT' && (await this.configService.getInt('auth.require_phone_verified', 0)) === 1) {
      const [row] = await this.dataSource.query('SELECT is_phone_verified AS "ok" FROM users WHERE id = $1', [technician.id]);
      if (!row?.ok) throw new BusinessException(ErrorCodes.PHONE_NOT_VERIFIED, 'Vui lòng xác thực số điện thoại trong hồ sơ trước khi nhận việc');
    }
    let accepted: { bookingId: string; serviceOrderId: string; orderCode: string } | null = null;
    const notices: ManualNotice[] = [];
    const outcome = await this.dataSource.transaction(async manager => {
      // All matching commands lock Booking first; User lock serializes Accept across bookings.
      const booking = await manager.findOne(Booking, { where: { id: ref.bookingId }, lock: { mode: 'pessimistic_write' } });
      if (!booking) throw new ForbiddenException('Booking not found');
      const invitation = await manager.findOneByOrFail(BookingInvitation, { id: invitationId, technicianId: technician.id });
      if (opts?.auto === true && invitation.manualAcceptOnly === true) {
        throw new BusinessException(
          ErrorCodes.CONFLICT,
          'This invitation requires the technician to respond manually',
        );
      }
      if (invitation.status === InvitationStatus.ACCEPTED && action === 'ACCEPT') {
        // An ACCEPTED invitation is historical; only the still-assigned winner
        // may replay Accept and receive the order (which carries location data).
        const existingOrder = await manager.findOneBy(ServiceOrder, { bookingId: booking.id });
        if (!existingOrder || booking.status !== BookingStatus.MATCHED ||
            existingOrder.status === ServiceOrderStatus.CANCELLED ||
            !await manager.findOneBy(TechnicianAssignment, {
              serviceOrderId: existingOrder.id, technicianId: technician.id, isActive: true,
            })) {
          throw new BusinessException(ErrorCodes.INVITATION_ALREADY_TAKEN, 'Invitation is no longer assigned to this technician');
        }
        return { invitation, serviceOrder: existingOrder };
      }
      if (invitation.status === InvitationStatus.DECLINED && action === 'DECLINE') return { invitation };
      if (booking.status !== BookingStatus.MATCHING || invitation.status !== InvitationStatus.PENDING) throw new BusinessException(ErrorCodes.INVITATION_ALREADY_TAKEN, 'Invitation is no longer active');
      if (!invitation.expiresAt || invitation.expiresAt <= new Date()) {
        await manager.update(BookingInvitation, invitation.id, { status: InvitationStatus.EXPIRED, respondedAt: new Date() });
        await this.activateNext(manager, booking, notices);
        return { expired: true as const };
      }
      if (action === 'DECLINE') {
        invitation.status = InvitationStatus.DECLINED;
        invitation.respondedAt = new Date();
        await manager.save(invitation);
        await this.activateNext(manager, booking, notices);
        // Still searching (the exhausted case has its own notice in activateNext): tell the customer the next technician was invited.
        if (booking.customerId && (await manager.findOneBy(Booking, { id: booking.id }))?.status === BookingStatus.MATCHING) {
          notices.push({
            userId: booking.customerId,
            title: 'Một kỹ thuật viên đã từ chối',
            message: 'Kỹ thuật viên bạn chọn đã từ chối lời mời. FixHome đã mời kỹ thuật viên tiếp theo trong danh sách của bạn.',
            type: 'INVITATION_DECLINED',
            referenceId: booking.id,
            referenceType: 'BOOKING',
          });
        }
        return { invitation };
      }
      await manager.findOne(User, { where: { id: technician.id }, lock: { mode: 'pessimistic_write' } });
      if (invitation.expiresAt <= new Date()) {
        await manager.update(BookingInvitation, invitation.id, { status: InvitationStatus.EXPIRED, respondedAt: new Date() });
        await this.activateNext(manager, booking, notices);
        return { expired: true as const };
      }
      // Existing, still-valid PENDING invitation may be accepted after pause; all other guards still apply.
      // For a visit of several devices this also asks for every device's skill.
      const eligibility = await technicianEligibility(manager, technician.id, booking, undefined, { allowPausedExistingInvitation: true });
      if (!eligibility.eligible) throw new BusinessException(eligibilityErrorCode(eligibility.reason), eligibility.reason!);
      // One technician takes the whole visit (PO 21/10/2026): every device gets its
      // order in this transaction, or none does.
      const siblings = await groupSiblings(manager, booking, true);
      if (siblings.some(sibling => sibling.status !== BookingStatus.MATCHING)) throw new BusinessException(ErrorCodes.INVITATION_ALREADY_TAKEN, 'Visit is no longer open');
      const now = new Date();
      const { serviceOrder, code } = await this.assignOrder(manager, booking, technician, now, opts);
      const siblingOrders: ServiceOrder[] = [];
      for (const sibling of siblings) siblingOrders.push((await this.assignOrder(manager, sibling, technician, now, opts)).serviceOrder);
      invitation.status = InvitationStatus.ACCEPTED;
      invitation.respondedAt = now;
      await manager.save(invitation);
      await manager.createQueryBuilder().update(BookingInvitation).set({ status: InvitationStatus.CANCELLED, respondedAt: now }).where('booking_id = :bookingId AND id != :id AND status IN (:...statuses)', { bookingId: booking.id, id: invitation.id, statuses: [InvitationStatus.PENDING, InvitationStatus.STANDBY] }).execute();
      // Spec 8.6: the accepted thread follows the ServiceOrder; the threads with
      // the technicians who were passed over become read-only, never deleted.
      await this.messagingService.ensureConversation(manager, booking, technician.id);
      await this.messagingService.attachToServiceOrder(manager, booking.id, technician.id, serviceOrder.id);
      await manager.update(TechnicianProfile, { userId: technician.id }, { priorityBoostUntil: null });
      await this.auditLogService.logWithManager(manager, { actorUserId: technician.id, actorRole: technician.role, action: 'INVITATION_ACCEPT', resourceType: 'booking_invitation', resourceId: invitation.id, after: { serviceOrderId: serviceOrder.id, code, ...(siblingOrders.length ? { visitGroupId: booking.visitGroupId, visitOrderIds: siblingOrders.map(order => order.id) } : {}), ...(opts.auto ? { autoAccepted: true } : {}) } });
      if (booking.customerId) {
        notices.push({
          userId: booking.customerId,
          title: 'Đã có Kỹ thuật viên nhận đơn!',
          message: `Kỹ thuật viên đã đồng ý tiếp nhận đơn hàng #${code}. Kỹ thuật viên sẽ di chuyển và liên hệ với bạn theo đúng lịch hẹn.`,
          type: 'TECHNICIAN_ASSIGNED',
          referenceId: serviceOrder.id,
          referenceType: 'SERVICE_ORDER',
        });
      }
      accepted = { bookingId: booking.id, serviceOrderId: serviceOrder.id, orderCode: code };
      return { invitation, serviceOrder };
    });
    this.sendNotices(notices);
    // A decline or an expiry handed the booking to the next technician, who may take jobs automatically.
    if (!opts.auto && ('expired' in outcome || action === 'DECLINE')) await this.autoAcceptPending(ref.bookingId);
    if ('expired' in outcome) throw new BusinessException(ErrorCodes.INVITATION_EXPIRED, 'Invitation expired');
    // After commit: the customer hears from the technician who took the job.
    if (accepted) await this.acceptGreeting?.send({ ...(accepted as { bookingId: string; serviceOrderId: string; orderCode: string }), technicianId: technician.id });
    return outcome;
  }

  /**
   * The order of one booking for the technician who accepted: a new one, or the
   * order a withdrawn technician left (#34). The booking becomes MATCHED.
   */
  private async assignOrder(
    manager: EntityManager, booking: Booking, technician: { id: string; role: string }, now: Date, opts: { auto?: boolean },
  ): Promise<{ serviceOrder: ServiceOrder; code: string }> {
    let serviceOrder = await manager.findOneBy(ServiceOrder, { bookingId: booking.id });
    const code = serviceOrder?.code ?? newOrderCode(now);
    const replacement = !!serviceOrder;
    if (serviceOrder && (![ServiceOrderStatus.ACCEPTED, ServiceOrderStatus.EN_ROUTE].includes(serviceOrder.status) || await manager.count(TechnicianAssignment, { where: { serviceOrderId: serviceOrder.id, isActive: true } }))) throw new BusinessException(ErrorCodes.INVITATION_ALREADY_TAKEN, 'Booking already assigned');
    if (serviceOrder && serviceOrder.status === ServiceOrderStatus.EN_ROUTE && ServiceOrderStateMachine.canResetForReplacement(serviceOrder.status)) {
      // #34: the previous technician withdrew on the way; the replacement has
      // not set out, so the order goes back to ACCEPTED instead of inheriting EN_ROUTE.
      await manager.update(ServiceOrder, serviceOrder.id, { status: ServiceOrderStatus.ACCEPTED });
      await manager.insert(OrderStatusHistory, { serviceOrderId: serviceOrder.id, fromStatus: ServiceOrderStatus.EN_ROUTE, toStatus: ServiceOrderStatus.ACCEPTED, actorUserId: technician.id, actorRole: technician.role, reason: 'Replacement technician has not set out yet' });
      serviceOrder.status = ServiceOrderStatus.ACCEPTED;
    }
    if (serviceOrder) {
      // A new technician gets their own departure clock (BRX-063).
      await manager.update(ServiceOrder, serviceOrder.id, { departureWarnedAt: null, scheduledAt: booking.preferredStartAt });
    }
    serviceOrder ??= await manager.save(ServiceOrder, manager.create(ServiceOrder, { bookingId: booking.id, code, status: ServiceOrderStatus.ACCEPTED, scheduledAt: booking.preferredStartAt }));
    await manager.save(TechnicianAssignment, manager.create(TechnicianAssignment, { serviceOrderId: serviceOrder.id, technicianId: technician.id, isActive: true, assignedAt: now }));
    await snapshotLaborWarranty(manager, serviceOrder.id, technician.id, booking.serviceId);
    await manager.insert(OrderStatusHistory, { serviceOrderId: serviceOrder.id, fromStatus: replacement ? serviceOrder.status : null, toStatus: serviceOrder.status, actorUserId: technician.id, actorRole: technician.role, reason: `${replacement ? 'Replacement technician accepted invitation' : 'Technician accepted invitation'}${opts.auto ? ' (tự nhận việc)' : ''}` });
    await manager.update(Booking, booking.id, { status: BookingStatus.MATCHED });
    // B03: a consented rebook's case learns its one new order in this same transaction.
    await linkConsentedRebookOrder(manager, booking.id, serviceOrder.id, technician);
    return { serviceOrder, code };
  }

  async checkTechnicianEligibility(technicianId: string, booking: Booking, manager?: EntityManager) {
    return technicianEligibility(manager ?? this.dataSource.manager, technicianId, booking);
  }

  async inviteNextCandidate(bookingId: string): Promise<BookingInvitation | null> {
    await this.refreshMatching(bookingId);
    return this.invitationRepo.findOneBy({ bookingId, status: InvitationStatus.PENDING });
  }

  /**
   * One customer-confirmed extension for the currently live invitation round.
   * Booking is always locked first, matching Accept/cancel/refreshMatching.
   */
  async extendPendingInvitationGroup(
    bookingId: string,
    customer: { id: string; role: string },
  ): Promise<{
    bookingId: string;
    invitationGroupId: string;
    expiresAt: Date;
    extendedInvitationCount: number;
  }> {
    if (customer.role !== Role.CUSTOMER) throw new ForbiddenException('Customer role required');
    return this.dataSource.transaction(async manager => {
      const booking = await manager.findOne(Booking, {
        where: { id: bookingId, customerId: customer.id },
        lock: { mode: 'pessimistic_write' },
      });
      if (!booking) throw new ForbiddenException('Booking not found');
      if (booking.status !== BookingStatus.MATCHING) {
        throw new BusinessException(ErrorCodes.CONFLICT, 'Booking has no live matching round');
      }
      const now = new Date();
      const preferredEndAt = booking.preferredEndAt;
      if (!(preferredEndAt instanceof Date) || !Number.isFinite(preferredEndAt.getTime()) || preferredEndAt <= now) {
        throw new BusinessException(ErrorCodes.ORDER_INVALID_TRANSITION, 'A valid future preferred arrival window is required');
      }

      const pending = await manager.find(BookingInvitation, {
        where: { bookingId, status: InvitationStatus.PENDING },
      });
      const groupIds = [...new Set(pending.map(invitation => invitation.groupId).filter((id): id is string => !!id))];
      if (pending.length === 0 || groupIds.length !== 1 || pending.some(invitation => !invitation.groupId)) {
        throw new BusinessException(ErrorCodes.CONFLICT, 'No durable live invitation group');
      }
      const invitationGroupId = groupIds[0];
      const group = await manager.findOne(BookingInvitationGroup, {
        where: { id: invitationGroupId, bookingId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!group) throw new BusinessException(ErrorCodes.CONFLICT, 'Invitation group is unavailable');
      if (group.extensionUsedAt) {
        throw new BusinessException(ErrorCodes.CONFLICT, 'Invitation group extension already used');
      }

      if (pending.some(invitation => !invitation.expiresAt || invitation.expiresAt <= now)) {
        throw new BusinessException(ErrorCodes.INVITATION_EXPIRED, 'Invitation group is no longer live');
      }
      const latestCurrentExpiry = Math.max(...pending.map(invitation => invitation.expiresAt!.getTime()));
      const ttlMinutes = await this.configService.getInt('matching.invitation_ttl_minutes', 30);
      const configuredExpiry = new Date(now.getTime() + Math.max(0, ttlMinutes) * 60_000);
      const expiresAt = preferredEndAt < configuredExpiry
        ? preferredEndAt
        : configuredExpiry;
      if (expiresAt.getTime() <= latestCurrentExpiry) {
        throw new BusinessException(ErrorCodes.ORDER_INVALID_TRANSITION, 'Preferred arrival window cannot extend this matching round');
      }

      await manager.createQueryBuilder()
        .update(BookingInvitation)
        .set({ expiresAt })
        .where('booking_id = :bookingId AND group_id = :groupId AND status = :status', {
          bookingId,
          groupId: invitationGroupId,
          status: InvitationStatus.PENDING,
        })
        .execute();
      await manager.update(BookingInvitationGroup, invitationGroupId, { extensionUsedAt: now });
      await this.auditLogService.logWithManager(manager, {
        actorUserId: customer.id,
        actorRole: customer.role,
        action: 'MATCHING_INVITATION_GROUP_EXTEND',
        resourceType: 'booking_invitation_group',
        resourceId: invitationGroupId,
        after: { bookingId, expiresAt: expiresAt.toISOString(), extendedInvitationCount: pending.length },
      });
      return { bookingId, invitationGroupId, expiresAt, extendedInvitationCount: pending.length };
    });
  }

  // Only call this after the transaction resolves, including before returning an expiry error.
  private sendNotices(notices: ManualNotice[]): void {
    for (const notice of notices) void Promise.resolve(this.notificationsService?.createNotification(notice)).catch(() => undefined);
  }

  private async activateNext(manager: EntityManager, booking: Booking, notices: ManualNotice[]): Promise<void> {
    const wasMatching = booking.status === BookingStatus.MATCHING;
    const result = await activateNextInvitation(
      manager,
      booking,
      await this.configService.getInt('matching.invitation_ttl_minutes', 30),
      // Spec 8.6 / CHAT-BR-01: chat opens with the invitation, not with Accept.
      invitationActivatedHook(notice => notices.push(notice), (m, b, t) => this.messagingService.ensureConversation(m, b, t).then(() => undefined)),
    );
    // Nobody left to invite: tell the customer instead of leaving the booking silent.
    const after = await manager.findOneBy(Booking, { id: booking.id });
    if (wasMatching && result.manualRound && after?.status === BookingStatus.SUBMITTED && booking.customerId) {
      notices.push({
        userId: booking.customerId,
        title: 'Đang tiếp tục tìm kỹ thuật viên',
        message: 'Kỹ thuật viên được FixHome gợi ý chưa thể nhận yêu cầu lúc này. Yêu cầu của bạn vẫn đang mở để tiếp tục tìm kỹ thuật viên phù hợp.',
        type: 'BOOKING_MATCHING_UPDATE',
        referenceId: booking.id,
        referenceType: 'BOOKING',
      });
    } else if (wasMatching && result.manualRound && after?.status === BookingStatus.CLOSED && booking.customerId) {
      notices.push({
        userId: booking.customerId,
        title: 'Yêu cầu sửa chữa đã tự đóng',
        message: `Đã qua khung giờ hẹn mà chưa có kỹ thuật viên nhận${booking.serviceNameSnapshot ? ` yêu cầu ${booking.serviceNameSnapshot}` : ''}. Bạn có thể đặt lại với khung giờ khác.`,
        type: 'BOOKING_CLOSED',
        referenceId: booking.id,
        referenceType: 'BOOKING',
      });
    } else if (wasMatching && !result.manualRound && after?.status === BookingStatus.CLOSED && booking.customerId) {
      notices.push({
        userId: booking.customerId,
        title: 'Chưa có kỹ thuật viên nhận lời mời',
        message: 'Các kỹ thuật viên bạn chọn đều chưa nhận lời mời. Bạn có thể chọn kỹ thuật viên khác để tiếp tục.',
        type: 'BOOKING_MATCHING_EXHAUSTED',
        referenceId: booking.id,
        referenceType: 'BOOKING',
      });
    }
  }
}
