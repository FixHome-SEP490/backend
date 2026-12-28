import { unreadAfterCursor } from './chat/read-cursor';
import { CustomerWalletService } from '../customer-wallet/customer-wallet.service';
import { groupStopCorrelations } from './group-stop-read';
import { actionableCasesSql } from './support-case-actionable';
import { publicResolutionReason } from './public-case-text';
import { casesAwaitingRebook, mineProgress } from './mine-progress';
import { rebookConsentStates, type RebookConsentState } from './rebook-consent';
import { ContactAttemptsService } from './contact-attempts.service';
import { AdminResponseService, ADMIN_RESPONDED_CODE } from './admin-response.service';
import { SafetyPauseService } from './safety-pause.service';
import { assertNoSafetyPauseOnCase } from './safety-pause';
import { followUpCaseTypes, followUpFlags, OPEN_CASE_STATUSES } from './follow-up';
import { GENERAL_RESOLUTION_CODES, scopeView } from './support-case-scope';
import { BusinessException } from '../../common/exceptions/business.exception';
import { ErrorCodes } from '../../shared/constants';
import { RebookProposalService } from '../technician-assignment/rebook-proposal.service';
import { assertGenericRebookClosureAllowed } from './rebook-closure';
import { assertGenericRefundClosureAllowed, assertNotGenericRefund } from './refund-closure';
import { caseTargets, type CaseTarget } from './case-target';
import { assertNoGuaranteeDecisionPending, caseGuaranteeViews, GUARANTEE_DECISION_CODES } from './quote-dispute-decision';
import { applyGuarantee, collectible, lockGuaranteeCustomer } from '../booking-guarantee/booking-guarantee';
import { invalidateAssistedDraftsForCase } from '../booking-drafts/assisted-draft-closure';
import { canCloseAdminIncident } from './admin-closure';
import { openCaseFromOrder, type CaseIntakeReuse } from './manager-intake';
import { isUUID } from 'class-validator';
import { AuditLog } from '../audit-log/entities/audit-log.entity';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { RbacService } from '../rbac/rbac.service';
import { OrderEvidenceStorage } from '../media/order-evidence-storage.service';
import { readCaseEvidencePhoto } from './case-evidence';
import { readEscalationContext } from './escalation-context';
import { readCaseWorkbench } from './support-case-workbench';
import { FinanceService } from '../finance/finance.service';
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, Equal, In, IsNull, Not, Or, Repository, type SelectQueryBuilder } from 'typeorm';
import { Booking } from '../bookings/entities/booking.entity';
import { CashSettlement } from '../service-orders/entities/cash-settlement.entity';
import { Invoice } from '../service-orders/entities/invoice.entity';
import { assertNoFundedVoucherRefund } from '../vouchers/voucher-refund-guard';
import { commitVerifiedVoucherSupportRefund } from '../vouchers/voucher-refund-commit';
import { VoucherPaymentLink } from '../vouchers/entities/voucher-funding.entity';
import { WalletService } from '../wallet/wallet.service';
import { QuoteDispute } from '../booking-guarantee/entities/quote-dispute.entity';
import { ServiceOrder } from '../service-orders/entities/service-order.entity';
import { TechnicianAssignment } from '../service-orders/entities/technician-assignment.entity';
import { AuditLogService } from '../audit-log/audit-log.service';
import { NotificationsService } from '../notifications/notifications.service';
import { Notification } from '../notifications/entities/notification.entity';
import { User } from '../users/entities/user.entity';
import {
  CreateSupportCaseDto,
  FollowUpSupportCaseDto,
  MySupportCaseDto,
  QueryMySupportCasesDto,
  OpenCaseFromOrderDto,
  SupportCaseBookingContextDto,
  SupportCaseCashSettlementContextDto,
  SupportCaseDetailDto,
  SupportCaseInvoiceContextDto,
  SupportCaseServiceOrderContextDto,
  SupportCaseTechnicianDelayDto,
  SupportCaseSummaryDto,
  QuerySupportCasesDto,
  ResolveSupportCaseDto,
} from './dto';
import { SupportCase } from './entities';
import {
  COMPLAINT_RESOLUTION_CODES,
  SUPPORT_CASE_MAX_OPEN_PER_ORDER,
  allowedCaseTypes,
  isCompletionWindowOpen,
  respondByFor,
  NEW_REFUND_CASE_TYPES,
} from './support-case-policy';
import {
  SUPPORT_CASE_MAX_DESCRIPTION_LENGTH,
  SUPPORT_CASE_MAX_EVIDENCE_REF_LENGTH,
  SUPPORT_CASE_MAX_EVIDENCE_REFS,
  SUPPORT_CASE_MAX_REASON_LENGTH,
  SUPPORT_CASE_MAX_RESOLUTION_CODE_LENGTH,
  SUPPORT_CASE_MAX_RESOLUTION_REASON_LENGTH,
} from './support-case.constants';
import {
  CASH_SETTLEMENT_MANAGER_CONFIRMATION_CODE,
  DEFAULT_PAGE_SIZE,
  MAX_PAGE_SIZE,
} from '../../shared/constants';
import {
  AccountStatus,
  CashSettlementStatus,
  PaymentStatus,
  Role,
  ServiceOrderStatus,
  SUPPORT_CASE_FINAL_STATUSES,
  SupportCaseFinalStatus,
  SupportCaseStatus,
  SupportCaseType,
} from '../../shared/enums';

export interface SupportCaseActor {
  id: string;
  role: string;
}

export interface OpenSupportCaseInput {
  caseType: SupportCaseType;
  reason: string;
  description?: string | null;
  evidenceRefs?: string[] | null;
  bookingId?: string | null;
  serviceOrderId?: string | null;
  customerId?: string | null;
  technicianId?: string | null;
  createdByUserId?: string | null;
  assignedManagerId?: string | null;
  isUrgent?: boolean;
  respondBy?: Date | null;
}

/** Queue lookup by code: a full case id, or its first 8 hex characters as shown on screen (#ABCD1234). */
const UUID_TEXT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CASE_CODE = /^[0-9a-f]{8}$/i;

@Injectable()
export class SupportCasesService {
  private readonly logger = new Logger(SupportCasesService.name);

  constructor(
    @InjectRepository(SupportCase)
    private readonly supportCaseRepository: Repository<SupportCase>,
    @InjectRepository(Booking)
    private readonly bookingRepository: Repository<Booking>,
    @InjectRepository(ServiceOrder)
    private readonly serviceOrderRepository: Repository<ServiceOrder>,
    @InjectRepository(Invoice)
    private readonly invoiceRepository: Repository<Invoice>,
    @InjectRepository(CashSettlement)
    private readonly cashSettlementRepository: Repository<CashSettlement>,
    @InjectRepository(TechnicianAssignment)
    private readonly assignmentRepository: Repository<TechnicianAssignment>,
    private readonly auditLogService: AuditLogService,
    private readonly moduleRef: ModuleRef,
    @Optional() private readonly notificationsService?: NotificationsService,
    @Optional() private readonly customerWalletService?: CustomerWalletService,
  ) {}

  /**
   * Internal creation hook for future exception integrations.
   * There is deliberately no public controller route for this operation.
   */
  async openCase(
    input: OpenSupportCaseInput,
    transactionManager?: EntityManager,
  ): Promise<SupportCase> {
    if (!Object.values(SupportCaseType).includes(input.caseType)) {
      throw new BadRequestException('Invalid support case type');
    }

    const repository = transactionManager?.getRepository(SupportCase) ??
      this.supportCaseRepository;
    const supportCase = repository.create({
      caseType: input.caseType,
      status: SupportCaseStatus.OPEN,
      bookingId: input.bookingId ?? null,
      serviceOrderId: input.serviceOrderId ?? null,
      customerId: input.customerId ?? null,
      technicianId: input.technicianId ?? null,
      createdByUserId: input.createdByUserId ?? null,
      assignedManagerId: input.assignedManagerId ?? null,
      reason: this.requireBoundedText(
        input.reason,
        'reason',
        1,
        SUPPORT_CASE_MAX_REASON_LENGTH,
      ),
      description: this.optionalBoundedText(
        input.description,
        'description',
        SUPPORT_CASE_MAX_DESCRIPTION_LENGTH,
      ),
      resolutionCode: null,
      resolutionReason: null,
      evidenceRefs: this.normalizeEvidenceRefs(input.evidenceRefs),
      resolvedAt: null,
      isUrgent: input.isUrgent ?? false,
      respondBy: input.respondBy ?? null,
    });

    return repository.save(supportCase);
  }

  /** The order lock serializes this hold with technician completion. */
  async requestStopOrReplace(orderId: string, reasonInput: string, actor: SupportCaseActor): Promise<SupportCase> {
    if (actor.role !== Role.CUSTOMER) throw new ForbiddenException('Customer role required');
    const reason = this.requireBoundedText(reasonInput, 'reason', 10, SUPPORT_CASE_MAX_REASON_LENGTH);
    return this.supportCaseRepository.manager.transaction(async (manager: EntityManager) => {
      const reference = await manager.findOne(ServiceOrder, { where: { id: orderId } });
      if (!reference) throw new ForbiddenException('Order not found or access denied');
      const booking = await manager.findOne(Booking, {
        where: { id: reference.bookingId, customerId: actor.id }, lock: { mode: 'pessimistic_write' },
      });
      if (!booking) throw new ForbiddenException('Order not found or access denied');
      const order = await manager.findOne(ServiceOrder, { where: { id: orderId }, lock: { mode: 'pessimistic_write' } });
      if (!order || order.bookingId !== booking.id) throw new ForbiddenException('Order not found or access denied');
      const existing = await manager.findOne(SupportCase, {
        where: [
          { serviceOrderId: orderId, requestIntent: 'stop_or_replace', status: In([SupportCaseStatus.OPEN, SupportCaseStatus.IN_REVIEW]) },
          { serviceOrderId: orderId, caseType: SupportCaseType.TECHNICIAN_REPLACEMENT, status: In([SupportCaseStatus.OPEN, SupportCaseStatus.IN_REVIEW]) },
        ],
        order: { createdAt: 'ASC' },
        lock: { mode: 'pessimistic_write' },
      });
      if (existing) {
        if (!existing.holdCompletion) {
          if (order.status !== ServiceOrderStatus.UNDER_REPAIR || order.completionRequestedAt || order.handoverUpdateRequestedAt) {
            throw new ConflictException('Đơn không còn ở giai đoạn có thể yêu cầu dừng sửa.');
          }
          await manager.update(SupportCase, existing.id, {
            holdCompletion: true, workflowVersion: existing.workflowVersion + 1,
          });
          await this.auditLogService.logWithManagerStrict(manager, {
            actorUserId: actor.id, actorRole: actor.role, action: 'CUSTOMER_STOP_REPLACE_REQUEST',
            resourceType: 'support_case', resourceId: existing.id,
            before: { holdCompletion: false }, after: { holdCompletion: true, reused: true },
          });
          return { ...existing, holdCompletion: true, workflowVersion: existing.workflowVersion + 1 };
        }
        return existing;
      }
      if (order.status !== ServiceOrderStatus.UNDER_REPAIR || order.completionRequestedAt || order.handoverUpdateRequestedAt) {
        throw new ConflictException('Đơn không còn ở giai đoạn có thể yêu cầu dừng sửa.');
      }
      const assignment = await manager.findOne(TechnicianAssignment, { where: { serviceOrderId: orderId, isActive: true } });
      if (!assignment) throw new ConflictException('Đơn không có kỹ thuật viên đang phụ trách.');
      const supportCase = await manager.save(SupportCase, manager.create(SupportCase, {
        caseType: SupportCaseType.MID_JOB_INTERRUPTION,
        status: SupportCaseStatus.OPEN, bookingId: booking.id, serviceOrderId: orderId,
        customerId: actor.id, technicianId: assignment.technicianId, createdByUserId: actor.id,
        reason, description: null, requestIntent: 'stop_or_replace', holdCompletion: true,
        workflowVersion: 0, isUrgent: true, respondBy: respondByFor(order.status, true),
      }));
      await this.auditLogService.logWithManagerStrict(manager, {
        actorUserId: actor.id, actorRole: actor.role, action: 'CUSTOMER_STOP_REPLACE_REQUEST',
        resourceType: 'support_case', resourceId: supportCase.id,
        after: { serviceOrderId: orderId, requestIntent: 'stop_or_replace', holdCompletion: true },
      });
      const managers = await manager.find(User, {
        where: { role: Role.SERVICE_MANAGER, status: AccountStatus.ACTIVE, isActive: true }, select: { id: true },
      });
      if (managers.length) {
        await manager.insert(Notification, managers.map(user => ({
          userId: user.id, title: 'Khách yêu cầu dừng sửa hoặc đổi thợ',
          message: `Đơn #${order.code} cần quản lý xem xét.`, type: 'CUSTOMER_STOP_REPLACE_REQUEST',
          referenceId: supportCase.id, referenceType: 'SUPPORT_CASE',
        })));
      }
      // The technician is held from completing the order, so they must hear why.
      await manager.insert(Notification, {
        userId: assignment.technicianId, title: 'Khách yêu cầu dừng sửa hoặc đổi thợ',
        message: `Khách của đơn #${order.code} đã yêu cầu dừng sửa hoặc đổi thợ. Đơn tạm thời chưa hoàn tất được, quản lý dịch vụ sẽ liên hệ.`,
        type: 'CUSTOMER_STOP_REPLACE_REQUEST', referenceId: supportCase.id, referenceType: 'SUPPORT_CASE',
      });
      return supportCase;
    });
  }

  /**
   * Bounded public escalation path for authenticated Customer/Technician
   * actors (POST /support/cases). Validates ownership against the referenced
   * Booking/ServiceOrder, derives customerId/technicianId/createdByUserId
   * server-side, and always starts the case OPEN. Reads only; never mutates
   * Booking, ServiceOrder, payment, or cash settlement state and never
   * triggers a normal-flow transition. Manager/Admin resolution behavior is
   * unchanged.
   */
  async openCaseForActor(
    dto: CreateSupportCaseDto,
    actor: SupportCaseActor,
  ): Promise<SupportCase> {
    if (
      actor.role !== Role.CUSTOMER &&
      actor.role !== Role.TECHNICIAN
    ) {
      throw new ForbiddenException(
        'Only customers and technicians can open support cases',
      );
    }

    const bookingId = dto.bookingId ?? null;
    const serviceOrderId = dto.serviceOrderId ?? null;
    if (!bookingId && !serviceOrderId) {
      throw new BadRequestException(
        'At least one of bookingId or serviceOrderId is required',
      );
    }

    const booking = bookingId
      ? await this.bookingRepository.findOne({ where: { id: bookingId } })
      : null;
    if (bookingId && !booking) {
      throw new NotFoundException(`Booking ${bookingId} not found`);
    }

    const serviceOrder = serviceOrderId
      ? await this.serviceOrderRepository.findOne({
          where: { id: serviceOrderId },
        })
      : null;
    if (serviceOrderId && !serviceOrder) {
      throw new NotFoundException(`Service order ${serviceOrderId} not found`);
    }

    if (booking && serviceOrder && serviceOrder.bookingId !== booking.id) {
      throw new BadRequestException(
        'Booking and service order do not belong to the same flow',
      );
    }

    const effectiveBooking =
      booking ??
      (serviceOrder
        ? await this.bookingRepository.findOne({
            where: { id: serviceOrder.bookingId },
          })
        : null);

    const contextOrder =
      serviceOrder ??
      (booking
        ? await this.serviceOrderRepository.findOne({
            where: { bookingId: booking.id },
          })
        : null);

    let customerId: string | null = null;
    let technicianId: string | null = null;

    if (actor.role === Role.CUSTOMER) {
      if (!effectiveBooking || effectiveBooking.customerId !== actor.id) {
        throw new ForbiddenException(
          'Customers can only open cases for their own bookings or service orders',
        );
      }
      customerId = actor.id;
      // contextOrder covers a case opened with only the booking id; using
      // serviceOrder here lost the technician (not told, not shown the case).
      if (contextOrder) {
        const assignment = await this.assignmentRepository.findOne({
          where: {
            serviceOrderId: contextOrder.id,
            isActive: true,
          },
        });
        technicianId = assignment?.technicianId ?? null;
      }
    } else {
      if (!contextOrder) {
        throw new ForbiddenException(
          'Technicians can only open cases for an assigned service order context',
        );
      }
      const assignment = await this.assignmentRepository.findOne({
        where: {
          serviceOrderId: contextOrder.id,
          technicianId: actor.id,
          isActive: true,
        },
      });
      if (!assignment) {
        throw new ForbiddenException(
          'Technicians can only open cases for service orders they are assigned to',
        );
      }
      technicianId = actor.id;
      customerId = effectiveBooking?.customerId ?? null;
    }

    const orderStatus = contextOrder?.status ?? null;
    if (!allowedCaseTypes({
        role: actor.role as Role.CUSTOMER | Role.TECHNICIAN,
        orderStatus,
      }).includes(dto.caseType)) {
      throw new BadRequestException(
        'Loại khiếu nại này không áp dụng ở trạng thái hiện tại của đơn.',
      );
    }
    // "Cần thay đổi thợ" only after the technician has checked in on site.
    if (dto.caseType === SupportCaseType.TECHNICIAN_REPLACEMENT && contextOrder) {
      const checkedIn = await this.supportCaseRepository.manager.query(
        `SELECT 1 FROM "arrival_check_ins" WHERE "service_order_id" = $1 AND "technician_id" = $2 AND "result" = 'valid' LIMIT 1`,
        [contextOrder.id, actor.id],
      );
      if (!checkedIn.length) {
        throw new BadRequestException('Chỉ báo cần thay đổi thợ sau khi đã check-in tại nhà khách.');
      }
    }
    if (
      orderStatus === ServiceOrderStatus.COMPLETED &&
      !isCompletionWindowOpen(contextOrder?.completedAt)
    ) {
      throw new BadRequestException(
        'Đơn đã hoàn thành quá lâu, không còn nhận khiếu nại. Nếu còn hạn bảo hành, hãy gửi yêu cầu bảo hành.',
      );
    }
    if (contextOrder) {
      const openCount = await this.supportCaseRepository.count({
        where: {
          serviceOrderId: contextOrder.id,
          createdByUserId: actor.id,
          status: In([SupportCaseStatus.OPEN, SupportCaseStatus.IN_REVIEW]),
          caseScope: IsNull(), // E3: a historical appeal is bounded by its own index
        },
      });
      if (openCount >= SUPPORT_CASE_MAX_OPEN_PER_ORDER) {
        throw new ConflictException(
          'Bạn đang có quá nhiều khiếu nại chưa xử lý cho đơn này. Vui lòng chờ quản lý dịch vụ phản hồi.',
        );
      }
    }

    const isUrgent = dto.isUrgent ?? false;
    const input: OpenSupportCaseInput = {
      caseType: dto.caseType,
      reason: dto.reason,
      description: dto.description ?? null,
      evidenceRefs: dto.evidenceRefs ?? null,
      bookingId,
      serviceOrderId: serviceOrderId ?? contextOrder?.id ?? null,
      customerId,
      technicianId,
      createdByUserId: actor.id,
      assignedManagerId: null,
      isUrgent,
      respondBy: respondByFor(orderStatus, isUrgent),
    };
    let reused = false;
    const created = dto.caseType === SupportCaseType.TECHNICIAN_REPLACEMENT && contextOrder
      ? await this.supportCaseRepository.manager.transaction(async manager => {
        // Serialize participant intake with manager intake and customer stop requests.
        const lockedBooking = await manager.findOne(Booking, { where: { id: contextOrder.bookingId }, lock: { mode: 'pessimistic_write' } });
        const lockedOrder = await manager.findOne(ServiceOrder, { where: { id: contextOrder.id }, lock: { mode: 'pessimistic_write' } });
        const assignment = await manager.findOne(TechnicianAssignment, { where: { serviceOrderId: contextOrder.id, isActive: true } });
        if (!lockedBooking || !lockedOrder || lockedOrder.bookingId !== lockedBooking.id
          || assignment?.technicianId !== actor.id || lockedOrder.completionRequestedAt || lockedOrder.handoverUpdateRequestedAt
          || !allowedCaseTypes({ role: Role.TECHNICIAN, orderStatus: lockedOrder.status }).includes(dto.caseType)) {
          throw new ConflictException('Đơn hoặc người phụ trách đã thay đổi. Vui lòng tải lại.');
        }
        const scope = { serviceOrderId: lockedOrder.id, status: In(OPEN_CASE_STATUSES) };
        const existing = await manager.findOne(SupportCase, { where: [
          { ...scope, caseType: SupportCaseType.TECHNICIAN_REPLACEMENT },
          { ...scope, requestIntent: 'stop_or_replace' },
        ], order: { createdAt: 'ASC' } });
        if (existing) {
          if (existing.technicianId !== actor.id) throw new ConflictException('Đơn đã có hồ sơ cần quản lý kiểm tra.');
          reused = true;
          return existing;
        }
        return this.openCase({ ...input, bookingId: lockedBooking.id }, manager);
      }) : await this.openCase(input);
    if (reused) return created;
    await this.notifyManagers(
      isUrgent ? 'Khiếu nại cần xử lý ngay' : 'Có khiếu nại mới',
      isUrgent
        ? 'Có khiếu nại được đánh dấu cần hỗ trợ ngay. Vui lòng xem xét.'
        : 'Có khiếu nại mới đang chờ tiếp nhận.',
      isUrgent ? 'SUPPORT_CASE_URGENT' : 'SUPPORT_CASE_OPENED',
      created.id,
    );
    // The other side of the order hears about it too (the delay report stays internal to managers).
    const counterpart = actor.role === Role.CUSTOMER ? created.technicianId : created.customerId;
    if (counterpart && created.caseType !== SupportCaseType.TECHNICIAN_DELAY && this.notificationsService) {
      await this.notificationsService.createManyNotifications([{
        userId: counterpart,
        title: actor.role === Role.CUSTOMER ? 'Khách đã gửi khiếu nại về đơn' : 'Kỹ thuật viên đã báo vấn đề về đơn',
        message: 'Quản lý dịch vụ đang xem xét và sẽ liên hệ nếu cần.',
        type: 'SUPPORT_CASE_COUNTERPARTY',
        referenceId: created.id,
        referenceType: 'SUPPORT_CASE',
      }]).catch((error) => this.logger.warn(`Support case counterpart notice failed: ${(error as Error).message}`));
    }
    return created;
  }

  async findMine(
    actor: SupportCaseActor,
    query: QueryMySupportCasesDto,
  ): Promise<{ data: MySupportCaseDto[]; total: number }> {
    const ownerColumn = this.ownerColumnFor(actor);
    const page = query.page ?? 1;
    const limit = Math.min(query.limit ?? DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE);
    const qb = this.supportCaseRepository
      .createQueryBuilder('supportCase')
      .where(`supportCase.${ownerColumn} = :actorId`, { actorId: actor.id })
      // A technician's delay report is for the manager; customers get a notice and a choice instead, and older apps do not know the type.
      .andWhere('supportCase.caseType <> :internalType', { internalType: SupportCaseType.TECHNICIAN_DELAY });

    if (query.status !== undefined) {
      qb.andWhere('supportCase.status = :status', { status: query.status });
    }
    if (query.serviceOrderId) {
      qb.andWhere('supportCase.serviceOrderId = :serviceOrderId', {
        serviceOrderId: query.serviceOrderId,
      });
    }
    if (query.bookingId) {
      // Narrows the reader's own cases only (the owner column above stays); never widens to other parties of the booking.
      qb.andWhere('supportCase.bookingId = :bookingId', { bookingId: query.bookingId });
    }
    qb.orderBy('supportCase.createdAt', 'DESC')
      .skip((page - 1) * limit)
      .take(limit);

    const [cases, total] = await qb.getManyAndCount();
    // Terminal cases retain their authorized new-order link, without reopening proposal actions.
    const consent = await rebookConsentStates(this.supportCaseRepository.manager,
      cases);
    const awaiting = await casesAwaitingRebook(this.supportCaseRepository.manager, cases, actor.role, actor.id, consent);
    const followUp = await followUpFlags(this.supportCaseRepository.manager, cases, actor);
    const acceptable = await this.acceptableProposals(cases, actor, consent);
    const technicianPhotos = await this.casesWithTechnicianPhotos(cases, actor);
    const targets = await caseTargets(this.supportCaseRepository.manager, cases);
    return { data: cases.map((c) => this.toMineDto(c, actor, awaiting.get(c.id) ?? null, consent.get(c.id) ?? null, followUp.has(c.id),
      acceptable, technicianPhotos, targets.get(c.id) ?? null)), total };
  }

  async findMineById(
    id: string,
    actor: SupportCaseActor,
  ): Promise<MySupportCaseDto> {
    const ownerColumn = this.ownerColumnFor(actor);
    const supportCase = await this.supportCaseRepository.findOneBy({ id });
    // Same 404 for missing and foreign cases so ids cannot be probed.
    if (!supportCase || supportCase[ownerColumn] !== actor.id || supportCase.caseType === SupportCaseType.TECHNICIAN_DELAY) {
      throw new NotFoundException(`Support case ${id} not found`);
    }
    const consent = await rebookConsentStates(this.supportCaseRepository.manager,
      [supportCase]);
    const awaiting = await casesAwaitingRebook(this.supportCaseRepository.manager, [supportCase], actor.role, actor.id, consent);
    const followUp = await followUpFlags(this.supportCaseRepository.manager, [supportCase], actor);
    const acceptable = await this.acceptableProposals([supportCase], actor, consent);
    return this.toMineDto(supportCase, actor, awaiting.get(supportCase.id) ?? null, consent.get(supportCase.id) ?? null,
      followUp.has(supportCase.id), acceptable, await this.casesWithTechnicianPhotos([supportCase], actor),
      (await caseTargets(this.supportCaseRepository.manager, [supportCase])).get(supportCase.id) ?? null);
  }

  /**
   * Quote disputes the technician joined: the case is the customer's (their refusal opened it), its photos are the
   * technician's report to the manager. A case whose photos the customer sent is never one of them, because a
   * technician can only join after a refusal.
   */
  private async casesWithTechnicianPhotos(cases: SupportCase[], actor: SupportCaseActor): Promise<Set<string>> {
    const ids = actor.role === Role.CUSTOMER ? cases.filter(c => c.caseType === SupportCaseType.QUOTE_DISPUTE && c.evidenceRefs?.length).map(c => c.id) : [];
    if (!ids.length) return new Set();
    const joined = await this.supportCaseRepository.manager.find(QuoteDispute, { where: { supportCaseId: In(ids), technicianRequestId: Not(IsNull()) } });
    return new Set(joined.map(dispute => dispute.supportCaseId));
  }

  /** A01: only for the customer's pending proposals; the same policy the accept command runs (read without locks). */
  private async acceptableProposals(cases: SupportCase[], actor: SupportCaseActor, consent: Map<string, RebookConsentState>): Promise<Set<string>> {
    if (actor.role !== Role.CUSTOMER) return new Set();
    const items = cases.flatMap(supportCase => {
      const state = consent.get(supportCase.id);
      return state?.status === 'PENDING' && supportCase.status === SupportCaseStatus.IN_REVIEW ? [{ supportCase, proposal: state.proposal }] : [];
    });
    if (!items.length) return new Set();
    return this.moduleRef.get(RebookProposalService, { strict: false }).acceptableProposalIds(this.supportCaseRepository.manager, items);
  }

  /**
   * C06 (contract §5): a customer or technician of a closed case opens a follow-up case on it. At most one open
   * follow-up per author and parent: asking again returns that one with `reused: true`. The parent case, the order,
   * the booking and any hold stay as they are; nothing (chat, photos, notes) is copied.
   */
  async openFollowUp(parentId: string, dto: FollowUpSupportCaseDto, actor: SupportCaseActor):
    Promise<{ case: MySupportCaseDto & { reused: boolean }; replayed: boolean }> {
    if (actor.role !== Role.CUSTOMER && actor.role !== Role.TECHNICIAN) throw new ForbiddenException('Customer or technician role required');
    const reason = this.requireBoundedText(dto.reason, 'reason', 10, SUPPORT_CASE_MAX_REASON_LENGTH);
    const description = this.optionalBoundedText(dto.description ?? null, 'description', SUPPORT_CASE_MAX_DESCRIPTION_LENGTH);
    const notFound = () => new NotFoundException(`Support case ${parentId} not found`);
    // The command id is the case's request id: the same request returns its case; another request with it is refused.
    const replay = async (manager: EntityManager) => {
      const prior = await manager.findOneBy(SupportCase, { requestId: dto.commandId });
      if (!prior) return null;
      if (prior.createdByUserId !== actor.id || prior.parentCaseId !== parentId || prior.caseType !== dto.caseType
        || prior.reason !== reason || (prior.description ?? null) !== description) {
        throw new BusinessException(ErrorCodes.SUPPORT_COMMAND_REUSED, 'Mã lệnh đã được dùng cho một thao tác khác.');
      }
      return prior;
    };
    const first = await replay(this.supportCaseRepository.manager);
    if (first) return { case: { ...await this.findMineById(first.id, actor), reused: false }, replayed: true };
    let outcome: { item: SupportCase; reused: boolean; created?: boolean };
    try {
      outcome = await this.supportCaseRepository.manager.transaction(async (manager: EntityManager) => {
        // The parent row serializes concurrent follow-ups of the same author; the partial unique index backs it up.
        const parent = await manager.findOne(SupportCase, { where: { id: parentId }, lock: { mode: 'pessimistic_write' } });
        if (!parent || parent[this.ownerColumnFor(actor)] !== actor.id || parent.caseType === SupportCaseType.TECHNICIAN_DELAY) throw notFound();
        const again = await replay(manager);
        if (again) return { item: again, reused: false };
        const open = await manager.findOne(SupportCase, { where: { parentCaseId: parentId, createdByUserId: actor.id,
          status: In(OPEN_CASE_STATUSES) } });
        if (open) return { item: open, reused: true };
        const order = parent.serviceOrderId ? await manager.findOneBy(ServiceOrder, { id: parent.serviceOrderId }) : null;
        const types = followUpCaseTypes(parent, actor, parent.serviceOrderId ? order : null);
        if (!types.length) {
          throw new BusinessException(ErrorCodes.SUPPORT_ACTION_UNAVAILABLE, 'Hồ sơ này chưa mở được yêu cầu tiếp nối. Vui lòng tải lại.');
        }
        if (!types.includes(dto.caseType)) throw new BadRequestException('Loại khiếu nại này không áp dụng ở trạng thái hiện tại của đơn.');
        // Same rule as opening any case: "Cần thay đổi thợ" only after this technician checked in on site.
        if (dto.caseType === SupportCaseType.TECHNICIAN_REPLACEMENT && order) {
          const checkedIn = await manager.query(
            `SELECT 1 FROM "arrival_check_ins" WHERE "service_order_id" = $1 AND "technician_id" = $2 AND "result" = 'valid' LIMIT 1`,
            [order.id, actor.id],
          );
          if (!checkedIn.length) throw new BadRequestException('Chỉ báo cần thay đổi thợ sau khi đã check-in tại nhà khách.');
        }
        const bookingId = parent.bookingId ?? order?.bookingId ?? null;
        const booking = bookingId ? await manager.findOneBy(Booking, { id: bookingId }) : null;
        const item = await manager.save(SupportCase, manager.create(SupportCase, {
          caseType: dto.caseType, status: SupportCaseStatus.OPEN, reason, description,
          bookingId: parent.bookingId ?? null, serviceOrderId: parent.serviceOrderId ?? null,
          customerId: booking?.customerId ?? parent.customerId ?? null,
          technicianId: actor.role === Role.TECHNICIAN ? actor.id : parent.technicianId ?? null,
          createdByUserId: actor.id, assignedManagerId: null, parentCaseId: parentId, requestId: dto.commandId,
          resolutionCode: null, resolutionReason: null, evidenceRefs: null, resolvedAt: null,
          isUrgent: false, respondBy: respondByFor(order?.status ?? null, false),
        }));
        return { item, reused: false, created: true };
      });
    } catch (error) {
      // A concurrent identical request or a concurrent follow-up won the race: answer with what it stored.
      if ((error as { driverError?: { code?: string } })?.driverError?.code !== '23505') throw error;
      const stored = await replay(this.supportCaseRepository.manager)
        ?? await this.supportCaseRepository.manager.findOne(SupportCase, { where: { parentCaseId: parentId, createdByUserId: actor.id,
          status: In(OPEN_CASE_STATUSES) } });
      if (!stored) throw error;
      outcome = { item: stored, reused: stored.requestId !== dto.commandId };
    }
    if (outcome.created) {
      await this.notifyManagers('Có yêu cầu tiếp nối', 'Có yêu cầu hỗ trợ tiếp nối một hồ sơ đã đóng, đang chờ tiếp nhận.',
        'SUPPORT_CASE_OPENED', outcome.item.id);
    }
    return { case: { ...await this.findMineById(outcome.item.id, actor), reused: outcome.reused }, replayed: false };
  }

  private ownerColumnFor(actor: SupportCaseActor): 'customerId' | 'technicianId' {
    if (actor.role === Role.CUSTOMER) return 'customerId';
    if (actor.role === Role.TECHNICIAN) return 'technicianId';
    throw new ForbiddenException(
      'Only customers and technicians can read their own support cases',
    );
  }

  /** An actor reads the text of what they wrote; the other party's complaint shows only that it exists and its outcome. */
  private toMineDto(supportCase: SupportCase, actor: SupportCaseActor, rebookBookingId: string | null = null,
    consent: RebookConsentState | null = null, canFollowUp = false, acceptable: ReadonlySet<string> = new Set(),
    technicianPhotos: ReadonlySet<string> = new Set(), target: CaseTarget | null = null): MySupportCaseDto {
    const progress = mineProgress(supportCase, actor.role, !!rebookBookingId, consent);
    const customer = actor.role === Role.CUSTOMER;
    const open = supportCase.status === SupportCaseStatus.IN_REVIEW;
    const writtenByOther =
      !!supportCase.createdByUserId && supportCase.createdByUserId !== actor.id;
    return {
      id: supportCase.id,
      caseType: supportCase.caseType,
      target,
      status: supportCase.status,
      requestIntent: supportCase.requestIntent ?? null,
      ...(supportCase.requestIntent === 'stop_or_replace'
        ? { resolutionCode: supportCase.resolutionCode ?? null } : {}),
      holdCompletion: supportCase.holdCompletion ?? false,
      responsibility: supportCase.responsibility ?? null,
      bookingId: supportCase.bookingId,
      serviceOrderId: supportCase.serviceOrderId,
      reason: writtenByOther
        ? 'Nội dung chỉ hiển thị cho người gửi và quản lý dịch vụ.'
        : supportCase.reason,
      description: writtenByOther ? null : supportCase.description,
      // An open case's resolutionReason is the manager's note to the admin, never the outcome.
      resolutionReason: publicResolutionReason(supportCase),
      evidenceRefs: writtenByOther || technicianPhotos.has(supportCase.id) ? null : supportCase.evidenceRefs,
      isUrgent: supportCase.isUrgent,
      respondBy: supportCase.respondBy,
      resolvedAt: supportCase.resolvedAt,
      createdAt: supportCase.createdAt,
      updatedAt: supportCase.updatedAt,
      ...progress,
      // B02: the one public marker for the rebook button; the client never infers it from resolutionCode.
      rebookBookingId: progress.nextStep === 'CONFIRM_REBOOK' ? rebookBookingId : null,
      // B01/B03: the customer's own view of the proposal; a technician never sees it.
      rebookProposal: customer && consent ? {
        id: consent.proposal.id, status: consent.status, version: consent.proposal.version,
        publicReason: consent.proposal.publicReason, proposedAt: consent.proposal.proposedAt, decidedAt: consent.proposal.decidedAt ?? null,
        canAccept: open && consent.status === 'PENDING' && acceptable.has(consent.proposal.id),
        canDecline: open && consent.status === 'PENDING',
        acceptUnavailableReason: open && consent.status === 'PENDING' && !acceptable.has(consent.proposal.id)
          ? 'FixHome đang kiểm tra lại đơn này. Đơn hiện tại chưa thay đổi; bạn vẫn có thể từ chối phương án.' : null,
      } : null,
      rebookServiceOrderId: customer && progress.nextStep === 'VIEW_NEW_ORDER' ? consent?.rebookServiceOrderId ?? null : null,
      parentCaseId: supportCase.parentCaseId ?? null,
      canFollowUp,
      scope: scopeView(supportCase.caseScope),
      category: supportCase.supportCategory ?? null,
    };
  }

  /**
   * The list filters of findAll except status (or statusGroup) and paging, shared with countByStatus so both read the same cases.
   * Returns whether the "Đến lượt bạn" scope was applied.
   */
  private async applyCaseListFilters(
    qb: SelectQueryBuilder<SupportCase>, query: QuerySupportCasesDto | undefined, actor?: SupportCaseActor,
  ): Promise<boolean> {
    if (query?.status !== undefined && query.statusGroup !== undefined) {
      throw new BadRequestException('Chỉ lọc theo status hoặc statusGroup, không dùng cả hai.');
    }
    // V4b B1: the same predicate as the work-summary counter, applied before paging; the actor is the session's.
    const actionable = query?.actionable === true;
    if (actionable) {
      const rbac = this.moduleRef.get(RbacService, { strict: false });
      const [canRead, canResolve] = actor?.role === Role.SERVICE_MANAGER && actor.id ? await Promise.all([
        rbac.hasPermission(actor.role, 'support:read_all', actor.id), rbac.hasPermission(actor.role, 'support:resolve', actor.id),
      ]) : [false, false];
      if (!canRead || !canResolve) throw new ForbiddenException('Service manager case read and write required');
      qb.andWhere(`supportCase.id IN (SELECT w.id FROM (${actionableCasesSql(':actionableActor', 'CAST(:actionableNow AS timestamptz)')}) w)`,
        { actionableActor: actor!.id, actionableNow: new Date().toISOString() });
    }

    if (query?.stopOrReplace === true) {
      qb.andWhere(
        '(supportCase.caseType = :replacementType OR supportCase.requestIntent = :stopIntent)',
        { replacementType: SupportCaseType.TECHNICIAN_REPLACEMENT, stopIntent: 'stop_or_replace' },
      );
    }
    if (query?.unassigned === true) {
      qb.andWhere('supportCase.assignedManagerId IS NULL');
    }
    if (query?.overdue === true) {
      qb.andWhere(
        '(supportCase.respondBy < CURRENT_TIMESTAMP AND supportCase.status IN (:...activeStatuses))',
        { activeStatuses: [SupportCaseStatus.OPEN, SupportCaseStatus.IN_REVIEW] },
      );
    }
    if (query?.caseType !== undefined) {
      qb.andWhere('supportCase.caseType = :caseType', {
        caseType: query.caseType,
      });
    }
    if (query?.scope === 'ORDER') {
      qb.andWhere('supportCase.caseScope IS NULL');
    } else if (query?.scope !== undefined) {
      qb.andWhere('supportCase.caseScope = :caseScope', { caseScope: query.scope.toLowerCase() });
    }
    if (query?.category !== undefined) {
      qb.andWhere('supportCase.supportCategory = :supportCategory', { supportCategory: query.category });
    }
    if (query?.bookingId) {
      qb.andWhere('supportCase.bookingId = :bookingId', {
        bookingId: query.bookingId,
      });
    }
    if (query?.serviceOrderId) {
      qb.andWhere('supportCase.serviceOrderId = :serviceOrderId', {
        serviceOrderId: query.serviceOrderId,
      });
    }
    if (query?.assignedManagerId) {
      qb.andWhere('supportCase.assignedManagerId = :assignedManagerId', {
        assignedManagerId: query.assignedManagerId,
      });
    }
    if (query?.code) {
      const code = query.code.replace(/^#/, '').trim();
      const byCase = UUID_TEXT.test(code)
        ? '(supportCase.id = :caseCodeId OR supportCase.serviceOrderId = :caseCodeId)'
        : CASE_CODE.test(code) ? 'CAST(supportCase.id AS text) LIKE :caseCodePrefix' : null;
      // Exact order code through a subquery, so pagination still counts cases only.
      const byOrder = 'EXISTS (SELECT 1 FROM service_orders code_order WHERE code_order.id = supportCase.serviceOrderId'
        + ' AND UPPER(code_order.code) = UPPER(:orderCode))';
      qb.andWhere(byCase ? `(${byCase} OR ${byOrder})` : byOrder, {
        caseCodeId: code.toLowerCase(), caseCodePrefix: `${code.toLowerCase()}%`, orderCode: code,
      });
    }
    if (query?.search) {
      const search = `%${query.search}%`;
      qb.andWhere(
        '(supportCase.reason ILIKE :search OR supportCase.description ILIKE :search OR supportCase.resolutionCode ILIKE :search)',
        { search },
      );
    }
    return actionable;
  }

  /**
   * Hồ sơ tab cards (web wireframe 24/12): total, open, in review and closed (resolved + rejected) for the same filters as
   * the list, in one statement so the numbers come from one snapshot. `status`, `statusGroup`, paging and sort are ignored.
   */
  async countByStatus(query: QuerySupportCasesDto, actor?: SupportCaseActor) {
    const qb = this.supportCaseRepository.createQueryBuilder('supportCase');
    const actionable = await this.applyCaseListFilters(qb, query, actor);
    const rows: Array<{ status: string; n: string | number }> = await qb
      .select('supportCase.status', 'status').addSelect('COUNT(*)', 'n').groupBy('supportCase.status').getRawMany();
    const by = (status: SupportCaseStatus) => Number(rows.find((row) => row.status === status)?.n ?? 0);
    const open = by(SupportCaseStatus.OPEN);
    const inReview = by(SupportCaseStatus.IN_REVIEW);
    const resolved = by(SupportCaseStatus.RESOLVED);
    const rejected = by(SupportCaseStatus.REJECTED);
    return {
      total: open + inReview + resolved + rejected, open, inReview, resolved, rejected,
      // The statuses the list keeps for statusGroup=closed, so the card and the list behind it agree.
      closed: SUPPORT_CASE_FINAL_STATUSES.reduce((sum, status) => sum + by(status), 0),
      ...(actionable ? { appliedScope: 'actionable' as const } : {}),
    };
  }

  async findAll(
    query: QuerySupportCasesDto,
    actor?: SupportCaseActor,
  ): Promise<{ data: SupportCaseSummaryDto[]; total: number; appliedScope?: 'actionable' }> {
    const page = query?.page ?? 1;
    const limit = Math.min(query?.limit ?? DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE);
    const qb = this.supportCaseRepository.createQueryBuilder('supportCase');

    const actionable = await this.applyCaseListFilters(qb, query, actor);
    if (query?.status !== undefined) {
      qb.andWhere('supportCase.status = :status', { status: query.status });
    } else if (query?.statusGroup === 'closed') {
      qb.andWhere('supportCase.status IN (:...closedStatuses)', { closedStatuses: [...SUPPORT_CASE_FINAL_STATUSES] });
    }

    if (query?.sort === 'priority') {
      // enum order puts open/in_review before the final statuses
      qb.orderBy('supportCase.status', 'ASC')
        .addOrderBy('supportCase.isUrgent', 'DESC')
        .addOrderBy('supportCase.respondBy', 'ASC', 'NULLS LAST')
        .addOrderBy('supportCase.createdAt', 'DESC');
    } else {
      qb.orderBy('supportCase.createdAt', 'DESC');
    }
    qb.skip((page - 1) * limit).take(limit);

    const [cases, total] = await qb.getManyAndCount();
    const correlations = await groupStopCorrelations(this.supportCaseRepository.manager, cases);
    const targets = await caseTargets(this.supportCaseRepository.manager, cases);
    const orderIds = [...new Set(cases.map(item => item.serviceOrderId).filter((id): id is string => !!id))];
    // One query for the whole page, not one per row.
    const orders = orderIds.length
      ? await this.serviceOrderRepository.find({ where: { id: In(orderIds) }, select: { id: true, code: true } }) : [];
    const codes = new Map(orders.map(order => [order.id, order.code]));
    // One bounded query for the page, including ownerless cases; never load each chat thread.
    const unreadRows: Array<{ case_id: string; count: string }> = actor && cases.length
      ? await this.supportCaseRepository.manager.query(`
        SELECT m.case_id, count(*)::text AS count FROM support_case_messages m
        LEFT JOIN support_case_chat_reads r ON r.case_id = m.case_id AND r.channel = m.channel AND r.user_id = $2
        WHERE m.case_id = ANY($1::uuid[]) AND m.sender_role <> 'manager'
          AND ${unreadAfterCursor('m', 'r')}
        GROUP BY m.case_id`, [cases.map(item => item.id), actor.id]) : [];
    const unread = new Map(unreadRows.map(row => [row.case_id, Number(row.count)]));
    return {
      data: cases.map((supportCase) => ({
        ...this.toSummaryDto(supportCase, supportCase.serviceOrderId ? codes.get(supportCase.serviceOrderId) ?? null : null),
        target: targets.get(supportCase.id) ?? null,
        groupIncident: correlations.get(supportCase.id) ?? null,
        ...(actor ? { unreadMessageCount: unread.get(supportCase.id) ?? 0 } : {}),
      })),
      total,
      ...(actionable ? { appliedScope: 'actionable' as const } : {}),
    };
  }

  /** QD-01: a service manager opens a case from an order, or gets the one already open for it. */
  async openCaseFromOrder(
    dto: OpenCaseFromOrderDto,
    actor: SupportCaseActor,
  ): Promise<SupportCaseDetailDto & { reused: boolean; reusedReason: CaseIntakeReuse }> {
    // A02: the receipt carries the Console detail, so the caller must hold both the write and the read permission,
    // checked here rather than inferred from the route decorators.
    const rbac = this.moduleRef.get(RbacService, { strict: false });
    const [canWrite, canRead] = await Promise.all([
      rbac.hasPermission(actor.role, 'support:resolve', actor.id), rbac.hasPermission(actor.role, 'support:read_all', actor.id),
    ]);
    if (!canWrite || !canRead) throw new ForbiddenException('Service manager case read and write required');
    const result = await openCaseFromOrder(this.supportCaseRepository.manager, this.auditLogService, dto, actor);
    return { ...await this.findById(result.caseId), reused: result.reusedReason !== null, reusedReason: result.reusedReason };
  }

  /** A07: a short-lived link to one private photo the case lists (see case-evidence.ts for every condition). */
  evidencePhoto(caseId: string, evidenceId: string, actor: SupportCaseActor) {
    return readCaseEvidencePhoto(this.supportCaseRepository.manager, this.moduleRef.get(OrderEvidenceStorage, { strict: false }),
      this.moduleRef.get(RbacService, { strict: false }), caseId, evidenceId, actor);
  }

  async workbench(id: string, actor: SupportCaseActor) {
    const manager = this.supportCaseRepository.manager;
    const rbac = this.moduleRef.get(RbacService, { strict: false });
    const base = await readCaseWorkbench(manager, id, actor, rbac);
    const item = await manager.findOneBy(SupportCase, { id });
    if (!item) throw new NotFoundException('Support case not found');
    // SM R2 B01/B03: proposal, capabilities and, for its owner, the consent step (contract §1.2, §1.5).
    const canResolve = await rbac.hasPermission(actor.role, 'support:resolve', actor.id);
    const rebook = await this.moduleRef.get(RebookProposalService, { strict: false }).workbenchView(manager, item, actor, canResolve);
    // C05: the owner's calls and the callback reminder (contract §4).
    const contact = await this.moduleRef.get(ContactAttemptsService, { strict: false }).workbenchView(manager, item);
    // D01: the safety pause in force and its two capabilities (contract §3).
    const safety = await this.moduleRef.get(SafetyPauseService, { strict: false }).workbenchView(manager, item, actor, canResolve);
    // D02: the admin's answer and, for the owner, the step to close or escalate again (contract §2).
    const answer = await this.moduleRef.get(AdminResponseService, { strict: false }).workbenchView(manager, item, actor);
    const canCloseAfterAdmin = canResolve && canCloseAdminIncident(item, actor.id) && !safety.safetyPause
      && !['PENDING', 'ACCEPTED'].includes(rebook.rebookProposal?.status ?? '');
    return { ...base, ...rebook, ...contact, ...safety, ...answer, canCloseAfterAdmin };
  }

  /** With `actor` (the detail read by staff) the answer also says who the case is about, who is in charge and the escalation (SM-06). */
  async findById(id: string, actor?: SupportCaseActor): Promise<SupportCaseDetailDto> {
    const supportCase = await this.supportCaseRepository.findOneBy({ id });
    if (!supportCase) {
      throw new NotFoundException(`Support case ${id} not found`);
    }

    const detail = await this.toDetailDto(supportCase);
    const correlations = await groupStopCorrelations(this.supportCaseRepository.manager, [supportCase]);
    // C06: follow-ups exist only on a closed case; the Console links them from its detail.
    const followUps = [SupportCaseStatus.RESOLVED, SupportCaseStatus.REJECTED].includes(supportCase.status)
      ? await this.supportCaseRepository.manager.find(SupportCase, { where: { parentCaseId: supportCase.id }, select: ['id', 'createdAt'],
        order: { createdAt: 'ASC' } }) : [];
    const guarantee = await caseGuaranteeViews(this.supportCaseRepository.manager, supportCase,
      ref => (ref.startsWith('cloudinary://') ? this.moduleRef.get(OrderEvidenceStorage, { strict: false }).signedUrl(ref) : Promise.resolve(ref)));
    const context = actor ? await readEscalationContext(this.supportCaseRepository.manager, supportCase,
      await this.moduleRef.get(RbacService, { strict: false }).hasPermission(actor.role, 'user:read_all', actor.id)) : null;
    const target = (await caseTargets(this.supportCaseRepository.manager, [supportCase])).get(supportCase.id) ?? null;
    return { ...detail, ...guarantee, ...context, target, groupIncident: correlations.get(supportCase.id) ?? null, followUpCaseIds: followUps.map((item) => item.id) };
  }

  async resolveCase(
    id: string,
    dto: ResolveSupportCaseDto,
    actor: SupportCaseActor,
  ): Promise<SupportCaseDetailDto> {
    if (actor.role !== Role.SERVICE_MANAGER) {
      throw new ForbiddenException(
        'Only a service manager can resolve support cases',
      );
    }

    const finalStatus = this.validateFinalStatus(dto.finalStatus);
    const resolutionCode = this.requireBoundedText(
      dto.resolutionCode,
      'resolutionCode',
      1,
      SUPPORT_CASE_MAX_RESOLUTION_CODE_LENGTH,
    );
    const reason = this.requireBoundedText(
      dto.reason,
      'reason',
      10,
      SUPPORT_CASE_MAX_RESOLUTION_REASON_LENGTH,
    );
    // PO 24/12/2026: refused for every case, before anything is read or locked.
    assertNotGenericRefund(resolutionCode);
    if (dto.grossRefundVnd !== undefined) {
      throw new BadRequestException('Gross refund basis is only valid for a wallet refund.');
    }
    const evidenceRefs =
      dto.evidenceRefs === undefined
        ? undefined
        : this.normalizeEvidenceRefs(dto.evidenceRefs);

    if (resolutionCode === 'escalate_admin') {
      return this.escalateAdmin(id, dto, actor, reason, evidenceRefs);
    }

    const resolvedCase = await this.supportCaseRepository.manager.transaction(
      async (manager: EntityManager) => {
        // A cash dispute settles the invoice, and with it a guarantee: the customer's row comes first there.
        await lockGuaranteeCustomer(manager, { supportCaseId: id });
        const repository = manager.getRepository(SupportCase);
        const supportCase = await repository.findOne({
          where: { id },
          lock: { mode: 'pessimistic_write' },
        });

        if (!supportCase) {
          throw new NotFoundException(`Support case ${id} not found`);
        }
        if (
          supportCase.status !== SupportCaseStatus.OPEN &&
          supportCase.status !== SupportCaseStatus.IN_REVIEW
        ) {
          throw new ConflictException('Support case is already terminal');
        }
        this.assertReviewOwner(supportCase, actor);
        // N01/L03: a general case or a historical appeal records an outcome only; it never prices, refunds, reassigns or cancels.
        if (supportCase.caseScope && (!(GENERAL_RESOLUTION_CODES as readonly string[]).includes(resolutionCode)
          || dto.amount !== undefined || dto.liableParty !== undefined || dto.grossRefundVnd !== undefined)) {
          throw new BusinessException(ErrorCodes.SUPPORT_ACTION_UNAVAILABLE,
            `Hồ sơ này chỉ ghi kết quả: ${GENERAL_RESOLUTION_CODES.join(', ')}, không có tiền hay thay đổi đơn.`);
        }
        await assertGenericRebookClosureAllowed(manager, id);
        // D3 (C1, C4): a live refund proposal blocks the generic close. Under the case lock, so a concurrent propose or
        // approve waits.
        await assertGenericRefundClosureAllowed(manager, id);
        await assertNoGuaranteeDecisionPending(manager, id);
        // D2: a decided case ends its pending booking drafts under this case lock, so none can be accepted afterwards.
        await invalidateAssistedDraftsForCase(manager, id);
        if (supportCase.reasonClass || supportCase.interruptionCommandId) {
          if (!canCloseAdminIncident(supportCase, actor.id) || resolutionCode !== 'no_action'
            || finalStatus !== SupportCaseStatus.RESOLVED || dto.amount !== undefined || dto.liableParty !== undefined
            || dto.grossRefundVnd !== undefined || dto.expectedVersion === undefined) {
            throw new ConflictException('Cần gỡ giữ và ghi kết quả công khai, không thực hiện quyết định tiền hoặc thay đổi đơn từ hồ sơ này.');
          }
        }
        if (dto.expectedVersion !== undefined && supportCase.workflowVersion !== dto.expectedVersion) {
          throw new ConflictException('Hồ sơ đã thay đổi. Vui lòng tải lại trước khi kết luận.');
        }
        // D01: closing never releases a safety pause; escalating keeps the case open, so it may.
        if (resolutionCode !== 'escalate_admin') await assertNoSafetyPauseOnCase(manager, id);
        if ((supportCase.requestIntent === 'stop_or_replace' || supportCase.caseType === SupportCaseType.TECHNICIAN_REPLACEMENT)
          && ['worker_reassigned', 'order_cancelled_no_fee'].includes(resolutionCode)) {
          throw new ConflictException('Dùng lệnh resolve-interruption để cập nhật đơn và hồ sơ hỗ trợ cùng lúc.');
        }

        const isCashCase =
          supportCase.caseType === SupportCaseType.CASH_MISMATCH ||
          supportCase.caseType === SupportCaseType.CASH_NON_RESPONSE;
        if (
          !isCashCase &&
          !(COMPLAINT_RESOLUTION_CODES as readonly string[]).includes(resolutionCode)
        ) {
          throw new BadRequestException(
            `resolutionCode must be one of: ${COMPLAINT_RESOLUTION_CODES.join(', ')}`,
          );
        }

        const beforeStatus = supportCase.status;
        const updates: Partial<SupportCase> = {
          status: finalStatus,
          assignedManagerId: supportCase.assignedManagerId ?? actor.id,
          resolutionCode,
          resolutionReason: reason,
          evidenceRefs: evidenceRefs ?? supportCase.evidenceRefs ?? null,
          resolvedAt: new Date(),
          holdCompletion: false,
          workflowVersion: (supportCase.workflowVersion ?? 0) + 1,
          liableParty: dto.liableParty ?? supportCase.liableParty ?? null,
          amount: dto.amount ?? supportCase.amount ?? null,
          voucherGrossRefundVnd: supportCase.voucherGrossRefundVnd ?? null,
        };

        const updateResult = await repository.update(
          {
            id,
            status: In([SupportCaseStatus.OPEN, SupportCaseStatus.IN_REVIEW]),
          },
          updates,
        );
        if (updateResult.affected !== 1) {
          throw new ConflictException('Support case is already terminal');
        }

        const cashExecuted = await this.applyCashSettlementResolution(
          manager,
          supportCase,
          finalStatus,
          resolutionCode,
          actor,
          reason,
        );

        await this.auditLogService.logWithManagerStrict(manager, {
          actorUserId: actor.id,
          actorRole: actor.role,
          action: 'SUPPORT_CASE_RESOLVE',
          resourceType: 'support_case',
          resourceId: id,
          before: { status: beforeStatus },
          after: {
            status: finalStatus,
            finalStatus,
            resolutionCode,
            reason,
            liableParty: updates.liableParty ?? null,
            amount: updates.amount ?? null,
            workflowVersion: updates.workflowVersion,
            resolutionExecutionKind: cashExecuted ? 'DOMAIN_ACTION_EXECUTED' : 'DECISION_RECORDED',
          },
        });

        Object.assign(supportCase, updates);
        return repository.findOneByOrFail({ id });
      },
    );

    await this.notifyParties(
      resolvedCase,
      'Đã ghi nhận kết luận hỗ trợ',
      'Quản lý dịch vụ đã ghi nhận kết luận. Việc ghi nhận không tự thay đổi giá, bảo hành, hoàn tiền hoặc xử lý vi phạm; các thao tác đó chưa thực hiện nếu chưa có xác nhận riêng.',
      'SUPPORT_CASE_RESOLVED',
    );
    return this.toDetailDto(resolvedCase);
  }

  /**
   * D3 (DECISIONS_R4 C2): an approved refund proposal resolves its case with the same guards, the same conditional
   * update and the same refund as the generic resolve. The caller holds the case and proposal locks (C4) and owns the
   * transaction. The case keeps the proposing manager as assignedManagerId (the funded refund needs it); the approver is
   * the actor of the SUPPORT_CASE_RESOLVE audit.
   */
  async executeApprovedRefund(
    manager: EntityManager, supportCase: SupportCase,
    proposal: { id: string; amountVnd: number; grossRefundVnd: number | null; liableParty: string; reason: string;
      evidenceRefs: string[] | null; proposedBy: string },
    approver: SupportCaseActor,
  ): Promise<{ resolvedCase: SupportCase; refund: { customerId: string; amount: number; orderCode: string } }> {
    if (supportCase.status !== SupportCaseStatus.OPEN && supportCase.status !== SupportCaseStatus.IN_REVIEW) {
      throw new ConflictException('Support case is already terminal');
    }
    if (supportCase.caseScope || supportCase.reasonClass || supportCase.interruptionCommandId) {
      throw new BusinessException(ErrorCodes.SUPPORT_ACTION_UNAVAILABLE, 'Hồ sơ này không hoàn tiền vào ví.');
    }
    await assertGenericRebookClosureAllowed(manager, supportCase.id);
    await assertNoSafetyPauseOnCase(manager, supportCase.id);
    await invalidateAssistedDraftsForCase(manager, supportCase.id);
    const updates: Partial<SupportCase> = {
      status: SupportCaseStatus.RESOLVED,
      resolutionCode: 'refund_to_wallet',
      resolutionReason: proposal.reason,
      evidenceRefs: proposal.evidenceRefs ?? supportCase.evidenceRefs ?? null,
      resolvedAt: new Date(),
      holdCompletion: false,
      workflowVersion: (supportCase.workflowVersion ?? 0) + 1,
      liableParty: proposal.liableParty as SupportCase['liableParty'],
      amount: proposal.amountVnd,
      voucherGrossRefundVnd: proposal.grossRefundVnd ?? null,
    };
    const updated = await manager.getRepository(SupportCase).update(
      { id: supportCase.id, status: In([SupportCaseStatus.OPEN, SupportCaseStatus.IN_REVIEW]) }, updates);
    if (updated.affected !== 1) throw new ConflictException('Support case is already terminal');
    // The funded seam reads the case it resolves, so it sees the update above in this transaction.
    const refund = await this.refundToWallet(manager, { ...supportCase, ...updates } as SupportCase, SupportCaseStatus.RESOLVED,
      proposal.amountVnd, proposal.grossRefundVnd ?? undefined);
    await this.auditLogService.logWithManagerStrict(manager, {
      actorUserId: approver.id,
      actorRole: approver.role,
      action: 'SUPPORT_CASE_RESOLVE',
      resourceType: 'support_case',
      resourceId: supportCase.id,
      before: { status: supportCase.status },
      after: {
        status: SupportCaseStatus.RESOLVED, finalStatus: SupportCaseStatus.RESOLVED, resolutionCode: 'refund_to_wallet',
        reason: proposal.reason, liableParty: updates.liableParty, amount: updates.amount, workflowVersion: updates.workflowVersion,
        resolutionExecutionKind: 'DOMAIN_ACTION_EXECUTED', refundProposalId: proposal.id, proposedBy: proposal.proposedBy,
      },
    });
    return { resolvedCase: await manager.getRepository(SupportCase).findOneByOrFail({ id: supportCase.id }), refund };
  }

  /**
   * PO 24/12/2026: after a proposal commits, every active admin who may approve it is told once, since it expires in 72 hours.
   * No customer name or contact in the text. The caller swallows a failure: the proposal stands without the notice.
   */
  async notifyRefundProposed(caseId: string, amountVnd: number): Promise<void> {
    if (!this.notificationsService) return;
    const admins: { id: string }[] = await this.supportCaseRepository.manager.query(
      `SELECT u.id FROM users u WHERE u.role::text = $1 AND u.is_active = true AND u.status::text = 'active'
         AND EXISTS (SELECT 1 FROM roles r JOIN role_permissions rp ON rp.role_id = r.id JOIN permissions p ON p.id = rp.permission_id
           WHERE r.code = u.role::text AND p.code = 'refund:approve')`, [Role.ADMIN]);
    await this.notificationsService.createManyNotifications(admins.map((admin) => ({
      userId: admin.id, title: 'Có đề xuất hoàn tiền chờ duyệt',
      message: `Quản lý dịch vụ đề xuất hoàn ${amountVnd.toLocaleString('vi-VN')} ₫ vào ví khách. Đề xuất hết hạn sau 72 giờ nếu chưa được duyệt hoặc từ chối.`,
      type: 'SUPPORT_REFUND_PROPOSED', referenceId: caseId, referenceType: 'SUPPORT_CASE',
    })));
  }

  /** D3: after an approved refund commits, the parties are told the decision and the customer the amount. */
  async notifyRefundExecuted(resolvedCase: SupportCase, refund: { customerId: string; amount: number; orderCode: string }): Promise<void> {
    await this.notifyParties(resolvedCase, 'Đã ghi nhận kết luận hỗ trợ', 'Hồ sơ đã được duyệt hoàn tiền vào ví.',
      'SUPPORT_CASE_RESOLVED');
    if (!this.notificationsService) return;
    await this.notificationsService.createNotification({
      userId: refund.customerId,
      title: 'Đã hoàn tiền vào ví',
      message: `${refund.amount.toLocaleString('vi-VN')} ₫ của đơn #${refund.orderCode} đã được hoàn vào ví FixHome của bạn, dùng để thanh toán lần sau.`,
      type: 'WALLET_REFUND',
      referenceId: resolvedCase.id,
      referenceType: 'SUPPORT_CASE',
    }).catch(() => undefined);
  }

  /** Existing resolve transport, but escalation is explicitly NON-terminal. */
  private async escalateAdmin(
    id: string, dto: ResolveSupportCaseDto, actor: SupportCaseActor,
    reason: string, evidenceRefs: string[] | null | undefined,
  ): Promise<SupportCaseDetailDto> {
    if (!isUUID(dto.commandId ?? '', '4') || !Number.isInteger(dto.expectedVersion)
      || dto.expectedVersion! < 0 || dto.expectedVersion! >= 2147483647
      || dto.finalStatus !== SupportCaseStatus.RESOLVED
      || dto.amount !== undefined || dto.liableParty !== undefined || dto.grossRefundVnd !== undefined) {
      throw new BadRequestException('escalate_admin cần commandId UUID và expectedVersion hiện tại; không nhận quyết định tiền hoặc trách nhiệm. Hồ sơ vẫn đang xem xét.');
    }
    if (evidenceRefs?.some(ref => !isUUID(ref, '4'))) {
      throw new BadRequestException('Chuyển xem xét chỉ nhận mã bằng chứng nội bộ, không nhận đường dẫn công khai.');
    }
    const commandId = dto.commandId!.toLowerCase();
    const refs = evidenceRefs?.map(ref => ref.toLowerCase()) ?? null;
    let replay = false;
    const escalated = await this.supportCaseRepository.manager.transaction(async manager => {
      const repository = manager.getRepository(SupportCase);
      const supportCase = await repository.findOne({ where: { id }, lock: { mode: 'pessimistic_write' } });
      if (!supportCase) throw new NotFoundException('Support case not found');
      const events = await manager.find(AuditLog, {
        where: { resourceType: 'support_case', resourceId: id, action: 'SUPPORT_CASE_ESCALATE_ADMIN' },
      });
      const previous = events.filter(event => event.after?.commandId === commandId);
      if (previous.length > 1) throw new ConflictException('Escalation audit is ambiguous');
      if (previous.length === 1) {
        const event = previous[0];
        const proof = event.after!;
        if (event.actorRole !== Role.SERVICE_MANAGER || event.actorUserId !== actor.id
          || event.resourceId !== id || event.resourceType !== 'support_case'
          || event.action !== 'SUPPORT_CASE_ESCALATE_ADMIN' || !event.id || !event.createdAt
          || proof.reason !== reason || proof.expectedVersion !== dto.expectedVersion
          || proof.workflowVersion !== dto.expectedVersion! + 1
          || proof.status !== SupportCaseStatus.IN_REVIEW
          || Number(proof.workflowVersion) > supportCase.workflowVersion
          || JSON.stringify(proof.evidenceRefs) !== JSON.stringify(refs)) {
          throw new ConflictException('Escalation command does not match its recorded audit');
        }
        replay = true;
        return supportCase; // A replay never restores an older workflow state.
      }
      this.assertReviewOwner(supportCase, actor);
      if (![SupportCaseStatus.OPEN, SupportCaseStatus.IN_REVIEW].includes(supportCase.status)
        || supportCase.workflowVersion !== dto.expectedVersion) {
        throw new ConflictException('Hồ sơ đã thay đổi hoặc kết thúc. Vui lòng tải lại phiên bản mới.');
      }
      const updates: Partial<SupportCase> = {
        status: SupportCaseStatus.IN_REVIEW,
        assignedManagerId: supportCase.assignedManagerId ?? actor.id,
        resolutionCode: 'escalate_admin', resolutionReason: reason, resolvedAt: null,
        workflowVersion: supportCase.workflowVersion + 1,
        // Hold and all domain state stay as recorded before escalation.
      };
      const result = await repository.update({ id, workflowVersion: dto.expectedVersion }, updates);
      if (result.affected !== 1) throw new ConflictException('Support case version changed');
      await this.auditLogService.logWithManagerStrict(manager, {
        actorUserId: actor.id, actorRole: actor.role, action: 'SUPPORT_CASE_ESCALATE_ADMIN',
        resourceType: 'support_case', resourceId: id,
        before: { status: supportCase.status, workflowVersion: supportCase.workflowVersion,
          holdCompletion: supportCase.holdCompletion, resolutionCode: supportCase.resolutionCode,
          resolutionReason: supportCase.resolutionReason },
        after: { commandId, expectedVersion: dto.expectedVersion, workflowVersion: updates.workflowVersion,
          status: SupportCaseStatus.IN_REVIEW, reason, evidenceRefs: refs,
          holdCompletion: supportCase.holdCompletion, assignedManagerId: updates.assignedManagerId },
      });
      return repository.findOneByOrFail({ id });
    });
    if (!replay && this.notificationsService) {
      try {
        const admins = await this.supportCaseRepository.manager.find(User, {
          where: { role: Role.ADMIN, status: AccountStatus.ACTIVE }, select: ['id'],
        });
        await this.notificationsService.createManyNotifications(admins.map(admin => ({
          userId: admin.id, title: 'Hồ sơ hỗ trợ cần xem xét',
          message: 'Quản lý dịch vụ đã chuyển hồ sơ để quản trị viên xem xét ở chế độ chỉ đọc. Hồ sơ chưa kết thúc; quản lý dịch vụ tiếp tục phụ trách xử lý.',
          type: 'SUPPORT_CASE_ESCALATED_ADMIN', referenceId: id, referenceType: 'SUPPORT_CASE',
        })));
      } catch {
        this.logger.warn('Support case escalation notification failed');
      }
    }
    return this.toDetailDto(escalated);
  }

  /**
   * Refund into the customer's wallet (PO 08/10/2026): only on a RESOLVED
   * complaint about an order the customer paid, never more in total than the
   * invoice. The invoice row lock serialises refunds of the same order.
   */
  private async refundToWallet(
    manager: EntityManager,
    supportCase: SupportCase,
    finalStatus: SupportCaseStatus,
    amount: number | undefined,
    grossRefundVnd?: number,
  ): Promise<{ customerId: string; amount: number; orderCode: string }> {
    if (!this.customerWalletService) {
      throw new ConflictException('Ví khách chưa sẵn sàng, chưa hoàn tiền được');
    }
    if (finalStatus !== SupportCaseStatus.RESOLVED) {
      throw new BadRequestException('Hoàn tiền vào ví chỉ dùng khi chấp nhận khiếu nại');
    }
    if (!(NEW_REFUND_CASE_TYPES as readonly SupportCaseType[]).includes(supportCase.caseType)) {
      throw new BadRequestException('Chỉ hoàn tiền vào ví với khiếu nại bảo hành');
    }
    if (!Number.isSafeInteger(amount) || (amount as number) < 0) {
      throw new BadRequestException('Nhập số tiền hoàn lớn hơn 0');
    }
    if (!supportCase.customerId || !supportCase.serviceOrderId) {
      throw new BadRequestException('Khiếu nại không gắn với đơn của khách nên không hoàn tiền được');
    }
    // Funded invoice: look up without acquiring an invoice write lock, so the
    // company campaign/reservation lock can be acquired first by the F3 helper.
    const invoiceReference = await manager.findOne(Invoice, {
      where: { serviceOrderId: supportCase.serviceOrderId },
    });
    if (!invoiceReference) {
      throw new BadRequestException('No invoice for this refund.');
    }
    // Missing funding table cannot be probed inside a transaction: 42P01
    // poisons the transaction even if caught. Check catalog first.
    const fundingTable = await manager.query(`SELECT to_regclass('public.voucher_payment_links') AS rel`);
    const hasFundingTable = fundingTable?.[0]?.rel !== null;
    let funded: { id: string }[] = [];
    try {
      if (hasFundingTable) funded = await manager.query(
        'SELECT id FROM public.voucher_payment_links WHERE allocation_snapshot @> $1::jsonb LIMIT 2',
        [JSON.stringify([{ invoiceId: invoiceReference.id }])],
      );
    } catch (error) {
      const sqlState = (error as { driverError?: { code?: string }; code?: string })?.driverError?.code
        ?? (error as { code?: string })?.code;
      if (sqlState !== '42P01') {
        throw new ConflictException('Voucher refund ledger is unavailable.');
      }
    }
    if (!Array.isArray(funded) || funded.length > 1) {
      throw new ConflictException('Voucher refund source is ambiguous.');
    }
    if (funded.length === 1) {
      // A manager must approve the original gross portion; amount stays the
      // customer NET. Both are validated against the frozen per-invoice ledger.
      if (!Number.isSafeInteger(grossRefundVnd) || (grossRefundVnd as number) <= 0) {
        throw new BadRequestException('Funded refund needs approved grossRefundVnd.');
      }
      let wallet: WalletService | undefined;
      try {
        wallet = this.moduleRef.get(WalletService, { strict: false });
      } catch {
        // Cash-funded reversals fail closed when the technician wallet is not available.
      }
      const result = await commitVerifiedVoucherSupportRefund(
        manager, supportCase.id, this.customerWalletService, wallet,
      );
      const order = await manager.findOne(ServiceOrder, { where: { id: supportCase.serviceOrderId } });
      return {
        customerId: supportCase.customerId,
        amount: result.customerRefundVnd,
        orderCode: order?.code ?? '',
      };
    }
    if (grossRefundVnd !== undefined) {
      throw new BadRequestException('Gross funded refund cannot be used for an ordinary invoice.');
    }
    if ((amount as number) <= 0) {
      throw new BadRequestException('An ordinary wallet refund must be positive.');
    }
    const invoice = await manager.findOne(Invoice, {
      where: { serviceOrderId: supportCase.serviceOrderId },
      lock: { mode: 'pessimistic_write' },
    });
    if (!invoice || invoice.paymentStatus !== PaymentStatus.PAID) {
      throw new BadRequestException('Đơn chưa thanh toán nên không có tiền để hoàn');
    }
    await assertNoFundedVoucherRefund(manager, invoice.id);
    const paid = Number(invoice.grandTotal);
    const already = await this.customerWalletService.refundedForOrder(manager, supportCase.serviceOrderId);
    if (already + (amount as number) > paid) {
      throw new BadRequestException(
        `Tổng tiền hoàn vượt số khách đã trả (${paid.toLocaleString('vi-VN')} ₫, đã hoàn ${already.toLocaleString('vi-VN')} ₫)`,
      );
    }
    const order = await manager.findOne(ServiceOrder, { where: { id: supportCase.serviceOrderId } });
    const orderCode = order?.code ?? '';
    await this.customerWalletService.apply(manager, {
      userId: supportCase.customerId,
      type: 'refund',
      amount: amount as number,
      idempotencyKey: `REFUND:CASE_${supportCase.id}`,
      referenceType: 'SERVICE_ORDER',
      referenceId: supportCase.serviceOrderId,
      description: `Hoàn tiền khiếu nại đơn #${orderCode}`,
    });
    // A fully refunded order keeps no warranty.
    if (already + (amount as number) >= paid) {
      await manager.query(`UPDATE warranty_coverages SET status = 'voided' WHERE service_order_id = $1 AND status IN ('active','pending')`, [supportCase.serviceOrderId]);
    }
    return { customerId: supportCase.customerId, amount: amount as number, orderCode };
  }

  /** Manager takes the case: OPEN becomes IN_REVIEW and the manager is recorded. */
  async startReview(id: string, actor: SupportCaseActor, expectedVersion?: number): Promise<SupportCaseDetailDto> {
    this.requireManager(actor);
    if (expectedVersion !== undefined && (!Number.isInteger(expectedVersion) || expectedVersion < 0)) {
      throw new BadRequestException('expectedVersion must be a non-negative integer');
    }
    // One atomic compare-and-set: of two managers taking the same case only one row update succeeds.
    // V4 B3: with expectedVersion (0 included) the case must also be exactly the version the client read.
    const updated = await this.supportCaseRepository.update(
      {
        id, status: SupportCaseStatus.OPEN, assignedManagerId: Or(IsNull(), Equal(actor.id)),
        ...(expectedVersion !== undefined ? { workflowVersion: expectedVersion } : {}),
      },
      { status: SupportCaseStatus.IN_REVIEW, assignedManagerId: actor.id, workflowVersion: () => '"workflow_version" + 1' },
    );
    if (updated.affected !== 1) {
      await this.findById(id); // 404 when missing
      throw new ConflictException(expectedVersion !== undefined
        ? 'Hồ sơ vừa thay đổi. Kiểm tra trạng thái mới trước khi thao tác lại.'
        : 'Support case is no longer waiting for review');
    }
    await this.auditLogService.log({
      actorUserId: actor.id,
      actorRole: actor.role,
      action: 'SUPPORT_CASE_REVIEW_STARTED',
      resourceType: 'support_case',
      resourceId: id,
      before: { status: SupportCaseStatus.OPEN },
      after: { status: SupportCaseStatus.IN_REVIEW },
    });
    return this.findById(id);
  }

  /** Hold (or release) automatic completion of the order while the case is unresolved. */
  async setHold(
    id: string,
    hold: boolean,
    actor: SupportCaseActor,
    expectedVersion: number,
  ): Promise<SupportCaseDetailDto> {
    this.requireManager(actor);
    await this.supportCaseRepository.manager.transaction(async manager => {
      const reference = await manager.findOneBy(SupportCase, { id });
      if (!reference) throw new NotFoundException('Support case not found');
      if (!reference.serviceOrderId) throw new BadRequestException('Only an order case can hold completion');
      // Same order -> case lock order as safety pause and completion. Never lock a new booking here.
      const order = await manager.findOne(ServiceOrder, { where: { id: reference.serviceOrderId }, lock: { mode: 'pessimistic_write' } });
      // Legacy settlement commands may already hold this case before taking the order.
      // Fail with a retryable conflict instead of waiting on that inverse edge while holding the order.
      const supportCase = await manager.findOne(SupportCase, { where: { id }, lock: { mode: 'pessimistic_write', onLocked: 'nowait' } });
      if (!supportCase || !order || supportCase.serviceOrderId !== order.id
        || !OPEN_CASE_STATUSES.includes(supportCase.status)) throw new ConflictException('Hồ sơ không còn xử lý được.');
      this.assertReviewOwner(supportCase, actor);
      if (supportCase.assignedManagerId !== actor.id || supportCase.workflowVersion !== expectedVersion) {
        throw new ConflictException('Hồ sơ đã thay đổi hoặc không do bạn phụ trách. Vui lòng tải lại.');
      }
      if (hold && (order.completedAt || ![ServiceOrderStatus.ACCEPTED, ServiceOrderStatus.EN_ROUTE, ServiceOrderStatus.UNDER_REPAIR].includes(order.status))) {
        throw new ConflictException('Đơn đã kết thúc, không thể giữ hoàn tất.');
      }
      await manager.update(SupportCase, id, { holdCompletion: hold, workflowVersion: expectedVersion + 1 });
      await this.auditLogService.logWithManagerStrict(manager, {
        actorUserId: actor.id, actorRole: actor.role,
        action: hold ? 'SUPPORT_CASE_HOLD_COMPLETION' : 'SUPPORT_CASE_RELEASE_COMPLETION',
        resourceType: 'support_case', resourceId: id,
        before: { holdCompletion: supportCase.holdCompletion }, after: { holdCompletion: hold },
      });
    }).catch((failure: unknown) => {
      const error = failure as { driverError?: { code?: string }; code?: string };
      if ((error.driverError?.code ?? error.code) === '55P03') {
        throw new ConflictException('Hồ sơ đang được cập nhật. Vui lòng tải lại trước khi đổi giữ hoàn tất.');
      }
      throw failure;
    });
    return this.findById(id);
  }

  private assertReviewOwner(supportCase: SupportCase, actor: SupportCaseActor): void {
    if (supportCase.assignedManagerId && supportCase.assignedManagerId !== actor.id) {
      throw new ConflictException('Hồ sơ đang do quản lý khác phụ trách.');
    }
  }

  private requireManager(actor: SupportCaseActor): void {
    if (actor.role !== Role.SERVICE_MANAGER) {
      throw new ForbiddenException('Only a service manager can review support cases');
    }
  }

  private async notifyManagers(title: string, message: string, type: string, caseId: string): Promise<void> {
    if (!this.notificationsService) return;
    try {
      const managers = await this.supportCaseRepository.manager.find(User, {
        where: { role: Role.SERVICE_MANAGER },
        select: ['id'],
      });
      await this.notificationsService.createManyNotifications(
        managers.map((manager) => ({
          userId: manager.id,
          title,
          message,
          type,
          referenceId: caseId,
          referenceType: 'SUPPORT_CASE',
        })),
      );
    } catch (error) {
      this.logger.warn(`Support case notification failed: ${(error as Error).message}`);
    }
  }

  private async notifyParties(supportCase: SupportCase, title: string, message: string, type: string): Promise<void> {
    if (!this.notificationsService) return;
    const userIds = [supportCase.customerId, supportCase.technicianId].filter((id): id is string => !!id);
    try {
      await this.notificationsService.createManyNotifications(
        userIds.map((userId) => ({
          userId,
          title,
          message,
          type,
          referenceId: supportCase.id,
          referenceType: 'SUPPORT_CASE',
        })),
      );
    } catch (error) {
      this.logger.warn(`Support case notification failed: ${(error as Error).message}`);
    }
  }

  private async toDetailDto(
    supportCase: SupportCase,
  ): Promise<SupportCaseDetailDto> {
    const [booking, serviceOrder, invoice, cashSettlement] = await Promise.all([
      supportCase.bookingId
        ? this.bookingRepository.findOne({
            where: { id: supportCase.bookingId },
          })
        : Promise.resolve(null),
      supportCase.serviceOrderId
        ? this.serviceOrderRepository.findOne({
            where: { id: supportCase.serviceOrderId },
          })
        : Promise.resolve(null),
      supportCase.serviceOrderId
        ? this.invoiceRepository.findOne({
            where: { serviceOrderId: supportCase.serviceOrderId },
          })
        : Promise.resolve(null),
      supportCase.serviceOrderId
        ? this.cashSettlementRepository.findOne({
            where: { serviceOrderId: supportCase.serviceOrderId },
          })
        : Promise.resolve(null),
    ]);

    const detail: SupportCaseDetailDto = {
      ...this.toSummaryDto(supportCase, serviceOrder?.code ?? null),
      booking: booking ? this.toBookingContext(booking) : null,
      serviceOrder: serviceOrder
        ? this.toServiceOrderContext(serviceOrder)
        : null,
      technicianDelay: supportCase.caseType === SupportCaseType.TECHNICIAN_DELAY && serviceOrder
        ? await this.toTechnicianDelay(supportCase, serviceOrder)
        : null,
      invoice: invoice ? this.toInvoiceContext(invoice) : null,
      cashSettlement: cashSettlement
        ? this.toCashSettlementContext(cashSettlement)
        : null,
    };
    if (detail.resolutionExecutionKind === 'EXECUTION_NOT_VERIFIED') {
      // Code/status alone cannot attest that a specialized domain command ran.
      const events = await this.supportCaseRepository.manager.find(AuditLog, {
        where: { resourceType: 'support_case', resourceId: supportCase.id, action: 'SUPPORT_CASE_RESOLVE' },
      });
      // An admin counts only as the approver of a refund proposal (PO 24/12/2026).
      const matching = events.filter(event => !!event.actorUserId
        && (event.actorRole === Role.SERVICE_MANAGER || (event.actorRole === Role.ADMIN && !!event.after?.refundProposalId))
        && event.after?.resolutionExecutionKind === 'DOMAIN_ACTION_EXECUTED'
        && event.after?.resolutionCode === supportCase.resolutionCode
        && event.after?.status === SupportCaseStatus.RESOLVED
        && event.after?.workflowVersion === supportCase.workflowVersion);
      if (matching.length === 1) {
        detail.resolutionExecutionKind = 'DOMAIN_ACTION_EXECUTED';
        detail.needsManualAction = false;
        detail.nextActor = null;
      }
    }
    return detail;
  }

  private toSummaryDto(supportCase: SupportCase, serviceOrderCode: string | null = null): SupportCaseSummaryDto {
    return {
      ...this.resolutionPresentation(supportCase),
      id: supportCase.id,
      parentCaseId: supportCase.parentCaseId ?? null,
      scope: scopeView(supportCase.caseScope),
      category: supportCase.supportCategory ?? null,
      serviceOrderCode,
      caseType: supportCase.caseType,
      status: supportCase.status,
      bookingId: supportCase.bookingId ?? null,
      serviceOrderId: supportCase.serviceOrderId ?? null,
      customerId: supportCase.customerId ?? null,
      technicianId: supportCase.technicianId ?? null,
      createdByUserId: supportCase.createdByUserId ?? null,
      assignedManagerId: supportCase.assignedManagerId ?? null,
      reason: supportCase.reason,
      description: supportCase.description ?? null,
      resolutionCode: supportCase.resolutionCode ?? null,
      resolutionReason: supportCase.resolutionReason ?? null,
      evidenceRefs: supportCase.evidenceRefs
        ? [...supportCase.evidenceRefs]
        : null,
      resolvedAt: supportCase.resolvedAt ?? null,
      isUrgent: supportCase.isUrgent ?? false,
      respondBy: supportCase.respondBy ?? null,
      holdCompletion: supportCase.holdCompletion ?? false,
      requestIntent: supportCase.requestIntent ?? null,
      workflowVersion: supportCase.workflowVersion ?? 0,
      contactSource: supportCase.contactSource ?? null,
      reasonClass: supportCase.reasonClass ?? null,
      reasonCode: supportCase.reasonCode ?? null,
      responsibility: supportCase.responsibility ?? null,
      responsibilityActorId: supportCase.responsibilityActorId ?? null,
      responsibilityReason: supportCase.responsibilityReason ?? null,
      responsibilityEvidenceRefs: supportCase.responsibilityEvidenceRefs ?? null,
      responsibilityDecidedAt: supportCase.responsibilityDecidedAt ?? null,
      liableParty: supportCase.liableParty ?? null,
      amount: supportCase.amount ?? null,
      voucherGrossRefundVnd: supportCase.voucherGrossRefundVnd ?? null,
      createdAt: supportCase.createdAt,
      updatedAt: supportCase.updatedAt,
    };
  }

  private resolutionPresentation(supportCase: SupportCase): Pick<SupportCaseSummaryDto,
    'resolutionExecutionKind' | 'needsManualAction' | 'nextActor'> {
    const code = supportCase.resolutionCode;
    if (!code) return { resolutionExecutionKind: 'NOT_RECORDED', needsManualAction: false, nextActor: null };
    const open = [SupportCaseStatus.OPEN, SupportCaseStatus.IN_REVIEW].includes(supportCase.status);
    if (code === 'escalate_admin' && open && !supportCase.resolvedAt) {
      return { resolutionExecutionKind: 'ESCALATED_ADMIN', needsManualAction: true, nextActor: Role.ADMIN };
    }
    // D02: the admin answered; nothing is decided until the owning manager closes the case.
    if (code === ADMIN_RESPONDED_CODE && open && !supportCase.resolvedAt) {
      return { resolutionExecutionKind: 'NOT_RECORDED', needsManualAction: true, nextActor: Role.SERVICE_MANAGER };
    }
    // Only the quote dispute command writes these, together with what they did.
    if (supportCase.status === SupportCaseStatus.RESOLVED && Object.values(GUARANTEE_DECISION_CODES).includes(code)) {
      return { resolutionExecutionKind: 'DOMAIN_ACTION_EXECUTED', needsManualAction: false, nextActor: null };
    }
    const specialized = supportCase.status === SupportCaseStatus.RESOLVED &&
      (code === 'refund_to_wallet' || (code === CASH_SETTLEMENT_MANAGER_CONFIRMATION_CODE
        && [SupportCaseType.CASH_MISMATCH, SupportCaseType.CASH_NON_RESPONSE].includes(supportCase.caseType)));
    const needsManualAction = specialized || !['no_action', 'warranty_upheld'].includes(code);
    return { resolutionExecutionKind: specialized ? 'EXECUTION_NOT_VERIFIED' : 'DECISION_RECORDED',
      needsManualAction, nextActor: needsManualAction ? Role.SERVICE_MANAGER : null };
  }

  private toBookingContext(booking: Booking): SupportCaseBookingContextDto {
    return {
      id: booking.id,
      status: booking.status,
      customerId: booking.customerId,
      serviceId: booking.serviceId,
    };
  }

  private async toTechnicianDelay(supportCase: SupportCase, order: ServiceOrder): Promise<SupportCaseTechnicianDelayDto> {
    const latest = order.delaySupportCaseId === supportCase.id;
    const currentOrderId = latest ? (order.delayCurrentOrderId ?? null) : null;
    const current = currentOrderId
      ? await this.supportCaseRepository.manager.findOne(ServiceOrder, { where: { id: currentOrderId }, select: { id: true, code: true } })
      : null;
    return {
      reasonCode: latest ? (order.delayReasonCode ?? null) : null,
      delayMinutes: latest ? (order.delayNoticeMinutes ?? null) : null,
      noticedAt: latest ? (order.delayNoticedAt ?? null) : null,
      decision: latest ? (order.delayDecision ?? null) : null,
      currentOrderId,
      currentOrderCode: current?.code ?? null,
    };
  }

  private toServiceOrderContext(
    serviceOrder: ServiceOrder,
  ): SupportCaseServiceOrderContextDto {
    return {
      id: serviceOrder.id,
      code: serviceOrder.code,
      status: serviceOrder.status,
      paymentStatus: serviceOrder.paymentStatus,
      laborTotal: this.toSafeNumber(serviceOrder.laborTotal),
      partsTotal: this.toSafeNumber(serviceOrder.partsTotal),
      grandTotal: this.toSafeNumber(serviceOrder.grandTotal),
    };
  }

  private toInvoiceContext(invoice: Invoice): SupportCaseInvoiceContextDto {
    return {
      id: invoice.id,
      laborTotal: this.toSafeNumber(invoice.laborTotal),
      partsTotal: this.toSafeNumber(invoice.partsTotal),
      grandTotal: this.toSafeNumber(invoice.grandTotal),
      paymentStatus: invoice.paymentStatus,
      issuedAt: invoice.issuedAt,
      paidAt: invoice.paidAt ?? null,
    };
  }

  private toCashSettlementContext(
    settlement: CashSettlement,
  ): SupportCaseCashSettlementContextDto {
    return {
      id: settlement.id,
      status: settlement.status,
      declaredAmount: this.toSafeNumber(settlement.declaredAmount),
      confirmedAmount: this.toSafeNumber(settlement.confirmedAmount),
      declaredAt: settlement.declaredAt,
      confirmedAt: settlement.confirmedAt ?? null,
      technicianNotes: settlement.technicianNotes ?? null,
      receiptEvidenceUrl: settlement.receiptEvidenceUrl ?? null,
      disputeReason: settlement.disputeReason ?? null,
      disputedByCustomerId: settlement.disputedByCustomerId ?? null,
      disputedAt: settlement.disputedAt ?? null,
      resolvedByManagerId: settlement.resolvedByManagerId ?? null,
      managerResolutionReason: settlement.managerResolutionReason ?? null,
      resolvedAt: settlement.resolvedAt ?? null,
    };
  }

  private async applyCashSettlementResolution(
    manager: EntityManager,
    supportCase: SupportCase,
    finalStatus: SupportCaseStatus,
    resolutionCode: string,
    actor: SupportCaseActor,
    reason: string,
  ): Promise<boolean> {
    if (
      !supportCase.serviceOrderId ||
      (supportCase.caseType !== SupportCaseType.CASH_MISMATCH &&
        supportCase.caseType !== SupportCaseType.CASH_NON_RESPONSE)
    ) {
      return false;
    }

    if (
      finalStatus !== SupportCaseStatus.RESOLVED ||
      resolutionCode !== CASH_SETTLEMENT_MANAGER_CONFIRMATION_CODE
    ) {
      return false;
    }

    const settlementRepository = manager.getRepository(CashSettlement);
    const invoiceRepository = manager.getRepository(Invoice);
    const settlement = await settlementRepository.findOne({
      where: { serviceOrderId: supportCase.serviceOrderId },
      lock: { mode: 'pessimistic_write' },
    });
    const invoice = await invoiceRepository.findOne({
      where: { serviceOrderId: supportCase.serviceOrderId },
      lock: { mode: 'pessimistic_write' },
    });
    if (!settlement || !invoice) {
      throw new NotFoundException(
        'Cash settlement or invoice is not available for manager resolution',
      );
    }
    // The legacy manager path settles original gross without funding proof.
    // A funded dispute needs its own reconciled NET collection and subsidy;
    // never turn it into an ordinary gross cash confirmation here.
    if (await manager.findOne(VoucherPaymentLink, { where: { cashSettlementId: settlement.id } })) {
      throw new ConflictException('Tiền mặt có ưu đãi cần được đối soát theo số tiền thực thu.');
    }
    if (settlement.status === CashSettlementStatus.CONFIRMED) {
      throw new ConflictException('Cash settlement is already confirmed');
    }

    // #23: an invoice already paid online has nothing left to settle in
    // cash; confirming cash here charged the technician a platform fee on
    // money FixHome already held.
    if (invoice.paymentStatus === PaymentStatus.PAID) {
      throw new ConflictException('Hoá đơn này đã được thanh toán online, không xác nhận tiền mặt được nữa.');
    }
    const order = await manager.getRepository(ServiceOrder).findOne({
      where: { id: supportCase.serviceOrderId },
      lock: { mode: 'pessimistic_write' },
    });
    if (!order) throw new NotFoundException('Service order not found');

    const now = new Date();
    settlement.status = CashSettlementStatus.CONFIRMED;
    settlement.confirmedByCustomerId = null;
    // With a guarantee held the technician collected only the rest of the invoice.
    const due = await collectible(manager, { id: order.bookingId }, [{ invoiceId: invoice.id, serviceOrderId: order.id,
      amount: this.requireWholeVnd(invoice.grandTotal, 'Invoice amount') }], true);
    settlement.confirmedAmount = due.dueVnd;
    settlement.confirmedAt = now;
    settlement.resolvedByManagerId = actor.id;
    settlement.managerResolutionReason = reason;
    settlement.resolvedAt = now;
    const saved = await settlementRepository.save(settlement);
    // Same consequences as a customer confirmation (#9): the invoice formula,
    // dues and wallet settlement live in one place.
    const finance = this.moduleRef.get(FinanceService, { strict: false });
    await applyGuarantee(manager, due.held, { cashTechnicians: new Map([[invoice.id, saved.declaredByTechnicianId]]), actor });
    await finance.applyConfirmedCash(manager, { order, invoice, settlement: saved, actor, now, ...(due.held ? { collectedAmount: due.dueVnd } : {}) });
    return true;
  }

  private validateFinalStatus(
    status: SupportCaseFinalStatus,
  ): SupportCaseStatus {
    if (!SUPPORT_CASE_FINAL_STATUSES.includes(status)) {
      throw new BadRequestException(
        'Final status must be RESOLVED or REJECTED',
      );
    }
    return status;
  }

  private requireBoundedText(
    value: unknown,
    field: string,
    minLength: number,
    maxLength: number,
  ): string {
    if (typeof value !== 'string') {
      throw new BadRequestException(`${field} must be a string`);
    }
    const normalized = value.trim();
    if (normalized.length < minLength || normalized.length > maxLength) {
      throw new BadRequestException(
        `${field} must contain between ${minLength} and ${maxLength} characters`,
      );
    }
    return normalized;
  }

  private optionalBoundedText(
    value: string | null | undefined,
    field: string,
    maxLength: number,
  ): string | null {
    if (value === undefined || value === null) return null;
    return this.requireBoundedText(value, field, 1, maxLength);
  }

  private requireWholeVnd(value: unknown, field: string): number {
    const amount = Number(value);
    if (!Number.isSafeInteger(amount) || amount < 0 || amount > 999999999999) {
      throw new BadRequestException(`${field} must be a whole VND amount`);
    }
    return amount;
  }

  private normalizeEvidenceRefs(value: unknown): string[] | null {
    if (value === undefined || value === null) return null;
    if (
      !Array.isArray(value) ||
      value.length > SUPPORT_CASE_MAX_EVIDENCE_REFS
    ) {
      throw new BadRequestException(
        `evidenceRefs must contain at most ${SUPPORT_CASE_MAX_EVIDENCE_REFS} references`,
      );
    }

    return value.map((ref, index) => {
      if (typeof ref !== 'string') {
        throw new BadRequestException(
          `evidenceRefs[${index}] must be a string`,
        );
      }
      const normalized = ref.trim();
      if (
        normalized.length === 0 ||
        normalized.length > SUPPORT_CASE_MAX_EVIDENCE_REF_LENGTH
      ) {
        throw new BadRequestException(
          `evidenceRefs[${index}] must contain between 1 and ${SUPPORT_CASE_MAX_EVIDENCE_REF_LENGTH} characters`,
        );
      }
      return normalized;
    });
  }

  private toSafeNumber(value: unknown): number | null {
    if (value === undefined || value === null || value === '') return null;
    const numberValue =
      typeof value === 'bigint' ? Number(value) : Number(value);
    if (
      !Number.isFinite(numberValue) ||
      Math.abs(numberValue) > Number.MAX_SAFE_INTEGER
    ) {
      return null;
    }
    return numberValue;
  }
}
