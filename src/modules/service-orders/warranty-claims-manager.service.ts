import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, In, IsNull, Not, Repository } from 'typeorm';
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
} from './dto/warranty-claim.dto';
import { WarrantyClaim } from './entities/warranty-claim.entity';
import { WarrantyVisit } from './entities/warranty-visit.entity';
import { WarrantyClaimReadService } from './warranty-claim-read.service';
import { resolveCoveredLines } from './warranty-covered-lines';
import { WarrantyCostService } from './warranty-cost.service';
import { WarrantyNotifier } from './warranty-notifier.service';
import type { OrderActor } from './order-access';

const MIN_SAMPLE = 10;
const OPEN_VISIT_STATUSES = [
  WarrantyVisitStatus.SCHEDULED,
  WarrantyVisitStatus.CHECKED_IN,
  WarrantyVisitStatus.INSPECTED,
];

export const NEEDS_ACTION_SQL = `(
  claim.status IN ('inspected', 'disputed') OR claim.decline_review = 'pending'
  OR (claim.status = 'in_progress' AND claim.unfixable_reported_at IS NOT NULL)
  OR (claim.status = 'submitted' AND claim.technician_id IS NULL)
  OR (claim.status IN ('submitted', 'accepted', 'in_progress') AND technician.id IS NOT NULL AND (technician.status <> 'active' OR NOT technician.is_active))
)`;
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

  async list(query: QueryWarrantyClaimsDto): Promise<{ data: StaffWarrantyClaimDto[]; total: number }> {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const qb = this.claimRepo
      .createQueryBuilder('claim')
      .leftJoinAndSelect('claim.technician', 'technician')
      // These foreign-key relationships intentionally use LEFT JOINs: older claims may have lost
      // their display relationships, while the claim itself must remain readable/searchable.
      .leftJoin('service_orders', 'serviceOrder', 'serviceOrder.id = claim.service_order_id')
      .leftJoin('bookings', 'booking', 'booking.id = serviceOrder.booking_id')
      // Match WarrantyClaimReadService: the displayed customer comes from the original booking.
      .leftJoin('users', 'customer', 'customer.id = booking.customer_id');
    if (query.status) qb.andWhere('claim.status = :status', { status: query.status });
    if (query.unassigned) qb.andWhere('claim.technician_id IS NULL');
    else if (query.technicianId) qb.andWhere('claim.technician_id = :technicianId', { technicianId: query.technicianId });
    if (query.declineReview) qb.andWhere('claim.decline_review = :declineReview', { declineReview: query.declineReview });
    // What waits for a manager comes first (oldest first), then everything else, newest first.
    qb.addSelect(`CASE WHEN ${NEEDS_ACTION_SQL} THEN 1 ELSE 0 END`, 'needs_action');
    if (query.needsAction) qb.andWhere(NEEDS_ACTION_SQL);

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
    const [claims, total] = await qb
      .orderBy('needs_action', 'DESC')
      .addOrderBy('claim.submittedAt', query.needsAction ? 'ASC' : 'DESC')
      .addOrderBy('claim.id', 'DESC')
      .skip((page - 1) * limit)
      .take(limit)
      .getManyAndCount();
    return { data: await this.reader.toStaffViews(claims), total };
  }

  /**
   * Technicians a manager may hand a claim to: active, verified and taking jobs, offering the service, above the wallet
   * minimum, not the one holding it and not one who already declined it. Calendar clashes are checked when the customer
   * picks the new session.
   */
  async eligibleTechnicians(claimId?: string): Promise<{ id: string; fullName: string; reason?: string; averageRating?: number | null; openClaims?: number }[]> {
    const claim = claimId ? await this.claimRepo.findOne({ where: { id: claimId } }) : null;
    const booking = claim
      ? await this.claimRepo.manager.query(
        `SELECT b.service_id AS "serviceId" FROM service_orders o JOIN bookings b ON b.id = o.booking_id WHERE o.id = $1`, [claim.serviceOrderId],
      ) as Array<{ serviceId: string }>
      : [];
    const minimum = await this.claimRepo.manager.query(`SELECT value FROM system_configs WHERE key = 'wallet.minimum_balance'`) as Array<{ value: string }>;
    const rows = await this.claimRepo.manager.query(
      `SELECT u.id, u.full_name AS "fullName", p.average_rating::float AS "averageRating",
              (SELECT count(*)::int FROM warranty_claims wc WHERE wc.technician_id = u.id AND wc.status NOT IN ('resolved', 'rejected')) AS "openClaims"
         FROM users u
         JOIN technician_profiles p ON p.user_id = u.id AND p.verification_status = 'verified' AND p.is_available
              AND (p.work_suspended_until IS NULL OR p.work_suspended_until < now())
         JOIN wallets w ON w.technician_id = u.id AND w.balance >= $1
        WHERE u.role = 'technician' AND u.status = 'active' AND u.is_active
          AND ($2::uuid IS NULL OR EXISTS (SELECT 1 FROM technician_skills s WHERE s.technician_id = p.id AND s.service_id = $2::uuid AND s.is_active AND s.verification_status = 'verified'))
          AND ($3::uuid IS NULL OR u.id <> $3::uuid)
          AND ($4::uuid IS NULL OR u.id <> $4::uuid)
          AND ($6::uuid IS NULL OR NOT EXISTS (SELECT 1 FROM warranty_handovers h WHERE h.warranty_claim_id = $6::uuid AND (h.from_technician_id = u.id OR h.to_technician_id = u.id)))
          -- V3 C02: a technician who stopped cooperating gets no other technician's claim; the order's own technician still may.
          AND (NOT EXISTS (SELECT 1 FROM technician_cooperations tc WHERE tc.technician_id = u.id AND tc.state = 'EXITED')
            OR ($5::uuid IS NOT NULL AND EXISTS (SELECT 1 FROM technician_assignments ta WHERE ta.service_order_id = $5::uuid AND ta.technician_id = u.id)))
        ORDER BY u.full_name ASC LIMIT 200`,
      [Number(minimum[0]?.value ?? 200000), booking[0]?.serviceId ?? null, claim?.technicianId ?? null, claim?.declinedByTechnicianId ?? null, claim?.serviceOrderId ?? null, claim?.id ?? null],
    ) as Array<{ id: string; fullName: string; averageRating: number | null; openClaims: number }>;
    return rows;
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
    let advance = 0;

    await this.claimRepo.manager.transaction(async (tx) => {
      // V3 C02: the chosen technician's User row is locked (shared) before the check, so an exit confirmation
      // (User FOR UPDATE) and this assignment serialize. Only a claim of another technician's order is refused.
      await tx.getRepository(User).findOne({ where: { id: technician.id }, lock: { mode: 'pessimistic_read' } });
      const exited = await tx.query(
        `SELECT 1 FROM technician_cooperations tc WHERE tc.technician_id = $1 AND tc.state = 'EXITED'
           AND NOT EXISTS (SELECT 1 FROM technician_assignments ta WHERE ta.service_order_id = $2 AND ta.technician_id = $1)`,
        [technician.id, claim.serviceOrderId],
      ) as unknown[];
      if (exited?.length) {
        throw new BusinessException(ErrorCodes.TECHNICIAN_COOPERATION_EXITED, 'Kỹ thuật viên đã dừng hợp tác với FixHome, không nhận yêu cầu bảo hành mới.');
      }
      const updated = await tx.getRepository(WarrantyClaim).update(
        // technicianId is part of the guard: two managers assigning at once must not both pass on a stale holder.
        { id: claim.id, status: claim.status, technicianId: claim.technicianId ?? IsNull() },
        {
          technicianId: technician.id, status: WarrantyClaimStatus.SUBMITTED, lastReminderAt: null, techRemindedAt: null,
          unfixableReportedAt: null, unfixableNote: null, unfixableEvidenceRefs: null,
          // The new technician starts clean: no flag of the previous one (decline review, no-show) and no customer answer.
          declineReview: null, declineReasonCode: null, declinedByTechnicianId: null, noShowFlaggedAt: null,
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
    });
    await this.audit(manager, 'WARRANTY_CLAIM_ASSIGNED', claim, { technicianId: previousTechnicianId }, { technicianId: technician.id, advance, justified });
    await this.notifier.toUser(
      technician.id,
      'Bạn được giao một yêu cầu bảo hành',
      claim.preferredSlot
        ? 'Quản lý dịch vụ đã giao yêu cầu bảo hành cho bạn. Khách sẽ chọn lại buổi hẹn; bạn nhận được khi khách chọn xong.'
        : 'Quản lý dịch vụ đã giao yêu cầu bảo hành cho bạn. Vui lòng nhận và hẹn lịch kiểm tra.',
      'WARRANTY_INSPECTION_ASSIGNED',
      claim.serviceOrderId, claim.id,
    );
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
      if (!covered) await this.cost.payReplacement(tx, claim, 'visit');
    });

    await this.audit(manager, 'WARRANTY_PROPOSAL_APPROVED', claim, { proposed }, { final, reasonCode, overridden: final !== proposed, overrideReason: dto.overrideReason ?? null });
    if (covered) {
      await this.notifier.toUser(claim.technicianId, 'Yêu cầu bảo hành đã được duyệt', claim.handoverCount >= 1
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
    if (claim.declineReview !== 'pending') throw conflict('Không có từ chối hoặc vắng mặt nào đang chờ xét.');
    // A claim already closed or finished has nobody left to judge (and no technician to penalise).
    if (![WarrantyClaimStatus.SUBMITTED, WarrantyClaimStatus.ACCEPTED, WarrantyClaimStatus.INSPECTED, WarrantyClaimStatus.IN_PROGRESS].includes(claim.status)) {
      throw conflict('Yêu cầu bảo hành không ở bước phù hợp để thực hiện thao tác này.');
    }
    const cause = claim.declineReasonCode === 'no_show' ? 'no_show' : 'decline';
    // A justified reason sends the customer back to pick a new session with the same technician (no penalty, not counted
    // as the customer's reschedule). A silent technician who is excused simply keeps the claim.
    const newSlot = dto.valid && claim.declineReasonCode !== 'no_response' && claim.technicianId === claim.declinedByTechnicianId
      && (claim.status === WarrantyClaimStatus.SUBMITTED || claim.status === WarrantyClaimStatus.ACCEPTED);
    await this.dataSource.transaction(async (tx) => {
      const updated = await tx.getRepository(WarrantyClaim).update(
        { id: claim.id, declineReview: 'pending' },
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

    const orders = await query<{ technician_id: string; orders: string }>(
      `SELECT a.technician_id, COUNT(DISTINCT wc.service_order_id) AS orders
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
              COUNT(*) FILTER (WHERE customer_response = 'disputed') AS disputed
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
    const claimsById = new Map(claims.map((row) => [row.technician_id, row]));
    const declinesById = new Map(declines.map((row) => [row.technician_id, Number(row.declines)]));

    return ids
      .map((id) => {
        const c = claimsById.get(id);
        const ordersWithWarranty = ordersById.get(id) ?? 0;
        const claimCount = Number(c?.claims ?? 0);
        const covered = Number(c?.covered ?? 0);
        const notCovered = Number(c?.not_covered ?? 0);
        const decided = Number(c?.decided ?? 0);
        const overridden = Number(c?.overridden ?? 0);
        const disputed = Number(c?.disputed ?? 0);
        const declineCount = declinesById.get(id) ?? 0;
        return {
          technicianId: id,
          fullName: nameById.get(id) ?? '',
          ordersWithWarranty,
          claims: claimCount,
          claimRate: ratio(claimCount, ordersWithWarranty),
          covered,
          notCovered,
          notCoveredRate: ratio(notCovered, decided),
          overridden,
          overriddenRate: ratio(overridden, decided),
          disputed,
          disputedRate: ratio(disputed, notCovered),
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
