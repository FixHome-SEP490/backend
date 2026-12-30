import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, EntityManager, In, IsNull, Not, Repository, SelectQueryBuilder } from 'typeorm';
import { BusinessException } from '../../common/exceptions/business.exception';
import { ErrorCodes } from '../../shared/constants/error-codes';
import {
  AccountStatus,
  Role,
  WarrantyClaimStatus,
  WarrantyCustomerPrompt,
  WarrantyInspectionResult,
  WarrantyVisitStatus,
} from '../../shared/enums';
import { AuditLogService } from '../audit-log/audit-log.service';
import { User } from '../users/entities/user.entity';
import {
  ApproveWarrantyProposalDto,
  AssignWarrantyClaimDto,
  CloseWarrantyClaimDto,
  QueryWarrantyClaimsDto,
  RejectWarrantyClaimDto,
  ReviewWarrantyDeclineDto,
  StaffWarrantyClaimDto,
  TechnicianWarrantyStatDto,
  type WarrantyQueueCounts,
  type WarrantyQueueView,
} from './dto/warranty-claim.dto';
import { WarrantyClaim } from './entities/warranty-claim.entity';
import { WarrantyVisit } from './entities/warranty-visit.entity';
import { WarrantyClaimReadService } from './warranty-claim-read.service';
import { resolveCoveredLines } from './warranty-covered-lines';
import { SYSTEM_FLAGS } from './warranty-claim.mapper';
import { FORMER_DECLINE_WAITING_SQL, carriedDecline, judgedDecline, ownDeclineJudgeable, waitingFormerDeclines, type FormerDecline } from './warranty-former-decline';
import { WORK_PAID_TO_OTHER_MANAGER_NOTICE, WORK_PAID_TO_OTHER_NOTICE, WarrantyCostService, tellPayoutWithheld } from './warranty-cost.service';
import { WarrantyNotifier } from './warranty-notifier.service';
import { CLOSED_SQL, FOLLOWING_SQL, NEEDS_ACTION_SINCE_SQL, NEEDS_ACTION_SQL } from './warranty-needs-action';
import { listEligibleWarrantyTechnicians, warrantyIneligibility, type WarrantyEligibilityContext } from './warranty-technician-eligibility';
import type { OrderActor } from './order-access';

const MIN_SAMPLE = 10;
const OPEN_VISIT_STATUSES = [
  WarrantyVisitStatus.SCHEDULED,
  WarrantyVisitStatus.CHECKED_IN,
  WarrantyVisitStatus.INSPECTED,
];

// The badge in support-inbox.service.ts imports the predicate from here: the badge and the queue count the same claims.
export { NEEDS_ACTION_SQL };
const conflict = (message: string) => new BusinessException(ErrorCodes.CONFLICT, message);
const invalid = (message: string) => new BusinessException(ErrorCodes.VALIDATION_FAILED, message);
const ratio = (part: number, whole: number) => (whole > 0 ? Math.round((part / whole) * 1000) / 1000 : null);

/**
 * Service manager decisions on warranty claims. Nothing here is automatic:
 * every approval, rejection and closure is an explicit manager action.
 */
@Injectable()
export class WarrantyClaimsManagerService {
  constructor(
    @InjectRepository(WarrantyClaim) private readonly claimRepo: Repository<WarrantyClaim>,
    @InjectRepository(WarrantyVisit) private readonly visitRepo: Repository<WarrantyVisit>,
    @InjectRepository(User) private readonly userRepo: Repository<User>,
    private readonly reader: WarrantyClaimReadService,
    private readonly notifier: WarrantyNotifier,
    private readonly auditLog: AuditLogService,
    private readonly dataSource: DataSource,
    private readonly cost: WarrantyCostService,
  ) {}

  /**
   * L05 queue. Filters and search set the scope; the view picks a part of it and its order; paging comes last. The four
   * counts are read in the same scope (no view, no paging), so all = needs_action + following + closed.
   */
  async list(query: QueryWarrantyClaimsDto): Promise<{ data: StaffWarrantyClaimDto[]; total: number; counts: WarrantyQueueCounts }> {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    // Old clients ask for needsAction=true without a view.
    const view: WarrantyQueueView = query.view ?? (query.needsAction ? 'needs_action' : 'all');
    const qb = this.scoped(query, true);
    if (view === 'needs_action') {
      // Longest wait first. TypeORM's skip/take path can only order by a selected alias, not by a raw expression.
      qb.andWhere(NEEDS_ACTION_SQL)
        .addSelect(NEEDS_ACTION_SINCE_SQL, 'needs_action_since')
        .orderBy('needs_action_since', 'ASC', 'NULLS LAST')
        .addOrderBy('claim.submittedAt', 'ASC')
        .addOrderBy('claim.id', 'ASC');
    } else if (view === 'closed') {
      qb.andWhere(CLOSED_SQL)
        .orderBy('claim.resolvedAt', 'DESC', 'NULLS LAST')
        .addOrderBy('claim.id', 'DESC');
    } else {
      if (view === 'following') qb.andWhere(FOLLOWING_SQL);
      qb.orderBy('claim.submittedAt', 'DESC').addOrderBy('claim.id', 'DESC');
    }
    const [[claims, total], counts] = await Promise.all([
      qb.skip((page - 1) * limit).take(limit).getManyAndCount(),
      this.counts(query),
    ]);
    return { data: await this.reader.toStaffViews(claims), total, counts };
  }

  /** The four view counts in one statement, in the list's scope. */
  private async counts(query: QueryWarrantyClaimsDto): Promise<WarrantyQueueCounts> {
    const row = await this.scoped(query, false)
      .select('COUNT(*)', 'count_all')
      .addSelect(`COUNT(*) FILTER (WHERE ${NEEDS_ACTION_SQL})`, 'count_needs_action')
      .addSelect(`COUNT(*) FILTER (WHERE ${FOLLOWING_SQL})`, 'count_following')
      .addSelect(`COUNT(*) FILTER (WHERE ${CLOSED_SQL})`, 'count_closed')
      .getRawOne<Record<string, string | number | null>>();
    const n = (key: string) => Number(row?.[key] ?? 0);
    return { all: n('count_all'), needs_action: n('count_needs_action'), following: n('count_following'), closed: n('count_closed') };
  }

  /** Joins, filters and search shared by the list and its counts. The technician join is needed by NEEDS_ACTION_SQL and search. */
  private scoped(query: QueryWarrantyClaimsDto, selectTechnician: boolean): SelectQueryBuilder<WarrantyClaim> {
    const qb = this.claimRepo.createQueryBuilder('claim');
    if (selectTechnician) qb.leftJoinAndSelect('claim.technician', 'technician');
    else qb.leftJoin('claim.technician', 'technician');
    qb
      // These foreign-key relationships intentionally use LEFT JOINs: older claims may have lost
      // their display relationships, while the claim itself must remain readable/searchable.
      .leftJoin('service_orders', 'serviceOrder', 'serviceOrder.id = claim.service_order_id')
      .leftJoin('bookings', 'booking', 'booking.id = serviceOrder.booking_id')
      // Match WarrantyClaimReadService: the displayed customer comes from the original booking.
      .leftJoin('users', 'customer', 'customer.id = booking.customer_id');
    if (query.status) qb.andWhere('claim.status = :status', { status: query.status });
    if (query.unassigned) qb.andWhere('claim.technician_id IS NULL');
    else if (query.technicianId) qb.andWhere('claim.technician_id = :technicianId', { technicianId: query.technicianId });
    if (query.declineReview) qb.andWhere(`(claim.decline_review = :declineReview OR ${FORMER_DECLINE_WAITING_SQL})`, { declineReview: query.declineReview });

    const search = query.search?.trim();
    if (search) {
      // strpos treats the query as literal text (%, _ and backslash are not LIKE wildcards).
      // Claim IDs use a prefix match so both a full UUID and a typed prefix work.
      qb.andWhere(
        `(
          strpos(lower(coalesce(serviceOrder.code, '')), lower(:search)) > 0
          OR lower(left(claim.id::text, length(:search))) = lower(:search)
          OR strpos(lower(coalesce(customer.full_name, '')), lower(:search)) > 0
          OR strpos(lower(coalesce(booking.service_name_snapshot, '')), lower(:search)) > 0
          OR strpos(lower(coalesce(technician.full_name, '')), lower(:search)) > 0
        )`,
        { search },
      );
    }
    return qb;
  }

  /**
   * Technicians a manager may hand a claim to: active, verified and taking jobs, offering the service, above the wallet
   * minimum, not the one holding it and not one who already declined it. Calendar clashes are checked when the customer
   * picks the new session. FINAL F04: the same rule is re-checked at assign; the list is searchable and paged.
   */
  async eligibleTechnicians(
    claimId?: string, page: { search?: string | null; limit?: number; offset?: number } = {},
  ): Promise<{ data: { id: string; fullName: string; averageRating?: number | null; openClaims?: number }[]; total: number; limit: number; offset: number }> {
    const claim = claimId ? await this.claimRepo.findOne({ where: { id: claimId } }) : null;
    const limit = Math.min(Math.max(Math.trunc(page.limit ?? 200), 1), 200);
    const offset = Math.max(Math.trunc(page.offset ?? 0), 0);
    const { rows, total } = await listEligibleWarrantyTechnicians(this.claimRepo.manager, await this.eligibilityContext(this.claimRepo.manager, claim),
      { search: page.search, limit, offset });
    return { data: rows.map(r => ({ id: r.id, fullName: r.fullName, averageRating: r.averageRating, openClaims: r.openClaims })), total, limit, offset };
  }

  private async eligibilityContext(manager: EntityManager, claim: WarrantyClaim | null): Promise<WarrantyEligibilityContext> {
    const booking = claim
      ? await manager.query(
        `SELECT b.service_id AS "serviceId" FROM service_orders o JOIN bookings b ON b.id = o.booking_id WHERE o.id = $1`, [claim.serviceOrderId],
      ) as Array<{ serviceId: string }>
      : [];
    return { serviceId: booking[0]?.serviceId ?? null, holderId: claim?.technicianId ?? null, declinedById: claim?.declinedByTechnicianId ?? null,
      serviceOrderId: claim?.serviceOrderId ?? null, claimId: claim?.id ?? null };
  }

  async get(claimId: string): Promise<StaffWarrantyClaimDto> {
    return this.view(await this.mustFind(claimId));
  }

  async assign(claimId: string, dto: AssignWarrantyClaimDto, manager: OrderActor): Promise<StaffWarrantyClaimDto> {
    const claim = await this.mustFind(claimId);
    this.expectStatus(claim, [
      WarrantyClaimStatus.SUBMITTED,
      WarrantyClaimStatus.ACCEPTED,
      WarrantyClaimStatus.INSPECTED,
      WarrantyClaimStatus.IN_PROGRESS,
      // A customer who disputes, or has not answered yet, must not be stuck: a second technician is the way out.
      WarrantyClaimStatus.AWAITING_CUSTOMER,
      WarrantyClaimStatus.DISPUTED,
    ]);
    const technician = await this.userRepo.findOne({
      where: { id: dto.technicianId, role: Role.TECHNICIAN, status: AccountStatus.ACTIVE, isActive: true },
    });
    if (!technician) throw invalid('Không tìm thấy kỹ thuật viên được chọn.');
    const previousTechnicianId = claim.technicianId;
    if (previousTechnicianId === technician.id) throw invalid('Yêu cầu đang do kỹ thuật viên này phụ trách.');
    const held = await this.claimRepo.manager.query(
      `SELECT 1 FROM warranty_handovers WHERE warranty_claim_id = $1 AND (from_technician_id = $2 OR to_technician_id = $2) LIMIT 1`, [claim.id, technician.id],
    ) as unknown[];
    if (held.length) throw invalid('Kỹ thuật viên này đã từng xử lý yêu cầu này, hãy chọn người khác.');
    const previous = previousTechnicianId ? await this.userRepo.findOne({ where: { id: previousTechnicianId } }) : null;
    // A locked technician, or one whose reason a manager accepted, is not charged the advance.
    const justified = !!previous && (previous.status !== AccountStatus.ACTIVE || !previous.isActive)
      || (claim.declineReview === 'valid' && claim.declinedByTechnicianId === previousTechnicianId);
    // A reason he gave that nobody judged yet goes with him (A-NEW-03): the verdict decides his advance. The flags the sweep sets are not a reason.
    const unjudged: FormerDecline | null = claim.declineReview === 'pending' && claim.declinedByTechnicianId && !SYSTEM_FLAGS.has(claim.declineReasonCode ?? '')
      ? {
          claimId: claim.id, sequence: (claim.handoverCount ?? 0) + 1, technicianId: claim.declinedByTechnicianId, reasonCode: claim.declineReasonCode ?? null,
          note: claim.declineNote ?? null, evidenceRefs: claim.declineEvidenceRefs ?? null, declinedAt: claim.declinedAt ? new Date(claim.declinedAt).toISOString() : null,
        }
      : null;
    let advance = 0;

    await this.claimRepo.manager.transaction(async (tx) => {
      // V3 C02: the chosen technician's User row is locked (shared) before the check, so an exit confirmation
      // (User FOR UPDATE) and this assignment serialize. Only a claim of another technician's order is refused.
      await tx.getRepository(User).findOne({ where: { id: technician.id }, lock: { mode: 'pessimistic_read' } });
      // FINAL F04: the list's rule, re-read on current data, so a technician who stopped qualifying since the list was shown is refused.
      const failed = await warrantyIneligibility(tx, await this.eligibilityContext(tx, claim), technician.id);
      if (failed?.criterion === 'cooperating') {
        throw new BusinessException(ErrorCodes.TECHNICIAN_COOPERATION_EXITED, 'Kỹ thuật viên đã dừng hợp tác với FixHome, không nhận yêu cầu bảo hành mới.');
      }
      if (failed) {
        throw new BusinessException(ErrorCodes.TECHNICIAN_NOT_ELIGIBLE,
          `Kỹ thuật viên không còn đủ điều kiện nhận yêu cầu này: ${failed.reason}. Vui lòng chọn người khác.`, { criterion: failed.criterion });
      }
      const updated = await tx.getRepository(WarrantyClaim).update(
        // technicianId is part of the guard: two managers assigning at once must not both pass on a stale holder. So is the review: a
        // reason given or judged since the claim was read decides whether the advance is charged and what is carried.
        { id: claim.id, status: claim.status, technicianId: claim.technicianId ?? IsNull(), declineReview: claim.declineReview ?? IsNull() },
        {
          technicianId: technician.id, status: WarrantyClaimStatus.SUBMITTED, lastReminderAt: null, techRemindedAt: null,
          unfixableReportedAt: null, unfixableNote: null, unfixableEvidenceRefs: null,
          // The new technician starts clean: no flag of the previous one (decline review, no-show) and no customer answer.
          declineReview: null, declineReasonCode: null, declinedByTechnicianId: null, noShowFlaggedAt: null,
          ...(unjudged ? { declineNote: null, declineEvidenceRefs: null, declinedAt: null } : {}),
          // awaitingSince doubles as "since when the customer has to pick a session" while the claim is submitted (sweepCustomerSlot).
          awaitingPrompt: null, awaitingSince: claim.preferredSlot ? new Date() : null, customerResponse: null, customerRespondedAt: null, customerResponseNote: null,
          // The session was chosen from the previous technician's calendar: the customer chooses again from the new one,
          // and the old session no longer holds the previous technician's calendar.
          customerSlotRequired: !!claim.preferredSlot,
          ...(claim.preferredSlot ? { preferredDate: null, preferredSlot: null } : {}),
        },
      );
      if (updated.affected !== 1) throw conflict('Yêu cầu bảo hành đang được xử lý ở nơi khác, vui lòng tải lại.');
      await tx
        .getRepository(WarrantyVisit)
        .update({ warrantyClaimId: claim.id, status: In(OPEN_VISIT_STATUSES) }, { status: WarrantyVisitStatus.CANCELLED });
      advance = await this.cost.handover(tx, claim, technician, manager.id, { justified, reasonCode: claim.declineReasonCode ?? null });
      if (unjudged) await this.auditLog.logWithManagerStrict(tx, carriedDecline(manager, unjudged));
    });
    await this.audit(manager, 'WARRANTY_CLAIM_ASSIGNED', claim, { technicianId: previousTechnicianId }, { technicianId: technician.id, advance, justified });
    // An earlier technician already took the claim's one payout: the new one is told before he accepts, buys parts or works.
    const alreadyPaid = await this.cost.workPaidToOther({ id: claim.id, technicianId: technician.id, handoverCount: (claim.handoverCount ?? 0) + 1 }, this.claimRepo.manager);
    const assignedMessage = claim.preferredSlot
      ? 'Quản lý dịch vụ đã giao yêu cầu bảo hành cho bạn. Khách sẽ chọn lại buổi hẹn; bạn nhận được khi khách chọn xong.'
      : 'Quản lý dịch vụ đã giao yêu cầu bảo hành cho bạn. Vui lòng nhận và hẹn lịch kiểm tra.';
    await this.notifier.toUser(
      technician.id,
      'Bạn được giao một yêu cầu bảo hành',
      alreadyPaid ? `${assignedMessage} ${WORK_PAID_TO_OTHER_NOTICE}` : assignedMessage,
      'WARRANTY_INSPECTION_ASSIGNED',
      claim.serviceOrderId, claim.id,
    );
    if (alreadyPaid) {
      await this.notifier.toManagers('Lượt bảo hành mới chưa có khoản chi trả', WORK_PAID_TO_OTHER_MANAGER_NOTICE, 'WARRANTY_DECISION_MADE', claim.serviceOrderId, claim.id);
    }
    if (previousTechnicianId) {
      await this.notifier.toUser(
        previousTechnicianId, 'Yêu cầu bảo hành đã giao cho kỹ thuật viên khác',
        advance > 0 && !justified
          ? `Quản lý đã giao yêu cầu bảo hành này cho kỹ thuật viên khác. Ví của bạn bị trừ ${advance.toLocaleString('vi-VN')} ₫ tiền công ứng trước cho người nhận.`
          : 'Quản lý đã giao yêu cầu bảo hành này cho kỹ thuật viên khác.',
        'WARRANTY_REASSIGNED_AWAY', claim.serviceOrderId, claim.id,
      );
    }
    // Whoever held it before, a customer who has to pick a new session is told so.
    if (claim.preferredSlot || previousTechnicianId) {
      await this.notifier.toUser(
        claim.customerId, 'Đã đổi kỹ thuật viên bảo hành',
        'Yêu cầu bảo hành của bạn được giao cho kỹ thuật viên khác. Bạn vui lòng chọn lại buổi hẹn.', 'WARRANTY_SLOT_REQUIRED', claim.serviceOrderId, claim.id,
      );
    }
    return this.view(await this.mustFind(claim.id));
  }

  async approve(claimId: string, dto: ApproveWarrantyProposalDto, manager: OrderActor): Promise<StaffWarrantyClaimDto> {
    const claim = await this.mustFind(claimId);
    this.expectStatus(claim, [WarrantyClaimStatus.INSPECTED]);
    const visit = await this.latestVisit(claim.id, [WarrantyVisitStatus.INSPECTED]);
    const proposed = visit.proposedResult as WarrantyInspectionResult;
    const final = dto.result ?? proposed;
    const covered = final !== WarrantyInspectionResult.NOT_COVERED;
    const reasonCode = covered ? null : (dto.reasonCode ?? visit.notCoveredReasonCode);
    if (!covered && !reasonCode) throw invalid('Cần chọn lý do không bảo hành.');
    if (!covered && !dto.customerNote) throw invalid('Cần nhập nội dung giải thích gửi cho khách hàng.');
    if (final !== proposed && !dto.overrideReason) throw invalid('Cần ghi lý do khi đổi kết luận của kỹ thuật viên.');
    if (final === WarrantyInspectionResult.COVERED_PART && !visit.faultyPartIds?.length) {
      throw invalid('Kết luận lỗi linh kiện cần kỹ thuật viên chọn linh kiện bị lỗi.');
    }

    const payout = { withheld: 0 };
    // The decision is one commit.
    await this.dataSource.transaction(async (tx) => {
      // The lines the claim covers: what the manager sets, else what the technician found when the result is unchanged.
      const lines = covered
        ? await resolveCoveredLines(tx, claim, {
            result: final,
            coveredCoverageIds: dto.coveredCoverageIds ?? (final === proposed ? claim.coveredCoverageIds : null),
          })
        : null;
      const updated = await tx.getRepository(WarrantyClaim).update(
        { id: claim.id, status: WarrantyClaimStatus.INSPECTED },
        {
          status: covered ? WarrantyClaimStatus.IN_PROGRESS : WarrantyClaimStatus.AWAITING_CUSTOMER,
          coveredCoverageIds: lines ? lines.coverageIds : null,
          awaitingPrompt: covered ? null : WarrantyCustomerPrompt.CONCLUSION,
          awaitingSince: covered ? null : new Date(),
          customerResponse: null,
          customerRespondedAt: null,
          resolutionNotes: dto.customerNote ?? null,
          finalResult: final,
          finalReasonCode: reasonCode,
          smOverrodeProposal: final !== proposed,
          reviewedByManagerId: manager.id,
          reviewedAt: new Date(),
        },
      );
      if (updated.affected !== 1) throw conflict('Yêu cầu bảo hành đã được xử lý.');
      // A replacement technician who came and found nothing covered is paid the fixed visit fee; the customer pays nothing.
      if (!covered) await this.cost.payReplacement(tx, claim, 'visit', payout);
    });

    await this.audit(manager, 'WARRANTY_PROPOSAL_APPROVED', claim, { proposed }, { final, reasonCode, overridden: final !== proposed, overrideReason: dto.overrideReason ?? null });
    await tellPayoutWithheld(this.notifier, claim, payout.withheld);
    if (covered) {
      const handed = claim.handoverCount >= 1;
      const alreadyPaid = await this.cost.workPaidToOther(claim, this.claimRepo.manager);
      await this.notifier.toUser(claim.technicianId, 'Yêu cầu bảo hành đã được duyệt', alreadyPaid
        ? `Vui lòng xử lý bảo hành. ${WORK_PAID_TO_OTHER_NOTICE}`
        : handed
        ? 'Vui lòng xử lý bảo hành. FixHome trả công và linh kiện thay thế theo giá thật có hóa đơn.'
        : 'Vui lòng xử lý bảo hành. Công thay lại và linh kiện thay thế do bạn chịu, không tính tiền khách.', 'WARRANTY_APPROVED', claim.serviceOrderId, claim.id);
      await this.notifier.toUser(claim.customerId, 'Yêu cầu bảo hành được chấp nhận', 'Kỹ thuật viên sẽ xử lý bảo hành cho bạn, bạn không phải trả thêm chi phí.', 'WARRANTY_DECISION_MADE', claim.serviceOrderId, claim.id);
    } else {
      await this.notifier.toUser(claim.customerId, 'Cần bạn phản hồi về kết luận bảo hành', 'Vui lòng xem kết luận và cho biết bạn có đồng ý không.', 'WARRANTY_CUSTOMER_RESPONSE_NEEDED', claim.serviceOrderId, claim.id);
    }
    return this.view(await this.mustFind(claim.id));
  }

  /**
   * A decline the system could not verify, or a technician who never answered or showed, waits
   * here. Only a manager's "not justified" costs reputation (same rule as cancellations).
   */
  async reviewDecline(claimId: string, dto: ReviewWarrantyDeclineDto, manager: OrderActor): Promise<StaffWarrantyClaimDto> {
    const claim = await this.mustFind(claimId);
    // The reason judged is the one the screens show: the current technician's while it can be judged, else a former one's.
    if (!ownDeclineJudgeable(claim) || (dto.technicianId && dto.technicianId !== claim.declinedByTechnicianId)) {
      const former = ((await waitingFormerDeclines(this.claimRepo.manager, [claim.id])).get(claim.id) ?? [])
        .find((d) => !dto.technicianId || d.technicianId === dto.technicianId);
      // A claim already closed or finished has nobody left to judge on it (and no technician to penalise).
      if (!former) throw conflict(claim.declineReview === 'pending' && !ownDeclineJudgeable(claim)
        ? 'Yêu cầu bảo hành không ở bước phù hợp để thực hiện thao tác này.'
        : 'Không có từ chối hoặc vắng mặt nào đang chờ xét.');
      return this.reviewFormerDecline(claim, former, dto, manager);
    }
    const cause = claim.declineReasonCode === 'no_show' ? 'no_show' : 'decline';
    // A justified reason sends the customer back to pick a new session with the same technician (no penalty, not counted
    // as the customer's reschedule). A silent technician who is excused simply keeps the claim.
    const newSlot = dto.valid && claim.declineReasonCode !== 'no_response' && claim.technicianId === claim.declinedByTechnicianId
      && (claim.status === WarrantyClaimStatus.SUBMITTED || claim.status === WarrantyClaimStatus.ACCEPTED);
    await this.dataSource.transaction(async (tx) => {
      const updated = await tx.getRepository(WarrantyClaim).update(
        // Judge what was read: the claim may have gone to another technician, who may have given his own reason since.
        { id: claim.id, declineReview: 'pending', status: claim.status, technicianId: claim.technicianId ?? IsNull(), declinedByTechnicianId: claim.declinedByTechnicianId ?? IsNull() },
        {
          declineReview: dto.valid ? 'valid' : 'invalid',
          // The clocks restart either way: a technician excused or judged keeps the claim and is reminded again.
          techRemindedAt: null, lastReminderAt: null, noShowFlaggedAt: null,
          // The session was the one the technician could not keep: it no longer holds his calendar.
          ...(newSlot ? { customerSlotRequired: true, awaitingSince: new Date(), status: WarrantyClaimStatus.SUBMITTED, preferredDate: null, preferredSlot: null } : {}),
        },
      );
      if (updated.affected !== 1) throw conflict('Yêu cầu bảo hành đã được xử lý.');
      if (newSlot) {
        await tx.getRepository(WarrantyVisit).update({ warrantyClaimId: claim.id, status: WarrantyVisitStatus.SCHEDULED }, { status: WarrantyVisitStatus.CANCELLED });
      }
      if (dto.valid) await this.cost.refundHandover(tx, claim.id, claim.declinedByTechnicianId);
      if (!dto.valid) {
        await this.cost.penalize(tx, claim, cause, manager.id, cause === 'no_show' ? 'không đến kiểm tra bảo hành' : 'từ chối bảo hành không chính đáng');
      }
    });
    await this.audit(manager, 'WARRANTY_DECLINE_REVIEWED', claim, { declineReview: 'pending' }, { valid: dto.valid, cause, note: dto.note, customerSlotRequired: newSlot });
    await this.notifier.toUser(
      claim.declinedByTechnicianId ?? claim.technicianId,
      dto.valid ? 'Lý do của bạn đã được chấp nhận' : 'Lý do của bạn chưa được chấp nhận',
      dto.valid
        ? newSlot
          ? 'Quản lý đã chấp nhận lý do. Khách sẽ chọn buổi hẹn mới với bạn.'
          : 'Quản lý đã chấp nhận lý do. Bạn vẫn giữ yêu cầu này, hãy nhận sớm.'
        : 'Quản lý chưa chấp nhận lý do. Yêu cầu bảo hành có thể được giao cho kỹ thuật viên khác.',
      'WARRANTY_DECISION_MADE',
      claim.serviceOrderId, claim.id,
    );
    if (!dto.valid) {
      await this.notifier.toUser(
        claim.customerId, 'Yêu cầu bảo hành của bạn đang được xử lý',
        'FixHome đã xem xét và có thể giao cho kỹ thuật viên khác. Bạn chưa cần làm gì thêm.', 'WARRANTY_DECISION_MADE', claim.serviceOrderId, claim.id,
      );
    }
    if (newSlot) {
      await this.notifier.toUser(
        claim.customerId,
        'Vui lòng chọn buổi hẹn bảo hành mới',
        'Kỹ thuật viên chưa thể đến buổi hẹn bảo hành. Bạn vui lòng chọn buổi hẹn mới, không tính vào lượt đổi lịch của bạn.',
        'WARRANTY_SLOT_REQUIRED',
        claim.serviceOrderId, claim.id,
      );
    }
    return this.view(await this.mustFind(claim.id));
  }

  /**
   * The reason of a technician the claim was handed away from (A-NEW-03). It concerns him and his advance only: the claim, its
   * current technician and the customer's appointment stay as they are, so it can be judged at any step, a closed claim included.
   */
  private async reviewFormerDecline(claim: WarrantyClaim, seen: FormerDecline, dto: ReviewWarrantyDeclineDto, manager: OrderActor): Promise<StaffWarrantyClaimDto> {
    const refunded = await this.dataSource.transaction(async (tx) => {
      // One verdict at a time on a claim: a second one waits here, then finds nothing left to judge.
      await tx.getRepository(WarrantyClaim).findOne({ where: { id: claim.id }, lock: { mode: 'pessimistic_write' } });
      const former = ((await waitingFormerDeclines(tx, [claim.id])).get(claim.id) ?? []).find((d) => d.sequence === seen.sequence);
      if (!former) throw conflict('Yêu cầu bảo hành đã được xử lý.');
      let given = 0;
      if (dto.valid) given = await this.cost.refundHandover(tx, claim.id, former.technicianId);
      else await this.cost.penalize(tx, { ...claim, declinedByTechnicianId: former.technicianId }, 'decline', manager.id, 'từ chối bảo hành không chính đáng');
      await this.auditLog.logWithManagerStrict(tx, judgedDecline(manager, former, { valid: dto.valid, cause: 'decline', note: dto.note, refunded: given }));
      return given;
    });
    await this.notifier.toUser(
      seen.technicianId,
      dto.valid ? 'Lý do của bạn đã được chấp nhận' : 'Lý do của bạn chưa được chấp nhận',
      dto.valid
        ? `Quản lý đã chấp nhận lý do bạn không đến được. Yêu cầu bảo hành vẫn do kỹ thuật viên khác phụ trách.${refunded > 0 ? ` Ví của bạn được hoàn ${refunded.toLocaleString('vi-VN')} ₫ tiền công đã ứng.` : ''}`
        : 'Quản lý chưa chấp nhận lý do bạn không đến được. Yêu cầu bảo hành đã giao cho kỹ thuật viên khác.',
      'WARRANTY_DECISION_MADE', claim.serviceOrderId, claim.id,
    );
    return this.view(await this.mustFind(claim.id));
  }

  async reject(claimId: string, dto: RejectWarrantyClaimDto, manager: OrderActor): Promise<StaffWarrantyClaimDto> {
    const claim = await this.mustFind(claimId);
    this.expectStatus(claim, [
      WarrantyClaimStatus.SUBMITTED,
      WarrantyClaimStatus.ACCEPTED,
      WarrantyClaimStatus.INSPECTED,
    ]);
    await this.claimRepo.manager.transaction(async (tx) => {
      // Same right of reply as an approved "not covered" conclusion: the customer agrees (closed) or disputes.
      const updated = await tx.getRepository(WarrantyClaim).update(
        { id: claim.id, status: claim.status },
        {
          status: WarrantyClaimStatus.AWAITING_CUSTOMER,
          awaitingPrompt: WarrantyCustomerPrompt.CONCLUSION,
          awaitingSince: new Date(),
          customerResponse: null,
          customerRespondedAt: null,
          resolutionNotes: dto.customerNote,
          finalResult: WarrantyInspectionResult.NOT_COVERED,
          finalReasonCode: dto.reasonCode,
          reviewedByManagerId: manager.id,
          reviewedAt: new Date(),
          // A pending report about a claim nobody works on any more must not stay in the review queue.
          declineReview: null,
          customerSlotRequired: false,
        },
      );
      if (updated.affected !== 1) throw conflict('Yêu cầu bảo hành đã được xử lý.');
      await tx
        .getRepository(WarrantyVisit)
        .update({ warrantyClaimId: claim.id, status: In(OPEN_VISIT_STATUSES) }, { status: WarrantyVisitStatus.CANCELLED });
    });
    await this.audit(manager, 'WARRANTY_CLAIM_REJECTED', claim, { status: claim.status }, { reasonCode: dto.reasonCode });
    await this.notifier.toUser(
      claim.customerId, 'Cần bạn phản hồi về kết luận bảo hành',
      `${dto.customerNote} Bạn đồng ý hoặc không đồng ý trong ứng dụng; nếu không phản hồi, yêu cầu sẽ tự đóng.`,
      'WARRANTY_CUSTOMER_RESPONSE_NEEDED', claim.serviceOrderId, claim.id,
    );
    await this.notifier.toUser(claim.technicianId, 'Yêu cầu bảo hành đã được xử lý', 'Quản lý dịch vụ không chấp nhận yêu cầu bảo hành này, đang chờ khách phản hồi.', 'WARRANTY_DECISION_MADE', claim.serviceOrderId, claim.id);
    return this.view(await this.mustFind(claim.id));
  }

  async close(claimId: string, dto: CloseWarrantyClaimDto, manager: OrderActor): Promise<StaffWarrantyClaimDto> {
    const claim = await this.mustFind(claimId);
    this.expectStatus(claim, [
      WarrantyClaimStatus.AWAITING_CUSTOMER,
      WarrantyClaimStatus.DISPUTED,
      WarrantyClaimStatus.IN_PROGRESS,
    ]);
    // A second pair of eyes on a dispute, unless there is no other manager to give it.
    if (claim.status === WarrantyClaimStatus.DISPUTED && claim.reviewedByManagerId === manager.id
      && await this.userRepo.count({ where: { role: Role.SERVICE_MANAGER, status: AccountStatus.ACTIVE, isActive: true, id: Not(manager.id) } }) > 0) {
      throw new BusinessException(
        ErrorCodes.RBAC_FORBIDDEN,
        'Yêu cầu bị phản đối cần do một quản lý khác xem xét lại.',
      );
    }
    const unfixed = dto.outcome === 'unfixed';
    // Refund is the last resort (PO 21/12/2026): another technician must have tried first.
    if (unfixed && (claim.handoverCount ?? 0) < 1) throw invalid('Hãy giao yêu cầu cho kỹ thuật viên khác trước; chỉ hoàn tiền khi cả hai không khắc phục được.');
    const customerAgreed =
      claim.status === WarrantyClaimStatus.AWAITING_CUSTOMER && claim.customerResponse === 'agreed';
    if (!dto.note && (!customerAgreed || unfixed)) throw invalid('Cần nhập ghi chú khi đóng yêu cầu này.');
    if (dto.outcome !== 'rejected' && claim.finalResult === WarrantyInspectionResult.NOT_COVERED) {
      throw invalid('Yêu cầu không thuộc bảo hành chỉ có thể đóng với kết cục từ chối.');
    }

    let refund: number | null = null;
    const settled = { technicianDebit: 0, includesParts: false };
    await this.dataSource.transaction(async (tx) => {
      const updated = await tx.getRepository(WarrantyClaim).update(
        { id: claim.id, status: claim.status },
        {
          status: dto.outcome === 'rejected' ? WarrantyClaimStatus.REJECTED : WarrantyClaimStatus.RESOLVED,
          outcomeCode: unfixed ? 'unfixed' : dto.outcome === 'resolved' ? 'fixed' : 'rejected',
          awaitingPrompt: null,
          awaitingSince: null,
          ...(dto.note ? { resolutionNotes: dto.note } : {}),
          resolvedAt: new Date(),
          ...(claim.reviewedByManagerId ? {} : { reviewedByManagerId: manager.id, reviewedAt: new Date() }),
        },
      );
      if (updated.affected !== 1) throw conflict('Yêu cầu bảo hành đã được xử lý.');
      if (unfixed) {
        refund = await this.cost.settleUnfixed(tx, claim, dto.refundAmount, settled);
        await tx.getRepository(WarrantyClaim).update({ id: claim.id }, { refundAmount: refund });
        await this.cost.penalize(tx, claim, 'unfixed', manager.id, 'không khắc phục được trong hạn bảo hành');
      }
    });

    await this.audit(manager, 'WARRANTY_CLAIM_CLOSED', claim, { status: claim.status }, { outcome: dto.outcome, refund });
    const refunded = Number(refund).toLocaleString('vi-VN');
    const customerMessage = unfixed
      ? `Không khắc phục được trong hạn bảo hành. ${refunded} ₫ đã được hoàn vào ví FixHome của bạn${settled.includesParts ? ' (gồm cả tiền linh kiện)' : ''}.`
      : dto.outcome === 'resolved' ? 'Yêu cầu bảo hành đã hoàn tất.' : 'Yêu cầu bảo hành đã được đóng.';
    await this.notifier.toUser(claim.customerId, 'Yêu cầu bảo hành đã đóng', customerMessage, 'WARRANTY_DECISION_MADE', claim.serviceOrderId, claim.id);
    await this.notifier.toUser(claim.technicianId, 'Yêu cầu bảo hành đã đóng', unfixed ? `Không khắc phục được trong hạn bảo hành. Khách được hoàn ${refunded} ₫.` : customerMessage, 'WARRANTY_DECISION_MADE', claim.serviceOrderId, claim.id);
    // The technician who did the order is the one charged (not necessarily the one holding the claim now).
    if (unfixed && settled.technicianDebit > 0) {
      const original = await this.claimRepo.manager.query(`SELECT ta.technician_id, o.code FROM technician_assignments ta JOIN service_orders o ON o.id = ta.service_order_id WHERE ta.service_order_id = $1 ORDER BY ta.assigned_at DESC LIMIT 1`, [claim.serviceOrderId]) as Array<{ technician_id: string; code: string }>;
      const chargedId = original[0]?.technician_id;
      if (chargedId) {
        await this.notifier.toUser(chargedId, 'Ví của bạn bị trừ do bảo hành không khắc phục được', `Đơn #${original[0]?.code ?? ''} không khắc phục được trong hạn bảo hành, khách được hoàn ${refunded} ₫. Ví bạn bị trừ ${settled.technicianDebit.toLocaleString('vi-VN')} ₫ (phần bạn đã nhận từ đơn, sau hoa hồng và phí vận hành).`, 'WARRANTY_TECHNICIAN_CHARGED', claim.serviceOrderId, claim.id);
      }
    }
    return this.view(await this.mustFind(claim.id));
  }

  /** Warranty rates per technician over a window; computed on demand, never stored as a score. */
  async technicianStats(windowDays = 90): Promise<TechnicianWarrantyStatDto[]> {
    const since = new Date(Date.now() - windowDays * 86_400_000);
    const query = <T>(sql: string) => this.claimRepo.manager.query(sql, [since]) as Promise<T[]>;

    // claimed_orders: those same orders with at least one claim in the window. The rate used to be claims ÷ orders,
    // so one order claimed five times read 500% while its bar stopped at 100%.
    const orders = await query<{ technician_id: string; orders: string; claimed_orders?: string }>(
      `SELECT a.technician_id, COUNT(DISTINCT wc.service_order_id) AS orders,
              COUNT(DISTINCT wc.service_order_id) FILTER (
                WHERE EXISTS (SELECT 1 FROM warranty_claims cl WHERE cl.service_order_id = wc.service_order_id AND cl.submitted_at >= $1)
              ) AS claimed_orders
         FROM warranty_coverages wc
         JOIN service_orders so ON so.id = wc.service_order_id AND so.status = 'completed' AND so.completed_at >= $1
         JOIN technician_assignments a ON a.service_order_id = so.id AND a.is_active = true
        GROUP BY a.technician_id`,
    );
    const claims = await query<Record<string, string> & { technician_id: string }>(
      `SELECT technician_id,
              COUNT(*) AS claims,
              COUNT(*) FILTER (WHERE final_result IN ('covered_part', 'covered_workmanship')) AS covered,
              COUNT(*) FILTER (WHERE final_result = 'not_covered') AS not_covered,
              COUNT(*) FILTER (WHERE final_result IS NOT NULL AND sm_overrode_proposal) AS overridden,
              COUNT(*) FILTER (WHERE final_result IS NOT NULL) AS decided,
              COUNT(*) FILTER (WHERE customer_response = 'disputed') AS disputed,
              COUNT(*) FILTER (WHERE customer_response IS NOT NULL) AS responded
         FROM warranty_claims
        WHERE technician_id IS NOT NULL AND submitted_at >= $1
        GROUP BY technician_id`,
    );
    const declines = await query<{ technician_id: string; declines: string }>(
      `SELECT declined_by_technician_id AS technician_id, COUNT(*) AS declines
         FROM warranty_claims
        WHERE declined_by_technician_id IS NOT NULL AND declined_at >= $1
        GROUP BY declined_by_technician_id`,
    );

    const ids = [...new Set([...orders, ...claims, ...declines].map((row) => row.technician_id))];
    if (!ids.length) return [];
    const users = await this.userRepo.find({ where: { id: In(ids) }, select: ['id', 'fullName'] });
    const nameById = new Map(users.map((user) => [user.id, user.fullName]));
    const ordersById = new Map(orders.map((row) => [row.technician_id, Number(row.orders)]));
    const claimedById = new Map(orders.map((row) => [row.technician_id, Number(row.claimed_orders ?? 0)]));
    const claimsById = new Map(claims.map((row) => [row.technician_id, row]));
    const declinesById = new Map(declines.map((row) => [row.technician_id, Number(row.declines)]));

    return ids
      .map((id) => {
        const c = claimsById.get(id);
        const ordersWithWarranty = ordersById.get(id) ?? 0;
        const claimCount = Number(c?.claims ?? 0);
        const claimedOrders = Math.min(claimedById.get(id) ?? 0, ordersWithWarranty);
        const covered = Number(c?.covered ?? 0);
        const notCovered = Number(c?.not_covered ?? 0);
        const decided = Number(c?.decided ?? 0);
        const overridden = Number(c?.overridden ?? 0);
        const disputed = Number(c?.disputed ?? 0);
        const responded = Number(c?.responded ?? 0);
        const declineCount = declinesById.get(id) ?? 0;
        return {
          technicianId: id,
          fullName: nameById.get(id) ?? '',
          ordersWithWarranty,
          claims: claimCount,
          claimedOrders,
          claimRate: ratio(claimedOrders, ordersWithWarranty),
          covered,
          notCovered,
          notCoveredRate: ratio(notCovered, decided),
          overridden,
          overriddenRate: ratio(overridden, decided),
          disputed,
          // Customers also dispute at completion, so the base is every answer they gave, not the not-covered claims.
          disputedRate: ratio(disputed, responded),
          declines: declineCount,
          declineRate: ratio(declineCount, claimCount + declineCount),
          lowSample: ordersWithWarranty < MIN_SAMPLE,
        };
      })
      .sort((a, b) => (b.claimRate ?? -1) - (a.claimRate ?? -1));
  }

  private async mustFind(claimId: string): Promise<WarrantyClaim> {
    const claim = await this.claimRepo.findOne({ where: { id: claimId }, relations: ['technician'] });
    if (!claim) throw new BusinessException(ErrorCodes.NOT_FOUND, 'Không tìm thấy yêu cầu bảo hành.');
    return claim;
  }

  private expectStatus(claim: WarrantyClaim, allowed: WarrantyClaimStatus[]): void {
    if (!allowed.includes(claim.status)) {
      throw conflict('Yêu cầu bảo hành không ở bước phù hợp để thực hiện thao tác này.');
    }
  }

  private async latestVisit(claimId: string, statuses: WarrantyVisitStatus[]): Promise<WarrantyVisit> {
    const visits = await this.visitRepo.find({ where: { warrantyClaimId: claimId }, order: { createdAt: 'DESC' } });
    const visit = visits.find((v) => statuses.includes(v.status));
    if (!visit) throw conflict('Chưa có đề xuất kiểm tra để duyệt.');
    return visit;
  }

  private async view(claim: WarrantyClaim): Promise<StaffWarrantyClaimDto> {
    const [view] = await this.reader.toStaffViews([claim]);
    return view;
  }

  private audit(
    manager: OrderActor,
    action: string,
    claim: WarrantyClaim,
    before: Record<string, unknown>,
    after: Record<string, unknown>,
  ): Promise<void> {
    return this.auditLog.log({
      actorUserId: manager.id,
      actorRole: manager.role,
      action,
      resourceType: 'warranty_claim',
      resourceId: claim.id,
      before,
      after,
    });
  }
}
