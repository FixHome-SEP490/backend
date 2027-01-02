import { slotWindow } from '../bookings/booking-slots';
import { Injectable, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { BusinessException } from '../../common/exceptions/business.exception';
import { ErrorCodes } from '../../shared/constants/error-codes';
import {
  WarrantyClaimStatus,
  WarrantyCustomerPrompt,
  WarrantyInspectionResult,
  WarrantyVisitStatus,
} from '../../shared/enums';
import { resolveCoveredLines } from './warranty-covered-lines';
import { OrderPartDeclaration } from './entities/order-part-declaration.entity';
import { serialMatches, type PartCheck } from './part-records';
import { PartDeclarationStatus } from '../../shared/enums';
import {
  AcceptWarrantyClaimDto,
  CheckInWarrantyVisitDto,
  CompleteWarrantyReServiceDto,
  ProposeWarrantyInspectionDto,
  ReportWarrantyUnavailableDto,
  ReportWarrantyUnfixableDto,
  StaffWarrantyClaimDto,
} from './dto/warranty-claim.dto';
import { SYSTEM_FLAGS } from './warranty-claim.mapper';
import { WarrantyClaim } from './entities/warranty-claim.entity';
import { WarrantyVisit } from './entities/warranty-visit.entity';
import { WarrantyClaimReadService } from './warranty-claim-read.service';
import { WORK_PAID_TO_OTHER_MANAGER_NOTICE, WORK_PAID_TO_OTHER_NOTICE, WarrantyCostService, tellPayoutWithheld } from './warranty-cost.service';
import { WarrantyNotifier } from './warranty-notifier.service';
import { WarrantyVisitProofService } from './warranty-visit-proof.service';
import type { OrderActor } from './order-access';

const conflict = (message: string) => new BusinessException(ErrorCodes.CONFLICT, message);
const invalid = (message: string) => new BusinessException(ErrorCodes.VALIDATION_FAILED, message);

/**
 * Commands the technician assigned to a claim can run. Every conclusion is only a
 * proposal: the service manager approves it before the customer sees anything.
 */
@Injectable()
export class WarrantyClaimsTechnicianService {
  constructor(
    @InjectRepository(WarrantyClaim) private readonly claimRepo: Repository<WarrantyClaim>,
    @InjectRepository(WarrantyVisit) private readonly visitRepo: Repository<WarrantyVisit>,
    private readonly reader: WarrantyClaimReadService,
    private readonly notifier: WarrantyNotifier,
    private readonly proof: WarrantyVisitProofService,
    @Optional() private readonly cost?: WarrantyCostService,
  ) {}

  /** Newest first; without paging the first 100 as before (the app reads it that way). */
  async listMine(technician: OrderActor, status?: WarrantyClaimStatus, page = 1, pageSize = 100): Promise<{ items: StaffWarrantyClaimDto[]; total: number }> {
    const [claims, total] = await this.claimRepo.findAndCount({
      where: { technicianId: technician.id, ...(status ? { status } : {}) },
      relations: ['technician'],
      order: { submittedAt: 'DESC' },
      skip: (page - 1) * pageSize,
      take: pageSize,
    });
    return { items: await this.reader.toStaffViews(claims, { hideFaceSimilarity: true }), total };
  }

  /** One claim of mine; a claim handed back or assigned to someone else is simply not found. */
  async getMine(claimId: string, technician: OrderActor): Promise<StaffWarrantyClaimDto> {
    const claim = await this.claimRepo.findOne({ where: { id: claimId, technicianId: technician.id }, relations: ['technician'] });
    if (!claim) {
      // A technician the claim was handed away from still reads it (and what it cost him), but no longer acts on it or reads the customer's phone.
      const past = await this.claimRepo.findOne({ where: { id: claimId }, relations: ['technician'] });
      const held = past ? await this.claimRepo.manager.query(`SELECT 1 FROM warranty_handovers WHERE warranty_claim_id = $1 AND from_technician_id = $2 LIMIT 1`, [claimId, technician.id]) as unknown[] : [];
      if (!past || !held.length) throw new BusinessException(ErrorCodes.NOT_FOUND, 'Không tìm thấy yêu cầu bảo hành.');
      const [view] = await this.reader.toStaffViews([past], { hideFaceSimilarity: true, formerTechnician: true });
      return { ...view, reassignedAway: true };
    }
    const [view] = await this.reader.toStaffViews([claim], { hideFaceSimilarity: true });
    return view;
  }

  async accept(claimId: string, dto: AcceptWarrantyClaimDto, technician: OrderActor): Promise<StaffWarrantyClaimDto> {
    const claim = await this.ownClaim(claimId, technician.id, WarrantyClaimStatus.SUBMITTED);
    if (claim.customerSlotRequired) throw conflict('Đang chờ khách hàng chọn buổi hẹn mới.');
    // A reason the technician gave is still being judged: he cannot take the claim and have the visit cancelled again.
    if (claim.declineReview === 'pending' && claim.declineReasonCode && !SYSTEM_FLAGS.has(claim.declineReasonCode)) {
      throw conflict('Bạn đã báo lý do, đang chờ quản lý xem xét.');
    }
    if (claim.preferredSlot && sessionPassed(claim)) {
      // Nobody can accept a session that is over: the customer is asked to pick again instead of the claim waiting for an escalation.
      const flagged = await this.claimRepo.update(
        { id: claim.id, status: WarrantyClaimStatus.SUBMITTED, customerSlotRequired: false },
        { customerSlotRequired: true, awaitingSince: new Date(), lastReminderAt: null, preferredDate: null, preferredSlot: null },
      );
      if (flagged.affected === 1) {
        await this.notifier.toUser(claim.customerId, 'Bạn cần chọn lại buổi hẹn bảo hành', 'Buổi hẹn bạn chọn đã qua. Vui lòng chọn buổi hẹn mới, không tính vào lượt đổi lịch của bạn.', 'WARRANTY_SLOT_REQUIRED', claim.serviceOrderId, claim.id);
      }
      throw conflict('Khung giờ khách chọn đã qua. Khách sẽ chọn lại buổi hẹn, bạn nhận được khi khách chọn xong.');
    }
    // The customer chose the session from the technician's free calendar; the technician only confirms it.
    const scheduledAt = claim.preferredSlot ? chosenSession(claim) : futureTime(dto.scheduledAt ?? '');
    const proofRequired = this.proof.enforced;
    if (proofRequired) {
      const site = await this.proof.siteOf(claim.serviceOrderId);
      if (!site) throw conflict('Địa chỉ sửa chữa chưa có tọa độ xác thực.');
    }
    await this.claimRepo.manager.transaction(async (manager) => {
      const updated = await manager
        .getRepository(WarrantyClaim)
        .update(
          { id: claim.id, status: WarrantyClaimStatus.SUBMITTED, technicianId: technician.id },
          { status: WarrantyClaimStatus.ACCEPTED },
        );
      if (updated.affected !== 1) throw conflict('Yêu cầu bảo hành đã được xử lý.');
      const visits = manager.getRepository(WarrantyVisit);
      await visits.save(
        visits.create({
          warrantyClaimId: claim.id,
          technicianId: technician.id,
          status: WarrantyVisitStatus.SCHEDULED,
          scheduledAt,
          proofRequired,
        }),
      );
    });
    await this.notifier.toUser(
      claim.customerId,
      'Kỹ thuật viên đã nhận yêu cầu bảo hành',
      claim.preferredSlot
        ? `Kỹ thuật viên đã nhận yêu cầu và sẽ đến kiểm tra trong buổi bạn chọn (${slotLabel(claim)}).`
        : `Kỹ thuật viên hẹn kiểm tra lúc ${scheduledAt.toLocaleString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh', hour12: false })}.`,
      'WARRANTY_CLAIM_ACCEPTED',
      claim.serviceOrderId, claim.id,
    );
    return this.viewOf(claim.id);
  }

  /**
   * The technician cannot come (busy, sick, on leave): say why. A manager judges the reason; nothing
   * changes for the customer until then. Possible before the technician sets out for the visit.
   */
  async reportUnavailable(claimId: string, dto: ReportWarrantyUnavailableDto, technician: OrderActor): Promise<StaffWarrantyClaimDto> {
    const claim = await this.claimRepo.findOne({ where: { id: claimId } });
    if (!claim || claim.technicianId !== technician.id) {
      throw new BusinessException(ErrorCodes.NOT_FOUND, 'Không tìm thấy yêu cầu bảo hành.');
    }
    if (claim.status !== WarrantyClaimStatus.SUBMITTED && claim.status !== WarrantyClaimStatus.ACCEPTED) {
      throw conflict('Yêu cầu bảo hành không ở bước phù hợp để thực hiện thao tác này.');
    }
    if (claim.customerSlotRequired) throw conflict('Đang chờ khách hàng chọn buổi hẹn mới.');
    if (claim.declineReview === 'pending' && claim.declineReasonCode && !SYSTEM_FLAGS.has(claim.declineReasonCode)) {
      throw conflict('Bạn đã báo lý do, đang chờ quản lý xem xét.');
    }
    const note = dto.note.trim();
    if (note.length < 10 || !dto.evidenceRefs.length) throw invalid('Cần mô tả lý do và đính kèm ít nhất một ảnh hoặc giấy tờ làm bằng chứng.');
    if (claim.status === WarrantyClaimStatus.ACCEPTED) {
      const visit = await this.latestVisit(claim.id, technician.id, [WarrantyVisitStatus.SCHEDULED]);
      if (visit.enRouteAt) throw conflict('Bạn đã xuất phát, không thể báo không đến được.');
    }
    const updated = await this.claimRepo.update(
      { id: claim.id, status: claim.status, technicianId: technician.id },
      { declinedByTechnicianId: technician.id, declineReasonCode: dto.reason, declineNote: note, declineEvidenceRefs: dto.evidenceRefs, declinedAt: new Date(), declineReview: 'pending', lastReminderAt: null },
    );
    if (updated.affected !== 1) throw conflict('Yêu cầu bảo hành đã được xử lý.');
    await this.notifier.toManagers(
      'Kỹ thuật viên báo không đến được',
      'Kỹ thuật viên báo chưa thể thực hiện yêu cầu bảo hành. Vui lòng xem lý do và quyết định.',
      'WARRANTY_TECHNICIAN_UNAVAILABLE',
      claim.serviceOrderId, claim.id,
    );
    return this.viewOf(claim.id);
  }

  /**
   * The item cannot be fixed (PO 21/12/2026): say why. Nothing is refunded; the manager hands the claim to another
   * technician first, and refunds only when that one cannot fix it either.
   */
  async reportUnfixable(claimId: string, dto: ReportWarrantyUnfixableDto, technician: OrderActor): Promise<StaffWarrantyClaimDto> {
    const claim = await this.claimRepo.findOne({ where: { id: claimId } });
    if (!claim || claim.technicianId !== technician.id) throw new BusinessException(ErrorCodes.NOT_FOUND, 'Không tìm thấy yêu cầu bảo hành.');
    if (claim.status !== WarrantyClaimStatus.INSPECTED && claim.status !== WarrantyClaimStatus.IN_PROGRESS) {
      throw conflict('Chỉ báo không khắc phục được sau khi đã kiểm tra.');
    }
    if (claim.unfixableReportedAt) throw conflict('Bạn đã báo, đang chờ quản lý xử lý.');
    const note = dto.note.trim();
    if (note.length < 10 || !dto.evidenceRefs.length) throw invalid('Cần mô tả lý do và đính kèm ít nhất một ảnh.');
    const updated = await this.claimRepo.update(
      { id: claim.id, status: claim.status, technicianId: technician.id },
      { unfixableReportedAt: new Date(), unfixableNote: note, unfixableEvidenceRefs: dto.evidenceRefs },
    );
    if (updated.affected !== 1) throw conflict('Yêu cầu bảo hành đã được xử lý.');
    await this.notifier.toUser(
      claim.customerId, 'Kỹ thuật viên báo chưa khắc phục được',
      'FixHome sẽ giao kỹ thuật viên khác hoặc liên hệ bạn. Bạn chưa cần làm gì thêm.', 'WARRANTY_UNFIXABLE_REPORTED', claim.serviceOrderId, claim.id,
    );
    await this.notifier.toManagers(
      'Kỹ thuật viên báo không khắc phục được',
      'Kỹ thuật viên báo không khắc phục được yêu cầu bảo hành. Vui lòng giao cho kỹ thuật viên khác trước khi xét hoàn tiền.',
      'WARRANTY_TECHNICIAN_UNAVAILABLE',
      claim.serviceOrderId, claim.id,
    );
    return this.viewOf(claim.id);
  }

  /** The customer cannot make the agreed time: move it, as long as the technician has not checked in yet. */
  async reschedule(claimId: string, dto: AcceptWarrantyClaimDto, technician: OrderActor): Promise<StaffWarrantyClaimDto> {
    const scheduledAt = futureTime(dto.scheduledAt ?? '');
    const claim = await this.ownClaim(claimId, technician.id, WarrantyClaimStatus.ACCEPTED);
    if (claim.preferredSlot) throw conflict('Khách hàng chọn buổi hẹn, kỹ thuật viên không đổi lịch. Hãy từ chối nếu không đến được.');
    const visit = await this.latestVisit(claim.id, technician.id, [WarrantyVisitStatus.SCHEDULED]);
    const updated = await this.visitRepo.update({ id: visit.id, status: WarrantyVisitStatus.SCHEDULED }, { scheduledAt });
    if (updated.affected !== 1) throw conflict('Lượt kiểm tra đã bắt đầu, không thể đổi lịch.');
    await this.notifier.toUser(
      claim.customerId,
      'Lịch kiểm tra bảo hành đã đổi',
      `Kỹ thuật viên hẹn lại kiểm tra lúc ${scheduledAt.toLocaleString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh', hour12: false })}.`,
      'WARRANTY_VISIT_RESCHEDULED',
      claim.serviceOrderId, claim.id,
    );
    return this.viewOf(claim.id);
  }

  async checkIn(claimId: string, dto: CheckInWarrantyVisitDto, technician: OrderActor): Promise<StaffWarrantyClaimDto> {
    const claim = await this.ownClaim(claimId, technician.id, WarrantyClaimStatus.ACCEPTED);
    const visit = await this.latestVisit(claim.id, technician.id, [
      WarrantyVisitStatus.SCHEDULED,
      WarrantyVisitStatus.CHECKED_IN,
    ]);
    if (visit.proofRequired) {
      if (visit.status === WarrantyVisitStatus.SCHEDULED) {
        if (dto.lat === undefined || dto.lng === undefined || dto.accuracyMeters === undefined) {
          throw invalid('Cần vị trí GPS để xác nhận đã đến.');
        }
        await this.proof.recordArrival(visit, claim, {
          lat: dto.lat,
          lng: dto.lng,
          accuracyMeters: dto.accuracyMeters,
          deviceInfo: dto.deviceInfo ? { device: dto.deviceInfo } : undefined,
        });
      }
      return this.viewOf(claim.id);
    }
    if (visit.status === WarrantyVisitStatus.SCHEDULED) {
      await this.visitRepo.update(
        { id: visit.id, status: WarrantyVisitStatus.SCHEDULED },
        {
          status: WarrantyVisitStatus.CHECKED_IN,
          checkedInAt: new Date(),
          checkInLat: dto.lat !== undefined ? String(dto.lat) : null,
          checkInLng: dto.lng !== undefined ? String(dto.lng) : null,
        },
      );
    }
    return this.viewOf(claim.id);
  }

  async propose(claimId: string, dto: ProposeWarrantyInspectionDto, technician: OrderActor): Promise<StaffWarrantyClaimDto> {
    const claim = await this.ownClaim(claimId, technician.id, WarrantyClaimStatus.ACCEPTED);
    const visit = await this.latestVisit(claim.id, technician.id, [WarrantyVisitStatus.CHECKED_IN]);
    await this.proof.assertReadyForProposal(visit, dto.result);
    const notCovered = dto.result === WarrantyInspectionResult.NOT_COVERED;
    // "Not covered" ends the claim: the reason always needs a photo, whether or not the visit has field proof.
    if (notCovered && !dto.evidenceRefs?.length) {
      throw invalid('Cần ít nhất một ảnh hoặc video làm bằng chứng khi kết luận không bảo hành.');
    }
    // The customer only asked for a warranty; the technician now says which lines are faulty (and so what the claim is worth).
    const lines = await resolveCoveredLines(this.claimRepo.manager, claim, dto);
    const partChecks = await this.partChecksOf(claim.serviceOrderId, dto);
    const faultyPartIds = await this.faultyPartsOf(claim.serviceOrderId, dto);
    const lineFindings = this.lineFindingsOf(dto, faultyPartIds);

    // A covered conclusion costs FixHome nothing (warranty is labour, done by the technician; parts are not warranted by FixHome: the technician bears them unless the claim was handed over): the service manager has nothing to approve, so the claim goes straight to the re-service. Late claims still need a manager.
    // (resolveCoveredLines already refused lines that are voided or were out of warranty when the claim was filed.)
    const auto = !notCovered && !claim.submittedAfterExpiry;

    await this.claimRepo.manager.transaction(async (manager) => {
      const updated = await manager
        .getRepository(WarrantyClaim)
        .update(
          { id: claim.id, status: WarrantyClaimStatus.ACCEPTED, technicianId: technician.id },
          auto
            ? {
                status: WarrantyClaimStatus.IN_PROGRESS,
                awaitingPrompt: null,
                awaitingSince: null,
                customerResponse: null,
                customerRespondedAt: null,
                coveredCoverageIds: lines.coverageIds,
                finalResult: dto.result,
                finalReasonCode: null,
                smOverrodeProposal: false,
                reviewedByManagerId: null,
                reviewedAt: new Date(),
              }
            : { status: WarrantyClaimStatus.INSPECTED, coveredCoverageIds: lines.coverageIds.length ? lines.coverageIds : null },
        );
      if (updated.affected !== 1) throw conflict('Yêu cầu bảo hành đã được xử lý.');
      await manager.getRepository(WarrantyVisit).update(
        { id: visit.id, status: WarrantyVisitStatus.CHECKED_IN },
        {
          status: WarrantyVisitStatus.INSPECTED,
          proposedResult: dto.result,
          notCoveredReasonCode: notCovered ? (dto.notCoveredReasonCode ?? null) : null,
          findings: dto.findings ?? (lineFindings ?? []).map((f) => f.reason).join('\n').slice(0, 2000),
          evidenceRefs: dto.evidenceRefs?.length ? dto.evidenceRefs : null,
          faultyPartIds,
          lineFindings,
          partChecks,
        },
      );
    });
    if (auto) {
      // The work starts now with nobody approving it: the one who holds the claim must know whether a payout is still left for him.
      const alreadyPaid = await this.cost?.workPaidToOther(claim, this.claimRepo.manager) ?? false;
      if (alreadyPaid) {
        await this.notifier.toUser(claim.technicianId, 'Yêu cầu bảo hành được tự động duyệt', WORK_PAID_TO_OTHER_NOTICE, 'WARRANTY_APPROVED', claim.serviceOrderId, claim.id);
      }
      await this.notifier.toManagers(
        'Yêu cầu bảo hành được tự động duyệt',
        `Kỹ thuật viên kết luận thuộc phạm vi bảo hành: sửa lại miễn phí, không cần duyệt. Xem lại khi cần.${alreadyPaid ? ` ${WORK_PAID_TO_OTHER_MANAGER_NOTICE}` : ''}`,
        'WARRANTY_AUTO_APPROVED',
        claim.serviceOrderId, claim.id,
      );
      await this.notifier.toUser(
        claim.customerId,
        'Yêu cầu bảo hành được chấp nhận',
        'Kỹ thuật viên sẽ thực hiện bảo hành miễn phí cho bạn.',
        'WARRANTY_DECISION_MADE',
        claim.serviceOrderId, claim.id,
      );
    } else {
      await this.notifier.toManagers(
        'Có đề xuất kết luận bảo hành cần duyệt',
        'Kỹ thuật viên đã kiểm tra và gửi đề xuất kết luận. Vui lòng xem xét.',
        'WARRANTY_PROPOSAL_READY',
        claim.serviceOrderId, claim.id,
      );
      await this.notifier.toUser(
        claim.customerId, 'Kỹ thuật viên đã kiểm tra xong',
        'Quản lý dịch vụ đang duyệt kết luận. Bạn sẽ được thông báo ngay khi có kết quả.', 'WARRANTY_DECISION_MADE', claim.serviceOrderId, claim.id,
      );
    }
    return this.viewOf(claim.id);
  }

  async complete(claimId: string, dto: CompleteWarrantyReServiceDto, technician: OrderActor): Promise<StaffWarrantyClaimDto> {
    const claim = await this.ownClaim(claimId, technician.id, WarrantyClaimStatus.IN_PROGRESS);
    // Reported as unfixable: the manager hands it to another technician first. Completing now would leave nobody able to.
    if (claim.unfixableReportedAt) throw conflict('Bạn đã báo không khắc phục được, hãy chờ quản lý giao kỹ thuật viên khác.');
    const visit = await this.latestVisit(claim.id, technician.id, [WarrantyVisitStatus.INSPECTED]);
    await this.proof.assertReadyForCompletion(visit);
    await this.assertFaultyPartsReplaced(claim.serviceOrderId, visit);
    const lineCompletions = this.lineCompletionsOf(dto, visit);

    const payout = { withheld: 0 };
    await this.claimRepo.manager.transaction(async (manager) => {
      const updated = await manager.getRepository(WarrantyClaim).update(
        { id: claim.id, status: WarrantyClaimStatus.IN_PROGRESS, technicianId: technician.id },
        {
          status: WarrantyClaimStatus.AWAITING_CUSTOMER,
          awaitingSince: new Date(),
          awaitingPrompt: WarrantyCustomerPrompt.COMPLETION,
          customerResponse: null,
          customerRespondedAt: null,
        },
      );
      if (updated.affected !== 1) throw conflict('Yêu cầu bảo hành đã được xử lý.');
      // A claim handed over to this technician: FixHome pays the labour (the original technician was charged the advance).
      await this.cost?.payReplacement(manager, claim, 'work', payout);
      await manager.getRepository(WarrantyVisit).update(
        { id: visit.id, status: WarrantyVisitStatus.INSPECTED },
        {
          status: WarrantyVisitStatus.COMPLETED,
          reServiceNotes: dto.notes ?? (lineCompletions ?? []).map((c) => c.notes).join('\n').slice(0, 2000),
          lineCompletions,
          reServiceEvidenceRefs: dto.evidenceRefs?.length ? dto.evidenceRefs : null,
          completedAt: new Date(),
        },
      );
    });
    await this.proof.recordCompletionPosition(visit, claim, dto);
    await tellPayoutWithheld(this.notifier, claim, payout.withheld);
    await this.notifier.toUser(
      claim.customerId,
      'Vui lòng xác nhận bảo hành đã hoàn tất',
      'Kỹ thuật viên báo đã xử lý xong. Hãy kiểm tra và xác nhận.',
      'WARRANTY_CUSTOMER_RESPONSE_NEEDED',
      claim.serviceOrderId, claim.id,
    );
    return this.viewOf(claim.id);
  }

  /** Every labour line named faulty at the conclusion needs what was redone and its photos; nothing else may carry one. */
  private lineCompletionsOf(dto: CompleteWarrantyReServiceDto, visit: WarrantyVisit): WarrantyVisit['lineCompletions'] {
    const need = (visit.lineFindings ?? []).filter((f) => f.kind === 'labor').map((f) => f.id);
    const given = dto.lineCompletions ?? [];
    const ids = given.map((c) => c.id);
    if (ids.length !== need.length || new Set(ids).size !== ids.length || ids.some((id) => !need.includes(id))) {
      throw invalid(need.length ? 'Mỗi hạng mục công bị lỗi cần ghi đã làm lại gì và có ảnh sau bảo hành riêng.' : 'Lượt này không có hạng mục công cần ghi hoàn tất riêng.');
    }
    return need.length ? given.map((c) => ({ id: c.id, notes: c.notes, evidenceRefs: c.evidenceRefs })) : null;
  }

  /** 404 for a claim that is not the caller's, 409 when it is in the wrong state. */
  private async ownClaim(claimId: string, technicianId: string, expected: WarrantyClaimStatus): Promise<WarrantyClaim> {
    const claim = await this.claimRepo.findOne({ where: { id: claimId } });
    if (!claim || claim.technicianId !== technicianId) {
      throw new BusinessException(ErrorCodes.NOT_FOUND, 'Không tìm thấy yêu cầu bảo hành.');
    }
    if (claim.status !== expected) {
      throw conflict('Yêu cầu bảo hành không ở bước phù hợp để thực hiện thao tác này.');
    }
    return claim;
  }

  private async latestVisit(claimId: string, technicianId: string, statuses: WarrantyVisitStatus[]): Promise<WarrantyVisit> {
    const visits = await this.visitRepo.find({
      where: { warrantyClaimId: claimId, technicianId },
      order: { createdAt: 'DESC' },
    });
    const visit = visits.find((v) => statuses.includes(v.status));
    if (!visit) throw conflict('Lượt kiểm tra chưa ở bước phù hợp. Hãy xác nhận đã đến nơi trước.');
    return visit;
  }

  /** Every part installed on the original job must be checked: seal and serial are what tells a fault in the work from someone else's hands. */
  private async partChecksOf(orderId: string, dto: ProposeWarrantyInspectionDto): Promise<PartCheck[] | null> {
    const installed = await this.claimRepo.manager.find(OrderPartDeclaration, { where: { serviceOrderId: orderId, status: PartDeclarationStatus.INSTALLED } });
    const given = dto.partChecks ?? [];
    const ids = new Set(installed.map((d) => d.id));
    if (!installed.length) {
      if (given.length) throw invalid('Đơn này không có linh kiện đã lắp để kiểm tra.');
      return null;
    }
    if (given.length !== ids.size || new Set(given.map((c) => c.declarationId)).size !== ids.size || given.some((c) => !ids.has(c.declarationId))) {
      throw invalid('Cần kiểm tra tem và serial của tất cả linh kiện đã lắp trong đơn gốc.');
    }
    return given.map((c) => {
      const decl = installed.find((d) => d.id === c.declarationId)!;
      return { declarationId: c.declarationId, sealStatus: c.sealStatus, observedSerial: c.observedSerial?.trim() || null, serialMatches: serialMatches(decl, c.observedSerial), photoRef: c.photoRef };
    });
  }

  /**
   * Each labour line and each part the technician names as faulty needs its own reason and photos (PO 23/12/2026); nothing
   * else may carry one. A conclusion that names no line (older flow) keeps the single shared finding.
   */
  private lineFindingsOf(dto: ProposeWarrantyInspectionDto, faultyPartIds: string[] | null): WarrantyVisit['lineFindings'] {
    const given = dto.lineFindings ?? [];
    if (dto.result === WarrantyInspectionResult.NOT_COVERED) {
      if (given.length) throw invalid('Kết luận không bảo hành không kèm lý do theo từng hạng mục.');
      return null;
    }
    const need = [...(dto.coveredCoverageIds ?? []).map((id) => `labor:${id}`), ...(faultyPartIds ?? []).map((id) => `part:${id}`)];
    if (!need.length) return null;
    // An older client has no per-line form and sends none: say so, rather than blame the data.
    if (dto.lineFindings === undefined) throw invalid('Ứng dụng của bạn chưa hỗ trợ ghi lý do theo từng hạng mục. Hãy cập nhật ứng dụng FixHome lên bản mới nhất.');
    const keys = given.map((f) => `${f.kind}:${f.id}`);
    if (keys.length !== need.length || new Set(keys).size !== keys.length || keys.some((k) => !need.includes(k))) {
      throw invalid('Mỗi hạng mục công và linh kiện bị lỗi cần có lý do và ảnh bằng chứng riêng.');
    }
    return given.map((f, index) => ({ kind: f.kind, id: f.id, reason: f.reason, evidenceRefs: lineFindingPhotos(f, index + 1) }));
  }

  /** The parts the technician found faulty: each an installed part record of the original job, named once. */
  private async faultyPartsOf(orderId: string, dto: ProposeWarrantyInspectionDto): Promise<string[] | null> {
    const ids = dto.faultyPartIds ?? [];
    if (dto.result === WarrantyInspectionResult.NOT_COVERED) {
      if (ids.length) throw invalid('Kết luận không bảo hành không kèm linh kiện lỗi.');
      return null;
    }
    if (dto.result === WarrantyInspectionResult.COVERED_PART && !ids.length) {
      throw invalid('Kết luận lỗi linh kiện cần chọn ít nhất một linh kiện bị lỗi.');
    }
    if (!ids.length) return null;
    if (new Set(ids).size !== ids.length) throw invalid('Linh kiện bị lỗi chọn trùng nhau.');
    const installed = await this.claimRepo.manager.find(OrderPartDeclaration, { where: { id: In(ids), serviceOrderId: orderId, status: PartDeclarationStatus.INSTALLED }, select: { id: true } });
    if (installed.length !== ids.length) throw invalid('Linh kiện bị lỗi phải là linh kiện đã lắp của đơn gốc.');
    return ids;
  }

  /** A faulty part is done with only once a new part record has taken its place (the old record turns replaced). */
  private async assertFaultyPartsReplaced(orderId: string, visit: WarrantyVisit): Promise<void> {
    const ids = visit.faultyPartIds ?? [];
    if (!ids.length) return;
    const replaced = await this.claimRepo.manager.find(OrderPartDeclaration, { where: { id: In(ids), serviceOrderId: orderId, status: PartDeclarationStatus.REPLACED }, select: { id: true } });
    const done = new Set(replaced.map((d) => d.id));
    const missing = ids.filter((id) => !done.has(id));
    if (missing.length) {
      throw new BusinessException(ErrorCodes.PART_RECORD_INCOMPLETE, 'Cần ghi linh kiện mới thay cho linh kiện bị lỗi trước khi báo hoàn tất.', { faultyPartIds: missing });
    }
  }

  private async viewOf(claimId: string): Promise<StaffWarrantyClaimDto> {
    const claim = await this.claimRepo.findOneOrFail({ where: { id: claimId }, relations: ['technician'] });
    const [view] = await this.reader.toStaffViews([claim], { hideFaceSimilarity: true });
    return view;
  }
}

/** Start of the session the customer chose, or ten minutes from now when it has already begun. */
function sessionPassed(claim: { preferredDate: string | null; preferredSlot: 'morning' | 'afternoon' | 'evening' | null }): boolean {
  const window = claim.preferredDate && claim.preferredSlot ? slotWindow(String(claim.preferredDate).slice(0, 10), claim.preferredSlot) : null;
  return !window || window.end.getTime() <= Date.now();
}

/** A photo that only exists on the technician's device is not evidence the server can show anyone. */
const DEVICE_ONLY_REF = /^(file|content|data|blob):/i;

/**
 * The photos of one faulty line (PO 23/12/2026). A labour line may have none; a part always needs 1 to 3. Whatever is sent
 * must be a real uploaded link, named once. The position tells the technician which row of the form to fix.
 */
export function lineFindingPhotos(line: { kind: 'labor' | 'part'; evidenceRefs?: string[] | null }, position: number): string[] {
  const refs = line.evidenceRefs ?? [];
  const what = line.kind === 'part' ? 'linh kiện' : 'hạng mục công';
  if (refs.length > 3) throw invalid(`Tối đa 3 ảnh cho ${what} thứ ${position}.`);
  if (refs.some((ref) => typeof ref !== 'string' || !ref.trim() || DEVICE_ONLY_REF.test(ref.trim()))) throw invalid(`Ảnh của ${what} thứ ${position} chưa hợp lệ, hãy tải ảnh lên trước khi gửi.`);
  if (new Set(refs).size !== refs.length) throw invalid(`Ảnh của ${what} thứ ${position} bị trùng.`);
  if (line.kind === 'part' && !refs.length) throw invalid(`Cần ít nhất một ảnh bằng chứng cho ${what} thứ ${position}.`);
  return refs;
}

const SLOT_NAMES = { morning: 'sáng', afternoon: 'chiều', evening: 'tối' } as const;
function slotLabel(claim: { preferredDate: string | null; preferredSlot: 'morning' | 'afternoon' | 'evening' | null }): string {
  const [y, m, d] = String(claim.preferredDate).slice(0, 10).split('-');
  return `${claim.preferredSlot ? SLOT_NAMES[claim.preferredSlot] : ''} ${d}/${m}/${y}`.trim();
}

function chosenSession(claim: { preferredDate: string | null; preferredSlot: 'morning' | 'afternoon' | 'evening' | null }): Date {
  const window = claim.preferredDate && claim.preferredSlot ? slotWindow(String(claim.preferredDate).slice(0, 10), claim.preferredSlot) : null;
  if (!window || window.end.getTime() <= Date.now()) throw conflict('Khung giờ khách chọn đã qua, khách cần chọn lại.');
  return new Date(Math.max(window.start.getTime(), Date.now() + 10 * 60_000));
}

function futureTime(value: string): Date {
  const at = new Date(value);
  if (!Number.isFinite(at.getTime()) || at.getTime() <= Date.now()) {
    throw new BusinessException(ErrorCodes.VALIDATION_FAILED, 'Lịch kiểm tra phải ở thời điểm sau hiện tại.');
  }
  return at;
}
