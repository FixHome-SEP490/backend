import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { DataSource, FindOptionsWhere, In, IsNull, LessThan, Not } from 'typeorm';
import { startBackgroundJob } from '../../common/background-job';
import {
  WARRANTY_CLAIM_ACTIVE_STATUSES,
  WarrantyClaimStatus,
  WarrantyCustomerPrompt,
  WarrantyStatus,
  WarrantyVisitStatus,
} from '../../shared/enums';
import { BusinessConfigService } from '../system-config/business-config.service';
import { WarrantyClaim } from './entities/warranty-claim.entity';
import { WarrantyVisit } from './entities/warranty-visit.entity';
import { FORMER_DECLINE_DUE_SQL, markFormerDeclinesReminded } from './warranty-former-decline';
import { WarrantyNotifier } from './warranty-notifier.service';

const BATCH = 20;
/**
 * A claim whose decline or no-show a manager has not yet judged is not chased again. One already judged (excused or not)
 * or never flagged is, otherwise a technician who keeps the claim would never be reminded again.
 */
const unflagged = <T extends FindOptionsWhere<WarrantyClaim>>(where: T): FindOptionsWhere<WarrantyClaim>[] => [
  { ...where, declineReview: IsNull() },
  { ...where, declineReview: In(['valid', 'invalid']) },
];
const HOUR_MS = 3_600_000;
// ponytail: fixed 7 days; make it a system_configs key if the ops team wants to tune it.
const REWORK_HOURS = 168;

/**
 * Deadlines of the warranty flow (PO 04/11/2026): a technician who does not answer or show is
 * handed to a manager, a silent customer closes the claim, and coverage past its date is marked
 * expired. Nothing here costs reputation by itself: a manager confirms first.
 */
@Injectable()
export class WarrantySweepService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(WarrantySweepService.name);
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly dataSource: DataSource,
    private readonly config: BusinessConfigService,
    private readonly notifier: WarrantyNotifier,
  ) {}

  onModuleInit(): void {
    this.timer = startBackgroundJob('warranty sweep', this.logger, async () => { await this.sweep(); });
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  /** One step failing never stops the others. */
  async sweep(now = new Date()): Promise<void> {
    const steps: Array<[string, (at: Date) => Promise<void>]> = [
      ['remind', (at) => this.sweepRemind(at)],
      ['unresponded', (at) => this.sweepUnresponded(at)],
      ['review overdue', (at) => this.sweepReviewOverdue(at)],
      ['former review overdue', (at) => this.sweepFormerReviewOverdue(at)],
      ['unassigned', (at) => this.sweepUnassigned(at)],
      ['stalled re-service', (at) => this.sweepStalled(at)],
      ['no-show', (at) => this.sweepNoShow(at)],
      ['customer silent', (at) => this.sweepCustomerSilent(at)],
      ['customer answer reminder', (at) => this.sweepCustomerAnswerReminder(at)],
      ['customer slot', (at) => this.sweepCustomerSlot(at)],
      ['expired coverage', (at) => this.sweepExpiredCoverage(at)],
    ];
    for (const [name, step] of steps) {
      try { await step(now); } catch (error) {
        this.logger.warn(`warranty sweep ${name} failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  private hours(key: string, fallback: number): Promise<number> {
    return this.config.getInt(key, fallback);
  }

  /** First nudge: the technician has not accepted after tech_remind_hours. Once per round. */
  async sweepRemind(now: Date): Promise<void> {
    const cutoff = new Date(now.getTime() - (await this.hours('warranty.tech_remind_hours', 12)) * HOUR_MS);
    const due = await this.dataSource.getRepository(WarrantyClaim).find({
      where: unflagged({
        status: WarrantyClaimStatus.SUBMITTED, technicianId: Not(IsNull()),
        customerSlotRequired: false, techRemindedAt: IsNull(), updatedAt: LessThan(cutoff),
      }),
      take: BATCH,
    });
    for (const { id } of due) {
      const claim = await this.dataSource.transaction(async (tx) => {
        const row = await tx.findOne(WarrantyClaim, { where: { id }, lock: { mode: 'pessimistic_write' } });
        if (!row || row.status !== WarrantyClaimStatus.SUBMITTED || !row.technicianId || row.declineReview === 'pending'
            || row.customerSlotRequired || row.techRemindedAt || row.updatedAt >= cutoff) return null;
        await tx.update(WarrantyClaim, row.id, { techRemindedAt: now });
        return row;
      });
      if (claim) {
        await this.notifier.toUser(
          claim.technicianId, 'Nhắc nhận yêu cầu bảo hành',
          'Bạn có yêu cầu bảo hành chưa nhận. Vui lòng nhận và xác nhận buổi hẹn, hoặc báo lý do nếu chưa thể thực hiện.',
          'WARRANTY_CLAIM_SUBMITTED', claim.serviceOrderId, claim.id,
        );
      }
    }
  }

  /** Still silent after tech_response_hours: a manager judges the silence once and may hand the claim over. */
  async sweepUnresponded(now: Date): Promise<void> {
    const response = await this.hours('warranty.tech_response_hours', 24);
    const remind = await this.hours('warranty.tech_remind_hours', 12);
    const cutoff = new Date(now.getTime() - response * HOUR_MS);
    // Counted from the reminder (which bumps updated_at); claims never reminded count from their last change.
    const sinceReminder = new Date(now.getTime() - Math.max(0, response - remind) * HOUR_MS);
    const base = { status: WarrantyClaimStatus.SUBMITTED, technicianId: Not(IsNull()), customerSlotRequired: false };
    const due = await this.dataSource.getRepository(WarrantyClaim).find({
      where: [
        ...unflagged({ ...base, techRemindedAt: LessThan(sinceReminder) }),
        ...unflagged({ ...base, techRemindedAt: IsNull(), updatedAt: LessThan(cutoff) }),
      ],
      take: BATCH,
    });
    for (const { id } of due) {
      const flagged = await this.dataSource.transaction(async (tx) => {
        const claim = await tx.findOne(WarrantyClaim, { where: { id }, lock: { mode: 'pessimistic_write' } });
        if (!claim || claim.status !== WarrantyClaimStatus.SUBMITTED || !claim.technicianId || claim.declineReview === 'pending' || claim.customerSlotRequired) return null;
        if (claim.techRemindedAt ? claim.techRemindedAt >= sinceReminder : claim.updatedAt >= cutoff) return null;
        await tx.update(WarrantyClaim, claim.id, {
          declinedByTechnicianId: claim.technicianId, declineReasonCode: 'no_response',
          declinedAt: now, declineReview: 'pending',
        });
        return claim;
      });
      if (flagged) {
        await this.notifier.toManagers(
          'Kỹ thuật viên chưa phản hồi bảo hành',
          'Kỹ thuật viên chưa nhận yêu cầu bảo hành đúng hạn. Vui lòng nhắc kỹ thuật viên và xem xét trách nhiệm.',
          'WARRANTY_REASSIGN_NEEDED', flagged.serviceOrderId, flagged.id,
        );
        await this.notifier.toUser(
          flagged.technicianId, 'Yêu cầu bảo hành đang chờ bạn',
          'Bạn chưa nhận yêu cầu bảo hành đã giao. Vui lòng nhận và hẹn lịch kiểm tra sớm.',
          'WARRANTY_CLAIM_SUBMITTED', flagged.serviceOrderId, flagged.id,
        );
      }
    }
  }

  /** A claim waiting for a technician is a customer waiting: remind managers once per round. */
  async sweepUnassigned(now: Date): Promise<void> {
    const cutoff = new Date(now.getTime() - (await this.hours('warranty.tech_response_hours', 24)) * HOUR_MS);
    const due = await this.dataSource.getRepository(WarrantyClaim).find({
      where: { status: WarrantyClaimStatus.SUBMITTED, technicianId: IsNull(), lastReminderAt: IsNull(), updatedAt: LessThan(cutoff) },
      take: BATCH,
    });
    for (const { id } of due) {
      const claim = await this.dataSource.transaction(async (tx) => {
        const row = await tx.findOne(WarrantyClaim, { where: { id }, lock: { mode: 'pessimistic_write' } });
        if (!row || row.status !== WarrantyClaimStatus.SUBMITTED || row.technicianId || row.lastReminderAt) return null;
        await tx.update(WarrantyClaim, row.id, { lastReminderAt: now });
        return row;
      });
      if (claim) {
        await this.notifier.toManagers(
          'Yêu cầu bảo hành chưa có kỹ thuật viên',
          'Một yêu cầu bảo hành đang chờ phân công kỹ thuật viên quá hạn.',
          'WARRANTY_REASSIGN_NEEDED', claim.serviceOrderId, claim.id,
        );
      }
    }
  }

  /** A reason or flag waits for a manager past unavailable_review_hours: remind the managers once. */
  async sweepReviewOverdue(now: Date): Promise<void> {
    const cutoff = new Date(now.getTime() - (await this.hours('warranty.unavailable_review_hours', 12)) * HOUR_MS);
    const due = await this.dataSource.getRepository(WarrantyClaim).find({
      where: { declineReview: 'pending', lastReminderAt: IsNull(), declinedAt: LessThan(cutoff) },
      take: BATCH,
    });
    for (const { id } of due) {
      const claim = await this.dataSource.transaction(async (tx) => {
        const row = await tx.findOne(WarrantyClaim, { where: { id }, lock: { mode: 'pessimistic_write' } });
        if (!row || row.declineReview !== 'pending' || row.lastReminderAt) return null;
        await tx.update(WarrantyClaim, row.id, { lastReminderAt: now });
        return row;
      });
      if (claim) {
        await this.notifier.toManagers(
          'Có yêu cầu bảo hành chờ xem xét quá hạn',
          'Một trường hợp kỹ thuật viên không đến được hoặc không phản hồi đang chờ bạn xem xét. Khách hàng đang chờ.',
          'WARRANTY_REASSIGN_NEEDED', claim.serviceOrderId, claim.id,
        );
      }
    }
  }

  /**
   * The same deadline for the reason of a technician the claim was handed away from, open or closed. Counted from when he gave
   * it, and remembered in the claim's history: writing it on the claim would move the current technician's clocks.
   */
  async sweepFormerReviewOverdue(now: Date): Promise<void> {
    const cutoff = new Date(now.getTime() - (await this.hours('warranty.unavailable_review_hours', 12)) * HOUR_MS);
    const due = await this.dataSource.query(FORMER_DECLINE_DUE_SQL, [cutoff, BATCH]) as Array<{ id: string }>;
    for (const { id } of due) {
      const claim = await this.dataSource.transaction(async (tx) => {
        const row = await tx.findOne(WarrantyClaim, { where: { id }, lock: { mode: 'pessimistic_write' } });
        return row && await markFormerDeclinesReminded(tx, id, cutoff) ? row : null;
      });
      if (claim) {
        await this.notifier.toManagers(
          'Có lý do của kỹ thuật viên trước chờ xem xét quá hạn',
          'Một kỹ thuật viên đã báo không đến được trước khi yêu cầu bảo hành được giao cho người khác. Lý do này vẫn chờ bạn xem xét để quyết định tiền công đã ứng.',
          'WARRANTY_TECHNICIAN_UNAVAILABLE', claim.serviceOrderId, claim.id,
        );
      }
    }
  }

  /** A re-service approved but never reported done would otherwise wait forever: remind the managers once. */
  async sweepStalled(now: Date): Promise<void> {
    const cutoff = new Date(now.getTime() - REWORK_HOURS * HOUR_MS);
    const due = await this.dataSource.getRepository(WarrantyClaim).find({
      where: { status: WarrantyClaimStatus.IN_PROGRESS, lastReminderAt: IsNull(), updatedAt: LessThan(cutoff) },
      take: BATCH,
    });
    for (const { id } of due) {
      const claim = await this.dataSource.transaction(async (tx) => {
        const row = await tx.findOne(WarrantyClaim, { where: { id }, lock: { mode: 'pessimistic_write' } });
        if (!row || row.status !== WarrantyClaimStatus.IN_PROGRESS || row.lastReminderAt || row.updatedAt >= cutoff) return null;
        await tx.update(WarrantyClaim, row.id, { lastReminderAt: now });
        return row;
      });
      if (claim) {
        await this.notifier.toManagers(
          'Yêu cầu bảo hành chưa hoàn tất',
          'Một yêu cầu bảo hành đã được duyệt nhưng kỹ thuật viên chưa báo hoàn tất quá hạn. Vui lòng nhắc kỹ thuật viên hoặc xử lý yêu cầu.',
          'WARRANTY_REASSIGN_NEEDED', claim.serviceOrderId, claim.id,
        );
      }
    }
  }

  /** Accepted but never checked in by the deadline: flag it for a manager. The manager decides the penalty. */
  async sweepNoShow(now: Date): Promise<void> {
    const window = (await this.hours('warranty.inspection_hours', 72)) * HOUR_MS;
    const visits = await this.dataSource.getRepository(WarrantyVisit).find({
      where: { status: WarrantyVisitStatus.SCHEDULED, createdAt: LessThan(new Date(now.getTime() - window)) },
      take: BATCH * 5,
    });
    for (const visit of visits) {
      const due = Math.max(visit.createdAt.getTime() + window, visit.scheduledAt ? new Date(visit.scheduledAt).getTime() : 0);
      if (due >= now.getTime()) continue;
      const flagged = await this.dataSource.transaction(async (tx) => {
        const claim = await tx.findOne(WarrantyClaim, { where: { id: visit.warrantyClaimId }, lock: { mode: 'pessimistic_write' } });
        if (!claim || claim.status !== WarrantyClaimStatus.ACCEPTED || claim.technicianId !== visit.technicianId
            || claim.noShowFlaggedAt || claim.declineReview === 'pending') return null;
        // Remember who is being judged: a manager may reassign the claim before the verdict.
        await tx.update(WarrantyClaim, claim.id, {
          noShowFlaggedAt: now, declineReview: 'pending',
          declinedByTechnicianId: claim.technicianId, declineReasonCode: 'no_show', declinedAt: now,
        });
        return claim;
      });
      if (flagged) {
        await this.notifier.toManagers(
          'Kỹ thuật viên chưa đến kiểm tra bảo hành',
          'Kỹ thuật viên đã nhận yêu cầu bảo hành nhưng chưa check-in đúng hạn. Vui lòng xem xét.',
          'WARRANTY_NO_SHOW', flagged.serviceOrderId, flagged.id,
        );
      }
    }
  }

  /**
   * A customer who stays silent after the work is reported done accepts it; one who stays silent
   * after a "not covered" conclusion accepts that. Claims created before awaiting_since existed
   * count from their last change.
   */
  async sweepCustomerSilent(now: Date): Promise<void> {
    const cutoff = new Date(now.getTime() - (await this.hours('warranty.customer_response_hours', 72)) * HOUR_MS);
    const base = { status: WarrantyClaimStatus.AWAITING_CUSTOMER, customerResponse: IsNull() };
    const due = await this.dataSource.getRepository(WarrantyClaim).find({
      where: [
        { ...base, awaitingSince: LessThan(cutoff) },
        { ...base, awaitingSince: IsNull(), updatedAt: LessThan(cutoff) },
        // A customer who agreed but whom no manager closed for the same window: close it the way their answer implies.
        { status: WarrantyClaimStatus.AWAITING_CUSTOMER, customerResponse: 'agreed', customerRespondedAt: LessThan(cutoff) },
      ],
      take: BATCH,
    });
    for (const { id } of due) {
      const closed = await this.dataSource.transaction(async (tx) => {
        const claim = await tx.findOne(WarrantyClaim, { where: { id }, lock: { mode: 'pessimistic_write' } });
        if (!claim || claim.status !== WarrantyClaimStatus.AWAITING_CUSTOMER || claim.customerResponse === 'disputed') return null;
        const accepted = claim.awaitingPrompt === WarrantyCustomerPrompt.COMPLETION;
        await tx.update(WarrantyClaim, claim.id, {
          status: accepted ? WarrantyClaimStatus.RESOLVED : WarrantyClaimStatus.REJECTED,
          outcomeCode: accepted ? 'fixed' : 'rejected',
          awaitingPrompt: null, awaitingSince: null, resolvedAt: now,
          resolutionNotes: claim.resolutionNotes
            ?? (claim.customerResponse ? 'Tự đóng sau khi khách hàng đồng ý.' : 'Tự đóng do khách hàng không phản hồi đúng hạn.'),
        });
        return { claim, accepted };
      });
      if (closed) {
        const message = closed.claim.customerResponse
          ? 'Yêu cầu bảo hành đã được đóng.'
          : closed.accepted
          ? 'Yêu cầu bảo hành đã tự đóng vì bạn chưa phản hồi. Nếu còn lỗi, vui lòng gửi yêu cầu mới.'
          : 'Yêu cầu bảo hành đã tự đóng vì bạn chưa phản hồi kết luận.';
        await this.notifier.toUser(closed.claim.customerId, 'Yêu cầu bảo hành đã đóng', message, 'WARRANTY_DECISION_MADE', closed.claim.serviceOrderId, closed.claim.id);
        await this.notifier.toUser(closed.claim.technicianId, 'Yêu cầu bảo hành đã đóng', 'Yêu cầu bảo hành đã tự đóng do khách không phản hồi.', 'WARRANTY_DECISION_MADE', closed.claim.serviceOrderId, closed.claim.id);
      }
    }
  }

  /** One nudge, a day before a silent customer's claim closes itself, so the close never comes as a surprise. */
  async sweepCustomerAnswerReminder(now: Date): Promise<void> {
    const response = await this.hours('warranty.customer_response_hours', 72);
    const from = new Date(now.getTime() - Math.max(0, response - 24) * HOUR_MS);
    const due = await this.dataSource.getRepository(WarrantyClaim).createQueryBuilder('c')
      .where('c.status = :status AND c.customer_response IS NULL AND c.awaiting_since < :from', { status: WarrantyClaimStatus.AWAITING_CUSTOMER, from })
      .andWhere('(c.last_reminder_at IS NULL OR c.last_reminder_at < c.awaiting_since)')
      .orderBy('c.awaiting_since', 'ASC').take(BATCH).getMany();
    for (const { id } of due) {
      const claim = await this.dataSource.transaction(async (tx) => {
        const row = await tx.findOne(WarrantyClaim, { where: { id }, lock: { mode: 'pessimistic_write' } });
        if (!row || row.status !== WarrantyClaimStatus.AWAITING_CUSTOMER || row.customerResponse || !row.awaitingSince
            || (row.lastReminderAt && row.lastReminderAt >= row.awaitingSince)) return null;
        await tx.update(WarrantyClaim, row.id, { lastReminderAt: now });
        return row;
      });
      if (claim) {
        await this.notifier.toUser(
          claim.customerId, 'Bạn chưa phản hồi về bảo hành',
          'Yêu cầu bảo hành đang chờ bạn phản hồi. Nếu không phản hồi trong vòng 24 giờ tới, hệ thống sẽ tự đóng yêu cầu.',
          'WARRANTY_CUSTOMER_RESPONSE_NEEDED', claim.serviceOrderId, claim.id,
        );
      }
    }
  }

  /**
   * The customer has to pick a new session (a manager handed the claim over, or accepted the technician's reason) and has not.
   * Reminded at 24 h and 72 h, closed after warranty.customer_slot_expire_days, so the claim stops holding the order and a technician.
   * awaiting_since says since when (it is otherwise unused while the claim is submitted).
   */
  async sweepCustomerSlot(now: Date): Promise<void> {
    const expireMs = (await this.config.getInt('warranty.customer_slot_expire_days', 7)) * 24 * HOUR_MS;
    const due = await this.dataSource.getRepository(WarrantyClaim).createQueryBuilder('c')
      .where('c.status = :status AND c.customer_slot_required AND COALESCE(c.awaiting_since, c.updated_at) < :from', {
        status: WarrantyClaimStatus.SUBMITTED, from: new Date(now.getTime() - 24 * HOUR_MS),
      })
      .orderBy('COALESCE(c.awaiting_since, c.updated_at)', 'ASC').take(BATCH * 5).getMany();
    for (const { id } of due) {
      const result = await this.dataSource.transaction(async (tx) => {
        const claim = await tx.findOne(WarrantyClaim, { where: { id }, lock: { mode: 'pessimistic_write' } });
        if (!claim || claim.status !== WarrantyClaimStatus.SUBMITTED || !claim.customerSlotRequired) return null;
        const since = (claim.awaitingSince ?? claim.updatedAt).getTime();
        const age = now.getTime() - since;
        if (age >= expireMs) {
          await tx.update(WarrantyClaim, claim.id, {
            status: WarrantyClaimStatus.REJECTED, outcomeCode: 'rejected', customerSlotRequired: false, awaitingSince: null,
            declineReview: null, resolvedAt: now, resolutionNotes: 'Tự đóng do khách hàng chưa chọn buổi hẹn mới đúng hạn.',
          });
          return { claim, kind: 'closed' as const };
        }
        const late = age >= 72 * HOUR_MS;
        const reminded = claim.lastReminderAt?.getTime() ?? 0;
        if (late ? reminded >= since + 72 * HOUR_MS : reminded > 0) return null;
        await tx.update(WarrantyClaim, claim.id, { lastReminderAt: now });
        return { claim, kind: 'reminded' as const };
      });
      if (!result) continue;
      if (result.kind === 'closed') {
        await this.notifier.toUser(result.claim.customerId, 'Yêu cầu bảo hành đã đóng', 'Yêu cầu bảo hành đã tự đóng vì bạn chưa chọn buổi hẹn mới. Nếu còn lỗi, vui lòng gửi yêu cầu mới.', 'WARRANTY_DECISION_MADE', result.claim.serviceOrderId, result.claim.id);
        await this.notifier.toUser(result.claim.technicianId, 'Yêu cầu bảo hành đã đóng', 'Yêu cầu bảo hành đã tự đóng do khách chưa chọn buổi hẹn mới.', 'WARRANTY_DECISION_MADE', result.claim.serviceOrderId, result.claim.id);
      } else {
        await this.notifier.toUser(result.claim.customerId, 'Bạn cần chọn buổi hẹn bảo hành mới', 'Yêu cầu bảo hành đang chờ bạn chọn buổi hẹn mới. Nếu không chọn, yêu cầu sẽ tự đóng.', 'WARRANTY_SLOT_REQUIRED', result.claim.serviceOrderId, result.claim.id);
      }
    }
  }

  /** Reads already treat a past date as expired; this keeps the stored status honest. */
  async sweepExpiredCoverage(now: Date): Promise<void> {
    await this.dataSource.query(
      `UPDATE warranty_coverages SET status = $1 WHERE status = $2 AND expires_at < $3
         AND NOT EXISTS (SELECT 1 FROM warranty_claims c WHERE c.service_order_id = warranty_coverages.service_order_id AND c.status::text = ANY($4))`,
      [WarrantyStatus.EXPIRED, WarrantyStatus.ACTIVE, now, [...WARRANTY_CLAIM_ACTIVE_STATUSES]],
    );
  }
}
