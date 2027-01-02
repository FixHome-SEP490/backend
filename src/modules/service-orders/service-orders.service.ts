import { andWhereTextMatches } from '../../shared/utils/list-search';
import { checkPendingVisitQuota, lockPendingVisitCustomer } from '../bookings/pending-visit-quota';
import { DELAY_NOTICE_CANCEL_REASON, DELAY_NOTICE_VISIT_CANCEL_REASON, ON_BEHALF_OF_CUSTOMER_PREFIX, SUPPORT_REBOOK_CONSENT_REASON, SYSTEM_CANCEL_REASONS } from './cancel-reasons';
import { customerHighRiskMap, isCustomerHighRisk } from '../customer-risk/customer-risk';
import { NO_DEPARTURE_CANCEL_REASON } from './no-departure';
import { Payment } from '../finance/entities/payment.entity';
import { BadRequestException, Injectable, Logger, ForbiddenException, OnModuleDestroy, OnModuleInit, Optional } from '@nestjs/common';
import { ReputationService, type ViolationTerms } from '../reputation/reputation.service';
import { NotificationsService } from '../notifications/notifications.service';
import { randomUUID } from 'crypto';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository, In, IsNull, SelectQueryBuilder } from 'typeorm';
import { ServiceOrder } from './entities/service-order.entity';
import { TechnicianAssignment } from './entities/technician-assignment.entity';
import { OrderStatusHistory } from './entities/order-status-history.entity';
import { ArrivalCheckIn } from './entities/arrival-check-in.entity';
import { CheckinFaceReview } from './entities/checkin-face-review.entity';
import { assertCheckinFaceCleared, latestCheckinFaceReview, recordCheckinFaceOutcome, type CheckinFaceOutcome, type CheckinFaceReviewView } from './checkin-face-clearance';
import { RepairEvidence } from './entities/repair-evidence.entity';
import { Cancellation } from './entities/cancellation.entity';
import { CancellationStrike } from './entities/cancellation-strike.entity';
import { Invoice } from './entities/invoice.entity';
import { InvoiceItem } from './entities/invoice-item.entity';
import { WarrantyCoverage } from './entities/warranty-coverage.entity';
import { applyOrderCompletionEffects } from './order-completion-effects';
import { assertPartRecordsComplete, loadPartConfig, summarizePartRecords, type PartRecordSummary } from './part-records';
import { OrderPartDeclaration } from './entities/order-part-declaration.entity';
import { AdditionalCostRequest } from './entities/additional-cost-request.entity';
import { Quotation } from '../quotations/entities/quotation.entity';
import { AdditionalCostItem } from './entities/additional-cost-item.entity';
import { CustomerServiceConfirmation } from './entities/customer-service-confirmation.entity';
import { BookingInvitation } from '../bookings/entities/booking-invitation.entity';
import { BookingInvitationGroup } from '../bookings/entities/booking-invitation-group.entity';
import { activateNextInvitation, invitationActivatedHook } from '../bookings/activate-next-invitation';
import { Booking } from '../bookings/entities/booking.entity';
import { BookingMedia } from '../bookings/entities/booking-media.entity';
import { toBookingMediaResponse } from '../bookings/booking-privacy.dto';
import { User } from '../users/entities/user.entity';
import { TechnicianProfile } from '../technicians/entities/technician-profile.entity';
import { ServiceOrderStateMachine } from './service-order-state-machine';
import { closeBookingForCancelledOrder, delayWaitDeadline, departureWarningDue, effectiveWaitUntil } from './close-cancelled-booking';
import { arrivalWhere, findArrival, isArrivalOf } from './arrival-evidence';
import { startBackgroundJob } from '../../common/background-job';
import { BusinessException } from '../../common/exceptions/business.exception';
import { ErrorCodes } from '../../shared/constants';
import { haversineKm } from '../../shared/utils/geo';
import { estimateRoute, RoutingService } from '../geo/routing.service';
import { thinPoints, travelDistanceMeters } from './travel-route';
import { normalizePhone } from '../../shared/validation/input.transforms';
import {
  ServiceOrderStatus,
  BookingStatus,
  InvitationStatus,
  CheckInResult,
  EvidenceType,
  PART_EVIDENCE_TYPES,
  PartDeclarationStatus,
  PartSource,
  CancelActor,
  CompensationStatus,
  StrikeStatus,
  PaymentStatus,
  QuotationStatus,
  AdditionalCostStatus,
  Role,
  CostItemType,
  ServicePricingMode,
  PaymentAttemptStatus,
  CashSettlementStatus,
  SupportCaseStatus,
  SupportCaseType,
  AccountStatus,
} from '../../shared/enums';
import { ACTIVE_RANK_ALIAS, orderActiveRankSql, orderStageSql, type RepairStage } from '../../shared/utils/customer-activity-stage';
import { BusinessConfigService } from '../system-config/business-config.service';
import { AuditLogService } from '../audit-log/audit-log.service';
import { FinanceService, FinanceActor } from '../finance/finance.service';
import { SettlementService } from '../wallet/settlement.service';
import {
  CashSettlementConfirmationDto,
  CashSettlementDeclarationDto,
  CommissionDueResponseDto,
  InitiatePaymentDto,
  InvoiceResponseDto,
  PaymentResponseDto,
  CashSettlementResponseDto,
} from '../finance/dto';
import type { EntityManager } from 'typeorm';
import { BOOST_PENDING_SQL } from './boost-pending';
import { contactClosedOrders, hideParticipantPhones } from './order-contact-lock';
import { OrderEvidenceStorage, EvidenceFile, evidenceStampText } from '../media/order-evidence-storage.service';
import { expireAdditionalCosts } from './expire-additional-costs';
import { presentCoverages } from './warranty-coverage-status';
import { authorizeOrder } from './order-access';
import { assertCancelPreviewFresh, type CancelPreview, type CancelPreviewDeps, noticePredates, previewOrderCancel, previewVisitCancel } from './cancel-preview';
import { assertNoOnsiteInterruption, hasOnsiteInterruption, ONSITE_INTERRUPTION_ACTION, ONSITE_STOP_ACTION, validAssignmentCheckIn, verifiedOnsiteInterruption } from './onsite-interruption';
import { loadOnsiteStopFinance } from './onsite-stop-finance';
import { loadVisitCharge } from '../finance/visit-charge';
import {
  guaranteeCoveredScopes, guaranteeOf, guaranteesOf, guaranteeView, lockGuaranteeCustomer, settleEndedGuarantee, sweepGuarantees, technicianGuarantees, UNKNOWN_GUARANTEE, visitScope,
} from '../booking-guarantee/booking-guarantee';
import { technicianGuaranteeOutcome } from '../booking-guarantee/guarantee-outcome';
import { quoteDeclinedFor, withDisputes } from '../booking-guarantee/quote-dispute';
import { inspectionFeeBasis } from '../finance/inspection-fee';
import { groupSiblings, mirrorGroupStatus, recordVisitOutcome, refuseLoneGroupedBookingAction } from '../bookings/visit-group-guard';
import { REPAIR_FAILURE_REASONS, type RepairFailedDto } from './dto/repair-failed.dto';
import { SupportCase } from '../support-cases/entities/support-case.entity';
import { AuditLog } from '../audit-log/entities/audit-log.entity';
import { Notification } from '../notifications/entities/notification.entity';
import { repairFailureIncident, repairFailureRequest, REPAIR_FAILURE_ACTION } from './repair-failure-incident';
import { VisitGroup } from '../visit-groups/entities/visit-group.entity';
import { VisitGroupItem } from '../visit-groups/entities/visit-group-item.entity';
import { isCompletionHeld } from '../support-cases/completion-hold';
import { isSafetyPaused, SAFETY_PAUSE_SQL } from '../support-cases/safety-pause';
import { VouchersService } from '../vouchers/vouchers.service';
import { VoucherReservation } from '../vouchers/entities/voucher.entity';
import { ReservationState } from '../vouchers/voucher.types';
import { cancellationView } from './cancellation-view';
import { RbacService } from '../rbac/rbac.service';
import { historicalOrderSummary, type HistoricalOrderSummary } from './historical-order-summary';
import { repairHistoryStatuses } from './repair-history-filter';
import { checkOverrunRelease, OVERRUN_RELEASE_WINDOW_DEFAULT_MINUTES, OVERRUN_RELEASE_WINDOW_KEY, type OverrunReleaseCheck } from './overrun-release';
import { DELAY_DECISIONS, DELAY_NOTICE_MINUTES, type DelayDecision, type DelayNoticeDto, type DelayReasonCode, type DelayReportDto } from './dto/delay-notice.dto';
import { ORDER_BOARD_DATE_FIELDS, type OrderBoardDateField, isValidIctCalendarDate } from './dto/order-list-query.dto';
import {
  CURRENT_TECHNICIAN_PHONE_SQL, CUSTOMER_PHONE_SQL, PHONE_DIGITS_SQL, PHONE_LOOKUP_MATCHES, canonicalLookupPhone, maskLookupPhone,
  storedPhoneForms, type PhoneLookupMatch, type PhoneLookupRole,
} from './order-phone-lookup';

/** V4 B2: one board row found by phone. No raw number, address or profile data. */
export interface PhoneLookupRow {
  id: string;
  code: string;
  customerName: string | null;
  currentTechnicianName: string | null;
  status: ServiceOrderStatus;
  scheduledAt: string | null;
  matchedRoles: PhoneLookupRole[];
  maskedPhone: string;
}
import { isCanonicalUuid } from '../../shared/validation/uuid.validators';
import { VN_TIME_ZONE } from '../../shared/utils/vn-time';

/** A fix worse than this is not kept as a point of the trip (PO 14/12/2026). */
const MAX_KEPT_ACCURACY_METERS = 100;
/** One push "the technician is nearby" under 1 km, one reminder to check in under 150 m, straight-line. */
const NEARBY_METERS = 1000;
const CHECKIN_REMINDER_METERS = 150;
/** The ETA is asked from MapTiler at most once a minute per order. */
const ETA_REFRESH_MS = 60_000;
/** The customer sees the route only this close to home: where the technician started is private. */
const CUSTOMER_ROUTE_RADIUS_KM = 5;

/** The valid check-in as the apps draw it on the map; one shape for the detail and for every list. */
function arrivalCheckInView(c?: Pick<ArrivalCheckIn, 'lat' | 'lng' | 'accuracyMeters' | 'distanceMeters' | 'checkedInAt'> | null) {
  return c ? { lat: Number(c.lat), lng: Number(c.lng), accuracyMeters: Number(c.accuracyMeters), distanceMeters: c.distanceMeters != null ? Number(c.distanceMeters) : null, checkedInAt: c.checkedInAt.toISOString() } : null;
}

/** A cancellation as the review list shows it: who cancelled, and which order. */
export type CancellationListItem = Cancellation & {
  actorName: string | null;
  actorRole: string | null;
  orderCode: string | null;
  /** Reputation points this cancellation cost whoever cancelled (negative), or null when it cost nothing. */
  reputationDelta: number | null;
  /** The manager may still grant a Priority Boost for it (BRX-034); false once reviewed. */
  boostEligible: boolean;
  /** L02: the technician who held the order when it was cancelled, from the recorded assignment only (never guessed). */
  technicianAtCancel: TechnicianAtCancel;
};

/**
 * L02: how the cancellation names the assignment it ended.
 * recorded: the assignment id saved with it belongs to this order. mismatch: an id is saved but it is not this
 * order's. none_at_cancel: recorded while nobody held the order. not_recorded: an older row saved before
 * cancellations kept this (show "Không có dữ liệu lịch sử", do not infer from timestamps).
 */
export type AssignmentAtCancelStatus = 'recorded' | 'mismatch' | 'none_at_cancel' | 'not_recorded';
export interface TechnicianAtCancel {
  status: AssignmentAtCancelStatus;
  assignmentId: string | null;
  technicianId: string | null;
  technicianName: string | null;
  assignedAt: Date | null;
  unassignedAt: Date | null;
}
export interface CancellationListFilter { actor?: CancelActor; boostPending?: boolean }
export interface CancellationCounts {
  all: number;
  byActor: Record<CancelActor, number>;
  /** Not reviewed yet and eligible for a Priority Boost (the list's boostEligible). */
  boostReviewPending: number;
}

export function assignmentAtCancel(
  row: Pick<Cancellation, 'serviceOrderId' | 'technicianAssignmentId' | 'assignmentRecorded'>,
  assignment: Pick<TechnicianAssignment, 'id' | 'serviceOrderId' | 'technicianId' | 'assignedAt' | 'unassignedAt'> | null | undefined,
  name: string | null,
): TechnicianAtCancel {
  const empty = { assignmentId: null, technicianId: null, technicianName: null, assignedAt: null, unassignedAt: null };
  if (!row.technicianAssignmentId) return { status: row.assignmentRecorded ? 'none_at_cancel' : 'not_recorded', ...empty };
  if (!assignment || assignment.serviceOrderId !== row.serviceOrderId) return { status: 'mismatch', ...empty, assignmentId: row.technicianAssignmentId };
  return { status: 'recorded', assignmentId: assignment.id, technicianId: assignment.technicianId, technicianName: name,
    assignedAt: assignment.assignedAt ?? null, unassignedAt: assignment.unassignedAt ?? null };
}

/** A strike as the review list shows it: whose, and from which order. */
export type StrikeListItem = CancellationStrike & {
  userName: string | null;
  userRole: string | null;
  /** Until when the person may not book, when the strikes suspended them. */
  userSuspendedUntil: Date | null;
  serviceOrderId: string | null;
  orderCode: string | null;
};

/** One state, several states, and a text search over the order code, the service, the customer's and the technician's name. */
/** A coverage with the invoice line it covers (null on coverages without one). */
export type WarrantyCoverageView = WarrantyCoverage & {
  itemType: CostItemType | null;
  itemDescription: string | null;
};

function filterOrderList(
  qb: SelectQueryBuilder<ServiceOrder>,
  options: { status?: ServiceOrderStatus; statuses?: ServiceOrderStatus[]; search?: string },
): void {
  if (options.status) qb.andWhere('o.status = :status', { status: options.status });
  if (options.statuses?.length) qb.andWhere('o.status IN (:...statuses)', { statuses: options.statuses });
  if (options.search?.trim()) {
    qb.leftJoin('bookings', 'sb', 'sb.id = o.booking_id')
      .leftJoin('users', 'scu', 'scu.id = sb.customer_id')
      // The technician holding the order now (a customer looks for "the order with Toàn").
      .leftJoin('technician_assignments', 'sta', 'sta.service_order_id = o.id AND sta.is_active = true')
      .leftJoin('users', 'stu', 'stu.id = sta.technician_id');
    andWhereTextMatches(qb, ['o.code', 'sb.service_name_snapshot', 'scu.full_name', 'stu.full_name'], options.search);
  }
}

const awaitsTechnician = (order: ServiceOrder): boolean => [ServiceOrderStatus.ACCEPTED, ServiceOrderStatus.EN_ROUTE].includes(order.status);

/** A paid order the sweep could not complete or settle is tried again after this long. */
const PAID_SWEEP_RETRY_MS = 15 * 60_000;
/** How long a reopened handover may wait for the technician before the invoice goes back to the customer. */
const HANDOVER_UPDATE_TTL_MS = 24 * 60 * 60 * 1000;
/** Audit action of a reopened handover that timed out; a customer may report missing parts once per order, so it also marks "used up". */
const HANDOVER_UPDATE_EXPIRED_ACTION = 'HANDOVER_UPDATE_EXPIRED';
/** Audit action of an invoice whose parts rate was recorded as 0%; an older invoice that recorded no rate also reads 0 and has no such row. */
const PARTS_RATE_RECORDED_ACTION = 'INVOICE_PARTS_RATE_RECORDED';

export interface DelayNoticeView { minutes: number; noticedAt: Date; decision: DelayDecision | null; reasonCode: string | null; /** The absolute end of the agreed wait; null until the customer chooses to wait. */ waitUntil: Date | null }
/** A notice to send once the transaction that decided it has committed. */
type OrderNotice = Parameters<NotificationsService['createNotification']>[0];
interface VisitMember { booking: Booking; order: ServiceOrder; assignment: TechnicianAssignment | null }
const DELAY_REASON_LABELS: Record<DelayReasonCode, string> = { new_fault_found: 'phát sinh lỗi thêm', waiting_parts: 'chờ linh kiện', repair_longer: 'sửa lâu hơn dự kiến', other: 'lý do khác' };
const DELAY_RESOLUTION_CODES: Record<DelayDecision, string> = { wait: 'delay_customer_waits', switch: 'delay_switch', cancel: 'delay_cancel' };
const DELAY_DECISION_LABELS: Record<DelayDecision, string> = { wait: 'đợi thêm', switch: 'chọn kỹ thuật viên khác', cancel: 'hủy không phí' };
const delayNoticeView = (order: ServiceOrder): DelayNoticeView | null => order.delayNoticedAt && order.delayNoticeMinutes
  ? { minutes: order.delayNoticeMinutes, noticedAt: order.delayNoticedAt, decision: order.delayDecision ?? null, reasonCode: order.delayReasonCode ?? null,
    waitUntil: order.delayDecision === 'wait' ? order.delayWaitUntil ?? null : null } : null;

/** The fixed texts mean the server found no fault with the customer; a person cancelling writes their own words. */
function refuseSystemCancelReason(reason: string): void {
  if (SYSTEM_CANCEL_REASONS.includes(reason.trim())) {
    throw new BusinessException(ErrorCodes.VALIDATION_FAILED, 'Vui lòng ghi lý do hủy bằng lời của bạn. Nếu kỹ thuật viên báo trễ, hãy trả lời ở thông báo báo trễ.');
  }
}

@Injectable()
export class ServiceOrdersService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ServiceOrdersService.name);
  private departureTimer: NodeJS.Timeout | null = null;
  private settlementTimer: NodeJS.Timeout | null = null;
  private handoverUpdateTimer: NodeJS.Timeout | null = null;
  private guaranteeTimer: NodeJS.Timeout | null = null;
  /** When a paid order that could not complete or settle may be tried again (in memory, per instance). */
  private readonly paidSweepRetryAt = new Map<string, number>();

  onModuleInit(): void {
    this.departureTimer = startBackgroundJob('departure sweep', this.logger, () => this.sweepDepartures());
    this.settlementTimer = startBackgroundJob('paid order sweep', this.logger, async () => { await this.sweepPaidOrders(); });
    this.handoverUpdateTimer = startBackgroundJob('handover update sweep', this.logger, async () => { await this.sweepStaleHandoverUpdates(); });
    this.guaranteeTimer = startBackgroundJob('booking guarantee sweep', this.logger, () => this.sweepBookingGuarantees());
  }

  onModuleDestroy(): void {
    if (this.departureTimer) clearInterval(this.departureTimer);
    if (this.settlementTimer) clearInterval(this.settlementTimer);
    if (this.handoverUpdateTimer) clearInterval(this.handoverUpdateTimer);
    if (this.guaranteeTimer) clearInterval(this.guaranteeTimer);
  }

  constructor(
    @InjectRepository(ServiceOrder)
    private readonly orderRepo: Repository<ServiceOrder>,
    @InjectRepository(TechnicianAssignment)
    private readonly assignmentRepo: Repository<TechnicianAssignment>,
    @InjectRepository(OrderStatusHistory)
    private readonly historyRepo: Repository<OrderStatusHistory>,
    @InjectRepository(ArrivalCheckIn)
    private readonly checkInRepo: Repository<ArrivalCheckIn>,
    @InjectRepository(RepairEvidence)
    private readonly evidenceRepo: Repository<RepairEvidence>,
    @InjectRepository(Cancellation)
    private readonly cancellationRepo: Repository<Cancellation>,
    @InjectRepository(CancellationStrike)
    private readonly strikeRepo: Repository<CancellationStrike>,
    @InjectRepository(Invoice)
    private readonly invoiceRepo: Repository<Invoice>,
    @InjectRepository(InvoiceItem)
    private readonly invoiceItemRepo: Repository<InvoiceItem>,
    @InjectRepository(WarrantyCoverage)
    private readonly warrantyRepo: Repository<WarrantyCoverage>,
    @InjectRepository(AdditionalCostRequest)
    private readonly additionalCostRepo: Repository<AdditionalCostRequest>,
    @InjectRepository(User)
    private readonly userRepo: Repository<User>,
    @InjectRepository(TechnicianProfile)
    private readonly techProfileRepo: Repository<TechnicianProfile>,
    @InjectRepository(CustomerServiceConfirmation)
    private readonly confirmationRepo: Repository<CustomerServiceConfirmation>,
    private readonly dataSource: DataSource,
    private readonly configService: BusinessConfigService,
    private readonly auditLogService: AuditLogService,
    private readonly evidenceStorage: OrderEvidenceStorage,
    private readonly financeService: FinanceService,
    @Optional() private readonly settlementService?: SettlementService,
    @Optional() private readonly notificationsService?: NotificationsService,
    @Optional() private readonly reputationService?: ReputationService,
    @Optional() private readonly vouchersService?: VouchersService,
    @Optional() private readonly routingService?: RoutingService,
    @Optional() private readonly rbacService?: RbacService,
  ) {}

  private async notifyCustomerForOrder(orderId: string, title: string, message: string, type: string): Promise<void> {
    if (!this.notificationsService) return;
    try {
      const order = await this.orderRepo.findOneBy({ id: orderId });
      if (!order) return;
      const booking = await this.dataSource.manager.findOneBy(Booking, { id: order.bookingId });
      if (!booking?.customerId) return;
      await this.notificationsService.createNotification({
        userId: booking.customerId,
        title,
        message,
        type,
        referenceId: order.id,
        referenceType: 'SERVICE_ORDER',
      });
    } catch {
      // Non-blocking notification dispatch
    }
  }

  private async notifyUser(userId: string, orderId: string, title: string, message: string, type: string): Promise<void> {
    if (!this.notificationsService) return;
    try {
      await this.notificationsService.createNotification({ userId, title, message, type, referenceId: orderId, referenceType: 'SERVICE_ORDER' });
    } catch {
      // Non-blocking notification dispatch
    }
  }

  /** Call only after the transaction resolved: a rollback must publish nothing, and a failed send never undoes a commit. */
  private publish(notices: OrderNotice[]): void {
    for (const notice of notices) {
      try {
        void Promise.resolve(this.notificationsService?.createNotification(notice)).catch(() => undefined);
      } catch {
        // Non-blocking notification dispatch
      }
    }
  }

  // ── Queries ──

  /** Kept for the list endpoints, which still run the sweep lazily on read. */
  private async cancelOverdueOrders(): Promise<void> {
    await this.sweepDepartures();
  }

  /**
   * BRX-063 (PO 07/10/2026). The appointment time is the start of the
   * customer's window, or the acceptance if that came later. Once it has
   * passed (plus `order.departure_grace_minutes`) and the technician has not
   * set out, the technician and the customer are warned once; when
   * `order.departure_cancel_minutes` more pass and the technician has still
   * not set out, the order and the booking are cancelled and the cancellation
   * is recorded against the technician for the Service Manager's review.
   * Orders waiting for a replacement have no active assignment and are skipped.
   * A wait the customer agreed to moves the warning to its end, for that assignment only.
   * The devices of a visit are warned and cancelled together, never one by one.
   */
  async sweepDepartures(): Promise<void> {
    const graceMinutes = await this.configService.getInt('order.departure_grace_minutes', 0);
    const cancelMinutes = await this.configService.getInt('order.departure_cancel_minutes', 10);
    const now = Date.now();
    const accepted = () => this.orderRepo
      .createQueryBuilder('o')
      .innerJoin(Booking, 'b', 'b.id = o.booking_id')
      .innerJoin(TechnicianAssignment, 'ta', 'ta.service_order_id = o.id AND ta.is_active = true')
      .select('o.id', 'id')
      .where('o.status = :status', { status: ServiceOrderStatus.ACCEPTED });
    // Candidates only; every decision below reads the order again under its locks.
    const waitOver = '(o.delay_wait_until IS NULL OR o.delay_wait_assignment_id IS DISTINCT FROM ta.id OR o.delay_wait_until <= :now)';
    const toWarn: Array<{ id: string }> = await accepted()
      .andWhere('o.departure_warned_at IS NULL')
      .andWhere('GREATEST(COALESCE(b.preferred_start_at, o.scheduled_at), ta.assigned_at) <= :cutoff', { cutoff: new Date(now - graceMinutes * 60000) })
      .andWhere(waitOver, { now: new Date(now) })
      .getRawMany();
    for (const { id } of toWarn) await this.warnNoDeparture(id, graceMinutes, cancelMinutes);
    const toCancel: Array<{ id: string }> = await accepted()
      .andWhere('o.departure_warned_at <= :cutoff', { cutoff: new Date(now - cancelMinutes * 60000) })
      .andWhere(waitOver, { now: new Date(now) })
      .getRawMany();
    for (const { id } of toCancel) await this.cancelNoDeparture(id, cancelMinutes);
  }

  /**
   * PO 18/10/2026: once the customer has paid, the technician's share reaches
   * their wallet even when the order could not complete at that moment. Every
   * minute two kinds of order are picked up again:
   * - paid after the technician reported completion but still under repair: a
   *   complaint held completion at payment time and was settled later, or it
   *   was paid before 09/10/2026, when the customer still had to accept the work;
   * - completed and paid with nothing in the wallet ledger for it yet (paid
   *   before settlement existed, or settlement failed on the way).
   * Both go through the live gates (finalizeIfSatisfied, trySettleOrder), whose
   * row locks and idempotency keys keep a payment from being counted twice.
   * Orders whose settlement writes nothing (no share left after the platform's
   * part) are left out so they are not retried forever.
   */
  async sweepPaidOrders(limit = 20): Promise<{ completed: number; settled: number }> {
    let completed = 0;
    let settled = 0;
    const now = Date.now();
    // An order that still cannot complete (a quotation waiting, parts unresolved) waits a while
    // before the next try, so it never keeps newer orders out of the batch.
    const due = (id: string) => (this.paidSweepRetryAt.get(id) ?? 0) <= now;
    const backOff = (id: string) => this.paidSweepRetryAt.set(id, now + PAID_SWEEP_RETRY_MS);
    const stuck: Array<{ id: string }> = await this.dataSource.query(
      `SELECT o.id
         FROM service_orders o
         JOIN invoices i ON i.service_order_id = o.id AND i.payment_status::text = $1
        WHERE o.status::text = $2
          AND o.payment_status::text = $1
          AND o.completion_requested_at IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM audit_logs al WHERE al.resource_type = 'service_order'
                AND al.resource_id = o.id::text AND al.action IN ('${ONSITE_INTERRUPTION_ACTION}', '${ONSITE_STOP_ACTION}'))
          AND NOT EXISTS (
                SELECT 1 FROM support_cases sc
                 WHERE sc.service_order_id = o.id AND sc.hold_completion = true
                   AND sc.status::text IN ('open', 'in_review'))
          AND ${SAFETY_PAUSE_SQL}
        ORDER BY o.completion_requested_at ASC
        LIMIT $3`,
      [PaymentStatus.PAID, ServiceOrderStatus.UNDER_REPAIR, limit * 5],
    );
    for (const { id } of stuck.filter((row) => due(row.id)).slice(0, limit)) {
      try {
        const done = await this.dataSource.transaction(async manager => {
          const order = await manager.findOne(ServiceOrder, { where: { id }, lock: { mode: 'pessimistic_write' } });
          if (!order || await isCompletionHeld(manager, id) || await isSafetyPaused(manager, id)) return false;
          return this.finalizeIfSatisfied(manager, order, { id: null, role: 'system' });
        });
        if (done) {
          completed++;
          this.paidSweepRetryAt.delete(id);
        } else {
          backOff(id);
        }
      } catch (error) {
        backOff(id);
        this.logger.debug(`Paid order ${id} not completed yet: ${(error as Error).message}`);
      }
    }

    if (this.settlementService) {
      // Online: the technician's share is left to credit. Cash: the platform's part is still
      // owed (a PENDING platform due); a commission paid on its own is not taken twice.
      const unsettled: Array<{ id: string }> = await this.dataSource.query(
        `SELECT o.id
           FROM service_orders o
           JOIN invoices i ON i.service_order_id = o.id AND i.payment_status::text = $1
           LEFT JOIN cash_settlements cs ON cs.service_order_id = o.id
          WHERE o.status::text = $2
            AND NOT EXISTS (SELECT 1 FROM audit_logs al WHERE al.resource_type = 'service_order'
                  AND al.resource_id = o.id::text AND al.action IN ('${ONSITE_INTERRUPTION_ACTION}', '${ONSITE_STOP_ACTION}'))
            AND EXISTS (SELECT 1 FROM technician_assignments ta WHERE ta.service_order_id = o.id)
            AND NOT EXISTS (
                  SELECT 1 FROM wallet_transactions t
                   WHERE t.reference_type = 'SERVICE_ORDER' AND t.reference_id = o.id::text)
            AND CASE WHEN cs.status::text = $3
                     THEN EXISTS (SELECT 1 FROM platform_dues pd WHERE pd.service_order_id = o.id AND pd.status::text = 'pending')
                     ELSE i.grand_total - i.commission_amount - i.fixhome_parts_total - i.shipping_fee > 0 END
          ORDER BY o.completed_at ASC NULLS FIRST
          LIMIT $4`,
        [PaymentStatus.PAID, ServiceOrderStatus.COMPLETED, CashSettlementStatus.CONFIRMED, limit * 5],
      );
      for (const { id } of unsettled.filter((row) => due(row.id)).slice(0, limit)) {
        try {
          const result = await this.settlementService.trySettleOrder(id);
          if (result.settled && result.reason !== 'ALREADY_SETTLED') settled++;
          if (!result.settled) backOff(id);
        } catch (error) {
          backOff(id);
          this.logger.warn(`Paid order ${id} not settled: ${(error as Error).message}`);
        }
      }
    }
    if (completed || settled) this.logger.log(`Paid order sweep: ${completed} completed, ${settled} settled into the technician wallet`);
    return { completed, settled };
  }

  /** What no command ends: a request whose window passed without a technician, an invoice the guarantee covers but whose command could not close it, an overdue review. */
  async sweepBookingGuarantees(): Promise<void> {
    await sweepGuarantees(this.dataSource, (id, error) => this.logger.warn(`Booking guarantee ${id} not settled: ${error instanceof Error ? error.message : String(error)}`));
    for (const scopeId of await guaranteeCoveredScopes(this.dataSource)) await this.financeService.settleCoveredByGuarantee(scopeId);
  }

  private async warnNoDeparture(id: string, graceMinutes: number, cancelMinutes: number): Promise<void> {
    const warned = await this.dataSource.transaction(async manager => {
      const ref = await manager.findOneBy(ServiceOrder, { id });
      if (!ref) return null;
      const source = await manager.findOneBy(Booking, { id: ref.bookingId });
      const members = source?.visitGroupId
        ? await this.lockVisitMembers(manager, source.visitGroupId)
        : await this.lockOrderMember(manager, id, ref.bookingId);
      if (!members?.length || !await this.sweepableTogether(manager, members)) return null;
      const dueTimes = members.map(({ booking, order, assignment }) => {
        const due = departureWarningDue(booking.preferredStartAt, order.scheduledAt, assignment!.assignedAt, graceMinutes);
        return due && Math.max(due.getTime(), effectiveWaitUntil(order, assignment!)?.getTime() ?? 0);
      });
      if (dueTimes.some(due => due === null || due > Date.now())) return null;
      const unwarned = members.filter(({ order }) => !order.departureWarnedAt);
      if (!unwarned.length) return null;
      for (const { order, assignment } of unwarned) {
        await manager.update(ServiceOrder, order.id, { departureWarnedAt: new Date() });
        await this.auditLogService.logWithManager(manager, { actorUserId: null, actorRole: 'system', action: 'ORDER_DEPARTURE_WARNING', resourceType: 'service_order', resourceId: order.id, after: { technicianId: assignment!.technicianId, cancelAfterMinutes: cancelMinutes } });
      }
      return { order: members[0].order, customerId: members[0].booking.customerId, technicianId: members[0].assignment!.technicianId };
    });
    if (!warned) return;
    const { order, customerId, technicianId } = warned;
    const notice = (userId: string, title: string, message: string): OrderNotice => ({ userId, title, message, type: 'ORDER_DEPARTURE_WARNING', referenceId: order.id, referenceType: 'SERVICE_ORDER' });
    this.publish([
      notice(technicianId, 'Đã đến giờ hẹn', `Đơn #${order.code} đã đến giờ hẹn mà bạn chưa bấm "Bắt đầu di chuyển". Nếu sau ${cancelMinutes} phút bạn vẫn chưa xuất phát, đơn sẽ tự huỷ.`),
      ...(customerId ? [notice(customerId, 'Kỹ thuật viên chưa xuất phát', `Kỹ thuật viên của đơn #${order.code} chưa xuất phát. Nếu sau ${cancelMinutes} phút vẫn chưa xuất phát, hệ thống sẽ huỷ đơn để bạn đặt lịch mới.`)] : []),
    ]);
  }

  private async cancelNoDeparture(id: string, cancelMinutes: number): Promise<void> {
    const cancelled = await this.dataSource.transaction(async manager => {
      const ref = await manager.findOneBy(ServiceOrder, { id });
      if (!ref) return null;
      const source = await manager.findOneBy(Booking, { id: ref.bookingId });
      await lockGuaranteeCustomer(manager, { bookingId: ref.bookingId });
      const members = source?.visitGroupId
        ? await this.lockVisitMembers(manager, source.visitGroupId)
        : await this.lockOrderMember(manager, id, ref.bookingId);
      if (!members?.length || !await this.sweepableTogether(manager, members)) return null;
      const now = Date.now();
      if (members.some(({ order, assignment }) => !order.departureWarnedAt
        || new Date(order.departureWarnedAt).getTime() + cancelMinutes * 60000 > now
        || (effectiveWaitUntil(order, assignment!)?.getTime() ?? 0) > now)) return null;
      const reason = NO_DEPARTURE_CANCEL_REASON;
      let cancellationId = '';
      for (const { booking, order, assignment } of members) {
        await this.commitTransition(manager, order, ServiceOrderStatus.CANCELLED, { id: null, role: 'system' }, reason);
        await closeBookingForCancelledOrder(manager, booking.id);
        await manager.update(TechnicianAssignment, { serviceOrderId: order.id, isActive: true }, { isActive: false, unassignedAt: new Date(), unassignReason: reason });
        const cancellation = await manager.save(Cancellation, manager.create(Cancellation, { serviceOrderId: order.id, actor: CancelActor.TECHNICIAN, actorUserId: assignment!.technicianId, technicianAssignmentId: assignment!.id, assignmentRecorded: true, reason, stateAtCancel: ServiceOrderStatus.ACCEPTED, strikeApplied: false, compensationStatus: CompensationStatus.NOT_ELIGIBLE }));
        cancellationId ||= cancellation.id;
      }
      const { booking, order, assignment } = members[0];
      if (booking.visitGroupId) await manager.update(VisitGroup, booking.visitGroupId, { status: 'cancelled' });
      // A visit cancelled together costs the points of one cancellation, as in cancelVisit.
      await this.reputationService?.penalize(manager, { userId: assignment!.technicianId, role: Role.TECHNICIAN, reason: `Không xuất phát đơn #${order.code} dù đã được nhắc`, serviceOrderId: order.id, cancellationId });
      await settleEndedGuarantee(manager, booking);
      return { order, customerId: booking.customerId, technicianId: assignment!.technicianId };
    });
    if (!cancelled) return;
    const { order, customerId, technicianId } = cancelled;
    const notice = (userId: string, message: string): OrderNotice => ({ userId, title: 'Đơn hàng đã bị huỷ', message, type: 'ORDER_CANCELLED', referenceId: order.id, referenceType: 'SERVICE_ORDER' });
    this.publish([
      ...(customerId ? [notice(customerId, `Đơn #${order.code} đã được huỷ vì kỹ thuật viên không xuất phát dù đã được nhắc. Bạn có thể đặt lịch mới.`)] : []),
      notice(technicianId, `Đơn #${order.code} đã bị huỷ vì bạn không xuất phát sau khi được nhắc.`),
    ]);
  }

  private async lockOrderMember(manager: EntityManager, orderId: string, bookingId: string): Promise<VisitMember[] | null> {
    const booking = await manager.findOne(Booking, { where: { id: bookingId }, lock: { mode: 'pessimistic_write' } });
    const order = await manager.findOne(ServiceOrder, { where: { id: orderId }, lock: { mode: 'pessimistic_write' } });
    if (!booking || !order) return null;
    return [{ booking, order, assignment: await manager.findOneBy(TechnicianAssignment, { serviceOrderId: orderId, isActive: true }) }];
  }

  /** Every device of a visit still alive, the lead first, locked in the order cancelVisit uses: lead booking, visit, other bookings, orders. */
  private async lockVisitMembers(manager: EntityManager, groupId: string): Promise<VisitMember[] | null> {
    const leadItem = await manager.findOne(VisitGroupItem, { where: { groupId }, order: { sequence: 'ASC' } });
    const lead = leadItem && await manager.findOne(Booking, { where: { id: leadItem.bookingId }, lock: { mode: 'pessimistic_write' } });
    if (!lead) return null;
    await manager.findOne(VisitGroup, { where: { id: groupId }, lock: { mode: 'pessimistic_write' } });
    const bookings = [...(lead.status === BookingStatus.CANCELLED ? [] : [lead]), ...await groupSiblings(manager, lead, true)];
    const members: VisitMember[] = [];
    for (const booking of bookings) {
      const order = await manager.findOne(ServiceOrder, { where: { bookingId: booking.id }, lock: { mode: 'pessimistic_write' } });
      if (!order || order.status === ServiceOrderStatus.CANCELLED) continue;
      members.push({ booking, order, assignment: await manager.findOneBy(TechnicianAssignment, { serviceOrderId: order.id, isActive: true }) });
    }
    return members;
  }

  /**
   * Whether the sweep may act: every order still waits, unpaid, for one technician. A visit whose devices
   * have gone separate ways is never split by the clock; the managers are told once and decide.
   */
  private async sweepableTogether(manager: EntityManager, members: VisitMember[]): Promise<boolean> {
    const technicianId = members[0].assignment?.technicianId;
    if (technicianId && members.every(({ order, assignment }) => order.status === ServiceOrderStatus.ACCEPTED
      && order.paymentStatus !== PaymentStatus.PAID && assignment?.technicianId === technicianId)) return true;
    const groupId = members[0].booking.visitGroupId;
    const waiting = members.find(({ order, assignment }) => order.status === ServiceOrderStatus.ACCEPTED && assignment);
    if (!groupId || !waiting) return false;
    const action = 'VISIT_DEPARTURE_NEEDS_REVIEW';
    if (await manager.findOneBy(AuditLog, { action, resourceType: 'visit_group', resourceId: groupId })) return false;
    await this.auditLogService.logWithManagerStrict(manager, { actorUserId: null, actorRole: 'system', action, resourceType: 'visit_group', resourceId: groupId,
      after: { orders: members.map(({ order }) => ({ id: order.id, status: order.status })) } });
    const staff = await manager.find(User, { where: { role: In([Role.ADMIN, Role.SERVICE_MANAGER]), status: AccountStatus.ACTIVE, isActive: true }, select: { id: true } });
    if (staff.length) {
      await manager.insert(Notification, staff.map(user => ({ userId: user.id, title: 'Lượt sửa nhiều thiết bị cần kiểm tra',
        message: `Đơn #${waiting.order.code} thuộc lượt sửa có các thiết bị đang ở trạng thái khác nhau và đã quá giờ hẹn. Hệ thống không tự huỷ riêng từng thiết bị, vui lòng kiểm tra cả lượt.`,
        type: 'VISIT_DEPARTURE_NEEDS_REVIEW', referenceId: waiting.order.id, referenceType: 'SERVICE_ORDER' })));
    }
    return false;
  }

  async findAll(options: {
    page?: number;
    limit?: number;
    status?: ServiceOrderStatus;
    statuses?: ServiceOrderStatus[];
    search?: string;
  }): Promise<{ data: ServiceOrder[]; total: number }> {
    await this.cancelOverdueOrders();
    return this.queryOrderBoard(options);
  }

  /** Read-only staff board list with server-side service and ICT calendar day filters; never triggers departure sweep. */
  async findBoard(options: {
    page?: number;
    limit?: number;
    status?: ServiceOrderStatus;
    statuses?: ServiceOrderStatus[];
    search?: string;
    serviceId?: string;
    dateField?: OrderBoardDateField;
    dateFrom?: string;
    dateTo?: string;
  }): Promise<{ data: ServiceOrder[]; total: number }> {
    if (options.serviceId !== undefined && !isCanonicalUuid(options.serviceId)) {
      throw new BusinessException(ErrorCodes.VALIDATION_FAILED, 'serviceId must be a UUID');
    }
    if (options.dateField !== undefined && !ORDER_BOARD_DATE_FIELDS.includes(options.dateField)) {
      throw new BusinessException(ErrorCodes.VALIDATION_FAILED, 'dateField must be createdAt or scheduledAt');
    }
    if (options.dateFrom !== undefined && !isValidIctCalendarDate(options.dateFrom)) {
      throw new BusinessException(ErrorCodes.VALIDATION_FAILED, 'dateFrom must be a valid YYYY-MM-DD ICT calendar date');
    }
    if (options.dateTo !== undefined && !isValidIctCalendarDate(options.dateTo)) {
      throw new BusinessException(ErrorCodes.VALIDATION_FAILED, 'dateTo must be a valid YYYY-MM-DD ICT calendar date');
    }
    if (options.dateFrom && options.dateTo && options.dateFrom > options.dateTo) {
      throw new BusinessException(ErrorCodes.VALIDATION_FAILED, 'dateTo must not be before dateFrom');
    }
    return this.queryOrderBoard(options);
  }

  private async queryOrderBoard(options: {
    page?: number;
    limit?: number;
    status?: ServiceOrderStatus;
    statuses?: ServiceOrderStatus[];
    search?: string;
    serviceId?: string;
    dateField?: OrderBoardDateField;
    dateFrom?: string;
    dateTo?: string;
  }): Promise<{ data: ServiceOrder[]; total: number }> {
    const page = options.page || 1;
    const limit = Math.min(options.limit || 20, 100);
    const qb = this.boardQuery(options);
    qb.orderBy('o.createdAt', 'DESC')
      .addOrderBy('o.id', 'DESC')
      .skip((page - 1) * limit)
      .take(limit);

    const [data, total] = await qb.getManyAndCount();
    return { data: await this.withGuarantees(await this.presentOrders(data, true), true), total };
  }

  /** Each row of a customer's or staff list carries the guarantee as its detail does, in one read for the page. */
  private async withGuarantees(rows: ServiceOrder[], staff: boolean): Promise<ServiceOrder[]> {
    if (!rows.length) return rows;
    const manager = this.dataSource.manager;
    const bookings = await manager.find(Booking, { where: { id: In(rows.map(row => row.bookingId)) }, select: { id: true, visitGroupId: true } });
    const held = await guaranteesOf(manager, bookings);
    return rows.map(row => Object.assign(row, { guarantee: guaranteeView(held.get(row.bookingId) ?? null, staff) }));
  }

  /** The board's filters (status, service, ICT calendar days), shared by the list and the exact phone lookup. */
  private boardQuery(options: {
    status?: ServiceOrderStatus;
    statuses?: ServiceOrderStatus[];
    search?: string;
    serviceId?: string;
    dateField?: OrderBoardDateField;
    dateFrom?: string;
    dateTo?: string;
  }): SelectQueryBuilder<ServiceOrder> {
    const qb = this.orderRepo.createQueryBuilder('o');

    filterOrderList(qb, options);

    if (options.serviceId) {
      qb.andWhere(
        'EXISTS (SELECT 1 FROM bookings bs WHERE bs.id = o.booking_id AND bs.service_id = :serviceId)',
        { serviceId: options.serviceId },
      );
    }

    const dateColumn = options.dateField === 'scheduledAt' ? 'o.scheduledAt' : 'o.createdAt';
    if (options.dateFrom) {
      qb.andWhere(
        `${dateColumn} >= (:dateFrom::date)::timestamp AT TIME ZONE '${VN_TIME_ZONE}'`,
        { dateFrom: options.dateFrom },
      );
    }
    if (options.dateTo) {
      qb.andWhere(
        `${dateColumn} < ((:dateTo::date + 1)::timestamp AT TIME ZONE '${VN_TIME_ZONE}')`,
        { dateTo: options.dateTo },
      );
    }
    return qb;
  }

  /**
   * V4 B2: staff board, read-only. Orders whose customer (through the order's own booking) or current technician
   * (active assignment) has exactly this number. One row per order, counted before paging. The number is never
   * logged or echoed, only masked.
   */
  async phoneLookup(options: {
    phone: string;
    match?: PhoneLookupMatch;
    page?: number;
    limit?: number;
    status?: ServiceOrderStatus;
    statuses?: ServiceOrderStatus[];
    serviceId?: string;
    dateField?: OrderBoardDateField;
    dateFrom?: string;
    dateTo?: string;
  }): Promise<{ data: PhoneLookupRow[]; total: number; page: number; pageSize: number }> {
    const canonical = canonicalLookupPhone(options.phone);
    if (!canonical) throw new BadRequestException('Số điện thoại không hợp lệ. Nhập đủ một số điện thoại.');
    const match = options.match ?? 'BOTH';
    if (!PHONE_LOOKUP_MATCHES.includes(match)) throw new BadRequestException('Kiểu tìm không hợp lệ.');
    const page = options.page || 1;
    const limit = Math.min(options.limit || 20, 100);
    // The board's filters (validated by the same DTO rules), never its text search.
    const qb = this.boardQuery({ status: options.status, statuses: options.statuses, serviceId: options.serviceId,
      dateField: options.dateField, dateFrom: options.dateFrom, dateTo: options.dateTo });
    const clauses = [
      ...(match !== 'CURRENT_TECHNICIAN' ? [CUSTOMER_PHONE_SQL] : []),
      ...(match !== 'CUSTOMER' ? [CURRENT_TECHNICIAN_PHONE_SQL] : []),
    ];
    qb.andWhere(`(${clauses.join(' OR ')})`, { phoneForms: storedPhoneForms(canonical) })
      .orderBy('o.createdAt', 'DESC')
      .addOrderBy('o.id', 'DESC')
      .skip((page - 1) * limit)
      .take(limit);
    const [orders, total] = await qb.getManyAndCount();
    if (!orders.length) return { data: [], total, page, pageSize: limit };
    // One query for the page: names and which side matched, never the stored numbers themselves.
    const rows: Array<{ id: string; customer_name: string | null; technician_name: string | null;
      customer_match: boolean; technician_match: boolean }> = await this.dataSource.query(
      `SELECT o.id,
              cu.full_name AS customer_name,
              tu.full_name AS technician_name,
              (${PHONE_DIGITS_SQL('cu.phone_number')} = ANY($2::text[])) AS customer_match,
              (${PHONE_DIGITS_SQL('tu.phone_number')} = ANY($2::text[])) AS technician_match
         FROM service_orders o
         JOIN bookings b ON b.id = o.booking_id
         LEFT JOIN users cu ON cu.id = b.customer_id
         LEFT JOIN LATERAL (SELECT ta.technician_id FROM technician_assignments ta
                             WHERE ta.service_order_id = o.id AND ta.is_active = true
                             ORDER BY ta.assigned_at DESC, ta.id DESC LIMIT 1) cur ON true
         LEFT JOIN users tu ON tu.id = cur.technician_id
        WHERE o.id = ANY($1::uuid[])`,
      [orders.map(order => order.id), storedPhoneForms(canonical)],
    );
    const byId = new Map(rows.map(row => [row.id, row]));
    const masked = maskLookupPhone(canonical);
    const data = orders.map((order): PhoneLookupRow => {
      const row = byId.get(order.id);
      const matchedRoles: PhoneLookupRole[] = [];
      if (match !== 'CURRENT_TECHNICIAN' && row?.customer_match) matchedRoles.push('CUSTOMER');
      if (match !== 'CUSTOMER' && row?.technician_match) matchedRoles.push('CURRENT_TECHNICIAN');
      return {
        id: order.id,
        code: order.code,
        customerName: row?.customer_name ?? null,
        currentTechnicianName: row?.technician_name ?? null,
        status: order.status,
        scheduledAt: order.scheduledAt ? order.scheduledAt.toISOString() : null,
        matchedRoles,
        maskedPhone: masked,
      };
    });
    return { data, total, page, pageSize: limit };
  }

  async findMyOrders(
    userId: string,
    role: string,
    options: { page?: number; limit?: number; status?: ServiceOrderStatus; statuses?: ServiceOrderStatus[]; search?: string; stage?: RepairStage; excludeVisitGroups?: boolean; history?: 'withdrawn' },
  ): Promise<{ data: (ServiceOrder | HistoricalOrderSummary)[]; total: number }> {
    if (options.history !== undefined) {
      if (role !== Role.TECHNICIAN) throw new ForbiddenException('Technician history access denied');
      if (options.history !== 'withdrawn' || options.status !== undefined || options.statuses?.length ||
          options.stage !== undefined || options.excludeVisitGroups) {
        throw new BusinessException(ErrorCodes.VALIDATION_FAILED, 'Không kết hợp lịch sử đã rời đơn với bộ lọc trạng thái hoặc loại lượt sửa.');
      }
      return this.findWithdrawnOrders(userId, options);
    }
    await this.cancelOverdueOrders();
    const page = options.page || 1;
    const limit = Math.min(options.limit || 20, 100);

    const qb = this.orderRepo.createQueryBuilder('o');

    if (role === Role.CUSTOMER) {
      qb.innerJoin('bookings', 'b', 'b.id = o.booking_id')
        .where('b.customer_id = :userId', { userId });
      if (options.stage) qb.andWhere(orderStageSql(options.stage, 'o'));
    } else if (role === Role.TECHNICIAN) {
      qb.innerJoin(
        'technician_assignments',
        'ta',
        'ta.service_order_id = o.id',
      ).where('ta.technician_id = :userId', { userId });
      // A job someone has stepped off (withdrew, was replaced) is history for them: it stays
      // under "all" and "cancelled", but no longer counts as work to travel to or do.
      const asked = options.statuses?.length ? options.statuses : options.status ? [options.status] : [];
      if (asked.length && !asked.includes(ServiceOrderStatus.CANCELLED)) qb.andWhere('ta.is_active = true');
    } else {
      throw new ForbiddenException('Order list access denied');
    }

    if (options.excludeVisitGroups) {
      qb.andWhere('NOT EXISTS (SELECT 1 FROM visit_group_items vgi WHERE vgi.booking_id = o.booking_id)');
    }

    filterOrderList(qb, options);

    // A customer sees the orders being worked on first, then done or cancelled; newest first in each.
    if (role === Role.CUSTOMER) qb.addSelect(orderActiveRankSql('o'), ACTIVE_RANK_ALIAS).orderBy(ACTIVE_RANK_ALIAS, 'ASC').addOrderBy('o.createdAt', 'DESC');
    else qb.orderBy('o.createdAt', 'DESC');
    qb.addOrderBy('o.id', 'DESC')
      .skip((page - 1) * limit)
      .take(limit);

    const [data, total] = await qb.getManyAndCount();
    // Only a customer gets here: staff read the board.
    if (role !== Role.TECHNICIAN) {
      const rows = await this.withContactLock(await this.withGuarantees(await this.presentOrders(data, false), false));
      const byId = new Map(data.map(o => [o.id, o]));
      // FH-03: a row reads as its detail does; only cancelled orders cost a read.
      const reasons = await Promise.all(rows.map(row => this.cancellationOf(byId.get(row.id)!, { id: userId, role }, false)));
      return { data: rows.map((row, i) => Object.assign(row, { cancellation: reasons[i] })), total };
    }
    // A technician sees the full order only while holding it; one they stepped off is a short summary.
    const mine = data.length
      ? await this.dataSource.manager.find(TechnicianAssignment, { where: { serviceOrderId: In(data.map(o => o.id)), technicianId: userId } })
      : [];
    const holding = new Set(mine.filter(a => a.isActive).map(a => a.serviceOrderId));
    const heldOrders = data.filter(o => holding.has(o.id));
    const previews = await this.technicianNetPreviews(heldOrders);
    // A held order reads exactly as its detail does, net preview included.
    // PO 24/12/2026: the same customerHighRisk label as the detail, one batch for the whole page.
    const owners = heldOrders.length
      ? await this.dataSource.manager.find(Booking, { where: { id: In(heldOrders.map(o => o.bookingId)) }, select: { id: true, customerId: true, visitGroupId: true } }).catch(() => [] as Booking[])
      : [];
    const customerOf = new Map(owners.map(b => [b.id, b.customerId]));
    const risk = await customerHighRiskMap(this.dataSource.manager, owners.map(b => b.customerId));
    const guarantees = await technicianGuarantees(this.dataSource.manager, owners);
    const full = new Map((await this.withContactLock(await this.presentOrders(heldOrders))).map(o => [o.id, {
      ...o, technicianNetPreview: previews.get(o.id), customerHighRisk: risk.get(customerOf.get(o.bookingId) ?? '') === true,
      ...(guarantees.get(o.bookingId) ?? UNKNOWN_GUARANTEE), quoteDeclined: null, cancellation: null,
    } as ServiceOrder]));
    return {
      data: await Promise.all(data.map(order => full.get(order.id)
        ?? this.presentHistoricalOrder(order, mine.find(a => a.serviceOrderId === order.id) ?? null))),
      total,
    };
  }

  /** No lazy sweep, current customer search or full-order presentation in this history view. */
  private async findWithdrawnOrders(userId: string, options: { page?: number; limit?: number; search?: string }) {
    const page = options.page || 1;
    const limit = Math.min(options.limit || 20, 100);
    // EXISTS avoids duplicate orders/counts after multiple assignments to the same technician.
    const qb = this.orderRepo.createQueryBuilder('o').where(`EXISTS (
      SELECT 1 FROM technician_assignments ta
      WHERE ta.service_order_id = o.id AND ta.technician_id = :userId AND ta.is_active = false
    ) AND NOT EXISTS (
      SELECT 1 FROM technician_assignments ta
      WHERE ta.service_order_id = o.id AND ta.technician_id = :userId AND ta.is_active = true
    )`, { userId });
    andWhereTextMatches(qb, ['o.code'], options.search);
    qb.orderBy('o.createdAt', 'DESC').addOrderBy('o.id', 'DESC').skip((page - 1) * limit).take(limit);
    const [orders, total] = await qb.getManyAndCount();
    const data = await Promise.all(orders.map(async order => {
      const assignment = await this.dataSource.manager.findOne(TechnicianAssignment, {
        where: { serviceOrderId: order.id, technicianId: userId, isActive: false },
        order: { assignedAt: 'DESC', id: 'DESC' },
      });
      return this.presentHistoricalOrder(order, assignment);
    }));
    return { data, total };
  }

  async findById(
    id: string,
    actor: { id: string; role: string },
  ): Promise<ServiceOrder | HistoricalOrderSummary> {
    await this.cancelOverdueOrders();
    const order = await this.orderRepo.findOneBy({ id });
    if (!order) {
      throw new BusinessException(ErrorCodes.OWNERSHIP_DENIED, 'Order not found');
    }
    if (actor.role === Role.TECHNICIAN) {
      const active = await this.dataSource.manager.findOneBy(TechnicianAssignment, {
        serviceOrderId: id, technicianId: actor.id, isActive: true,
      });
      if (active) {
        // PO 24/12/2026: the label "Khách có rủi ro cao" for the technician holding the order, never the reason.
        const owner = await this.dataSource.manager.findOne(Booking, { where: { id: order.bookingId }, select: { id: true, customerId: true, visitGroupId: true } }).catch(() => null);
        const customerHighRisk = owner ? await isCustomerHighRisk(this.dataSource.manager, owner.customerId) : false;
        const guarantee = (owner && (await technicianGuarantees(this.dataSource.manager, [owner])).get(owner.id)) || UNKNOWN_GUARANTEE;
        return { ...(await this.withContactLock([await this.presentOrder(order)]))[0], technicianNetPreview: await this.technicianNetPreview(order), customerHighRisk, ...guarantee, quoteDeclined: null, cancellation: null } as ServiceOrder;
      }
      const historical = await this.dataSource.manager.findOneBy(TechnicianAssignment, {
        serviceOrderId: id, technicianId: actor.id,
      });
      if (historical) return this.presentHistoricalOrder(order, historical);
      throw new ForbiddenException('Order not found or access denied');
    }
    await this.checkOrderAccess(order, actor);
    const staff = [Role.SERVICE_MANAGER, Role.ADMIN].includes(actor.role as Role);
    // Staff keep both phones; the customer and the technician lose them once the order has ended.
    const presented = staff ? await this.presentOrder(order, staff) : (await this.withContactLock([await this.presentOrder(order, staff)]))[0];
    const booking = await this.dataSource.manager.findOneBy(Booking, { id: order.bookingId });
    return Object.assign(presented, { guarantee: guaranteeView(await guaranteeOf(this.dataSource.manager, booking), staff),
      cancellation: await this.cancellationOf(order, actor, staff) });
  }

  /** FH-03: why the order ended, on the customer's and staff detail. */
  private async cancellationOf(order: ServiceOrder, actor: { id: string; role: string }, staff: boolean) {
    if (order.status !== ServiceOrderStatus.CANCELLED) return null;
    const cancellation = await this.cancellationRepo.findOne({ where: { serviceOrderId: order.id }, order: { createdAt: 'DESC' } });
    const readsCases = staff && !!await this.rbacService?.hasPermission(actor.role, 'support:read_all', actor.id);
    return cancellationView(this.dataSource.manager, order, cancellation, actor, readsCases);
  }

  async getStoppedWorkFinance(id: string, actor: { id: string; role: string }) {
    if (![Role.SERVICE_MANAGER, Role.ADMIN].includes(actor.role as Role)) throw new ForbiddenException('Finance review access denied');
    const order = await this.orderRepo.findOneBy({ id });
    if (!order) throw new BusinessException(ErrorCodes.OWNERSHIP_DENIED, 'Order not found');
    const booking = await this.dataSource.manager.findOneByOrFail(Booking, { id: order.bookingId });
    return loadOnsiteStopFinance(this.dataSource.manager, order, booking);
  }

  /**
   * Public guest lookup by order code + registered phone (no auth).
   * Same generic not-found error whether the code or the phone is wrong,
   * to avoid letting a caller enumerate order codes.
   */
  async trackPublic(orderCode: string, phone: string) {
    // M-27: codes are stored upper case (FH-20261112-E6DD02C0); "fh-20261112-e6dd02c0" is the same order.
    const order = await this.orderRepo.findOneBy({ code: orderCode.trim().toUpperCase() });
    if (!order) {
      throw new BusinessException(ErrorCodes.OWNERSHIP_DENIED, 'Order not found');
    }
    const booking = await this.dataSource.manager.findOneBy(Booking, { id: order.bookingId });
    const customer = booking ? await this.dataSource.manager.findOneBy(User, { id: booking.customerId }) : null;
    if (!customer || customer.phoneNumber !== normalizePhone(phone)) {
      throw new BusinessException(ErrorCodes.OWNERSHIP_DENIED, 'Order not found');
    }
    const [presented] = await this.withContactLock([await this.presentOrder(order)]);
    const trackableStatus = presented.status === ServiceOrderStatus.EN_ROUTE || presented.status === ServiceOrderStatus.UNDER_REPAIR;
    return {
      code: presented.code,
      status: presented.status,
      serviceName: (presented as unknown as { serviceName?: string }).serviceName,
      technician: (presented as unknown as { technician?: { fullName: string; phoneNumber: string } }).technician,
      destination: (presented as unknown as { destination?: { lat: number; lng: number } | null }).destination,
      technicianLocation: trackableStatus ? (presented as unknown as { technicianLocation?: unknown }).technicianLocation : null,
      timeline: ((presented as unknown as { timeline: { status: string; timestamp: string }[] }).timeline)
        .map((t) => ({ status: t.status, timestamp: t.timestamp })),
    };
  }

  // ── State Transitions (D-22: all within transaction) ──

  /**
   * Transition to EN_ROUTE.
   */
  /**
   * PO 30/12/2026: the customer and the technician reach each other only while the order is going on.
   * On a completed or cancelled order with no warranty claim in progress, a participant's view carries
   * no phone of the other side (names stay), so the app has no number to call. Staff views skip this.
   * One query per page, and none when every order on it is still going on.
   */
  private async withContactLock<T extends ServiceOrder>(views: T[]): Promise<T[]> {
    const closed = await contactClosedOrders(this.dataSource.manager, views);
    return closed.size ? views.map(view => (closed.has(view.id) ? hideParticipantPhones(view) : view)) : views;
  }

  private async presentOrder(order: ServiceOrder, includePartFlags = false): Promise<ServiceOrder> {
    const manager = this.dataSource.manager;
    const booking = await manager.findOneByOrFail(Booking, { id: order.bookingId });
    // Both read models start from an interruption receipt; without one (almost every order) neither reads further.
    const interrupted = await hasOnsiteInterruption(manager, order.id);
    const stop = interrupted ? await verifiedOnsiteInterruption(manager, order, booking) : null;
    const finance = interrupted ? await loadOnsiteStopFinance(manager, order, booking, { proof: stop }) : null;
    // The technician holding the order now. A technician who withdrew or was
    // replaced is not shown (name, phone, last GPS); a completed order keeps
    // its finishing technician because that assignment stays active.
    const assignment = await manager.findOne(TechnicianAssignment, { where: { serviceOrderId: order.id, isActive: true } })
      ?? (order.status === ServiceOrderStatus.COMPLETED
        ? await manager.findOne(TechnicianAssignment, { where: { serviceOrderId: order.id }, order: { assignedAt: 'DESC' } })
        : null);
    const technician = assignment ? await manager.findOneBy(User, { id: assignment.technicianId }) : null;
    const customer = await manager.findOneBy(User, { id: booking.customerId });
    const latest = await manager.findOne(Quotation, { where: { serviceOrderId: order.id }, relations: ['items'], order: { version: 'DESC' } });
    const quotation = latest ? (await withDisputes(manager, [latest]))[0] : null;
    const history = await this.historyRepo.find({ where: { serviceOrderId: order.id }, order: { createdAt: 'ASC' } });
    // What the customer attached when booking; bytes are read through /bookings/:id/media, which already admits the technician holding the order.
    const bookingMedia = await manager.find(BookingMedia, { where: { bookingId: booking.id }, order: { createdAt: 'ASC' } });
    const departEarlyMinutes = booking.preferredStartAt ? await this.configService.getInt('order.depart_early_minutes', 60) : 0;
    // While an order waits for a replacement, the arrival of whoever left is history, not an arrival.
    const arrival = assignment || !awaitsTechnician(order)
      ? await manager.findOne(ArrivalCheckIn, { where: assignment ? arrivalWhere(order.id, assignment) : { serviceOrderId: order.id, result: CheckInResult.VALID }, order: { checkedInAt: 'DESC' } })
      : null;
    const view = orderView(order, {
      booking, stop, finance, assignment, technician, customer, quotation, history, bookingMedia, departEarlyMinutes,
      customerConfirmed: !!await manager.findOneBy(CustomerServiceConfirmation, { serviceOrderId: order.id }),
      arrivalVerified: !!arrival,
      arrivalCheckIn: arrivalCheckInView(arrival),
      geofenceRadiusMeters: await this.configService.getInt('geofence.radius_meters', 5000),
      checkinFaceReview: assignment ? await latestCheckinFaceReview(manager, order.id, assignment.technicianId) : null,
      beforeEvidenceCount: await manager.count(RepairEvidence, { where: { serviceOrderId: order.id, type: EvidenceType.BEFORE } }),
      afterEvidenceCount: await manager.count(RepairEvidence, { where: { serviceOrderId: order.id, type: EvidenceType.AFTER } }),
      partRecord: (await summarizePartRecords(manager, [order.id], includePartFlags, await loadPartConfig(this.configService))).get(order.id)!,
    });
    // The snapshot a manager's cancellation is checked against; only staff can send it back.
    // The handover review hides its "report missing parts" button once a report has timed out (one report per order).
    const handoverUpdateExhausted = order.status === ServiceOrderStatus.UNDER_REPAIR && !!order.completionRequestedAt && !order.handoverUpdateRequestedAt
      && !!await manager.findOne(AuditLog, { select: { id: true }, where: { resourceType: 'service_order', resourceId: order.id, action: HANDOVER_UPDATE_EXPIRED_ACTION } });
    Object.assign(view, { handoverUpdateExhausted });
    return includePartFlags ? Object.assign(view, { activeAssignmentId: assignment?.isActive ? assignment.id : null }) : view;
  }

  /**
   * presentOrder() for a whole page of a list, same fields: each kind of data is read once for the page
   * instead of about 18 queries per order (20 orders were ~360 round trips to the database, 3-6 s).
   * The rare order with an on-site interruption record keeps the per-order proof checks.
   */
  private async presentOrders(orders: ServiceOrder[], includePartFlags = false): Promise<ServiceOrder[]> {
    if (!orders.length) return [];
    const manager = this.dataSource.manager;
    const orderIds = orders.map(o => o.id);
    const bookingIds = [...new Set(orders.map(o => o.bookingId))];
    const [bookings, assignments, interruptions, quotations, history, media, confirmations, checkIns, evidence] = await Promise.all([
      manager.find(Booking, { where: { id: In(bookingIds) } }),
      manager.find(TechnicianAssignment, { where: { serviceOrderId: In(orderIds) }, order: { assignedAt: 'DESC' } }),
      manager.find(AuditLog, { select: { id: true, resourceId: true }, where: {
        resourceType: 'service_order', resourceId: In(orderIds), action: In([ONSITE_INTERRUPTION_ACTION, ONSITE_STOP_ACTION]),
      } }),
      manager.find(Quotation, { where: { serviceOrderId: In(orderIds) }, relations: ['items'], order: { version: 'DESC' } }),
      this.historyRepo.find({ where: { serviceOrderId: In(orderIds) }, order: { createdAt: 'ASC' } }),
      manager.find(BookingMedia, { where: { bookingId: In(bookingIds) }, order: { createdAt: 'ASC' } }),
      manager.find(CustomerServiceConfirmation, { select: { id: true, serviceOrderId: true }, where: { serviceOrderId: In(orderIds) } }),
      manager.find(ArrivalCheckIn, { select: { id: true, serviceOrderId: true, technicianId: true, lat: true, lng: true, accuracyMeters: true, distanceMeters: true, checkedInAt: true }, where: { serviceOrderId: In(orderIds), result: CheckInResult.VALID }, order: { checkedInAt: 'DESC' } }),
      manager.createQueryBuilder(RepairEvidence, 'e')
        .select('e.service_order_id', 'orderId').addSelect('e.type', 'type').addSelect('COUNT(*)', 'n')
        .where('e.service_order_id IN (:...orderIds)', { orderIds })
        .andWhere('e.type IN (:...types)', { types: [EvidenceType.BEFORE, EvidenceType.AFTER] })
        .groupBy('e.service_order_id').addGroupBy('e.type')
        .getRawMany<{ orderId: string; type: string; n: string }>(),
    ]);
    const bookingById = new Map(bookings.map(b => [b.id, b]));
    const group = <T>(rows: T[], key: (row: T) => string) => {
      const map = new Map<string, T[]>();
      for (const row of rows) map.set(key(row), [...(map.get(key(row)) ?? []), row]);
      return map;
    };
    const assignmentsBy = group(assignments, a => a.serviceOrderId);
    const holder = (order: ServiceOrder) => {
      const rows = assignmentsBy.get(order.id) ?? [];
      return rows.find(a => a.isActive) ?? (order.status === ServiceOrderStatus.COMPLETED ? rows[0] ?? null : null);
    };
    const userIds = new Set<string>();
    for (const order of orders) {
      const technicianId = holder(order)?.technicianId;
      if (technicianId) userIds.add(technicianId);
      const customerId = bookingById.get(order.bookingId)?.customerId;
      if (customerId) userIds.add(customerId);
    }
    const users = userIds.size ? await manager.find(User, { where: { id: In([...userIds]) } }) : [];
    const userById = new Map(users.map(u => [u.id, u]));
    const interrupted = new Set(interruptions.map(row => row.resourceId));
    const quotationBy = new Map<string, Quotation>();
    for (const q of quotations) if (!quotationBy.has(q.serviceOrderId)) quotationBy.set(q.serviceOrderId, q);
    await withDisputes(manager, [...quotationBy.values()]);
    const historyBy = group(history, h => h.serviceOrderId);
    const mediaBy = group(media, m => m.bookingId);
    const confirmed = new Set(confirmations.map(c => c.serviceOrderId));
    const checkInsBy = group(checkIns, c => c.serviceOrderId);
    const evidenceCount = new Map(evidence.map(row => [`${row.orderId}:${row.type}`, Number(row.n)]));
    // Newest outcome first, so the first row met for an order and technician is the current one.
    const faceReviewBy = new Map<string, CheckinFaceReviewView>();
    for (const row of await manager.find(CheckinFaceReview, { where: { serviceOrderId: In(orderIds), status: In(['pending', 'approved', 'rejected']) }, order: { createdAt: 'DESC' } })) {
      const key = `${row.serviceOrderId}:${row.technicianId}`;
      if (!faceReviewBy.has(key)) faceReviewBy.set(key, { status: row.status as 'pending' | 'approved' | 'rejected', note: row.reviewNote ?? null });
    }
    const departEarlyMinutes = bookings.some(b => b.preferredStartAt) ? await this.configService.getInt('order.depart_early_minutes', 60) : 0;
    const geofenceRadiusMeters = await this.configService.getInt('geofence.radius_meters', 5000);
    const partRecords = await summarizePartRecords(manager, orderIds, includePartFlags, await loadPartConfig(this.configService));
    // Same flag as the single read: only an order handed over again can have a used-up report.
    const handedOver = orderIds.filter(id => { const o = orders.find(x => x.id === id)!; return o.status === ServiceOrderStatus.UNDER_REPAIR && !!o.completionRequestedAt && !o.handoverUpdateRequestedAt; });
    const exhausted = new Set(handedOver.length ? (await manager.find(AuditLog, { select: { id: true, resourceId: true }, where: { resourceType: 'service_order', resourceId: In(handedOver), action: HANDOVER_UPDATE_EXPIRED_ACTION } })).map(r => r.resourceId) : []);

    return Promise.all(orders.map(async order => {
      const booking = bookingById.get(order.bookingId);
      // A missing booking fails the same way the single read does.
      if (!booking) return this.presentOrder(order);
      const assignment = holder(order);
      // Same rule as the single read: this holder's own arrival; with no holder, any arrival unless the order still waits for one.
      const arrival = (checkInsBy.get(order.id) ?? []).find(c => (assignment ? isArrivalOf(assignment, c) : !awaitsTechnician(order)));
      // `interrupted` holds the orders with a receipt, so the proof is computed once and handed to the finance view.
      const stop = interrupted.has(order.id) ? await verifiedOnsiteInterruption(manager, order, booking) : null;
      const view = orderView(order, {
        booking,
        stop,
        finance: interrupted.has(order.id) ? await loadOnsiteStopFinance(manager, order, booking, { proof: stop }) : null,
        assignment,
        technician: assignment ? userById.get(assignment.technicianId) ?? null : null,
        customer: userById.get(booking.customerId) ?? null,
        quotation: quotationBy.get(order.id) ?? null,
        history: historyBy.get(order.id) ?? [],
        bookingMedia: mediaBy.get(booking.id) ?? [],
        departEarlyMinutes,
        customerConfirmed: confirmed.has(order.id),
        arrivalVerified: !!arrival,
        // Newest first, so the first one met is the check-in the detail read shows.
        arrivalCheckIn: arrivalCheckInView(arrival),
        geofenceRadiusMeters,
        checkinFaceReview: assignment ? faceReviewBy.get(`${order.id}:${assignment.technicianId}`) ?? null : null,
        beforeEvidenceCount: evidenceCount.get(`${order.id}:${EvidenceType.BEFORE}`) ?? 0,
        afterEvidenceCount: evidenceCount.get(`${order.id}:${EvidenceType.AFTER}`) ?? 0,
        partRecord: partRecords.get(order.id)!,
      });
      return Object.assign(view, { handoverUpdateExhausted: exhausted.has(order.id) });
    }));
  }

  private async presentHistoricalOrder(order: ServiceOrder, assignment: TechnicianAssignment | null): Promise<HistoricalOrderSummary> {
    const summary = historicalOrderSummary(order);
    const booking = await this.dataSource.manager.findOneBy(Booking, { id: order.bookingId });
    summary.serviceName = booking?.serviceNameSnapshot ?? null;
    // Only the technician who quoted: why the customer refused, and whether they can still ask a manager to look at it.
    summary.quoteDeclined = assignment ? (await quoteDeclinedFor(this.dataSource.manager, [order.id], assignment.technicianId)).get(order.id) ?? null : null;
    if (order.status === ServiceOrderStatus.CANCELLED) {
      const cancellation = await this.cancellationRepo.findOne({ where: { serviceOrderId: order.id }, order: { createdAt: 'DESC' } });
      const own = !!cancellation && cancellation.actorUserId === assignment?.technicianId;
      if (cancellation?.reason === NO_DEPARTURE_CANCEL_REASON) { summary.cancelledBy = 'system'; summary.cancelReason = cancellation.reason; }
      else if (cancellation?.actor === CancelActor.TECHNICIAN) { summary.cancelledBy = own ? 'technician' : null; summary.cancelReason = own ? cancellation.reason : null; }
      else if (cancellation) summary.cancelledBy = cancellation.actor;
      if (assignment) {
        summary.cancellation = await cancellationView(this.dataSource.manager, order, cancellation, { id: assignment.technicianId, role: Role.TECHNICIAN });
        summary.guaranteeOutcome = await technicianGuaranteeOutcome(this.dataSource.manager, order.id, assignment.technicianId);
      }
      // The quoting technician of a visit with a due inspection fee needs the visit to collect it.
      // A failed fee lookup only leaves the hint out: the summary itself must still be readable.
      if (booking?.visitGroupId && booking.inspectionFeeTerms && assignment) {
        try {
          const fee = (await loadVisitCharge(this.dataSource.manager, booking.visitGroupId)).inspectionFee;
          if (fee?.status === 'due' && fee.serviceOrderId &&
              (await inspectionFeeBasis(this.dataSource.manager, fee.serviceOrderId))?.technicianId === assignment.technicianId) {
            summary.inspectionVisitGroupId = booking.visitGroupId;
          }
        } catch (error) {
          this.logger.warn(`Inspection fee hint skipped for order ${order.id}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }
    if (assignment?.unassignReason !== ONSITE_STOP_ACTION) return summary;
    const proof = booking && await verifiedOnsiteInterruption(this.dataSource.manager, order, booking);
    const stopped = !!proof?.workStopped && proof.assignment.id === assignment.id;
    return Object.assign(summary, { workStopped: stopped,
      operationalDisposition: stopped ? 'STOPPED' : 'STOP_REQUIRES_REVIEW' });
  }

  async enRoute(
    orderId: string,
    actor: { id: string; role: string },
  ): Promise<ServiceOrder> {
    // PO 08/10/2026: setting out is allowed from order.depart_early_minutes (60)
    // before the appointment; an urgent booking's appointment is its creation.
    const current = await this.orderRepo.findOneBy({ id: orderId });
    const booking = current ? await this.dataSource.manager.findOneBy(Booking, { id: current.bookingId }) : null;
    if (booking?.preferredStartAt) {
      const earlyMinutes = await this.configService.getInt('order.depart_early_minutes', 60);
      const opensAt = booking.preferredStartAt.getTime() - earlyMinutes * 60_000;
      if (Date.now() < opensAt) {
        throw new BusinessException(ErrorCodes.ORDER_INVALID_TRANSITION, `Chỉ xuất phát được từ ${earlyMinutes} phút trước giờ hẹn`, { departAvailableAt: new Date(opensAt).toISOString() });
      }
    }
    const res = await this.transitionStatus(
      orderId,
      ServiceOrderStatus.EN_ROUTE,
      actor,
      'Technician en route',
    );
    // One trip for a visit of several devices (PO 21/10/2026): every order sets out together.
    for (const sibling of await this.visitSiblingOrders(this.dataSource.manager, res, actor.id, ServiceOrderStatus.ACCEPTED)) {
      await this.transitionStatus(sibling.id, ServiceOrderStatus.EN_ROUTE, actor, 'Technician en route (cả lượt)');
    }
    // A replacement technician starts a new trip: the reminders, ETA and route of the last one do not carry over.
    await this.orderRepo.update(orderId, { nearbyNotifiedAt: null, checkinRemindedAt: null, etaSeconds: null, etaDistanceMeters: null, etaSource: null, etaUpdatedAt: null, routeGeometry: null, travelDistanceMeters: null, travelDurationSeconds: null });
    void this.notifyCustomerForOrder(
      orderId,
      'Kỹ thuật viên đang di chuyển',
      `Kỹ thuật viên đang trên đường đến địa chỉ của bạn cho đơn hàng #${res.code}.`,
      'TECHNICIAN_EN_ROUTE',
    );
    return res;
  }

  /**
   * GPS check-in. Creates ArrivalCheckIn record.
   */
  async checkIn(orderId: string, body: { lat: number; lng: number; accuracyMeters: number; deviceInfo?: Record<string, unknown> }, actor: { id: string; role: string }): Promise<ArrivalCheckIn> {
    const notices: OrderNotice[] = [];
    const checkedIn = await this.dataSource.transaction(async manager => {
      const order = await authorizeOrder(manager, orderId, actor, 'technician', true);
      if (order.status !== ServiceOrderStatus.EN_ROUTE) throw new BusinessException(ErrorCodes.ORDER_INVALID_TRANSITION, 'Order must be EN_ROUTE');
      const booking = await manager.findOneByOrFail(Booking, { id: order.bookingId });
      if (![body.lat, body.lng, body.accuracyMeters].every(Number.isFinite) || Math.abs(body.lat) > 90 || Math.abs(body.lng) > 180 || body.accuracyMeters < 0) throw new BusinessException(ErrorCodes.VALIDATION_FAILED, 'Invalid GPS coordinates');
      if (booking.latitudeSnapshot == null || booking.longitudeSnapshot == null) throw new BusinessException(ErrorCodes.CHECKIN_OUT_OF_GEOFENCE, 'Repair address has no verified coordinates');
      const lat = Number(booking.latitudeSnapshot), lng = Number(booking.longitudeSnapshot);
      const distanceMeters = Math.round(haversineKm(lat, lng, body.lat, body.lng) * 1000);
      // PO 11/10/2026: browser GPS is often hundreds of metres off, so 5 km of distance and of
      // reported error both pass by default.
      const radius = await this.configService.getInt('geofence.radius_meters', 5000);
      const accuracy = await this.configService.getInt('geofence.min_gps_accuracy_meters', 5000);
      const result = body.accuracyMeters > accuracy ? CheckInResult.LOW_ACCURACY : distanceMeters > radius ? CheckInResult.OUT_OF_GEOFENCE : CheckInResult.VALID;
      if (result === CheckInResult.VALID && booking.customerId) {
        // Checking in again on the same assignment is not a second arrival.
        const assignment = await manager.findOneBy(TechnicianAssignment, { serviceOrderId: orderId, technicianId: actor.id, isActive: true });
        if (!assignment || !await findArrival(manager, orderId, { ...assignment, technicianId: actor.id })) {
          notices.push({
            userId: booking.customerId,
            title: 'Kỹ thuật viên đã đến nơi',
            message: `Kỹ thuật viên đã có mặt tại điểm hẹn cho đơn hàng #${order.code} và bắt đầu kiểm tra thiết bị.`,
            type: 'TECHNICIAN_ARRIVED',
            referenceId: orderId,
            referenceType: 'SERVICE_ORDER',
          });
        }
      }
      const checkIn = { technicianId: actor.id, lat: body.lat, lng: body.lng, accuracyMeters: body.accuracyMeters, distanceMeters, result, checkedInAt: new Date(), deviceInfo: body.deviceInfo || null };
      const saved = await manager.save(ArrivalCheckIn, manager.create(ArrivalCheckIn, { ...checkIn, serviceOrderId: orderId }));
      // Arriving once counts for every device of the visit.
      const visitOrderIds = [orderId];
      if (result === CheckInResult.VALID) {
        for (const sibling of await this.visitSiblingOrders(manager, order, actor.id, ServiceOrderStatus.EN_ROUTE)) {
          await manager.save(ArrivalCheckIn, manager.create(ArrivalCheckIn, { ...checkIn, serviceOrderId: sibling.id }));
          visitOrderIds.push(sibling.id);
        }
        await this.recordTravelSummary(manager, orderId, visitOrderIds, checkIn.checkedInAt);
      }
      return saved;
    });
    this.publish(notices);
    return checkedIn;
  }

  /**
   * The other orders of a visit (PO 21/10/2026) this technician holds in `status`:
   * setting out, arriving and the check-in face happen once for the whole visit.
   */
  private async visitSiblingOrders(manager: EntityManager, order: ServiceOrder, technicianId: string, status: ServiceOrderStatus): Promise<ServiceOrder[]> {
    const booking = await manager.findOneBy(Booking, { id: order.bookingId });
    if (!booking?.visitGroupId) return [];
    return manager.createQueryBuilder(ServiceOrder, 'o')
      .innerJoin(Booking, 'b', 'b.id = o.booking_id')
      .innerJoin(TechnicianAssignment, 'a', 'a.service_order_id = o.id AND a.is_active = true AND a.technician_id = :technicianId', { technicianId })
      .where('b.visit_group_id = :groupId AND o.id != :orderId AND o.status = :status', { groupId: booking.visitGroupId, orderId: order.id, status })
      .orderBy('o.id', 'ASC')
      .getMany();
  }

  /**
   * Live GPS ping while EN_ROUTE, for the customer tracking map. Not a geofence check.
   */
  async updateLocation(orderId: string, body: { lat: number; lng: number; accuracyMeters?: number }, actor: { id: string; role: string }): Promise<{ lat: number; lng: number; updatedAt: string }> {
    const { order, updatedAt } = await this.dataSource.transaction(async manager => {
      const order = await authorizeOrder(manager, orderId, actor, 'technician', true);
      if (order.status !== ServiceOrderStatus.EN_ROUTE) throw new BusinessException(ErrorCodes.ORDER_INVALID_TRANSITION, 'Order must be EN_ROUTE');
      if (![body.lat, body.lng].every(Number.isFinite) || Math.abs(body.lat) > 90 || Math.abs(body.lng) > 180) throw new BusinessException(ErrorCodes.VALIDATION_FAILED, 'Invalid GPS coordinates');
      const updatedAt = new Date();
      await manager.update(ServiceOrder, orderId, { technicianLastLat: body.lat, technicianLastLng: body.lng, technicianLocationUpdatedAt: updatedAt });
      // PO 14/12/2026: the trip is kept as points, so the distance driven can be summed at check-in.
      // A fix worse than 100 m is shown on the map but would draw a wrong route, so it is not kept.
      if ((body.accuracyMeters ?? 0) <= MAX_KEPT_ACCURACY_METERS) {
        await manager.query(
          'INSERT INTO service_order_location_points (service_order_id, technician_id, lat, lng, accuracy_meters, recorded_at) VALUES ($1, $2, $3, $4, $5, $6)',
          [orderId, actor.id, body.lat, body.lng, body.accuracyMeters ?? null, updatedAt],
        );
      }
      return { order, updatedAt };
    });
    // After the answer is decided: a failing route lookup or push must never fail the ping.
    void this.followPing(order, body, actor.id).catch(error => this.logger.warn(`Ping follow-up failed: ${(error as Error)?.message}`));
    return { lat: body.lat, lng: body.lng, updatedAt: updatedAt.toISOString() };
  }

  /** The ETA for the customer's map (at most once a minute) and the two one-off "nearby" pushes. */
  private async followPing(order: ServiceOrder, at: { lat: number; lng: number }, technicianId: string): Promise<void> {
    const booking = await this.dataSource.manager.findOneBy(Booking, { id: order.bookingId });
    if (booking?.latitudeSnapshot == null || booking.longitudeSnapshot == null) return;
    const destination = { lat: Number(booking.latitudeSnapshot), lng: Number(booking.longitudeSnapshot) };
    const straightMeters = haversineKm(at.lat, at.lng, destination.lat, destination.lng) * 1000;
    if (straightMeters < NEARBY_METERS && await this.claimOnce(order.id, 'nearbyNotifiedAt', 'nearby_notified_at')) {
      void this.notifyCustomerForOrder(order.id, 'Kỹ thuật viên sắp đến', `Kỹ thuật viên còn cách địa chỉ của bạn dưới 1 km (đơn #${order.code}).`, 'TECHNICIAN_NEARBY');
    }
    if (straightMeters < CHECKIN_REMINDER_METERS && await this.claimOnce(order.id, 'checkinRemindedAt', 'checkin_reminded_at')) {
      void this.notifyUser(technicianId, order.id, 'Bạn đã đến nơi?', `Mở FixHome để check-in cho đơn #${order.code}.`, 'CHECKIN_REMINDER');
    }
    if (order.etaUpdatedAt && Date.now() - order.etaUpdatedAt.getTime() < ETA_REFRESH_MS) return;
    const route = await (this.routingService?.route(at, destination) ?? Promise.resolve(estimateRoute(at, destination)));
    await this.orderRepo.update(order.id, { etaSeconds: route.durationSeconds, etaDistanceMeters: route.distanceMeters, etaSource: route.source, etaUpdatedAt: new Date(), routeGeometry: route.geometry });
  }

  /** True for the one caller that sets the flag: each reminder is sent once per trip. */
  private async claimOnce(orderId: string, property: 'nearbyNotifiedAt' | 'checkinRemindedAt', column: string): Promise<boolean> {
    const result = await this.orderRepo.createQueryBuilder().update(ServiceOrder)
      .set({ [property]: () => 'now()' }).where('id = :orderId', { orderId }).andWhere(`${column} IS NULL`).execute();
    return (result.affected ?? 0) > 0;
  }

  /** Fixes the distance driven and the time from setting out when the valid check-in lands; every device of a visit shares the trip. */
  private async recordTravelSummary(manager: EntityManager, orderId: string, orderIds: string[], checkedInAt: Date): Promise<void> {
    try {
      const rows: Array<{ lat: string; lng: string; recorded_at: Date }> = await manager.query(
        'SELECT lat, lng, recorded_at FROM service_order_location_points WHERE service_order_id = $1 ORDER BY recorded_at', [orderId]);
      const departed = await manager.findOne(OrderStatusHistory, { where: { serviceOrderId: orderId, toStatus: ServiceOrderStatus.EN_ROUTE }, order: { createdAt: 'DESC' } });
      if (!departed || rows.length < 2) return;
      await manager.update(ServiceOrder, { id: In(orderIds) }, {
        travelDistanceMeters: travelDistanceMeters(rows.map(r => ({ lat: Number(r.lat), lng: Number(r.lng), recordedAt: new Date(r.recorded_at) }))),
        travelDurationSeconds: Math.max(0, Math.round((checkedInAt.getTime() - departed.createdAt.getTime()) / 1000)),
      });
    } catch (error) {
      this.logger.warn(`Travel summary not recorded: ${(error as Error)?.message}`);
    }
  }

  /** The route of an order: the points driven (thinned), the planned road and the trip summary. */
  async getRoute(orderId: string, actor: { id: string; role: string }): Promise<{ points: Array<[number, number]>; plannedGeometry: string | null; travelSummary: { distanceMeters: number; durationSeconds: number } | null }> {
    const manager = this.dataSource.manager;
    const order = await authorizeOrder(manager, orderId, actor, 'read');
    const rows: Array<{ lat: string; lng: string }> = await manager.query(
      'SELECT lat, lng FROM service_order_location_points WHERE service_order_id = $1 ORDER BY recorded_at', [orderId]);
    let points = rows.map(r => [Number(r.lng), Number(r.lat)] as [number, number]);
    if (actor.role === Role.CUSTOMER) {
      // Where the technician started is their own business: the customer sees the last stretch only.
      const booking = await manager.findOneBy(Booking, { id: order.bookingId });
      if (booking?.latitudeSnapshot == null || booking.longitudeSnapshot == null) points = [];
      else points = points.filter(([lng, lat]) => haversineKm(lat, lng, Number(booking.latitudeSnapshot), Number(booking.longitudeSnapshot)) <= CUSTOMER_ROUTE_RADIUS_KM);
    }
    return {
      points: thinPoints(points, 300),
      plannedGeometry: order.status === ServiceOrderStatus.EN_ROUTE ? order.routeGeometry ?? null : null,
      travelSummary: order.travelDistanceMeters != null && order.travelDurationSeconds != null
        ? { distanceMeters: order.travelDistanceMeters, durationSeconds: order.travelDurationSeconds } : null,
    };
  }

  /** Before setting out: the road, distance and time from where the technician stands to the customer's address. */
  async routePreview(orderId: string, from: { lat: number; lng: number }, actor: { id: string; role: string }) {
    const manager = this.dataSource.manager;
    const order = await authorizeOrder(manager, orderId, actor, 'technician');
    if (![ServiceOrderStatus.ACCEPTED, ServiceOrderStatus.EN_ROUTE].includes(order.status)) throw new BusinessException(ErrorCodes.ORDER_INVALID_TRANSITION, 'Order must be ACCEPTED or EN_ROUTE');
    const booking = await manager.findOneByOrFail(Booking, { id: order.bookingId });
    if (booking.latitudeSnapshot == null || booking.longitudeSnapshot == null) throw new BusinessException(ErrorCodes.VALIDATION_FAILED, 'Repair address has no verified coordinates');
    const to = { lat: Number(booking.latitudeSnapshot), lng: Number(booking.longitudeSnapshot) };
    return this.routingService ? this.routingService.route(from, to) : estimateRoute(from, to);
  }

  /** Trips, distance and time the technician drove in a period, by the day of the valid check-in. */
  async travelStats(technicianId: string, from: Date, to: Date): Promise<{ trips: number; distanceMeters: number; durationSeconds: number }> {
    // Only the order that was pinged has points; the other devices of a visit share its numbers and would count twice.
    const [row] = await this.dataSource.query(
      `SELECT COUNT(*)::int AS trips, COALESCE(SUM(so.travel_distance_meters), 0)::int AS distance_meters, COALESCE(SUM(so.travel_duration_seconds), 0)::int AS duration_seconds
         FROM service_orders so
         JOIN technician_assignments ta ON ta.service_order_id = so.id AND ta.technician_id = $1 AND ta.is_active = true
        WHERE so.travel_distance_meters IS NOT NULL
          AND EXISTS (SELECT 1 FROM service_order_location_points p WHERE p.service_order_id = so.id)
          AND (SELECT MAX(c.checked_in_at) FROM arrival_check_ins c WHERE c.service_order_id = so.id AND c.technician_id = $1) >= $2
          AND (SELECT MAX(c.checked_in_at) FROM arrival_check_ins c WHERE c.service_order_id = so.id AND c.technician_id = $1) < $3`,
      [technicianId, from, to]);
    return { trips: row.trips, distanceMeters: row.distance_meters, durationSeconds: row.duration_seconds };
  }


  async startRepair(orderId: string, actor: { id: string; role: string }): Promise<ServiceOrder> {
    // The repair usually starts by itself (autoStartRepair); an older client that
    // still presses "Bắt đầu sửa" afterwards gets the order back unchanged.
    const current = await this.orderRepo.findOneBy({ id: orderId });
    if (current?.status === ServiceOrderStatus.UNDER_REPAIR) {
      // Read-only ownership check: no row lock outside a transaction.
      return authorizeOrder(this.dataSource.manager, orderId, actor, 'technician');
    }
    const res = await this.transitionStatus(orderId, ServiceOrderStatus.UNDER_REPAIR, actor, 'Repair started');
    void this.notifyCustomerForOrder(
      orderId,
      'Kỹ thuật viên đã bắt đầu sửa chữa',
      `Kỹ thuật viên đã có mặt và bắt đầu tiến hành sửa chữa cho đơn hàng #${res.code}.`,
      'REPAIR_STARTED',
    );
    return res;
  }

  /**
   * PO 08/10/2026: there is no separate "start repair" step for the technician.
   * As soon as the order is ready (valid check-in, product photo, and for an
   * inspection job the approved quotation) it moves to UNDER_REPAIR by itself.
   * Not ready yet is not an error: returns false and leaves the order as is.
   */
  async autoStartRepair(orderId: string): Promise<boolean> {
    const order = await this.orderRepo.findOneBy({ id: orderId });
    if (!order || order.status !== ServiceOrderStatus.EN_ROUTE) return false;
    const assignment = await this.dataSource.manager.findOneBy(TechnicianAssignment, { serviceOrderId: orderId, isActive: true });
    if (!assignment) return false;
    try {
      await this.startRepair(orderId, { id: assignment.technicianId, role: Role.TECHNICIAN });
      return true;
    } catch {
      return false;
    }
  }


  async requestCompletion(orderId: string, body: { completionNote?: string }, actor: { id: string; role: string }): Promise<ServiceOrder> {
    const handedOver = await this.dataSource.transaction(async manager => {
      const order = await authorizeOrder(manager, orderId, actor, 'technician', true);
      if (order.status !== ServiceOrderStatus.UNDER_REPAIR) throw new BusinessException(ErrorCodes.ORDER_INVALID_TRANSITION, 'Order must be UNDER_REPAIR');
      await this.assertCompletionReady(manager, order);
      if (order.completionRequestedAt) return order;
      // A handover the customer reopened: the unpaid invoice is reissued with the parts as they are now.
      const reopened = order.handoverUpdateRequestedAt ? await manager.findOneBy(Invoice, { serviceOrderId: orderId }) : null;
      const before = reopened && { grandTotal: reopened.grandTotal, partsTotal: reopened.partsTotal, laborTotal: reopened.laborTotal };
      await this.generateInvoice(orderId, manager, reopened ?? undefined);
      await manager.update(ServiceOrder, orderId, { completionRequestedAt: new Date(), completionNote: body.completionNote?.trim() || null, ...(reopened ? { handoverUpdateRequestedAt: null, handoverUpdateNote: null } : {}) });
      if (reopened) await this.auditLogService.logWithManager(manager, { actorUserId: actor.id, actorRole: actor.role, action: 'INVOICE_REISSUED', resourceType: 'invoice', resourceId: reopened.id, before, after: await manager.findOneByOrFail(Invoice, { id: reopened.id }).then(i => ({ grandTotal: i.grandTotal, partsTotal: i.partsTotal, laborTotal: i.laborTotal })) });
      // A repaired device of a visit is charged with the visit's single payment.
      await recordVisitOutcome(manager, await manager.findOneByOrFail(Booking, { id: order.bookingId }), 'succeeded');
      await this.auditLogService.logWithManager(manager, { actorUserId: actor.id, actorRole: actor.role, action: 'ORDER_COMPLETION_REQUESTED', resourceType: 'service_order', resourceId: orderId });
      void this.notifyCustomerForOrder(
        orderId,
        'Kỹ thuật viên đã hoàn thành',
        `Kỹ thuật viên đã hoàn thành công việc cho đơn #${order.code} và gửi ảnh sau sửa. Vui lòng kiểm tra kết quả và xác nhận nghiệm thu để tiếp tục hoàn tất đơn.`,
        'COMPLETION_REQUESTED',
      );
      return manager.findOneByOrFail(ServiceOrder, { id: orderId });
    });
    return await this.closeCoveredInvoice(orderId) ? this.orderRepo.findOneByOrFail({ id: orderId }) : handedOver;
  }

  /** The booking guarantee may leave the customer nothing to pay: the invoice then closes by itself. */
  private async closeCoveredInvoice(orderId: string): Promise<boolean> {
    return await this.financeService?.settleCoveredByGuarantee?.(orderId) === true;
  }


  /**
   * The customer asks the technician to fix the declared parts before paying (PO 21/12/2026). Only while nothing has been
   * paid or started: the handover reopens and the technician hands over again, which reissues the invoice.
   */
  async requestHandoverUpdate(orderId: string, note: string, actor: { id: string; role: string }): Promise<ServiceOrder> {
    return this.dataSource.transaction(async manager => {
      const order = await authorizeOrder(manager, orderId, actor, 'customer', true);
      if (order.status !== ServiceOrderStatus.UNDER_REPAIR || !order.completionRequestedAt) throw new BusinessException(ErrorCodes.ORDER_INVALID_TRANSITION, 'Chỉ yêu cầu cập nhật khi kỹ thuật viên đã gửi bàn giao');
      // A device of a multi-device visit is paid with the whole visit: the customer app has no report button there either.
      const booking = await manager.findOneByOrFail(Booking, { id: order.bookingId });
      if (booking.visitGroupId) throw new BusinessException(ErrorCodes.ORDER_INVALID_TRANSITION, 'Máy thuộc lượt nhiều máy được thanh toán cùng cả lượt, hãy liên hệ FixHome nếu cần cập nhật linh kiện.');
      // One report per order: after one timed out, further disputes go through a support case.
      if (await manager.findOne(AuditLog, { select: { id: true }, where: { resourceType: 'service_order', resourceId: orderId, action: HANDOVER_UPDATE_EXPIRED_ACTION } })) throw new BusinessException(ErrorCodes.ORDER_INVALID_TRANSITION, 'Bạn đã báo một lần và hóa đơn đã được giữ lại. Cần hỗ trợ thêm, vui lòng liên hệ FixHome.');
      // Locked first, like every payment path, so a payment cannot slip in between the check and the update.
      const invoice = await manager.findOne(Invoice, { where: { serviceOrderId: orderId }, lock: { mode: 'pessimistic_write' } });
      if (!invoice || invoice.paymentStatus !== PaymentStatus.UNPAID) throw new BusinessException(ErrorCodes.ORDER_INVALID_TRANSITION, 'Hóa đơn đã thanh toán, không thể yêu cầu cập nhật');
      // A VNPay link the customer opened and abandoned expires by itself; only a live one counts as started.
      const started = await manager.query(
        `SELECT 1 FROM payments WHERE invoice_id = $1 AND (status = 'verified' OR (status = 'pending' AND (expires_at IS NULL OR expires_at > now())))
         UNION ALL SELECT 1 FROM cash_settlements WHERE service_order_id = $2
         UNION ALL SELECT 1 FROM cash_payment_intents WHERE status IN ('pending', 'received') AND (scope_id = $2 OR allocation_snapshot::text LIKE $3)
         UNION ALL SELECT 1 FROM voucher_payment_links WHERE scope_id = $2 OR allocation_snapshot::text LIKE $3 LIMIT 1`,
        [invoice.id, orderId, `%${orderId}%`],
      );
      if (started.length) throw new BusinessException(ErrorCodes.ORDER_INVALID_TRANSITION, 'Đã bắt đầu thanh toán nên không thể yêu cầu cập nhật');
      // A voucher hold was priced on the invoice about to be reissued; release it so the customer re-applies on the new total.
      await manager.update(VoucherReservation, { scopeId: orderId, state: ReservationState.RESERVED }, { state: ReservationState.RELEASED });
      await manager.update(ServiceOrder, orderId, { completionRequestedAt: null, handoverUpdateRequestedAt: new Date(), handoverUpdateNote: note.trim() });
      await this.auditLogService.logWithManager(manager, { actorUserId: actor.id, actorRole: actor.role, action: 'HANDOVER_UPDATE_REQUESTED', resourceType: 'service_order', resourceId: orderId, after: { note: note.trim() } });
      const assignment = await manager.findOneBy(TechnicianAssignment, { serviceOrderId: orderId, isActive: true });
      if (assignment?.technicianId && this.notificationsService) {
        void this.notificationsService.createNotification({
          userId: assignment.technicianId, title: 'Khách yêu cầu cập nhật linh kiện',
          message: `Khách hàng đề nghị cập nhật linh kiện đơn #${order.code}: "${note.trim()}". Vui lòng cập nhật rồi gửi bàn giao lại.`,
          type: 'HANDOVER_UPDATE_REQUESTED', referenceId: order.id, referenceType: 'SERVICE_ORDER',
        });
      }
      return manager.findOneByOrFail(ServiceOrder, { id: orderId });
    });
  }

  /**
   * A reopened handover the technician never answered must not hold the customer's payment forever: after
   * HANDOVER_UPDATE_TTL_MS the invoice is reissued with the parts as they are and the handover is sent again.
   * A proposal still waiting for the customer (or for a manager looking at it) is not the technician's turn, so it is left alone.
   * ponytail: fixed 24 h; make it a system_configs key if the PO wants it tunable.
   */
  async sweepStaleHandoverUpdates(limit = 20): Promise<number> {
    const stale: Array<{ id: string }> = await this.dataSource.query(
      `SELECT o.id FROM service_orders o
        WHERE o.status::text = $1 AND o.completion_requested_at IS NULL
          AND o.handover_update_requested_at < now() - ($2 * interval '1 millisecond')
          AND NOT EXISTS (SELECT 1 FROM additional_cost_requests a WHERE a.service_order_id = o.id AND a.status::text = $4 AND (a.expires_at > now()
            OR EXISTS (SELECT 1 FROM quote_disputes qd WHERE qd.additional_cost_request_id = a.id AND qd.status = 'OPEN')))
        ORDER BY o.handover_update_requested_at ASC LIMIT $3`,
      [ServiceOrderStatus.UNDER_REPAIR, HANDOVER_UPDATE_TTL_MS, limit, AdditionalCostStatus.PENDING_APPROVAL],
    );
    let expired = 0;
    for (const { id } of stale) {
      try {
        const order = await this.dataSource.transaction(async manager => {
          const current = await manager.findOne(ServiceOrder, { where: { id }, lock: { mode: 'pessimistic_write' } });
          if (!current || current.status !== ServiceOrderStatus.UNDER_REPAIR || current.completionRequestedAt || !current.handoverUpdateRequestedAt) return null;
          const invoice = await manager.findOneBy(Invoice, { serviceOrderId: id });
          if (!invoice || invoice.paymentStatus !== PaymentStatus.UNPAID) return null;
          // Parts approved but never installed are not billed: close them so the handover rules hold. A missing after photo
          // throws and rolls all of this back (ponytail: retried every sweep and logged; a manager alert if it ever matters).
          await manager.update(OrderPartDeclaration, { serviceOrderId: id, status: PartDeclarationStatus.APPROVED }, { status: PartDeclarationStatus.NOT_USED, notUsedReason: 'Tự động: hết hạn cập nhật bàn giao' });
          await this.assertCompletionReady(manager, current);
          const before = { grandTotal: invoice.grandTotal, partsTotal: invoice.partsTotal, laborTotal: invoice.laborTotal };
          await this.generateInvoice(id, manager, invoice);
          const after = await manager.findOneByOrFail(Invoice, { id: invoice.id });
          await this.auditLogService.logWithManager(manager, { actorUserId: null, actorRole: 'system', action: 'INVOICE_REISSUED', resourceType: 'invoice', resourceId: invoice.id, before, after: { grandTotal: after.grandTotal, partsTotal: after.partsTotal, laborTotal: after.laborTotal } });
          await manager.update(ServiceOrder, id, { completionRequestedAt: new Date(), handoverUpdateRequestedAt: null, handoverUpdateNote: null });
          await this.auditLogService.logWithManager(manager, { actorUserId: null, actorRole: 'system', action: HANDOVER_UPDATE_EXPIRED_ACTION, resourceType: 'service_order', resourceId: id });
          return current;
        });
        if (!order) continue;
        expired += 1;
        await this.closeCoveredInvoice(id);
        void this.notifyCustomerForOrder(id, 'Đơn đã sẵn sàng thanh toán',
          `Kỹ thuật viên chưa cập nhật linh kiện đơn #${order.code} trong 24 giờ nên hóa đơn được giữ theo danh sách hiện tại. Bạn có thể kiểm tra và thanh toán, hoặc liên hệ hỗ trợ nếu còn thiếu sót.`, 'HANDOVER_UPDATE_EXPIRED');
        const assignment = await this.dataSource.manager.findOneBy(TechnicianAssignment, { serviceOrderId: id, isActive: true });
        if (assignment?.technicianId && this.notificationsService) {
          void this.notificationsService.createNotification({
            userId: assignment.technicianId, title: 'Yêu cầu cập nhật linh kiện đã hết hạn',
            message: `Đơn #${order.code} đã chuyển sang bước thanh toán vì yêu cầu cập nhật linh kiện của khách quá 24 giờ chưa được xử lý.`,
            type: 'HANDOVER_UPDATE_EXPIRED', referenceId: id, referenceType: 'SERVICE_ORDER',
          });
        }
      } catch (error) {
        this.logger.warn(`handover update expiry failed for order ${id}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return expired;
  }

  async confirmCompletion(orderId: string, body: { feedback?: string; rating?: number; signatureUrl?: string }, actor: { id: string; role: string }): Promise<{ confirmation: CustomerServiceConfirmation; order: ServiceOrder }> {
    return this.dataSource.transaction(async manager => {
      const order = await authorizeOrder(manager, orderId, actor, 'customer', true);
      let confirmation = await manager.findOneBy(CustomerServiceConfirmation, { serviceOrderId: orderId });
      if (order.status === ServiceOrderStatus.COMPLETED && confirmation) return { order, confirmation };
      if (order.status !== ServiceOrderStatus.UNDER_REPAIR || !order.completionRequestedAt) throw new BusinessException(ErrorCodes.ORDER_INVALID_TRANSITION, 'Technician completion request required');
      await this.assertCompletionReady(manager, order);
      if (!confirmation) {
        confirmation = await manager.save(CustomerServiceConfirmation, manager.create(CustomerServiceConfirmation, { serviceOrderId: orderId, customerId: actor.id, confirmedAt: new Date(), feedback: body.feedback || null, rating: body.rating ?? null, signatureUrl: body.signatureUrl || null }));
        await this.auditLogService.logWithManager(manager, { actorUserId: actor.id, actorRole: actor.role, action: 'CUSTOMER_COMPLETION_CONFIRMED', resourceType: 'service_order', resourceId: orderId });
        if (this.notificationsService) {
          const assignment = await manager.findOneBy(TechnicianAssignment, { serviceOrderId: orderId, isActive: true });
          if (assignment?.technicianId) {
            void this.notificationsService.createNotification({
              userId: assignment.technicianId,
              title: 'Khách hàng đã nghiệm thu công việc!',
              message: `Khách hàng đã xác nhận nghiệm thu dịch vụ cho đơn #${order.code}${body.rating ? ` và đánh giá ${body.rating} sao!` : '.'} Cảm ơn bạn!`,
              type: 'COMPLETION_CONFIRMED',
              referenceId: order.id,
              referenceType: 'SERVICE_ORDER',
            });
          }
        }
      }
      await this.finalizeIfSatisfied(manager, order, actor);
      return { confirmation, order: await manager.findOneByOrFail(ServiceOrder, { id: orderId }) };
    });
  }


  /** Legacy route remains available, but cannot bypass the completion/payment gate. */
  async complete(orderId: string, _body: { completionNote?: string }, actor: { id: string; role: string }): Promise<ServiceOrder> {
    return this.dataSource.transaction(async manager => {
      const order = await authorizeOrder(manager, orderId, actor, 'technician', true);
      if (order.status === ServiceOrderStatus.COMPLETED) return order;
      if (await isCompletionHeld(manager, order.id)) throw new BusinessException(ErrorCodes.ORDER_INVALID_TRANSITION, 'Đơn đang được quản lý dịch vụ xem xét khiếu nại nên chưa thể hoàn tất.');
      if (await isSafetyPaused(manager, order.id)) throw new BusinessException(ErrorCodes.ORDER_INVALID_TRANSITION, 'Đơn đang được quản lý dịch vụ tạm dừng an toàn nên chưa thể hoàn tất.');
      if (!await this.finalizeIfSatisfied(manager, order, actor)) throw new BusinessException(ErrorCodes.ORDER_INVALID_TRANSITION, 'Verified payment is required');
      return manager.findOneByOrFail(ServiceOrder, { id: orderId });
    });
  }

  /** Manager re-checks completion after releasing a hold; completes the order only if every gate is met. */
  async retryCompletion(orderId: string, actor: { id: string; role: string }): Promise<{ completed: boolean; order: ServiceOrder }> {
    return this.dataSource.transaction(async manager => {
      const order = await authorizeOrder(manager, orderId, actor, 'read', true);
      if (order.status === ServiceOrderStatus.COMPLETED) return { completed: true, order };
      if (await isCompletionHeld(manager, order.id)) throw new BusinessException(ErrorCodes.ORDER_INVALID_TRANSITION, 'Đơn vẫn đang bị giữ hoàn tất bởi một khiếu nại chưa xử lý.');
      if (await isSafetyPaused(manager, order.id)) throw new BusinessException(ErrorCodes.ORDER_INVALID_TRANSITION, 'Đơn đang được quản lý dịch vụ tạm dừng an toàn nên chưa thể hoàn tất.');
      const completed = await this.finalizeIfSatisfied(manager, order, actor);
      return { completed, order: await manager.findOneByOrFail(ServiceOrder, { id: orderId }) };
    });
  }


  async cancel(orderId: string, body: { reason: string; onBehalfOfCustomer?: boolean; expectedAssignmentId?: string | null; expectedStatus?: ServiceOrderStatus; previewToken?: string }, actor: { id: string; role: string }): Promise<ServiceOrder> {
    if (!body.reason?.trim()) throw new BusinessException(ErrorCodes.VALIDATION_FAILED, 'Cancellation reason required');
    refuseSystemCancelReason(body.reason);
    // R-2 (retest 14/11): the SM web asks for 10 to 2,000 characters; the API must hold the same floor for staff.
    if ([Role.SERVICE_MANAGER, Role.ADMIN].includes(actor.role as Role) && body.reason.trim().length < 10) throw new BusinessException(ErrorCodes.VALIDATION_FAILED, 'Lý do hủy đơn cần ít nhất 10 ký tự.');
    const staff = [Role.SERVICE_MANAGER, Role.ADMIN].includes(actor.role as Role);
    // Absent is not null: null means "I saw no technician on it", absent means the client never read the order.
    if (staff && (body.expectedAssignmentId === undefined || !body.expectedStatus)) {
      throw new BusinessException(ErrorCodes.VALIDATION_FAILED, 'Thiếu thông tin đơn đang xem. Vui lòng tải lại đơn rồi thử lại.');
    }
    const reference = await authorizeOrder(this.dataSource.manager, orderId, actor);
    // L02: a previewed cancel reads the reputation terms once, so the preview check and the deduction use the same values.
    const deps = body.previewToken === undefined ? null : await this.cancelPreviewDeps();
    const notices: OrderNotice[] = [];
    const result = await this.dataSource.transaction(async manager => {
      const source = await manager.findOneByOrFail(Booking, { id: reference.bookingId });
      await lockPendingVisitCustomer(manager, source.customerId);
      const booking = await manager.findOneOrFail(Booking, { where: { id: reference.bookingId }, lock: { mode: 'pessimistic_write' } });
      // A one-child VisitGroup exception must use the audited SupportCase command.
      // The normal endpoint cannot safely distinguish money/custody exposure.
      refuseLoneGroupedBookingAction(booking);
      if (deps && body.previewToken !== undefined) await this.assertOrderCancelPreview(manager, booking, orderId, body.previewToken, actor, deps);
      if (staff) await this.assertCancelSnapshot(manager, orderId, body, actor);
      const cancelled = await this.cancelLocked(manager, booking, orderId, body, actor, undefined, false, notices, deps?.terms);
      await settleEndedGuarantee(manager, booking, actor);
      return cancelled;
    });
    this.publish(notices);
    return result;
  }

  /**
   * L02: what cancelling would do for the caller, from the rules the cancel command applies. Read only: no lock,
   * no write, no sweep. The returned previewToken, sent back with the cancel, refuses a confirm once anything shown changed.
   */
  async cancelPreview(orderId: string, actor: { id: string; role: string }): Promise<CancelPreview> {
    const manager = this.dataSource.manager;
    const order = await authorizeOrder(manager, orderId, actor, actor.role === Role.TECHNICIAN ? 'technician' : 'read');
    const booking = await manager.findOneByOrFail(Booking, { id: order.bookingId });
    return previewOrderCancel(manager, order, booking, actor, await this.cancelPreviewDeps());
  }

  /** L02: the customer's whole-visit cancel preview (owner only). */
  async visitCancelPreview(groupId: string, actor: { id: string; role: string }): Promise<CancelPreview> {
    return previewVisitCancel(this.dataSource.manager, groupId, actor, await this.cancelPreviewDeps());
  }

  /** The values one cancel command previews and applies: reputation terms read once, the delay-notice window. */
  async cancelPreviewDeps(): Promise<CancelPreviewDeps> {
    return {
      reputation: this.reputationService ?? null,
      terms: this.reputationService ? await this.reputationService.violationTerms() : null,
      delayWindowMinutes: await this.configService.getInt(OVERRUN_RELEASE_WINDOW_KEY, OVERRUN_RELEASE_WINDOW_DEFAULT_MINUTES),
    };
  }

  /**
   * The confirm of a previewed cancel: refuse (409, nothing written) when the order, its technician or the points
   * no longer match what the caller saw. Locks in the cancel path's order: booking (held), order, then the user
   * whose points move, so the compared points are the ones the deduction reads. A repeated confirm of an order
   * already cancelled keeps its usual answer.
   */
  private async assertOrderCancelPreview(
    manager: EntityManager, booking: Booking, orderId: string, previewToken: string, actor: { id: string; role: string }, deps: CancelPreviewDeps,
  ): Promise<void> {
    const order = await manager.findOneOrFail(ServiceOrder, { where: { id: orderId }, lock: { mode: 'pessimistic_write' } });
    if (order.status === ServiceOrderStatus.CANCELLED) return;
    if (actor.role === Role.TECHNICIAN) await manager.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [actor.id]);
    assertCancelPreviewFresh(previewToken, await previewOrderCancel(manager, order, booking, actor, deps));
  }

  /** L02: the visit-group booking-only cancel checks its preview token inside its own transaction, rows locked. */
  async assertVisitCancelPreview(manager: EntityManager, groupId: string, previewToken: string | undefined, actor: { id: string; role: string }, deps: CancelPreviewDeps): Promise<void> {
    if (previewToken === undefined) return;
    assertCancelPreviewFresh(previewToken, await previewVisitCancel(manager, groupId, actor, deps));
  }

  /** Staff cancel the order they confirmed on screen, not whatever it has become since. Booking row already locked. */
  private async assertCancelSnapshot(
    manager: EntityManager, orderId: string, body: { expectedAssignmentId?: string | null; expectedStatus?: ServiceOrderStatus }, actor: { id: string; role: string },
  ): Promise<void> {
    const order = await manager.findOneOrFail(ServiceOrder, { where: { id: orderId }, lock: { mode: 'pessimistic_write' } });
    if (order.status === ServiceOrderStatus.CANCELLED) {
      // The same manager sending the command again gets the finished result; somebody else's cancellation is news.
      const done = await manager.findOne(Cancellation, { where: { serviceOrderId: orderId }, order: { createdAt: 'DESC' } });
      if (done?.actorUserId === actor.id) return;
    }
    const active = await manager.find(TechnicianAssignment, { where: { serviceOrderId: orderId, isActive: true } });
    if (order.status !== body.expectedStatus || active.length > 1 || (active[0]?.id ?? null) !== body.expectedAssignmentId) {
      throw new BusinessException(ErrorCodes.CONFLICT, 'Đơn đã thay đổi, vui lòng tải lại và kiểm tra lại trước khi huỷ.');
    }
  }

  /**
   * Cancel a whole visit of several devices after its technician accepted
   * (PO 21/10/2026): the customer cancels every order, or the technician, before
   * arriving, drops every order and the visit is matched again through its lead
   * booking. Each order is cancelled by the single-order rules; points are taken
   * and people are told once for the visit, not once per device.
   */
  async cancelVisit(groupId: string, body: { reason: string; previewToken?: string }, actor: { id: string; role: string }): Promise<ServiceOrder[]> {
    if (!body.reason?.trim()) throw new BusinessException(ErrorCodes.VALIDATION_FAILED, 'Cancellation reason required');
    refuseSystemCancelReason(body.reason);
    if (actor.role !== Role.CUSTOMER && actor.role !== Role.TECHNICIAN) throw new ForbiddenException('Order not found or access denied');
    // L02: only the customer's visit cancel has a preview; the reputation terms are read once for check and deduction.
    if (body.previewToken !== undefined && actor.role !== Role.CUSTOMER) throw new BusinessException(ErrorCodes.VALIDATION_FAILED, 'previewToken chỉ dùng cho khách huỷ cả lượt.');
    const deps = body.previewToken === undefined ? null : await this.cancelPreviewDeps();
    const notices: OrderNotice[] = [];
    // Every row is locked when `before` runs (the customer's own user row first), so the preview compares what is written.
    const before = !deps ? undefined : async (_held: unknown, manager: EntityManager) => {
      assertCancelPreviewFresh(body.previewToken, await previewVisitCancel(manager, groupId, actor, deps));
      return { waivePenalty: false };
    };
    const cancelled = await this.dataSource.transaction(manager => this.cancelVisitLocked(manager, groupId, body, actor, notices, before, deps?.terms));
    this.publish(notices);
    return cancelled;
  }

  /**
   * The visit's cancellation inside the caller's transaction. `before` runs once every row is locked and nothing is
   * written yet: it may refuse, and tells whether the customer keeps their points.
   */
  private async cancelVisitLocked(
    manager: EntityManager, groupId: string, body: { reason: string }, actor: { id: string; role: string }, notices: OrderNotice[],
    before?: (held: Array<{ booking: Booking; order: ServiceOrder }>, manager: EntityManager) => Promise<{ waivePenalty: boolean }>,
    terms?: ViolationTerms | null,
  ): Promise<ServiceOrder[]> {
    const source = await manager.findOneBy(VisitGroup, { id: groupId });
    if (!source) throw new ForbiddenException('Order not found or access denied');
    if (actor.role === Role.CUSTOMER && source.customerId !== actor.id) {
      throw new ForbiddenException('Order not found or access denied');
    }
    await lockPendingVisitCustomer(manager, source.customerId);
    // The lead booking's row is the visit's lock, taken first like Accept.
    const leadItem = await manager.findOne(VisitGroupItem, { where: { groupId }, order: { sequence: 'ASC' } });
    const lead = leadItem && await manager.findOne(Booking, { where: { id: leadItem.bookingId }, lock: { mode: 'pessimistic_write' } });
    if (!lead) throw new ForbiddenException('Order not found or access denied');
    await manager.findOne(VisitGroup, { where: { id: groupId }, lock: { mode: 'pessimistic_write' } });
    // The lead goes last: its rematch moves the other devices back to matching with it.
    const children = [...await groupSiblings(manager, lead, true), lead];
    const held: Array<{ booking: Booking; order: ServiceOrder }> = [];
    for (const booking of children) {
      const order = await manager.findOneBy(ServiceOrder, { bookingId: booking.id });
      if (order && order.status !== ServiceOrderStatus.CANCELLED) held.push({ booking, order: await authorizeOrder(manager, order.id, actor, actor.role === Role.TECHNICIAN ? 'technician' : 'customer', true) });
    }
    if (!held.length) throw new BusinessException(ErrorCodes.ORDER_INVALID_TRANSITION, 'Chưa có thợ nhận lượt sửa này.');
    // Refuse before writing anything, so the visit never ends half cancelled.
    for (const { order } of held) {
      const own = actor.role === Role.TECHNICIAN ? await manager.findOneBy(TechnicianAssignment, { serviceOrderId: order.id, technicianId: actor.id, isActive: true }) : null;
      if (own && await findArrival(manager, order.id, { ...own, technicianId: actor.id })) throw new BusinessException(ErrorCodes.ORDER_INVALID_TRANSITION, 'After arrival, request Service Manager exception handling');
      if (actor.role === Role.CUSTOMER && order.status === ServiceOrderStatus.UNDER_REPAIR) throw new BusinessException(ErrorCodes.ORDER_INVALID_TRANSITION, 'During repair, request Service Manager exception handling');
    }
    const { waivePenalty } = before ? await before(held, manager) : { waivePenalty: false };
    const results: ServiceOrder[] = [];
    for (const [index, { booking, order }] of held.entries()) {
      results.push(await this.cancelLocked(manager, booking, order.id, body, actor, { primary: index === held.length - 1 }, waivePenalty, notices, terms));
    }
    if (actor.role === Role.CUSTOMER) await manager.update(VisitGroup, groupId, { status: 'cancelled' });
    // Once for the visit, after every device: a visit has one guarantee.
    await settleEndedGuarantee(manager, visitScope(groupId), actor);
    return results;
  }

  /**
   * One order's cancellation, the booking row already locked. \`visit.primary\`
   * false marks another device of a visit being cancelled together: its order is
   * closed or dropped the same way, without points, notices or a rematch of its own.
   * Notices are collected in `notices`; the caller publishes them after its transaction commits.
   */
  private async cancelLocked(
    manager: EntityManager, booking: Booking, orderId: string, body: { reason: string; onBehalfOfCustomer?: boolean }, actor: { id: string; role: string },
    visit?: { primary: boolean }, waivePenalty = false, notices: OrderNotice[] = [], terms?: ViolationTerms | null,
  ): Promise<ServiceOrder> {
    const secondary = visit?.primary === false;
    const order = await authorizeOrder(manager, orderId, actor, actor.role === Role.TECHNICIAN ? 'technician' : 'read', true);
    if (order.status === ServiceOrderStatus.CANCELLED) return order;
    if (order.status === ServiceOrderStatus.UNDER_REPAIR &&
        [Role.SERVICE_MANAGER, Role.ADMIN].includes(actor.role as Role)) {
      throw new BusinessException(ErrorCodes.ORDER_INVALID_TRANSITION, 'Dùng resolve-interruption để đóng đơn đang sửa và hồ sơ hỗ trợ cùng lúc.');
    }
    // Arrived means the technician holding the order now checked in on this assignment: an earlier
    // turn's check-in stays on the order but says nothing about the current one.
    const assignment = await manager.findOneBy(TechnicianAssignment, { serviceOrderId: orderId, ...(actor.role === Role.TECHNICIAN ? { technicianId: actor.id } : {}), isActive: true });
    const arrived = assignment ? await findArrival(manager, orderId, assignment) : null;
    if (actor.role === Role.TECHNICIAN && arrived) throw new BusinessException(ErrorCodes.ORDER_INVALID_TRANSITION, 'After arrival, request Service Manager exception handling');
    if (actor.role === Role.CUSTOMER && order.status === ServiceOrderStatus.UNDER_REPAIR) throw new BusinessException(ErrorCodes.ORDER_INVALID_TRANSITION, 'During repair, request Service Manager exception handling');
    const from = order.status;
    if (actor.role === Role.TECHNICIAN && [ServiceOrderStatus.ACCEPTED, ServiceOrderStatus.EN_ROUTE].includes(from)) {
      await manager.update(TechnicianAssignment, { serviceOrderId: orderId, isActive: true }, { isActive: false, unassignedAt: new Date(), unassignReason: body.reason });
      const withdrawal = await manager.save(Cancellation, manager.create(Cancellation, { serviceOrderId: orderId, actor: CancelActor.TECHNICIAN, actorUserId: actor.id, technicianAssignmentId: assignment?.id ?? null, assignmentRecorded: true, reason: body.reason, stateAtCancel: from, strikeApplied: false, compensationStatus: CompensationStatus.NOT_ELIGIBLE }));
      if (secondary) {
        // Another device of the visit: the lead booking's rematch below finds the replacement for all.
        await manager.insert(OrderStatusHistory, { serviceOrderId: orderId, fromStatus: from, toStatus: from, actorUserId: actor.id, actorRole: actor.role, reason: 'Kỹ thuật viên rút trước khi tới, đang xử lý phân công lại cả lượt. Lý do: ' + body.reason });
        await this.auditLogService.logWithManager(manager, { actorUserId: actor.id, actorRole: actor.role, action: 'TECHNICIAN_WITHDRAWAL_REMATCH', resourceType: 'service_order', resourceId: orderId, after: { reason: body.reason, strikeApplied: false, visitGroupId: booking.visitGroupId } });
        return order;
      }
      await this.reputationService?.penalize(manager, { userId: actor.id, role: Role.TECHNICIAN, reason: `Huỷ nhận đơn #${order.code}: ${body.reason}`, serviceOrderId: orderId, cancellationId: withdrawal.id }, terms ?? undefined);
      // BUG_DETECTOR_WITHDRAW_OUTCOME: customer notice only after matching decision.
      const previous = await manager.find(BookingInvitation, { where: { bookingId: booking.id }, order: { priorityOrder: 'ASC' } });
      const last = Math.max(0, ...previous.filter(inv => inv.status === InvitationStatus.ACCEPTED).map(inv => inv.priorityOrder));
      // Append a fresh invitation round; the original dispatch history stays immutable.
      const remaining = previous.filter(inv => inv.priorityOrder > last && inv.status === InvitationStatus.CANCELLED);
      // Operational release must succeed at cap. Reuse the existing CLOSED/no-replacement
      // outcome instead of rolling release back or creating a third pending visit.
      const quotaAllowsRematch = await checkPendingVisitQuota(manager, booking.customerId, booking.visitGroupId ?? booking.id, false);
      const offset = Math.max(0, ...previous.map(inv => inv.priorityOrder));
      const group = quotaAllowsRematch && remaining.length > 0
        ? manager.create(BookingInvitationGroup, { id: randomUUID(), bookingId: booking.id })
        : null;
      if (group) await manager.save(group);
      for (const [index, candidate] of (quotaAllowsRematch ? remaining : []).entries()) await manager.save(BookingInvitation, manager.create(BookingInvitation, { groupId: group!.id, bookingId: booking.id, technicianId: candidate.technicianId, priorityOrder: offset + index + 1, status: InvitationStatus.STANDBY, invitedAt: new Date(), expiresAt: null }));
      booking.status = quotaAllowsRematch ? BookingStatus.MATCHING : BookingStatus.CLOSED;
      await manager.save(booking);
      await mirrorGroupStatus(manager, booking, booking.status);
      if (quotaAllowsRematch) await activateNextInvitation(manager, booking, await this.configService.getInt('matching.invitation_ttl_minutes', 30), invitationActivatedHook(notice => notices.push(notice)));
      // Re-read the persisted result: activateNextInvitation updates Booking via manager.update.
      const rematch = await manager.findOneBy(Booking, { id: booking.id });
      if (!rematch || ![BookingStatus.MATCHING, BookingStatus.CLOSED].includes(rematch.status))
        throw new BusinessException(ErrorCodes.CONFLICT, 'Không xác định được kết quả tìm thợ thay thế.');
      if (rematch.status === BookingStatus.CLOSED) {
        // No eligible replacement. Keep physical RECEIVED parts awaiting the Service Manager;
        // generic commitTransition(CANCELLED) would incorrectly cancel those part requests.
        for (const sibling of [booking, ...await groupSiblings(manager, booking, true)]) {
          const affected = sibling.id === booking.id
            ? order
            : await manager.findOne(ServiceOrder, { where: { bookingId: sibling.id }, lock: { mode: 'pessimistic_write' } });
          if (!affected || affected.status === ServiceOrderStatus.CANCELLED) continue;
          if (![ServiceOrderStatus.ACCEPTED, ServiceOrderStatus.EN_ROUTE].includes(affected.status) ||
              !ServiceOrderStateMachine.canTransition(affected.status, ServiceOrderStatus.CANCELLED) ||
              affected.paymentStatus === PaymentStatus.PAID ||
              await manager.count(TechnicianAssignment, { where: { serviceOrderId: affected.id, isActive: true } }))
            throw new BusinessException(ErrorCodes.ORDER_INVALID_TRANSITION, 'Đơn cần quản lý kiểm tra trước khi đóng.');
          const closedAt = new Date();
          const previousStatus = affected.status;
          await manager.update(ServiceOrder, affected.id, { status: ServiceOrderStatus.CANCELLED, cancelledAt: closedAt });
          await manager.insert(OrderStatusHistory, { serviceOrderId: affected.id, fromStatus: previousStatus,
            toStatus: ServiceOrderStatus.CANCELLED, actorUserId: actor.id, actorRole: actor.role,
            reason: quotaAllowsRematch ? 'Thợ đã rút và không còn thợ thay thế đủ điều kiện.' : 'Thợ đã rút; khách đã đủ hai lượt đang chờ, không mở thêm lượt tìm thợ.' });
          await this.auditLogService.logWithManager(manager, { actorUserId: actor.id, actorRole: actor.role,
            action: 'TECHNICIAN_WITHDRAWAL_NO_REPLACEMENT', resourceType: 'service_order',
            resourceId: affected.id, before: { status: previousStatus }, after: { status: ServiceOrderStatus.CANCELLED } });
          affected.status = ServiceOrderStatus.CANCELLED;
          affected.cancelledAt = closedAt;
        }
      } else {
        await manager.insert(OrderStatusHistory, { serviceOrderId: orderId, fromStatus: from, toStatus: from,
          actorUserId: actor.id, actorRole: actor.role,
          reason: 'Kỹ thuật viên rút trước khi tới, đang tìm thợ thay. Lý do: ' + body.reason });
      }
      // Durable customer notification in the same transaction, after the rematch decision.
      if (booking.customerId) await manager.insert(Notification, {
        userId: booking.customerId,
        title: rematch.status === BookingStatus.CLOSED ? 'Chưa tìm được thợ thay thế' : 'Đang tìm thợ thay thế',
        message: rematch.status === BookingStatus.CLOSED
          ? 'Thợ đã rút khỏi đơn #' + order.code + (quotaAllowsRematch
            ? '. Hiện chưa có thợ thay thế phù hợp; bạn có thể đặt lại lịch.'
            : '. Bạn đã có hai lượt sửa chữa chờ nhận. Vui lòng chờ hoặc hủy một yêu cầu trước khi đặt lại.')
          : 'Thợ đã rút khỏi đơn #' + order.code + '. FixHome đang tìm thợ thay thế cho bạn.',
        type: 'ORDER_CANCELLED', referenceId: order.id, referenceType: 'SERVICE_ORDER', isRead: false,
      });
      await this.auditLogService.logWithManager(manager, { actorUserId: actor.id, actorRole: actor.role, action: 'TECHNICIAN_WITHDRAWAL_REMATCH', resourceType: 'service_order', resourceId: orderId, after: { reason: body.reason, strikeApplied: false, rematchBlockedBy: quotaAllowsRematch ? null : ErrorCodes.PENDING_VISIT_LIMIT_REACHED } });
      return order;
    }
    await this.commitTransition(manager, order, ServiceOrderStatus.CANCELLED, actor, body.reason);
    await closeBookingForCancelledOrder(manager, booking.id);
    // PO 09/12/2026: the customer may only cancel through a Service Manager (they call in). When the manager
    // cancels at the customer's request after the technician checked in, the record stays a staff
    // cancellation (who pressed it) but is marked eligible so the manager can grant the Priority Boost.
    const forCustomer = Boolean(body.onBehalfOfCustomer) && [Role.SERVICE_MANAGER, Role.ADMIN].includes(actor.role as Role);
    const cancellation = await manager.save(Cancellation, manager.create(Cancellation, { serviceOrderId: orderId, actor: actor.role as unknown as CancelActor, actorUserId: actor.id, technicianAssignmentId: assignment?.id ?? null, assignmentRecorded: true, reason: forCustomer ? `${ON_BEHALF_OF_CUSTOMER_PREFIX}${body.reason}` : body.reason, stateAtCancel: from, strikeApplied: false, compensationStatus: forCustomer && arrived ? CompensationStatus.ELIGIBLE : CompensationStatus.NOT_ELIGIBLE }));
    // A customer who cancels an order a technician already holds loses points (PO 08/10/2026); staff cancellations cost nobody points.
    // A visit cancelled together costs the points of one cancellation.
    // waivePenalty: the customer cancels because the technician told them they would be late (PO 31/10/2026).
    // F3: the same rule while the order waits for a replacement technician; only the wording says so.
    if (actor.role === Role.CUSTOMER && !secondary && !waivePenalty) {
      const situation = assignment ? 'đã có thợ nhận' : 'đang chờ thợ thay thế';
      await this.reputationService?.penalize(manager, { userId: actor.id, role: Role.CUSTOMER, reason: `Huỷ đơn #${order.code} ${situation}: ${body.reason}`,
        notice: `Huỷ đơn ${situation}`, serviceOrderId: orderId, cancellationId: cancellation.id }, terms ?? undefined);
    }
    await manager.update(TechnicianAssignment, { serviceOrderId: orderId, isActive: true }, { isActive: false, unassignedAt: new Date(), unassignReason: body.reason });
    await this.auditLogService.logWithManager(manager, { actorUserId: actor.id, actorRole: actor.role, action: arrived ? 'CANCELLATION_REQUIRES_REVIEW' : 'ORDER_CANCEL', resourceType: 'service_order', resourceId: orderId, after: { reason: body.reason, strikeApplied: false } });
    if (!secondary) {
      if (assignment?.technicianId && actor.role !== Role.TECHNICIAN) {
        notices.push({
          userId: assignment.technicianId,
          title: 'Đơn hàng đã bị huỷ',
          message: `Đơn hàng #${order.code} đã bị huỷ bởi ${actor.role === Role.CUSTOMER ? 'Khách hàng' : actor.role === Role.SERVICE_MANAGER ? 'Quản lý dịch vụ' : 'Quản trị viên'}. Lý do: "${body.reason}".`,
          type: 'ORDER_CANCELLED',
          referenceId: order.id,
          referenceType: 'SERVICE_ORDER',
        });
      }
      if (booking.customerId && actor.role !== Role.CUSTOMER) {
        notices.push({
          userId: booking.customerId,
          title: 'Đơn hàng đã bị huỷ',
          message: `Đơn hàng #${order.code} đã bị huỷ. Lý do: "${body.reason}".`,
          type: 'ORDER_CANCELLED',
          referenceId: order.id,
          referenceType: 'SERVICE_ORDER',
        });
      }
    }
    return manager.findOneByOrFail(ServiceOrder, { id: orderId });
  }


  /**
   * "Không sửa được" (PO 21/10/2026, G0-2 2A): an approved device of a visit that
   * the technician could not make work. In one step the device ends at 0 đồng
   * (no invoice, no points taken from anyone), the customer is told, and a support
   * case carries the reason and what became of each part received, so a manager
   * checks the parts and settles any dispute. The other devices go on and the
   * visit is paid once without this one. Parts already received stay with their
   * requests for the manager; only what nobody picked up is released.
   */
  async reportRepairFailed(orderId: string, dto: RepairFailedDto, actor: { id: string; role: string }): Promise<ServiceOrder> {
    if (actor.role !== Role.TECHNICIAN) throw new ForbiddenException('Technician role required');
    const request = repairFailureRequest(dto);
    const reference = await this.dataSource.manager.findOneBy(ServiceOrder, { id: orderId });
    if (!reference) throw new ForbiddenException('Order not found or access denied');
    let incidentId: string | null = null;
    const result = await this.dataSource.transaction(async manager => {
      // Authenticate before either pessimistic lock. A cancelled replay has no
      // active assignment, so only its linked owned incident grants access.
      const assigned = await manager.findOneBy(TechnicianAssignment, { serviceOrderId: orderId, technicianId: actor.id, isActive: true });
      if (!assigned) {
        const replay = await repairFailureIncident(manager, reference);
        if (replay?.incident.technicianId !== actor.id) throw new ForbiddenException('Order not found or access denied');
      }
      await lockGuaranteeCustomer(manager, { serviceOrderId: orderId });
      const booking = await manager.findOneOrFail(Booking, { where: { id: reference.bookingId }, lock: { mode: 'pessimistic_write' } });
      // Replays authenticate against the strictly linked incident because the
      // successful command closes the assignment. Never reopen that assignment.
      const locked = await manager.findOne(ServiceOrder, { where: { id: orderId }, lock: { mode: 'pessimistic_write' } });
      const prior = locked && await repairFailureIncident(manager, locked);
      if (prior) {
        if (prior.incident.technicianId !== actor.id) throw new ForbiddenException('Order not found or access denied');
        if (JSON.stringify(prior.request) !== JSON.stringify(request)) throw new BusinessException(ErrorCodes.CONFLICT, 'Báo cáo đã được ghi nhận với nội dung khác.');
        incidentId = prior.incident.id;
        return locked;
      }
      const order = await authorizeOrder(manager, orderId, actor, 'technician', true);
      if (order.status !== ServiceOrderStatus.UNDER_REPAIR || order.completionRequestedAt) throw new BusinessException(ErrorCodes.ORDER_INVALID_TRANSITION, 'Chỉ báo không sửa được khi đang sửa thiết bị đã duyệt.');
      if (await manager.findOneBy(Invoice, { serviceOrderId: orderId }) ||
          await manager.findOneBy(Quotation, { serviceOrderId: orderId, status: QuotationStatus.SENT }) ||
          (booking.pricingModeSnapshot !== ServicePricingMode.FIXED_PRICE &&
            !await manager.findOneBy(Quotation, { serviceOrderId: orderId, technicianId: actor.id, status: QuotationStatus.APPROVED }))) {
        throw new BusinessException(ErrorCodes.ORDER_INVALID_TRANSITION, 'Đơn cần có báo giá đã duyệt và chưa chốt hóa đơn.');
      }
      const photoIds = request.photoEvidenceIds;
      const photos = photoIds.length ? await manager.find(RepairEvidence, { where: { id: In(photoIds), serviceOrderId: orderId, uploaderId: actor.id, type: EvidenceType.ADDITIONAL } }) : [];
      const privatePrefix = `cloudinary://evidence/fixhome/evidence/${orderId}/${actor.id}/`;
      if (photos.length !== photoIds.length || photos.some(photo =>
        !['image/jpeg', 'image/png', 'image/webp'].includes(photo.mimeType) ||
        !photo.mediaUrl?.startsWith(privatePrefix) || !/^[a-zA-Z0-9-]+$/.test(photo.mediaUrl.slice(privatePrefix.length)))) {
        throw new BusinessException(ErrorCodes.VALIDATION_FAILED, 'Ảnh phải là ảnh riêng tư do bạn tải lên cho đơn này.');
      }
      const label = REPAIR_FAILURE_REASONS[dto.reason];
      const reason = [label, dto.note?.trim()].filter(Boolean).join('. ');
      await this.commitTransition(manager, order, ServiceOrderStatus.CANCELLED, actor, `Không sửa được: ${reason}`, 'repair_failure');
      await manager.update(AdditionalCostRequest, { serviceOrderId: orderId, status: AdditionalCostStatus.PENDING_APPROVAL }, { status: AdditionalCostStatus.CANCELLED, decidedAt: new Date() });
      // A failed child is terminal: close its detailed technician access while
      // leaving the sibling orders and assignments untouched.
      await manager.update(TechnicianAssignment, { serviceOrderId: orderId, isActive: true }, { isActive: false, unassignedAt: new Date(), unassignReason: 'Không sửa được' });
      await manager.update(ServiceOrder, orderId, { laborTotal: 0, partsTotal: 0, grandTotal: 0 });
      await manager.update(Booking, booking.id, { status: BookingStatus.CANCELLED });
      await recordVisitOutcome(manager, booking, 'failed', reason);
      const incident = await manager.save(SupportCase, manager.create(SupportCase, {
        caseType: SupportCaseType.MID_JOB_INTERRUPTION,
        status: SupportCaseStatus.OPEN,
        bookingId: booking.id,
        serviceOrderId: orderId,
        customerId: booking.customerId,
        technicianId: actor.id,
        createdByUserId: actor.id,
        reason: `Không sửa được thiết bị đơn #${order.code}`,
        description: reason,
        evidenceRefs: photoIds,
        isUrgent: false,
      }));
      incidentId = incident.id;
      // This receipt is workflow authority: insert strictly, unlike the legacy
      // best-effort audit logger. The locked order serializes competing reports.
      await manager.insert(AuditLog, {
        actorUserId: actor.id, actorRole: actor.role, action: REPAIR_FAILURE_ACTION,
        resourceType: 'service_order', resourceId: orderId,
        after: { version: 1, incidentId: incident.id, request, visitGroupId: booking.visitGroupId ?? null },
      });
      const staff = await manager.find(User, { where: { role: In([Role.ADMIN, Role.SERVICE_MANAGER]), status: AccountStatus.ACTIVE, isActive: true }, select: { id: true } });
      // Durable REST notices join the incident transaction. Existing DB change
      // notifications handle realtime; no external delivery guarantee is claimed.
      await manager.insert(Notification, [
        { userId: booking.customerId, title: 'Thiết bị không sửa được', message: `Thiết bị của đơn #${order.code} không sửa được và không tính tiền sửa. FixHome đã ghi nhận để hỗ trợ bạn.`, type: REPAIR_FAILURE_ACTION, referenceId: orderId, referenceType: 'SERVICE_ORDER' },
        ...staff.map(user => ({ userId: user.id, title: 'Cần xử lý thiết bị không sửa được', message: `Đơn #${order.code} có báo cáo không sửa được. Vui lòng xem hồ sơ hỗ trợ và kiểm tra nghĩa vụ linh kiện.`, type: REPAIR_FAILURE_ACTION, referenceId: incident.id, referenceType: 'SUPPORT_CASE' })),
      ]);
      await settleEndedGuarantee(manager, booking, actor);
      return manager.findOneByOrFail(ServiceOrder, { id: orderId });
    });
    // The last device of a visit to end: the ones repaired may be covered already.
    await this.closeCoveredInvoice(orderId);
    // The audit receipt is durable before this best-effort dispatch. A failed
    // dispatch must never undo the repair report; the voucher sweep retries it.
    if (incidentId && this.vouchersService) {
      try { await this.vouchersService.issueAutoCompensation(incidentId); }
      catch (error) { this.logger?.warn(`Repair compensation pending: ${error instanceof Error ? error.message : String(error)}`); }
    }
    return result;
  }

  /** Thợ xem đơn này có được nhả vì đơn trước chưa xong không (PO 20/10/2026). */
  async overrunReleaseStatus(orderId: string, actor: { id: string; role: string }): Promise<OverrunReleaseCheck & { canRelease: boolean; delayNotice: (DelayNoticeView & { reason: string | null; evidenceIds: string[] }) | null }> {
    const order = await authorizeOrder(this.dataSource.manager, orderId, actor, 'technician');
    const windowMinutes = await this.configService.getInt(OVERRUN_RELEASE_WINDOW_KEY, OVERRUN_RELEASE_WINDOW_DEFAULT_MINUTES);
    const assignment = await this.dataSource.manager.findOneBy(TechnicianAssignment, { serviceOrderId: orderId, technicianId: actor.id, isActive: true });
    // A report left by an earlier technician is not this one's to read back.
    const notice = noticePredates(order, assignment) ? null : delayNoticeView(order);
    // The technician who wrote the report reads back what they sent: the description and the photos. The customer's view of the order never carries these.
    const written = notice && order.delaySupportCaseId ? await this.dataSource.manager.findOneBy(SupportCase, { id: order.delaySupportCaseId }) : null;
    const check = await checkOverrunRelease(this.dataSource.manager, order, actor.id, windowMinutes);
    const booking = check.eligible ? await this.dataSource.manager.findOneBy(Booking, { id: order.bookingId }) : null;
    return {
      ...check,
      // `eligible` also opens the delay notice, which a visit of several devices may send; releasing one device of it is refused.
      canRelease: check.eligible && !!booking && !booking.visitGroupId,
      delayNotice: notice ? { ...notice, reason: written?.reason ?? null, evidenceIds: written?.evidenceRefs ?? [] } : null,
    };
  }

  /**
   * PO 31/10/2026: a report that the next order will be late or released is never a bare tap. It needs a reason,
   * 1 to 3 private photos of the job still under repair and a confirmation, and becomes a support case the
   * manager reads. Returns the case; `changed` is false when an open case already holds the same words and photos.
   */
  private async recordDelayReport(
    manager: EntityManager,
    p: { order: ServiceOrder; booking: Booking; check: OverrunReleaseCheck; actor: { id: string; role: string }; report: DelayReportDto },
  ): Promise<{ supportCaseId: string; changed: boolean }> {
    const { order, booking, check, actor, report } = p;
    const current = check.currentOrderId ? await manager.findOne(ServiceOrder, { where: { id: check.currentOrderId } }) : null;
    if (!current || current.status !== ServiceOrderStatus.UNDER_REPAIR || current.completionRequestedAt) {
      throw new BusinessException(ErrorCodes.ORDER_INVALID_TRANSITION, 'Chỉ báo khi đơn bạn đang làm còn đang sửa và chưa yêu cầu bàn giao.');
    }
    const ids = [...new Set(report.evidenceIds.map(id => id.toLowerCase()))];
    const photos = await manager.find(RepairEvidence, { where: { id: In(ids), serviceOrderId: current.id, uploaderId: actor.id, type: EvidenceType.ADDITIONAL } });
    const prefix = `cloudinary://evidence/fixhome/evidence/${current.id}/${actor.id}/`;
    if (!ids.length || photos.length !== ids.length || photos.some(photo => !['image/jpeg', 'image/png', 'image/webp'].includes(photo.mimeType)
      || !photo.mediaUrl?.startsWith(prefix) || !/^[a-zA-Z0-9-]+$/.test(photo.mediaUrl.slice(prefix.length)))) {
      throw new BusinessException(ErrorCodes.VALIDATION_FAILED, 'Ảnh phải là ảnh riêng tư do bạn tải lên cho đơn đang sửa.');
    }
    const open = order.delaySupportCaseId
      ? await manager.findOne(SupportCase, { where: { id: order.delaySupportCaseId, status: SupportCaseStatus.OPEN }, lock: { mode: 'pessimistic_write' } }) : null;
    if (open) {
      if (open.reason === report.reason && JSON.stringify(open.evidenceRefs ?? []) === JSON.stringify(ids)) return { supportCaseId: open.id, changed: false };
      await manager.update(SupportCase, open.id, { reason: report.reason, evidenceRefs: ids });
      return { supportCaseId: open.id, changed: true };
    }
    const created = await manager.save(SupportCase, manager.create(SupportCase, {
      caseType: SupportCaseType.TECHNICIAN_DELAY, status: SupportCaseStatus.OPEN, bookingId: booking.id, serviceOrderId: order.id,
      customerId: booking.customerId, technicianId: actor.id, createdByUserId: actor.id, assignedManagerId: null,
      reason: report.reason, description: null, evidenceRefs: ids, isUrgent: false, respondBy: null, holdCompletion: false, workflowVersion: 0,
    }));
    const staff = await manager.find(User, { where: { role: In([Role.ADMIN, Role.SERVICE_MANAGER]), status: AccountStatus.ACTIVE, isActive: true }, select: { id: true } });
    if (staff.length) {
      await manager.insert(Notification, staff.map(user => ({
        userId: user.id, title: 'Kỹ thuật viên báo không kịp đơn kế tiếp',
        message: `Kỹ thuật viên đang làm đơn #${current.code} báo không kịp đơn #${order.code} (${DELAY_REASON_LABELS[report.reasonCode]}). Hồ sơ có lý do và ảnh để xem.`,
        type: 'TECHNICIAN_DELAY_REPORTED', referenceId: created.id, referenceType: 'SUPPORT_CASE' })));
    }
    return { supportCaseId: created.id, changed: true };
  }

  /** The report is read-only for the manager, so it closes itself once the customer answers or the order is released. */
  private async closeDelayCase(manager: EntityManager, supportCaseId: string | null | undefined, resolutionCode: string, resolutionReason: string): Promise<void> {
    if (!supportCaseId) return;
    await manager.update(SupportCase, { id: supportCaseId, status: SupportCaseStatus.OPEN }, { status: SupportCaseStatus.RESOLVED, resolutionCode, resolutionReason, resolvedAt: new Date() });
  }

  /**
   * PO 31/10/2026: a technician still on another job tells the customer this order will start late by
   * 30/60/90/120 minutes, with a reason and photos. Same eligibility as the release; nothing changes on the order
   * until the customer answers (decideDelay) or the technician releases it.
   */
  async sendDelayNotice(orderId: string, dto: DelayNoticeDto, actor: { id: string; role: string }): Promise<ServiceOrder> {
    const delayMinutes = dto.delayMinutes;
    if (!(DELAY_NOTICE_MINUTES as readonly number[]).includes(delayMinutes)) throw new BusinessException(ErrorCodes.VALIDATION_FAILED, 'Số phút báo trễ không hợp lệ.');
    const reference = await authorizeOrder(this.dataSource.manager, orderId, actor, 'technician');
    const windowMinutes = await this.configService.getInt(OVERRUN_RELEASE_WINDOW_KEY, OVERRUN_RELEASE_WINDOW_DEFAULT_MINUTES);
    const result = await this.dataSource.transaction(async manager => {
      const booking = await manager.findOneOrFail(Booking, { where: { id: reference.bookingId }, lock: { mode: 'pessimistic_write' } });
      const order = await authorizeOrder(manager, orderId, actor, 'technician', true);
      const check = await checkOverrunRelease(manager, order, actor.id, windowMinutes);
      if (!check.eligible) throw new BusinessException(ErrorCodes.ORDER_INVALID_TRANSITION, 'Chỉ báo trễ khi bạn đang làm đơn khác và đơn này sắp tới giờ hẹn.', { block: check.block });
      const recorded = await this.recordDelayReport(manager, { order, booking, check, actor, report: dto });
      // Same notice sent again (a retry) changes nothing and tells nobody twice.
      if (!recorded.changed && order.delayNoticeMinutes === delayMinutes && order.delayReasonCode === dto.reasonCode && !order.delayDecision) {
        return { order, sent: false, customerId: null as string | null, code: order.code, grouped: false };
      }
      await manager.update(ServiceOrder, order.id, { delayNoticeMinutes: delayMinutes, delayNoticedAt: new Date(), delayDecision: null,
        delayReasonCode: dto.reasonCode, delayCurrentOrderId: check.currentOrderId, delaySupportCaseId: recorded.supportCaseId });
      await this.auditLogService.logWithManager(manager, { actorUserId: actor.id, actorRole: actor.role, action: 'TECHNICIAN_DELAY_NOTICE', resourceType: 'service_order', resourceId: orderId,
        after: { delayMinutes, reasonCode: dto.reasonCode, currentOrderCode: check.currentOrderCode, supportCaseId: recorded.supportCaseId, evidenceCount: dto.evidenceIds.length } });
      return { order: await manager.findOneByOrFail(ServiceOrder, { id: orderId }), sent: true, customerId: booking.customerId, code: order.code, grouped: !!booking.visitGroupId };
    });
    if (result.sent && this.notificationsService && result.customerId) {
      void this.notificationsService.createNotification({
        userId: result.customerId,
        title: 'Kỹ thuật viên báo trễ',
        message: `Kỹ thuật viên chưa xong đơn trước (${DELAY_REASON_LABELS[dto.reasonCode]}) nên có thể tới trễ khoảng ${delayMinutes} phút cho đơn #${result.code}. ${result.grouped ? 'Đơn thuộc lượt sửa nhiều thiết bị: bạn chọn đợi thêm hoặc hủy cả lượt, không mất phí. Muốn đổi kỹ thuật viên cho cả lượt, hãy liên hệ FixHome.' : 'Bạn chọn đợi thêm, chọn kỹ thuật viên khác hoặc hủy, không mất phí.'}`,
        type: 'TECHNICIAN_DELAY_NOTICE',
        referenceId: orderId,
        referenceType: 'SERVICE_ORDER',
      });
    }
    return result.order;
  }

  /**
   * The customer's answer to a delay notice: wait (the departure clock moves to the time they were told), pick another technician
   * (the same release as the technician's, price and schedule kept) or cancel without fee or points.
   */
  async decideDelay(orderId: string, decision: DelayDecision, actor: { id: string; role: string }): Promise<ServiceOrder> {
    if (!DELAY_DECISIONS.includes(decision)) throw new BusinessException(ErrorCodes.VALIDATION_FAILED, 'Lựa chọn không hợp lệ.');
    const reference = await authorizeOrder(this.dataSource.manager, orderId, actor, 'customer');
    const windowMinutes = await this.configService.getInt(OVERRUN_RELEASE_WINDOW_KEY, OVERRUN_RELEASE_WINDOW_DEFAULT_MINUTES);
    const notices: OrderNotice[] = [];
    const source = decision === 'cancel' ? await this.dataSource.manager.findOneBy(Booking, { id: reference.bookingId }) : null;
    if (source?.visitGroupId) return this.cancelDelayedVisit(orderId, source.visitGroupId, windowMinutes, actor);
    const result = await this.dataSource.transaction(async manager => {
      if (decision === 'cancel') await lockGuaranteeCustomer(manager, { serviceOrderId: orderId });
      const booking = await manager.findOneOrFail(Booking, { where: { id: reference.bookingId }, lock: { mode: 'pessimistic_write' } });
      const order = await authorizeOrder(manager, orderId, actor, 'customer', true);
      if (!order.delayNoticedAt) throw new BusinessException(ErrorCodes.ORDER_INVALID_TRANSITION, 'Kỹ thuật viên chưa báo trễ cho đơn này.');
      if (order.delayDecision) {
        if (order.delayDecision === decision) return { order, technicianId: null as string | null, code: order.code };
        throw new BusinessException(ErrorCodes.ORDER_INVALID_TRANSITION, 'Bạn đã trả lời thông báo báo trễ này.');
      }
      const assignment = await manager.findOneBy(TechnicianAssignment, { serviceOrderId: orderId, isActive: true });
      if (!assignment) throw new BusinessException(ErrorCodes.ORDER_INVALID_TRANSITION, 'Đơn không còn kỹ thuật viên phụ trách.');
      if (noticePredates(order, assignment)) throw new BusinessException(ErrorCodes.ORDER_INVALID_TRANSITION, 'Kỹ thuật viên hiện tại chưa báo trễ cho đơn này.');
      // Switching one device would split the visit; waiting does not, and cancelling takes the whole visit (cancelDelayedVisit).
      if (decision !== 'wait') refuseLoneGroupedBookingAction(booking);
      // The order must still be waiting for a technician who has not arrived; whether the technician is still late no longer matters.
      const check = await checkOverrunRelease(manager, order, assignment.technicianId, windowMinutes);
      if (check.block === 'NOT_ASSIGNED' || check.block === 'ORDER_NOT_WAITING' || check.block === 'ALREADY_ARRIVED') {
        throw new BusinessException(ErrorCodes.ORDER_INVALID_TRANSITION, 'Đơn không còn ở trạng thái chờ kỹ thuật viên tới.', { block: check.block });
      }
      // Waiting replaces the earlier warning: the technician is warned again only when the agreed wait is over.
      await manager.update(ServiceOrder, order.id, decision === 'wait'
        ? { delayDecision: decision, delayWaitUntil: delayWaitDeadline(booking.preferredStartAt, order.scheduledAt, order.delayNoticeMinutes), delayWaitAssignmentId: assignment.id, departureWarnedAt: null }
        : { delayDecision: decision });
      await this.closeDelayCase(manager, order.delaySupportCaseId, DELAY_RESOLUTION_CODES[decision], `Khách chọn: ${DELAY_DECISION_LABELS[decision]}.`);
      if (decision === 'switch') {
        await this.releaseCheckedOrder(manager, booking, order, { id: assignment.technicianId, role: Role.TECHNICIAN }, check.currentOrderCode ?? 'khác', notices);
      } else if (decision === 'cancel') {
        await this.cancelLocked(manager, booking, orderId, { reason: DELAY_NOTICE_CANCEL_REASON }, actor, undefined, true, notices);
        await settleEndedGuarantee(manager, booking, actor);
      }
      await this.auditLogService.logWithManager(manager, { actorUserId: actor.id, actorRole: actor.role, action: 'CUSTOMER_DELAY_DECISION', resourceType: 'service_order', resourceId: orderId, after: { decision, delayMinutes: order.delayNoticeMinutes } });
      return { order: await manager.findOneByOrFail(ServiceOrder, { id: orderId }), technicianId: assignment.technicianId, code: order.code };
    });
    this.publish(notices);
    // Cancel already notifies the technician through its own path; "wait" and "switch" need a word to them (switch: the customer chose another technician).
    if (decision !== 'cancel' && result.technicianId && this.notificationsService) {
      void this.notificationsService.createNotification({
        userId: result.technicianId,
        ...(decision === 'wait'
          ? { title: 'Khách đồng ý đợi', message: `Khách của đơn #${result.code} đồng ý đợi thêm. Hãy tới đúng giờ bạn đã báo.`, type: 'DELAY_DECISION_WAIT' }
          : { title: 'Khách chọn thợ khác', message: `Khách của đơn #${result.code} đã chọn thợ khác vì bạn báo trễ. Đơn này không còn thuộc bạn.`, type: 'DELAY_DECISION_SWITCH' }),
        referenceId: orderId,
        referenceType: 'SERVICE_ORDER',
      });
    }
    return result.order;
  }

  /**
   * The customer cancels because the technician reported one device of the visit late: the whole visit is
   * cancelled together, in cancelVisit's lock order, and costs the customer no points (confirmed 16/12/2026).
   */
  private async cancelDelayedVisit(orderId: string, groupId: string, windowMinutes: number, actor: { id: string; role: string }): Promise<ServiceOrder> {
    const notices: OrderNotice[] = [];
    const order = await this.dataSource.transaction(async manager => {
      const current = await authorizeOrder(manager, orderId, actor, 'customer');
      // The same answer sent again (a retry) returns the finished result.
      if (current.delayDecision === 'cancel' && current.status === ServiceOrderStatus.CANCELLED) return current;
      await this.cancelVisitLocked(manager, groupId, { reason: DELAY_NOTICE_VISIT_CANCEL_REASON }, actor, notices, async held => {
        const reported = held.find(member => member.order.id === orderId)?.order;
        if (!reported?.delayNoticedAt) throw new BusinessException(ErrorCodes.ORDER_INVALID_TRANSITION, 'Kỹ thuật viên chưa báo trễ cho đơn này.');
        if (reported.delayDecision) throw new BusinessException(ErrorCodes.ORDER_INVALID_TRANSITION, 'Bạn đã trả lời thông báo báo trễ này.');
        const assignment = await manager.findOneBy(TechnicianAssignment, { serviceOrderId: orderId, isActive: true });
        if (!assignment) throw new BusinessException(ErrorCodes.ORDER_INVALID_TRANSITION, 'Đơn không còn kỹ thuật viên phụ trách.');
        if (noticePredates(reported, assignment)) throw new BusinessException(ErrorCodes.ORDER_INVALID_TRANSITION, 'Kỹ thuật viên hiện tại chưa báo trễ cho đơn này.');
        // No points are waived once the technician is at the door for any device, or a device is already finished.
        for (const member of held) {
          const holder = member.order.id === orderId ? assignment : await manager.findOneBy(TechnicianAssignment, { serviceOrderId: member.order.id, isActive: true });
          const check = holder ? await checkOverrunRelease(manager, member.order, holder.technicianId, windowMinutes) : null;
          if (!check || check.block === 'NOT_ASSIGNED' || check.block === 'ORDER_NOT_WAITING' || check.block === 'ALREADY_ARRIVED') {
            throw new BusinessException(ErrorCodes.ORDER_INVALID_TRANSITION, 'Lượt sửa không còn ở trạng thái chờ kỹ thuật viên tới.', { block: check?.block ?? 'NOT_ASSIGNED' });
          }
        }
        await manager.update(ServiceOrder, orderId, { delayDecision: 'cancel' });
        // Every device the technician reported late has its own case; the visit is over for all of them.
        for (const member of held) {
          await this.closeDelayCase(manager, member.order.delaySupportCaseId, DELAY_RESOLUTION_CODES.cancel, `Khách chọn: ${DELAY_DECISION_LABELS.cancel}.`);
        }
        await this.auditLogService.logWithManager(manager, { actorUserId: actor.id, actorRole: actor.role, action: 'CUSTOMER_DELAY_DECISION', resourceType: 'service_order', resourceId: orderId,
          after: { decision: 'cancel', delayMinutes: reported.delayNoticeMinutes, visitGroupId: groupId } });
        return { waivePenalty: true };
      });
      return manager.findOneByOrFail(ServiceOrder, { id: orderId });
    });
    this.publish(notices);
    return order;
  }

  /**
   * Thợ đang ở đơn khác chưa xong nhả đơn kế tiếp: không trừ điểm, không tự mời
   * thợ dự phòng; yêu cầu quay về chờ khách chọn thợ khác với giá và lịch cũ.
   * Cần lý do, ảnh bằng chứng và xác nhận; hồ sơ hỗ trợ cho quản lý dịch vụ xem (PO 31/10/2026).
   */
  async releaseForOverrun(orderId: string, report: DelayReportDto, actor: { id: string; role: string }): Promise<{ order: ServiceOrder; currentOrderCode: string }> {
    const reference = await authorizeOrder(this.dataSource.manager, orderId, actor, 'technician');
    const windowMinutes = await this.configService.getInt(OVERRUN_RELEASE_WINDOW_KEY, OVERRUN_RELEASE_WINDOW_DEFAULT_MINUTES);
    const notices: OrderNotice[] = [];
    const released = await this.dataSource.transaction(async manager => {
      const booking = await manager.findOneOrFail(Booking, { where: { id: reference.bookingId }, lock: { mode: 'pessimistic_write' } });
      const order = await authorizeOrder(manager, orderId, actor, 'technician', true);
      refuseLoneGroupedBookingAction(booking);
      const check = await checkOverrunRelease(manager, order, actor.id, windowMinutes);
      if (!check.eligible) {
        throw new BusinessException(ErrorCodes.ORDER_INVALID_TRANSITION, 'Chỉ nhả đơn khi bạn đang làm đơn khác và đơn này sắp tới giờ hẹn.', { block: check.block });
      }
      const recorded = await this.recordDelayReport(manager, { order, booking, check, actor, report });
      await manager.update(ServiceOrder, order.id, { delayReasonCode: report.reasonCode, delayCurrentOrderId: check.currentOrderId, delaySupportCaseId: recorded.supportCaseId });
      await this.closeDelayCase(manager, recorded.supportCaseId, 'delay_released', 'Kỹ thuật viên nhả đơn, khách chọn thợ khác.');
      return this.releaseCheckedOrder(manager, booking, order, actor, check.currentOrderCode!, notices);
    });
    this.publish(notices);
    return released;
  }

  /** The release itself, once eligibility is settled; shared by the technician's release and the customer's "chọn thợ khác". */
  private async releaseCheckedOrder(
    manager: EntityManager, booking: Booking, order: ServiceOrder, actor: { id: string; role: string }, currentOrderCode: string, notices: OrderNotice[] = [],
  ): Promise<{ order: ServiceOrder; currentOrderCode: string }> {
    const orderId = order.id;
    const reason = `Kỹ thuật viên đang làm đơn #${currentOrderCode} chưa xong, không kịp tới buổi hẹn`;
    const from = order.status;
    // L02: the release records which assignment it ended, like every other cancellation writer of this service.
    const held = await manager.findOneBy(TechnicianAssignment, { serviceOrderId: orderId, isActive: true });
    await manager.update(TechnicianAssignment, { serviceOrderId: orderId, isActive: true }, { isActive: false, unassignedAt: new Date(), unassignReason: reason });
    await manager.save(Cancellation, manager.create(Cancellation, { serviceOrderId: orderId, actor: CancelActor.TECHNICIAN, actorUserId: actor.id, technicianAssignmentId: held?.id ?? null, assignmentRecorded: true, reason, stateAtCancel: from, strikeApplied: false, compensationStatus: CompensationStatus.NOT_ELIGIBLE }));
    // Khách tự chọn thợ khác: dọn lượt mời còn treo và đóng lượt ghép, để không bị
    // coi là "hết thợ nhận lời mời" (thông báo sai) mà vẫn mở được danh sách mới.
    await manager.update(BookingInvitation, { bookingId: booking.id, status: In([InvitationStatus.PENDING, InvitationStatus.STANDBY]) }, { status: InvitationStatus.CANCELLED, respondedAt: new Date() });
    booking.status = BookingStatus.CLOSED;
    await manager.save(booking);
    await manager.insert(OrderStatusHistory, { serviceOrderId: orderId, fromStatus: from, toStatus: from, actorUserId: actor.id, actorRole: actor.role, reason: reason + '. Khách chọn thợ khác.' });
    await this.auditLogService.logWithManager(manager, { actorUserId: actor.id, actorRole: actor.role, action: 'TECHNICIAN_OVERRUN_RELEASE', resourceType: 'service_order', resourceId: orderId, after: { currentOrderCode, strikeApplied: false } });
    if (booking.customerId) {
      notices.push({
        userId: booking.customerId,
        title: 'Thợ không kịp tới buổi hẹn',
        message: `Kỹ thuật viên chưa xong đơn trước nên không sắp xếp kịp thời gian cho yêu cầu #${order.code}. Bạn chọn thợ khác, giá và lịch hẹn giữ nguyên.`,
        type: 'TECHNICIAN_RELEASED',
        referenceId: booking.id,
        referenceType: 'BOOKING',
      });
    }
    return { order: await manager.findOneByOrFail(ServiceOrder, { id: orderId }), currentOrderCode };
  }


  async uploadEvidence(orderId: string, body: { type: EvidenceType; note?: string; capturedAt?: string; deferAutoStart?: boolean; partDeclarationId?: string }, actor: { id: string; role: string }, file?: EvidenceFile, faceReview?: CheckinFaceOutcome): Promise<RepairEvidence> {
    this.evidenceStorage.validate(file);
    if (body.deferAutoStart === true && body.type !== EvidenceType.BEFORE) throw new BusinessException(ErrorCodes.VALIDATION_FAILED, 'deferAutoStart is only supported for BEFORE evidence');
    if (body.capturedAt && new Date(body.capturedAt) > new Date()) throw new BusinessException(ErrorCodes.VALIDATION_FAILED, 'Evidence timestamp cannot be in the future');
    // ADDITIONAL also supports reporting an onsite interruption before repair starts.
    const atArrival = body.type === EvidenceType.BEFORE || body.type === EvidenceType.CHECKIN_FACE;
    const expected = atArrival ? ServiceOrderStatus.EN_ROUTE : ServiceOrderStatus.UNDER_REPAIR;
    const max = await this.configService.getInt('evidence.max_count_per_type', 20);
    const checkEligible = async (manager: EntityManager): Promise<void> => {
      const order = await authorizeOrder(manager, orderId, actor, 'technician', true);
      const additionalAtArrival = body.type === EvidenceType.ADDITIONAL && order.status === ServiceOrderStatus.EN_ROUTE;
      if ((order.status !== expected && !additionalAtArrival) || order.completionRequestedAt) throw new BusinessException(ErrorCodes.ORDER_INVALID_TRANSITION, 'Evidence timing is invalid');
      if (atArrival || additionalAtArrival) {
        const assignment = await manager.findOneBy(TechnicianAssignment, { serviceOrderId: orderId, technicianId: actor.id, isActive: true });
        const checkin = assignment && await findArrival(manager, orderId, { ...assignment, technicianId: actor.id });
        if (!assignment || !checkin || !validAssignmentCheckIn(assignment, checkin)) throw new BusinessException(ErrorCodes.CHECKIN_OUT_OF_GEOFENCE, 'Valid arrival required for the current assignment');
      }
      // PO 11/10/2026: check-in is the GPS fix plus the technician's face; the product photo comes after.
      if (body.type === EvidenceType.BEFORE && !await manager.findOneBy(RepairEvidence, { serviceOrderId: orderId, uploaderId: actor.id, type: EvidenceType.CHECKIN_FACE })) {
        throw new BusinessException(ErrorCodes.ORDER_INVALID_TRANSITION, 'Chụp ảnh khuôn mặt check-in trước khi chụp ảnh máy');
      }
      if (body.type === EvidenceType.BEFORE) await assertCheckinFaceCleared(manager, orderId, actor.id);
      if (PART_EVIDENCE_TYPES.includes(body.type)) {
        // Part photos belong to one declared part, document it only while the technician may still edit its record.
        if (!body.partDeclarationId) throw new BusinessException(ErrorCodes.VALIDATION_FAILED, 'partDeclarationId is required for part photos');
        const decl = await manager.findOneBy(OrderPartDeclaration, { id: body.partDeclarationId, serviceOrderId: orderId });
        if (!decl || decl.status !== PartDeclarationStatus.APPROVED) throw new BusinessException(ErrorCodes.PART_DECLARATION_LOCKED, 'Hồ sơ linh kiện đã khóa');
        if (await manager.count(RepairEvidence, { where: { partDeclarationId: decl.id, type: body.type } }) >= 5) throw new BusinessException(ErrorCodes.VALIDATION_FAILED, 'Evidence limit exceeded');
        return;
      }
      if (body.partDeclarationId) throw new BusinessException(ErrorCodes.VALIDATION_FAILED, 'partDeclarationId is only for part photos');
      const count = await manager.count(RepairEvidence, { where: { serviceOrderId: orderId, type: body.type } });
      if (count >= max) throw new BusinessException(ErrorCodes.VALIDATION_FAILED, 'Evidence limit exceeded');
    };
    // Pre-check under the row lock, released immediately — the Cloudinary round-trip below
    // must never run while the ServiceOrder row lock is held, or every other read/write on
    // the same order blocks for as long as the upload takes (observed: 30s+ GETs).
    await this.dataSource.transaction(manager => checkEligible(manager));
    const stampedOrder = await this.orderRepo.findOneBy({ id: orderId });
    const capturedAt = body.capturedAt ? new Date(body.capturedAt) : new Date();
    const mediaUrl = await this.evidenceStorage.upload(orderId, actor.id, file, stampedOrder ? evidenceStampText(capturedAt, stampedOrder.code) : undefined);
    try {
      const saved = await this.dataSource.transaction(async manager => {
        await checkEligible(manager); // re-validate: state may have changed during the upload
        const evidence = { uploaderId: actor.id, type: body.type, mediaUrl, mimeType: file.mimetype, fileSize: file.size, note: body.note || null, capturedAt, partDeclarationId: body.partDeclarationId ?? null };
        const row = await manager.save(RepairEvidence, manager.create(RepairEvidence, { ...evidence, serviceOrderId: orderId }));
        // The check-in face is shown once for a visit; each device still gets its own photos.
        if (body.type === EvidenceType.CHECKIN_FACE) {
          const order = await manager.findOneByOrFail(ServiceOrder, { id: orderId });
          const targets = [{ orderId, evidenceId: row.id }];
          for (const sibling of await this.visitSiblingOrders(manager, order, actor.id, ServiceOrderStatus.EN_ROUTE)) {
            const copy = await manager.save(RepairEvidence, manager.create(RepairEvidence, { ...evidence, serviceOrderId: sibling.id }));
            targets.push({ orderId: sibling.id, evidenceId: copy.id });
          }
          // One outcome per order of the visit, written with the evidence so the face never exists without it.
          if (faceReview) await recordCheckinFaceOutcome(manager, actor.id, faceReview, targets);
        }
        return row;
      });
      // Check-in with the product photo is the last step before repair for a
      // fixed-price job; an inspection job also needs the approved quotation.
      // A camera batch defers this attempt on earlier photos, then omits the
      // flag on its final upload. All evidence and transition gates stay intact.
      if (body.type === EvidenceType.BEFORE && body.deferAutoStart !== true) await this.autoStartRepair(orderId);
      return saved;
    } catch (error) {
      await this.evidenceStorage.delete(mediaUrl); // avoid an orphaned upload when the re-check rejects it
      throw error;
    }
  }


  async getEvidence(
    orderId: string,
    actor: { id: string; role: string },
  ): Promise<RepairEvidence[]> {
    await authorizeOrder(this.dataSource.manager, orderId, actor);
    const evidence = await this.evidenceRepo.find({ where: { serviceOrderId: orderId }, order: { createdAt: 'ASC' } });
    return Promise.all(evidence.map(async item => ({ ...item, mediaUrl: await this.evidenceStorage.signedUrl(item.mediaUrl) })));
  }

  /** Manager read: the latest GPS check-in and check-in face outcome of the technician holding the order (similarity stays off the shared order view). */
  async getArrivalProof(orderId: string, actor: { id: string; role: string }) {
    await authorizeOrder(this.dataSource.manager, orderId, actor);
    const technicianId = (await this.assignmentRepo.findOne({ where: { serviceOrderId: orderId, isActive: true } }))?.technicianId;
    if (!technicianId) return { checkIn: null, face: null };
    const [checkIn, face] = await Promise.all([
      this.checkInRepo.findOne({ where: { serviceOrderId: orderId, technicianId }, order: { checkedInAt: 'DESC' } }),
      this.dataSource.manager.findOne(CheckinFaceReview, { where: { serviceOrderId: orderId, technicianId }, order: { createdAt: 'DESC' } }),
    ]);
    return {
      checkIn: checkIn && {
        result: checkIn.result, checkedInAt: checkIn.checkedInAt.toISOString(),
        distanceMeters: checkIn.distanceMeters == null ? null : Number(checkIn.distanceMeters),
        accuracyMeters: Number(checkIn.accuracyMeters),
      },
      face: face && { status: face.status, similarity: face.similarity ?? null, note: face.reviewNote ?? null, at: face.createdAt.toISOString() },
    };
  }

  async deleteEvidence(
    orderId: string,
    evidenceId: string,
    actor: { id: string; role: string },
  ): Promise<void> {
    // BRX-037: evidence that let the order move on stays. Only the technician
    // holding the order deletes, under the order lock, and every deletion is audited.
    const evidence = await this.dataSource.transaction(async manager => {
      const order = await authorizeOrder(manager, orderId, actor, 'technician', true);
      const found = await manager.findOne(RepairEvidence, { where: { id: evidenceId, serviceOrderId: orderId } });
      if (!found) throw new BusinessException(ErrorCodes.NOT_FOUND, 'Evidence not found');
      if (order.completionRequestedAt || [ServiceOrderStatus.COMPLETED, ServiceOrderStatus.CANCELLED].includes(order.status)) {
        throw new BusinessException(ErrorCodes.ORDER_INVALID_TRANSITION, 'Cannot delete evidence after completion requested');
      }
      if (found.type === EvidenceType.CHECKIN_FACE) {
        throw new BusinessException(ErrorCodes.ORDER_INVALID_TRANSITION, 'Ảnh khuôn mặt check-in không xoá được');
      }
      if (found.type === EvidenceType.BEFORE && order.status !== ServiceOrderStatus.EN_ROUTE) {
        throw new BusinessException(ErrorCodes.ORDER_INVALID_TRANSITION, 'Ảnh trước khi sửa đã dùng để bắt đầu sửa, không xoá được');
      }
      if (found.partDeclarationId && (await manager.findOneBy(OrderPartDeclaration, { id: found.partDeclarationId }))?.status !== PartDeclarationStatus.APPROVED) {
        throw new BusinessException(ErrorCodes.PART_DECLARATION_LOCKED, 'Hồ sơ linh kiện đã khóa');
      }
      await manager.delete(RepairEvidence, { id: evidenceId, serviceOrderId: orderId });
      await this.auditLogService.logWithManager(manager, { actorUserId: actor.id, actorRole: actor.role, action: 'EVIDENCE_DELETE', resourceType: 'service_order', resourceId: orderId, before: { evidenceId, type: found.type, mediaUrl: found.mediaUrl } });
      return found;
    });
    try {
      await this.evidenceStorage.delete(evidence.mediaUrl);
    } catch {
      // Non-blocking
    }
  }

  /**
   * Get status history for an order (D-22 audit trail).
   */
  async getStatusHistory(orderId: string, actor: { id: string; role: string }): Promise<Array<OrderStatusHistory & { title: string | null }>> {
    await authorizeOrder(this.dataSource.manager, orderId, actor);
    const rows = await this.historyRepo.find({
      where: { serviceOrderId: orderId },
      order: { createdAt: 'ASC' },
    });
    return statusHistoryView(rows);
  }

  /**
   * Finance delegates keep the existing Service Orders public surface while
   * keeping money-state authority in the Finance module.
   */
  async getInvoice(
    orderId: string,
    actor: FinanceActor,
  ): Promise<InvoiceResponseDto | null> {
    return this.financeService.getInvoice(orderId, actor);
  }

  async payInvoice(
    invoiceId: string,
    actor: FinanceActor,
    dto: InitiatePaymentDto,
  ): Promise<PaymentResponseDto> {
    return this.financeService.initiateInvoicePayment(invoiceId, actor, dto);
  }

  async createInvoiceVnpayUrl(
    invoiceId: string,
    actor: FinanceActor,
    ipAddr: string,
    platform: 'web' | 'mobile' = 'web',
    webOrigin?: string,
  ): Promise<{ paymentUrl: string }> {
    return this.financeService.createVnpayPaymentUrl(invoiceId, actor, ipAddr, platform, webOrigin);
  }


  /**
   * Each coverage says what it covers: the labor or the part on the invoice line it came
   * from, so a customer can tell which item to claim. The status is the one in force now: an
   * active coverage past its end date reads as expired (found 01/11/2026).
   */
  async getWarranties(orderId: string, actor: { id: string; role: string }): Promise<WarrantyCoverageView[]> {
    await authorizeOrder(this.dataSource.manager, orderId, actor);
    const coverages = await this.warrantyRepo.find({
      where: { serviceOrderId: orderId },
      order: { expiresAt: 'ASC' },
    });
    return presentCoverages(this.dataSource.manager, coverages);
  }

  // ── Spec v1.2: Cash Settlement & Commission Tracking ──

  async declareCashSettlement(
    orderId: string,
    dto: CashSettlementDeclarationDto,
    actor: FinanceActor,
  ): Promise<CashSettlementResponseDto> {
    return this.financeService.declareCashSettlement(orderId, dto, actor);
  }

  async confirmCashSettlement(
    orderId: string,
    dto: CashSettlementConfirmationDto,
    actor: FinanceActor,
  ): Promise<CashSettlementResponseDto> {
    return this.financeService.confirmCashSettlement(orderId, dto, actor);
  }

  async getCashSettlement(
    orderId: string,
    actor: FinanceActor,
  ): Promise<CashSettlementResponseDto | null> {
    return this.financeService.getCashSettlement(orderId, actor);
  }

  async getCommissionDues(
    actor: FinanceActor,
  ): Promise<{ data: CommissionDueResponseDto[]; totalDue: number }> {
    return this.financeService.getCommissionDues(actor);
  }

  async payCommissionDue(
    dueId: string,
    actor: FinanceActor,
    dto: InitiatePaymentDto,
  ): Promise<PaymentResponseDto> {
    return this.financeService.initiateCommissionDuePayment(dueId, actor, dto);
  }


  /**
   * Get cancellations for SM/Admin board.
   */
  async getCancellations(options: {
    page?: number;
    limit?: number;
  } & CancellationListFilter): Promise<{ data: CancellationListItem[]; total: number; counts: CancellationCounts }> {
    const page = options.page || 1;
    const limit = Math.min(options.limit || 20, 100);
    const qb = this.cancellationFilter(this.cancellationRepo.createQueryBuilder('c'), options)
      .orderBy('c.createdAt', 'DESC').addOrderBy('c.id', 'DESC')
      .skip((page - 1) * limit).take(limit);
    const [[rows, total], counts] = await Promise.all([qb.getManyAndCount(), this.cancellationCounts()]);
    const assignmentIds = [...new Set(rows.map((row) => row.technicianAssignmentId).filter((id): id is string => !!id))];
    const assignments = assignmentIds.length
      ? await this.dataSource.getRepository(TechnicianAssignment).find({
        where: { id: In(assignmentIds) },
        select: { id: true, serviceOrderId: true, technicianId: true, assignedAt: true, unassignedAt: true },
      })
      : [];
    const byId = new Map(assignments.map((assignment) => [assignment.id, assignment]));
    // One user lookup for the people who cancelled and the technicians who held the orders.
    const [people, codes, points] = await Promise.all([
      this.namesOf([...rows.map((row) => row.actorUserId), ...assignments.map((assignment) => assignment.technicianId)]),
      this.orderCodesOf(rows.map((row) => row.serviceOrderId)),
      this.reputationCostOf(rows.map((row) => row.id)),
    ]);
    const data = rows.map((row) => {
      const held = row.technicianAssignmentId ? byId.get(row.technicianAssignmentId) : null;
      return {
        ...row,
        actorName: people.get(row.actorUserId)?.fullName ?? null,
        actorRole: people.get(row.actorUserId)?.role ?? null,
        orderCode: codes.get(row.serviceOrderId) ?? null,
        reputationDelta: points.get(row.id) ?? null,
        boostEligible: !row.reviewedByUserId && !!row.technicianAssignmentId && isPriorityBoostEligible(row),
        technicianAtCancel: assignmentAtCancel(row, held, held ? people.get(held.technicianId)?.fullName ?? null : null),
      };
    });
    return { data, total, counts };
  }

  /** The cancellations page's filters (its mini cards): who cancelled, and Boost reviews still pending. */
  private cancellationFilter(qb: SelectQueryBuilder<Cancellation>, filter: CancellationListFilter): SelectQueryBuilder<Cancellation> {
    if (filter.actor) qb.andWhere('c.actor = :actor', { actor: filter.actor });
    if (filter.boostPending) qb.andWhere(`(${BOOST_PENDING_SQL})`);
    return qb;
  }

  /** Every card's count in one pass over the whole list (before paging), with the same fragments as the filters. */
  private async cancellationCounts(): Promise<CancellationCounts> {
    const actors = Object.values(CancelActor);
    const perActor = actors.map((actor, i) => 'COUNT(*) FILTER (WHERE c.actor = $' + (i + 1) + ')::int AS "' + actor + '"').join(', ');
    const rows: Array<Record<string, number>> = await this.dataSource.query(
      'SELECT COUNT(*)::int AS "all", ' + perActor + ', COUNT(*) FILTER (WHERE ' + BOOST_PENDING_SQL + ')::int AS "boostReviewPending" FROM cancellations c',
      actors,
    );
    const row = rows[0] ?? {};
    return {
      all: Number(row.all ?? 0),
      byActor: Object.fromEntries(actors.map((actor) => [actor, Number(row[actor] ?? 0)])) as Record<CancelActor, number>,
      boostReviewPending: Number(row.boostReviewPending ?? 0),
    };
  }

  /**
   * L02: every technician who held the order, oldest first, and which one each cancellation ended (Service
   * Manager / Admin). Read only; names and ids only, no contact or address. The assignment a cancellation ended
   * comes only from the id saved with it, never from timestamps.
   */
  async assignmentHistory(orderId: string) {
    const order = await this.dataSource.getRepository(ServiceOrder).findOne({ where: { id: orderId }, select: { id: true, code: true, status: true } });
    if (!order) throw new BusinessException(ErrorCodes.NOT_FOUND, 'Không tìm thấy đơn.');
    const [assignments, cancellations] = await Promise.all([
      this.dataSource.getRepository(TechnicianAssignment).find({
        where: { serviceOrderId: orderId },
        select: { id: true, serviceOrderId: true, technicianId: true, assignedAt: true, unassignedAt: true, unassignReason: true, isActive: true, createdAt: true },
        order: { assignedAt: 'ASC', createdAt: 'ASC', id: 'ASC' },
      }),
      this.cancellationRepo.find({ where: { serviceOrderId: orderId }, order: { createdAt: 'ASC', id: 'ASC' } }),
    ]);
    const people = await this.namesOf([...assignments.map((a) => a.technicianId), ...cancellations.map((c) => c.actorUserId)]);
    const byId = new Map(assignments.map((a) => [a.id, a]));
    const active = assignments.filter((a) => a.isActive);
    return {
      orderId: order.id,
      orderCode: order.code,
      status: order.status,
      currentAssignmentId: active.length === 1 ? active[0].id : null,
      assignments: assignments.map((a) => ({
        id: a.id,
        technician: { id: a.technicianId, fullName: people.get(a.technicianId)?.fullName ?? null },
        assignedAt: a.assignedAt,
        unassignedAt: a.unassignedAt ?? null,
        unassignReason: a.unassignReason ?? null,
        isActive: a.isActive,
      })),
      cancellations: cancellations.map((c) => {
        const held = c.technicianAssignmentId ? byId.get(c.technicianAssignmentId) : null;
        return {
          id: c.id,
          actor: c.actor,
          actorName: people.get(c.actorUserId)?.fullName ?? null,
          reason: c.reason,
          stateAtCancel: c.stateAtCancel,
          createdAt: c.createdAt,
          assignmentAtCancel: assignmentAtCancel(c, held, held ? people.get(held.technicianId)?.fullName ?? null : null),
        };
      }),
    };
  }

  /**
   * Who and which order, for the review lists. Service Managers review these
   * lists but may not read user records (that is Admin's), so the list carries
   * the name and role it shows instead of the page asking per row.
   */
  private async namesOf(userIds: string[]): Promise<Map<string, { fullName: string | null; role: string; bookingSuspendedUntil: Date | null }>> {
    const ids = [...new Set(userIds.filter(Boolean))];
    if (!ids.length) return new Map();
    const users = await this.dataSource.getRepository(User).find({
      where: { id: In(ids) },
      select: { id: true, fullName: true, role: true, bookingSuspendedUntil: true },
    });
    return new Map(users.map((user) => [user.id, {
      fullName: user.fullName ?? null,
      role: String(user.role),
      bookingSuspendedUntil: user.bookingSuspendedUntil ?? null,
    }]));
  }

  /** Points each cancellation cost, from the reputation history. */
  private async reputationCostOf(cancellationIds: string[]): Promise<Map<string, number>> {
    const ids = [...new Set(cancellationIds.filter(Boolean))];
    if (!ids.length) return new Map();
    const rows: Array<{ cancellation_id: string; delta: string }> = await this.dataSource.query(
      `SELECT "cancellation_id", SUM("delta") AS delta FROM "reputation_events" WHERE "kind" = 'violation' AND "cancellation_id" = ANY($1) GROUP BY "cancellation_id"`,
      [ids],
    );
    return new Map(rows.map((row) => [row.cancellation_id, Number(row.delta)]));
  }

  private async orderCodesOf(orderIds: string[]): Promise<Map<string, string>> {
    const ids = [...new Set(orderIds.filter(Boolean))];
    if (!ids.length) return new Map();
    const orders = await this.dataSource.getRepository(ServiceOrder).find({
      where: { id: In(ids) },
      select: { id: true, code: true },
    });
    return new Map(orders.map((order) => [order.id, order.code]));
  }

  /**
   * Review cancellation — waive strike, decide compensation.
   */
  async reviewCancellation(
    cancellationId: string,
    body: {
      confirmViolation?: boolean;
      waiveStrike?: boolean;
      waiveReason?: string;
      compensationDecision?: 'GRANTED' | 'REJECTED';
      grantPriorityBoost?: boolean;
    },
    actor: { id: string; role: string },
  ): Promise<Cancellation> {
    if (![Role.ADMIN, Role.SERVICE_MANAGER].includes(actor.role as Role)) throw new ForbiddenException('Staff review required');
    if (body.compensationDecision === 'GRANTED') throw new BusinessException(ErrorCodes.VALIDATION_FAILED, 'Monetary cancellation compensation is not supported by MASTER v1.4');
    // PO 09/10/2026: cancelling costs reputation points by itself; staff no longer confirm violations by hand.
    if (body.confirmViolation) throw new BusinessException(ErrorCodes.VALIDATION_FAILED, 'Huỷ đơn đã tự trừ điểm uy tín, không còn xác nhận vi phạm thủ công. Điều chỉnh điểm ở trang Điểm uy tín.');
    // Checked before anything is written: the reason is what the audit and the user see later.
    if (body.waiveStrike && !body.waiveReason?.trim()) throw new BusinessException(ErrorCodes.VALIDATION_FAILED, 'Cần ghi lý do miễn vi phạm');
    const boostDays = body.grantPriorityBoost ? await this.configService.getInt('priority_boost.duration_days', 7) : 0;
    return this.dataSource.transaction(async manager => {
      // The row lock makes a second reviewer (or a second tap) see the first one's decision.
      const cancellation = await manager.findOne(Cancellation, { where: { id: cancellationId }, lock: { mode: 'pessimistic_write' } });
      if (!cancellation) {
        throw new BusinessException(ErrorCodes.NOT_FOUND, 'Cancellation not found');
      }
      // BRX-034: Priority Boost chỉ dành cho lần khách huỷ sau khi thợ đã check-in (khách tự huỷ lúc đơn đang
      // sửa, hoặc quản lý huỷ theo yêu cầu của khách), và chỉ cấp một lần; thợ tự huỷ thì không có Boost.
      if (body.grantPriorityBoost) {
        if (!isPriorityBoostEligible(cancellation)) {
          throw new BusinessException(ErrorCodes.VALIDATION_FAILED, 'Chỉ cấp Boost khi khách huỷ sau khi thợ đã đến và check-in.');
        }
        if (cancellation.reviewedByUserId) {
          throw new BusinessException(ErrorCodes.VALIDATION_FAILED, 'Lượt huỷ này đã được xử lý.');
        }
      }

      cancellation.reviewedByUserId = actor.id;

      if (body.compensationDecision) {
        cancellation.compensationStatus = CompensationStatus.REJECTED;
      }

      // Spec v1.2: the Boost goes to the assignment recorded when the order was cancelled, never to the
      // latest one, and GRANTED is written only together with that technician's profile.
      if (body.grantPriorityBoost) {
        const assignment = cancellation.technicianAssignmentId
          ? await manager.findOneBy(TechnicianAssignment, { id: cancellation.technicianAssignmentId, serviceOrderId: cancellation.serviceOrderId })
          : null;
        if (!assignment) throw new BusinessException(ErrorCodes.VALIDATION_FAILED, 'Không xác định được kỹ thuật viên của lượt huỷ này nên chưa thể cấp Boost.');
        const granted = await manager.update(TechnicianProfile, { userId: assignment.technicianId },
          { priorityBoostUntil: new Date(Date.now() + boostDays * 24 * 60 * 60 * 1000) });
        if (granted.affected !== 1) throw new BusinessException(ErrorCodes.CONFLICT, 'Không cập nhật được hồ sơ kỹ thuật viên, Boost chưa được cấp.');
        cancellation.compensationStatus = CompensationStatus.GRANTED;
      }

      if (body.waiveStrike && cancellation.strikeApplied) {
        const strike = await manager.findOne(CancellationStrike, {
          where: { cancellationId: cancellation.id, status: StrikeStatus.ACTIVE },
        });
        if (strike) {
          strike.status = StrikeStatus.WAIVED;
          strike.waivedByUserId = actor.id;
          strike.waiveReason = body.waiveReason!.trim();
          await manager.save(CancellationStrike, strike);
        }
      }

      const saved = await manager.save(Cancellation, cancellation);
      await this.auditLogService.logWithManager(manager, {
        actorUserId: actor.id,
        actorRole: actor.role,
        action: 'CANCELLATION_REVIEW',
        resourceType: 'cancellation',
        resourceId: cancellationId,
        after: body,
      });
      return saved;
    });
  }

  /**
   * Get strikes for a user.
   */
  async getStrikes(options: {
    userId?: string;
    page?: number;
    limit?: number;
  }): Promise<{ data: StrikeListItem[]; total: number }> {
    const page = options.page || 1;
    const limit = Math.min(options.limit || 20, 100);

    const qb = this.strikeRepo.createQueryBuilder('s');
    if (options.userId) {
      qb.where('s.userId = :userId', { userId: options.userId });
    }

    qb.orderBy('s.createdAt', 'DESC')
      .skip((page - 1) * limit)
      .take(limit);

    const [rows, total] = await qb.getManyAndCount();
    const cancellations = rows.length
      ? await this.cancellationRepo.find({
          where: { id: In([...new Set(rows.map((row) => row.cancellationId))]) },
          select: { id: true, serviceOrderId: true },
        })
      : [];
    const orderOf = new Map(cancellations.map((c) => [c.id, c.serviceOrderId]));
    const [people, codes] = await Promise.all([
      this.namesOf(rows.map((row) => row.userId)),
      this.orderCodesOf(cancellations.map((c) => c.serviceOrderId)),
    ]);
    const data = rows.map((row) => {
      const orderId = orderOf.get(row.cancellationId);
      return {
        ...row,
        userName: people.get(row.userId)?.fullName ?? null,
        userRole: people.get(row.userId)?.role ?? null,
        userSuspendedUntil: people.get(row.userId)?.bookingSuspendedUntil ?? null,
        serviceOrderId: orderId ?? null,
        orderCode: orderId ? codes.get(orderId) ?? null : null,
      };
    });
    return { data, total };
  }

  /**
   * Waive a strike.
   */
  async waiveStrike(
    strikeId: string,
    body: { reason: string },
    actor: { id: string; role: string },
  ): Promise<CancellationStrike> {
    const strike = await this.strikeRepo.findOneBy({ id: strikeId });
    if (!strike) {
      throw new BusinessException(ErrorCodes.NOT_FOUND, 'Strike not found');
    }

    strike.status = StrikeStatus.WAIVED;
    strike.waivedByUserId = actor.id;
    strike.waiveReason = body.reason;

    const saved = await this.strikeRepo.save(strike);

    await this.auditLogService.log({
      actorUserId: actor.id,
      actorRole: actor.role,
      action: 'STRIKE_WAIVE',
      resourceType: 'cancellation_strike',
      resourceId: strikeId,
      after: { reason: body.reason },
    });

    return saved;
  }

  /**
   * D-20: Repair history — read model derived from service_orders + invoices + reviews.
   * NO separate table.
   */
  async getRepairHistory(
    userId: string,
    role: string,
    options: { page?: number; limit?: number; status?: ServiceOrderStatus; search?: string; excludeVisitGroups?: boolean },
  ): Promise<{ data: Record<string, unknown>[]; total: number }> {
    const page = options.page || 1;
    const limit = Math.min(options.limit || 20, 100);

    const qb = this.orderRepo
      .createQueryBuilder('o')
      .leftJoinAndSelect('bookings', 'b', 'b.id = o.booking_id')
      .leftJoinAndSelect('services', 's', 's.id = b.service_id')
      .where('o.status IN (:...terminal)', { terminal: repairHistoryStatuses(options.status) });

    if (role === Role.CUSTOMER) {
      qb.andWhere('b.customer_id = :userId', { userId });
    } else if (role === Role.TECHNICIAN) {
      qb.innerJoin(
        'technician_assignments',
        'ta',
        'ta.service_order_id = o.id',
      ).andWhere('ta.technician_id = :userId', { userId })
        // The last assignment is the technician who held the order at the end.
        .andWhere('ta.assigned_at = (SELECT MAX(x.assigned_at) FROM technician_assignments x WHERE x.service_order_id = o.id)');
    }
    if (options.excludeVisitGroups) {
      qb.andWhere('NOT EXISTS (SELECT 1 FROM visit_group_items vgi WHERE vgi.booking_id = o.booking_id)');
    }
    andWhereTextMatches(qb, ['o.code', 'b.service_name_snapshot'], options.search);

    qb.orderBy('o.completedAt', 'DESC')
      .skip((page - 1) * limit)
      .take(limit);

    const [data, total] = await qb.getManyAndCount();

    // Return as plain objects matching the read model
    const result = await Promise.all(data.map(async order => {
      const booking = await this.dataSource.manager.findOneBy(Booking, { id: order.bookingId });
      const assignment = await this.assignmentRepo.findOne({ where: { serviceOrderId: order.id }, order: { assignedAt: 'DESC' } });
      const technician = assignment ? await this.userRepo.findOneBy({ id: assignment.technicianId }) : null;
      return {
        orderId: order.id, bookingId: order.bookingId, code: order.code, status: order.status,
        serviceName: booking?.serviceNameSnapshot, technicianName: technician?.fullName,
        addressSummary: booking?.addressTextSnapshot,
        laborTotal: Number(order.laborTotal), partsTotal: Number(order.partsTotal), grandTotal: Number(order.grandTotal),
        completedAt: order.completedAt, cancelledAt: order.cancelledAt,
      };
    }));

    return { data: result, total };
  }

  // ── Private helpers ──

  /**
   * D-22: Central method for state transitions within a transaction.
   */
  private async transitionStatus(orderId: string, nextStatus: ServiceOrderStatus, actor: { id: string; role: string }, reason?: string): Promise<ServiceOrder> {
    return this.dataSource.transaction(async manager => {
      const order = await authorizeOrder(manager, orderId, actor, 'technician', true);
      if (nextStatus === ServiceOrderStatus.UNDER_REPAIR) {
        await assertCheckinFaceCleared(manager, orderId, actor.id);
        const booking = await manager.findOneByOrFail(Booking, { id: order.bookingId });
        const assignment = await manager.findOneBy(TechnicianAssignment, { serviceOrderId: orderId, technicianId: actor.id, isActive: true });
        if (!assignment || !await findArrival(manager, orderId, { ...assignment, technicianId: actor.id })) throw new BusinessException(ErrorCodes.CHECKIN_OUT_OF_GEOFENCE, 'Valid arrival required');
        const required = await this.configService.getInt('evidence.before.min_count', 1);
        if (await manager.count(RepairEvidence, { where: { serviceOrderId: orderId, type: EvidenceType.BEFORE, uploaderId: actor.id } }) < required) throw new BusinessException(ErrorCodes.EVIDENCE_REQUIRED_BEFORE, 'BEFORE evidence required');
        if (booking.pricingModeSnapshot !== ServicePricingMode.FIXED_PRICE && !await manager.findOneBy(Quotation, { serviceOrderId: orderId, technicianId: actor.id, status: QuotationStatus.APPROVED })) throw new BusinessException(ErrorCodes.ORDER_INVALID_TRANSITION, 'Approved official quotation required');
        if (booking.pricingModeSnapshot === ServicePricingMode.FIXED_PRICE && booking.fixedUnitPriceSnapshot == null) throw new BusinessException(ErrorCodes.VALIDATION_FAILED, 'Fixed price snapshot missing');
        if (await manager.count(AdditionalCostRequest, { where: { serviceOrderId: orderId, status: AdditionalCostStatus.PENDING_APPROVAL } })) throw new BusinessException(ErrorCodes.ORDER_INVALID_TRANSITION, 'Additional approval required');
      }
      await this.commitTransition(manager, order, nextStatus, actor, reason || 'Order progress');
      return manager.findOneByOrFail(ServiceOrder, { id: orderId });
    });
  }

  private async commitTransition(manager: EntityManager, order: ServiceOrder, next: ServiceOrderStatus, actor: { id: string | null; role: string }, reason: string, cause?: 'repair_failure'): Promise<void> {
    await assertNoOnsiteInterruption(manager, order.id);
    if (!ServiceOrderStateMachine.canTransition(order.status, next)) throw new BusinessException(ErrorCodes.ORDER_INVALID_TRANSITION, 'Illegal order transition');
    const previous = order.status;
    const now = new Date();
    await manager.update(ServiceOrder, order.id, { status: next, ...(next === ServiceOrderStatus.UNDER_REPAIR ? { startedAt: now } : {}), ...(next === ServiceOrderStatus.COMPLETED ? { completedAt: now } : {}), ...(next === ServiceOrderStatus.CANCELLED ? { cancelledAt: now } : {}) });
    await manager.insert(OrderStatusHistory, { serviceOrderId: order.id, fromStatus: previous, toStatus: next, actorUserId: actor.id, actorRole: actor.role, reason });
    await this.auditLogService.logWithManager(manager, { actorUserId: actor.id, actorRole: actor.role, action: 'ORDER_TRANSITION', resourceType: 'service_order', resourceId: order.id, before: { status: previous }, after: { status: next, reason } });
    if (next === ServiceOrderStatus.CANCELLED && cause !== 'repair_failure') {
      // #27: nothing is paid on a cancelled order; open attempts on its invoice are closed.
      await manager.createQueryBuilder().update(Payment)
        .set({ status: PaymentAttemptStatus.CANCELLED, failureCode: 'ORDER_CANCELLED' })
        .where('status = :pending AND invoice_id IN (SELECT id FROM invoices WHERE service_order_id = :orderId)', { pending: PaymentAttemptStatus.PENDING, orderId: order.id })
        .execute();
    }
    order.status = next;
  }

  private async assertCompletionReady(manager: EntityManager, order: ServiceOrder): Promise<void> {
    await expireAdditionalCosts(manager, order.id);
    const required = await this.configService.getInt('evidence.after.min_count', 1);
    if (await manager.count(RepairEvidence, { where: { serviceOrderId: order.id, type: EvidenceType.AFTER } }) < required) throw new BusinessException(ErrorCodes.EVIDENCE_REQUIRED_AFTER, 'AFTER evidence required');
    await assertPartRecordsComplete(manager, order.id);
    if (await manager.count(AdditionalCostRequest, { where: { serviceOrderId: order.id, status: AdditionalCostStatus.PENDING_APPROVAL } }) || await manager.count(Quotation, { where: { serviceOrderId: order.id, status: QuotationStatus.SENT } })) throw new BusinessException(ErrorCodes.ORDER_INVALID_TRANSITION, 'Pending financial approval');
    const booking = await manager.findOneByOrFail(Booking, { id: order.bookingId });
    if (booking.pricingModeSnapshot !== ServicePricingMode.FIXED_PRICE && !await manager.findOneBy(Quotation, { serviceOrderId: order.id, status: QuotationStatus.APPROVED })) throw new BusinessException(ErrorCodes.ORDER_INVALID_TRANSITION, 'Approved quotation required');
  }

  private async finalizeIfSatisfied(manager: EntityManager, order: ServiceOrder, actor: { id: string | null; role: string }): Promise<boolean> {
    if (order.status !== ServiceOrderStatus.UNDER_REPAIR || !order.completionRequestedAt) return false;
    // D01: a safety pause holds completion like a case hold, read under the caller's order lock.
    if (await isCompletionHeld(manager, order.id) || await isSafetyPaused(manager, order.id)) return false;
    await this.assertCompletionReady(manager, order);
    // No customer acceptance step (PO 09/10/2026): the technician's completion with the after photo is the
    // acceptance; what is left is the payment.
    const invoice = await manager.findOneBy(Invoice, { serviceOrderId: order.id, paymentStatus: PaymentStatus.PAID });
    if (!invoice || order.paymentStatus !== PaymentStatus.PAID) return false;
    await this.commitTransition(manager, order, ServiceOrderStatus.COMPLETED, actor, 'Work completed by the technician and payment verified');
    await applyOrderCompletionEffects(manager, order, invoice.id, new Date());
    if (this.settlementService) {
      await this.settlementService.trySettleOrder(order.id, manager);
    }
    return true;
  }


  /** The billed parts that were installed; `not_used` ones and warranty replacements are left out. */
  /** What the technician would receive if the invoice were issued now: labour and billed parts, less commission (labour only) and the warranty-operations fee (parts). */
  private async technicianNetPreview(order: ServiceOrder) {
    return (await this.technicianNetPreviews([order])).get(order.id)!;
  }

  /** technicianNetPreview() for a page of orders: the billed parts and the two rates are read once. */
  private async technicianNetPreviews(orders: ServiceOrder[]) {
    const out = new Map<string, Awaited<ReturnType<ServiceOrdersService['technicianNetPreview']>>>();
    if (!orders.length) return out;
    const manager = this.dataSource.manager;
    const ids = orders.map(o => o.id);
    // Bug 423: once the invoice is issued its frozen figures are what the wallet is credited with, whatever the config says now.
    const invoices = await manager.find(Invoice, { where: { serviceOrderId: In(ids) } });
    const invoiceOf = new Map(invoices.map(i => [i.serviceOrderId, i]));
    const open = orders.filter(o => !invoiceOf.has(o.id));
    // A handover the customer reopened: the unpaid invoice will be reissued with the parts as they are now,
    // at the rates of that invoice (bug 467). Until then the figures are an estimate on the current parts.
    const reopened = orders.filter(o => o.handoverUpdateRequestedAt && invoiceOf.get(o.id)?.paymentStatus === PaymentStatus.UNPAID);
    const partsByOrder = new Map<string, number>();
    const laborOf = new Map<string, number>();
    const legacyPartsOf = new Map<string, number>();
    if (reopened.length) {
      // Parts lines approved before parts became declarations stay on the reissued invoice as they are.
      const lines = await manager.find(InvoiceItem, { where: { invoiceId: In(reopened.map(o => invoiceOf.get(o.id)!.id)), type: CostItemType.PARTS_EQUIPMENT } });
      const orderOfInvoice = new Map(reopened.map(o => [invoiceOf.get(o.id)!.id, o.id]));
      for (const line of lines) {
        if (line.sourceType === 'PART_DECLARATION') continue;
        const orderId = orderOfInvoice.get(line.invoiceId)!;
        legacyPartsOf.set(orderId, (legacyPartsOf.get(orderId) ?? 0) + Number(line.lineTotal));
      }
    }
    const declaredFor = [...open, ...reopened];
    if (declaredFor.length) {
      const parts = await manager.find(OrderPartDeclaration, { where: { serviceOrderId: In(declaredFor.map(o => o.id)), billed: true, status: PartDeclarationStatus.INSTALLED, warrantyClaimId: IsNull() } });
      for (const d of parts) partsByOrder.set(d.serviceOrderId, (partsByOrder.get(d.serviceOrderId) ?? 0) + Number(d.referencePriceVnd));
    }
    if (open.length) {
      // Bugs 422, T5 27/12: a fixed-price order's labor_total holds only the approved extra labour until its invoice;
      // the package price is added on top, as the invoice will. One read for the whole page.
      const bookings = await manager.find(Booking, { where: { id: In([...new Set(open.map(o => o.bookingId))]) }, select: { id: true, pricingModeSnapshot: true, fixedUnitPriceSnapshot: true, quantity: true } });
      const byId = new Map(bookings.map(b => [b.id, b]));
      for (const o of open) laborOf.set(o.id, openOrderLabor(o, byId.get(o.bookingId)));
    }
    const commissionBps = open.length ? await this.configService.getInt('commission.rate_bps', 1000) : 0;
    const opsFeeBps = open.length ? await this.configService.getInt('parts.warranty_ops_fee_bps', 150) : 0;
    const zeroRateRecorded = await zeroPartsRateRecorded(manager, reopened.map(o => invoiceOf.get(o.id)!));
    for (const order of orders) {
      const inv = invoiceOf.get(order.id);
      if (inv && reopened.includes(order)) {
        const rates = await invoiceRates(inv, (key, fallback) => this.configService.getInt(key, fallback), zeroRateRecorded.has(inv.id));
        const labor = Number(inv.laborTotal);
        const partsTotal = (legacyPartsOf.get(order.id) ?? 0) + (partsByOrder.get(order.id) ?? 0);
        const commission = Math.round(labor * rates.commissionRate);
        const opsFee = Math.round(partsTotal * rates.partsWarrantyOpsRate);
        out.set(order.id, { laborTotal: labor, partsTotal, commissionAmount: commission, partsWarrantyOpsFee: opsFee,
          partsWarrantyOpsFeeBps: Math.round(rates.partsWarrantyOpsRate * 10000), commissionBps: Math.round(rates.commissionRate * 10000),
          net: labor + partsTotal - commission - opsFee, estimate: true });
        continue;
      }
      if (inv) { out.set(order.id, invoiceNetPreview(inv)); continue; }
      // Quotes and extras take labour lines only; their parts are declarations, billed here once installed.
      const partsTotal = partsByOrder.get(order.id) ?? 0;
      const labor = laborOf.get(order.id) ?? Number(order.laborTotal);
      const commission = Math.round(labor * commissionBps / 10000);
      const opsFee = Math.round(partsTotal * opsFeeBps / 10000);
      // (d) PO 30/12/2026: no invoice yet, so the figures follow today's rates and are an estimate.
      out.set(order.id, { laborTotal: labor, partsTotal, commissionAmount: commission, partsWarrantyOpsFee: opsFee, partsWarrantyOpsFeeBps: opsFeeBps, commissionBps, net: labor + partsTotal - commission - opsFee, estimate: true });
    }
    return out;
  }

  private billedParts(manager: EntityManager, orderId: string): Promise<OrderPartDeclaration[]> {
    return manager.find(OrderPartDeclaration, { where: { serviceOrderId: orderId, billed: true, status: PartDeclarationStatus.INSTALLED, warrantyClaimId: IsNull() }, order: { createdAt: 'ASC' } });
  }

  /** `reissue` replaces the figures of that unpaid invoice in place (handover update, PO 21/12/2026); otherwise one invoice per order. */
  private async generateInvoice(
    orderId: string,
    manager: EntityManager,
    reissue?: Invoice,
  ): Promise<Invoice> {
    const existing = await manager.findOneBy(Invoice, { serviceOrderId: orderId });
    if (existing && !reissue) return existing;
    const order = await manager.findOne(ServiceOrder, { where: { id: orderId } });

    const booking = order
      ? await manager.findOne(Booking, {
          where: { id: order.bookingId },
          relations: ['service'],
        })
      : null;

    // Get approved quotation (if any)
    const quotation = await manager.findOne(Quotation, {
      where: { serviceOrderId: orderId, status: QuotationStatus.APPROVED },
      relations: ['items'],
    });

    // Get approved additional costs
    const additionalCosts = await manager.find(AdditionalCostRequest, {
      where: {
        serviceOrderId: orderId,
        status: AdditionalCostStatus.APPROVED,
      },
    });
    const additionalCostIds = additionalCosts.map((ac) => ac.id);
    let additionalItems: AdditionalCostItem[] = [];
    if (additionalCostIds.length > 0) {
      additionalItems = await manager
        .createQueryBuilder(AdditionalCostItem, 'aci')
        .where('aci.request_id IN (:...ids)', { ids: additionalCostIds })
        .getMany();
    }

    // Calculate totals
    let laborTotal = 0;
    let technicianPartsTotal = 0; // only lines approved before parts left the platform

    const invoiceItems: Partial<InvoiceItem>[] = [];

    // 1. Check if FIXED_PRICE booking
    const isFixedPrice =
      booking?.pricingModeSnapshot === ServicePricingMode.FIXED_PRICE ||
      (!quotation && booking?.fixedUnitPriceSnapshot != null);

    if (isFixedPrice && booking) {
      const unitPrice = Number(booking.fixedUnitPriceSnapshot);
      const quantity = Math.max(1, Number(booking.quantity || 1));
      const lineTotal = unitPrice * quantity;
      laborTotal += lineTotal;

      invoiceItems.push({
        sourceType: 'FIXED_PRICE',
        sourceItemId: booking.id,
        type: CostItemType.LABOR,
        description:
          booking.scopeSnapshot ||
          booking.service?.name ||
          'Fixed Price Labor Package',
        quantity,
        unitPrice,
        lineTotal,
        // Fixed when the technician was assigned (PO 10/10/2026); orders from before then had none.
        warrantyDaysSnapshot: order?.laborWarrantyDays ?? 0,
      });
    }

    if (!isFixedPrice && quotation?.items) {
      // 2. Inspection-based quotation items
      for (const qi of quotation.items) {
        const quantity = qi.quantity;
        const lineTotal = quantity * Number(qi.unitPrice);
        if (qi.type === CostItemType.LABOR) {
          laborTotal += lineTotal;
        } else {
          technicianPartsTotal += lineTotal;
        }

        invoiceItems.push({
          sourceType: 'QUOTATION',
          sourceItemId: qi.id,
          type: qi.type,
          description: qi.description,
          quantity,
          unitPrice: Number(qi.unitPrice),
          lineTotal,
          warrantyDaysSnapshot: qi.warrantyDaysSnapshot,
          partSource: qi.partSource || null,
          partWarrantyOption: qi.partWarrantyOption || null,
          warrantyFee: qi.warrantyFee || null,
        });
      }
    }

    // 3. Approved Additional cost items
    for (const aci of additionalItems) {
      const quantity = aci.quantity;
      const lineTotal = quantity * Number(aci.unitPrice);
      if (aci.type === CostItemType.LABOR) {
        laborTotal += lineTotal;
      } else {
        technicianPartsTotal += lineTotal;
      }

      invoiceItems.push({
        sourceType: 'ADDITIONAL',
        sourceItemId: aci.id,
        type: aci.type,
        description: aci.description,
        quantity,
        unitPrice: Number(aci.unitPrice),
        lineTotal,
        warrantyDaysSnapshot: aci.warrantyDays,
        partSource: aci.partSource || null,
        partWarrantyOption: aci.partWarrantyOption || null,
        warrantyFee: aci.warrantyFee || null,
      });
    }

    // Prices of the parts the technician declared and installed (PO 21/12/2026); a warranty replacement is never billed.
    const billedParts = await this.billedParts(manager, orderId);
    const declaredPartsTotal = billedParts.reduce((v, d) => v + Number(d.referencePriceVnd), 0);
    technicianPartsTotal += declaredPartsTotal;
    // A line per part keeps the invoice lines equal to its totals; 0 warranty days so no part warranty starts.
    for (const d of billedParts) {
      invoiceItems.push({
        sourceType: 'PART_DECLARATION', sourceItemId: d.id, type: CostItemType.PARTS_EQUIPMENT,
        ...declaredPartLine(d.name, d.quantity, Number(d.referencePriceVnd)),
        warrantyDaysSnapshot: 0, partSource: PartSource.TECHNICIAN, partWarrantyOption: null, warrantyFee: null,
      });
    }
    const partsTotal = technicianPartsTotal;
    // Both rates are taken once, at the first issue, and kept on the invoice (BR-026). A reissue at
    // handover keeps the rates of the invoice it replaces, whatever an admin set since (bug 467,
    // PO 30/12/2026). The parts rate is recorded even with no parts yet, so parts added at handover
    // carry the rate of the first issue (bug 468). Only an invoice issued before this rule, with no
    // parts and so no recorded parts rate, takes the current one.
    const zeroRateRecorded = !!reissue && (await zeroPartsRateRecorded(manager, [reissue])).has(reissue.id);
    const rates = await invoiceRates(reissue, (key, fallback) => this.configService.getInt(key, fallback), zeroRateRecorded);
    // The parts fee is on every part the technician bills, quoted, added or declared (bug, PO 30/12/2026):
    // parts that reach the bill and are paid for carry the fee; nothing outside a bill does.
    const partsWarrantyOpsRate = rates.partsWarrantyOpsRate;
    const partsWarrantyOpsFee = Math.round(technicianPartsTotal * partsWarrantyOpsRate);

    // Spec v1.4 BRX-026: commission on the final labour total only, never on parts. Rate snapshotted.
    const commissionBase = 'LABOR';
    const commissionRateSnapshot = rates.commissionRate;
    if (commissionRateSnapshot < 0 || commissionRateSnapshot > 1) throw new BusinessException(ErrorCodes.VALIDATION_FAILED, 'Invalid commission configuration');
    const commissionAmount = Math.round(laborTotal * commissionRateSnapshot);

    const grandTotal = laborTotal + partsTotal;

    if (reissue) {
      // The immutability trigger lets an unpaid invoice change only inside this transaction-local flag.
      await manager.query("SELECT set_config('app.invoice_reissue', 'on', true)");
      await manager.delete(InvoiceItem, { invoiceId: reissue.id });
      await manager.update(Invoice, reissue.id, {
        laborTotal, partsTotal, fixHomePartsTotal: 0, technicianPartsTotal, technicianPartWarrantyFeeTotal: 0,
        partsWarrantyOpsFee, partsWarrantyOpsRateSnapshot: partsWarrantyOpsRate, grandTotal, commissionRateSnapshot, commissionAmount, issuedAt: new Date(),
      });
      await manager.query("SELECT set_config('app.invoice_reissue', 'off', true)");
      for (const item of invoiceItems) await manager.insert(InvoiceItem, { ...item, invoiceId: reissue.id });
      await manager.update(ServiceOrder, orderId, { laborTotal, partsTotal, grandTotal });
      if (partsWarrantyOpsRate === 0 && !zeroRateRecorded) await this.recordZeroPartsRate(manager, reissue.id);
      return manager.findOneByOrFail(Invoice, { id: reissue.id });
    }

    // Create invoice
    const invoice = manager.create(Invoice, {
      serviceOrderId: orderId,
      laborTotal,
      partsTotal,
      fixHomePartsTotal: 0,
      technicianPartsTotal,
      technicianPartWarrantyFeeTotal: 0,
      partsWarrantyOpsFee,
      partsWarrantyOpsRateSnapshot: partsWarrantyOpsRate,
      shippingFee: 0,
      shippingPolicyVersion: 'LEGACY_100_0',
      customerShippingShare: 0,
      technicianShippingShare: 0,
      shippingShipments: null,
      grandTotal,
      commissionBase,
      commissionRateSnapshot,
      commissionAmount,
      paymentStatus: PaymentStatus.UNPAID,
      issuedAt: new Date(),
    });
    const savedInvoice = await manager.save(Invoice, invoice);

    // Create invoice items
    for (const item of invoiceItems) {
      item.invoiceId = savedInvoice.id;
      await manager.insert(InvoiceItem, item);

    }

    // Update order totals
    await manager.update(ServiceOrder, orderId, {
      laborTotal,
      partsTotal,
      grandTotal,
    });
    if (partsWarrantyOpsRate === 0) await this.recordZeroPartsRate(manager, savedInvoice.id);

    return savedInvoice;
  }

  /** A 0% parts rate looks like no rate at all in the invoice column, so it is also written down, or the invoice is not issued. */
  private async recordZeroPartsRate(manager: EntityManager, invoiceId: string): Promise<void> {
    await this.auditLogService.logWithManagerStrict(manager, { actorUserId: null, actorRole: 'system', action: PARTS_RATE_RECORDED_ACTION,
      resourceType: 'invoice', resourceId: invoiceId, after: { partsWarrantyOpsRateBps: 0 } });
  }

  /**
   * Check if an actor has access to a specific order.
   */
  private async checkOrderAccess(order: ServiceOrder, actor: { id: string; role: string }): Promise<void> {
    await authorizeOrder(this.dataSource.manager, order.id, actor);
  }


}

/** What presentOrder() and presentOrders() read about one order; the view below is built from it alone. */
interface OrderViewParts {
  booking: Booking;
  stop: Awaited<ReturnType<typeof verifiedOnsiteInterruption>>;
  finance: Awaited<ReturnType<typeof loadOnsiteStopFinance>>;
  assignment: TechnicianAssignment | null;
  technician: User | null;
  customer: User | null;
  quotation: Quotation | null;
  history: OrderStatusHistory[];
  bookingMedia: BookingMedia[];
  departEarlyMinutes: number;
  customerConfirmed: boolean;
  arrivalVerified: boolean;
  /** Where the technician checked in, for the map; the detail read only. */
  arrivalCheckIn?: { lat: number; lng: number; accuracyMeters: number; distanceMeters: number | null; checkedInAt: string } | null;
  geofenceRadiusMeters?: number;
  /** The technician's check-in face outcome, when the review rule recorded one; null for older orders. */
  checkinFaceReview: CheckinFaceReviewView;
  beforeEvidenceCount: number;
  afterEvidenceCount: number;
  partRecord: PartRecordSummary;
}

/**
 * The status history in the order it happened. Two steps written in one transaction share the same
 * time (a technician withdraws, then the order is cancelled), and the database returns ties in any
 * order: the step that led to the order's current status goes last, the others keep their order.
 */
/** Bug 378: history rows written with internal English notes; the apps show the title to customers. Old rows keep their text, the view says it in Vietnamese. */
const HISTORY_TITLE_VI: Record<string, string> = {
  'Technician accepted invitation': 'Kỹ thuật viên đã nhận đơn',
  'Replacement technician accepted invitation': 'Kỹ thuật viên thay thế đã nhận đơn',
  'Replacement technician has not set out yet': 'Kỹ thuật viên thay thế chưa xuất phát',
  'Technician en route': 'Kỹ thuật viên đang di chuyển',
  'Repair started': 'Bắt đầu sửa chữa',
  'Work completed by the technician and payment verified': 'Đã hoàn thành và xác nhận thanh toán',
  'Official quotation rejected; no agreement': 'Khách không đồng ý báo giá',
  'Customer confirmed NO_CHARGE invoice': 'Khách xác nhận hoá đơn 0 đồng',
  'NO_CHARGE invoice closed with the booking guarantee': 'Hoá đơn 0 đồng đã đóng cùng khoản đảm bảo',
  'Order progress': 'Cập nhật tiến độ đơn',
  [SUPPORT_REBOOK_CONSENT_REASON]: 'Khách đồng ý đặt lại lịch theo đề xuất của bộ phận hỗ trợ',
};

/** The title shown for one history row: known internal notes in Vietnamese, with any Vietnamese suffix kept. */
export function historyTitle(reason: string | null | undefined): string | null {
  if (reason == null) return null;
  if (!reason) return reason;
  const known = Object.keys(HISTORY_TITLE_VI).sort((a, b) => b.length - a.length).find(k => reason === k || reason.startsWith(`${k} (`));
  if (!known) return reason;
  const rest = reason.slice(known.length);
  // An English data-fix note in brackets is internal; a Vietnamese one, like "(tự nhận việc)", is kept.
  return HISTORY_TITLE_VI[known] + (/[À-ỹđĐ]/.test(rest) ? rest : '');
}

/**
 * Bug 378: GET /service-orders/:id/status-history reads like the order detail. The stored rows stay as written (the audit
 * trail is never rewritten); each entry gets the Vietnamese `title`, and a system note stored in English is also said in
 * Vietnamese in `reason`, the field older app builds print. A note a person typed is returned unchanged.
 */
export function statusHistoryView<T extends Pick<OrderStatusHistory, 'reason'>>(rows: T[]): Array<T & { title: string | null }> {
  return rows.map(row => {
    const title = historyTitle(row.reason);
    return { ...row, reason: title, title };
  });
}

export function orderTimeline(order: Pick<ServiceOrder, 'status'>, history: OrderStatusHistory[]) {
  return [...history]
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime()
      || Number(a.toStatus === order.status) - Number(b.toStatus === order.status))
    .map(h => ({ status: h.toStatus, title: historyTitle(h.reason), timestamp: h.createdAt.toISOString(), actor: h.actorRole }));
}

/**
 * Bugs 389, 424, 443: the declared price is what the whole line costs. The invoice says how many were fitted:
 * unit price = line total / quantity when it divides evenly; otherwise one line with the count in its name, so
 * quantity × unit price always equals the line total (the voucher evidence checks it).
 */
export function declaredPartLine(name: string, quantity: number | null | undefined, lineTotal: number) {
  const q = Math.max(1, Math.floor(Number(quantity) || 1));
  if (q > 1 && lineTotal % q === 0) return { description: name, quantity: q, unitPrice: lineTotal / q, lineTotal };
  return { description: q > 1 ? `${name} (×${q})` : name, quantity: 1, unitPrice: lineTotal, lineTotal };
}

/** Bug 422: the labour of a fixed-price booking before its invoice exists (package price × quantity), 0 when it is not one. */
export function fixedPackageLabor(b: Pick<Booking, 'pricingModeSnapshot' | 'fixedUnitPriceSnapshot' | 'quantity'> | null | undefined): number {
  if (!b || b.pricingModeSnapshot !== ServicePricingMode.FIXED_PRICE || b.fixedUnitPriceSnapshot == null) return 0;
  return Number(b.fixedUnitPriceSnapshot) * Math.max(1, Number(b.quantity || 1));
}

/**
 * T5 27/12: the labour of an order with no invoice yet. A fixed-price order has no quotation, so its labor_total is
 * only the extra labour the customer approved; its labour is the package plus that extra, the same sum the invoice
 * bills. Any other order: its labor_total (approved quotation plus approved extras).
 */
export function openOrderLabor(order: Pick<ServiceOrder, 'laborTotal'>, b: Pick<Booking, 'pricingModeSnapshot' | 'fixedUnitPriceSnapshot' | 'quantity'> | null | undefined): number {
  const recorded = Number(order.laborTotal) || 0;
  return fixedPackageLabor(b) + recorded;
}

/**
 * The two fee rates of an invoice (BR-026): read from the configuration at the first issue; a reissue
 * keeps the ones of the invoice it replaces (bug 467). An older invoice that had no parts recorded no
 * parts rate (0), so a reissue that now has parts takes the current one; `zeroRateRecorded` says the 0 is
 * a real 0% (P1-01, see zeroPartsRateRecorded).
 */
export async function invoiceRates(
  reissue: Pick<Invoice, 'commissionRateSnapshot' | 'partsWarrantyOpsRateSnapshot' | 'technicianPartsTotal'> | undefined,
  configInt: (key: string, fallback: number) => Promise<number>,
  zeroRateRecorded = false,
): Promise<{ commissionRate: number; partsWarrantyOpsRate: number }> {
  const current = async (key: string, fallback: number) => (await configInt(key, fallback)) / 10000;
  if (!reissue) return { commissionRate: await current('commission.rate_bps', 1000), partsWarrantyOpsRate: await current('parts.warranty_ops_fee_bps', 150) };
  const kept = Number(reissue.partsWarrantyOpsRateSnapshot ?? 0);
  const unrecorded = !zeroRateRecorded && kept === 0 && Number(reissue.technicianPartsTotal ?? 0) === 0;
  return {
    commissionRate: Number(reissue.commissionRateSnapshot),
    partsWarrantyOpsRate: unrecorded ? await current('parts.warranty_ops_fee_bps', 150) : kept,
  };
}

/** Which of these invoices recorded a 0% parts rate on purpose. Reads nothing when every rate is above 0. */
async function zeroPartsRateRecorded(manager: EntityManager, invoices: Array<Pick<Invoice, 'id' | 'partsWarrantyOpsRateSnapshot'>>): Promise<Set<string>> {
  const ids = invoices.filter(i => Number(i.partsWarrantyOpsRateSnapshot ?? 0) === 0).map(i => i.id);
  if (!ids.length) return new Set();
  const rows = await manager.find(AuditLog, { select: { id: true, resourceId: true }, where: { resourceType: 'invoice', resourceId: In(ids), action: PARTS_RATE_RECORDED_ACTION } });
  return new Set(rows.map(r => r.resourceId!));
}

/** Bug 423: the preview of an issued invoice, the same sum the settlement credits (grand total less commission, FixHome parts, shipping and the parts fee). */
export function invoiceNetPreview(inv: Pick<Invoice, 'laborTotal' | 'partsTotal' | 'grandTotal' | 'commissionAmount' | 'fixHomePartsTotal' | 'shippingFee' | 'partsWarrantyOpsFee' | 'partsWarrantyOpsRateSnapshot'> & Partial<Pick<Invoice, 'commissionRateSnapshot'>>) {
  const commission = Number(inv.commissionAmount || 0);
  const opsFee = Number(inv.partsWarrantyOpsFee || 0);
  const net = Number(inv.grandTotal) - commission - Number(inv.fixHomePartsTotal || 0) - Number(inv.shippingFee || 0) - opsFee;
  return { laborTotal: Number(inv.laborTotal), partsTotal: Number(inv.partsTotal), commissionAmount: commission, partsWarrantyOpsFee: opsFee, partsWarrantyOpsFeeBps: Math.round(Number(inv.partsWarrantyOpsRateSnapshot || 0) * 10000),
    commissionBps: Math.round(Number(inv.commissionRateSnapshot || 0) * 10000), net: Math.max(0, net), estimate: false };
}

/** The order as the apps read it, one shape for the detail and for every list. */
function orderView(order: ServiceOrder, parts: OrderViewParts): ServiceOrder {
  const { booking, stop, finance, assignment, technician, customer } = parts;
  if (!assignment) {
    order.technicianLastLat = null;
    order.technicianLastLng = null;
    order.technicianLocationUpdatedAt = null;
    order.etaSeconds = null;
    order.routeGeometry = null;
  }
  return Object.assign(order, {
    bookingMedia: parts.bookingMedia.map(toBookingMediaResponse),
    // PO 31/10/2026: what the customer needs to answer a delay notice; the raw columns below name another order and a manager's case, so they never leave.
    delayNotice: noticePredates(order, assignment) ? null : delayNoticeView(order),
    delayCurrentOrderId: null, delaySupportCaseId: null, delayWaitUntil: null, delayWaitAssignmentId: null,
    ...(finance ? { failedWorkFinance: finance.customer } : {}),
    ...(stop?.workStopped ? { workStopped: true, assignmentReleased: true, operationalDisposition: 'STOPPED', oldObligationsReviewRequired: true } : {}),
    serviceName: booking.serviceNameSnapshot || '', addressSummary: booking.addressTextSnapshot || '',
    pricingMode: booking.pricingModeSnapshot,
    fixedUnitPrice: booking.fixedUnitPriceSnapshot ? Number(booking.fixedUnitPriceSnapshot) : null,
    quantity: booking.quantity || 1,
    scopeDescription: booking.scopeSnapshot || '',
    bookingDescription: booking.description || '',
    // One device of a visit is paid, moved and cancelled with the visit (PO 21/10/2026).
    visitGroupId: booking.visitGroupId ?? null,
    customerNote: booking.customerNote ?? null,
    bookingMode: booking.bookingMode ?? 'scheduled',
    slot: booking.slot ?? null,
    departAvailableAt: booking.preferredStartAt
      ? new Date(booking.preferredStartAt.getTime() - parts.departEarlyMinutes * 60_000).toISOString()
      : null,
    customerName: customer?.fullName || '', customerPhone: customer?.phoneNumber || '',
    technician: technician ? { id: technician.id, fullName: technician.fullName, phoneNumber: technician.phoneNumber } : undefined,
    destination: booking.latitudeSnapshot != null && booking.longitudeSnapshot != null
      ? { lat: Number(booking.latitudeSnapshot), lng: Number(booking.longitudeSnapshot) }
      : null,
    technicianLocation: order.technicianLastLat != null && order.technicianLastLng != null
      ? { lat: Number(order.technicianLastLat), lng: Number(order.technicianLastLng), updatedAt: order.technicianLocationUpdatedAt?.toISOString() ?? null }
      : null,
    quotation: parts.quotation, customerConfirmed: parts.customerConfirmed,
    arrivalVerified: parts.arrivalVerified,
    arrivalCheckIn: parts.arrivalCheckIn ?? null,
    geofenceRadiusMeters: parts.geofenceRadiusMeters ?? null,
    // PO 14/12/2026: while the technician is on the way the customer gets the ETA and the road; after arrival, the trip summary.
    eta: order.status === ServiceOrderStatus.EN_ROUTE && order.etaSeconds != null && order.etaUpdatedAt
      ? { seconds: order.etaSeconds, distanceMeters: order.etaDistanceMeters ?? null, source: order.etaSource ?? 'estimate', updatedAt: order.etaUpdatedAt.toISOString() }
      : null,
    routeGeometry: order.status === ServiceOrderStatus.EN_ROUTE ? order.routeGeometry ?? null : null,
    travelSummary: order.travelDistanceMeters != null && order.travelDurationSeconds != null
      ? { distanceMeters: order.travelDistanceMeters, durationSeconds: order.travelDurationSeconds } : null,
    checkinFaceReview: parts.checkinFaceReview,
    beforeEvidenceCount: parts.beforeEvidenceCount,
    afterEvidenceCount: parts.afterEvidenceCount,
    // Only the summary leaves: the raw column would let a technician or customer read what the other reported.
    partRecord: parts.partRecord, customerReportedPartsPaidVnd: undefined,
    timeline: orderTimeline(order, parts.history),
  });
}

/**
 * BRX-034: Priority Boost chỉ khi khách huỷ sau khi thợ đã đến và check-in: khách tự huỷ lúc đơn đã sang
 * UNDER_REPAIR, hoặc quản lý huỷ theo yêu cầu của khách sau check-in (đánh dấu eligible lúc huỷ, PO 09/12/2026).
 */
export function isPriorityBoostEligible(cancellation: Pick<Cancellation, 'actor' | 'stateAtCancel'> & { compensationStatus?: CompensationStatus | null; reason?: string | null }): boolean {
  // SM R2: the customer's consent to a support rebook proposal records actor=customer at UNDER_REPAIR; it is a
  // support outcome, not a customer cancelling on the technician, so it never earns the Boost
  // (SUPPORT_REBOOK_CONSENT_REASON in technician-assignment/close-for-rebook.ts).
  if (cancellation.reason === 'SUPPORT_REBOOK_CONSENT') return false;
  if (cancellation.compensationStatus === CompensationStatus.ELIGIBLE) return true;
  return cancellation.actor === CancelActor.CUSTOMER && cancellation.stateAtCancel === ServiceOrderStatus.UNDER_REPAIR;
}
