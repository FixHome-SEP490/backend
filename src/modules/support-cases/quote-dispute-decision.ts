import { NotFoundException } from '@nestjs/common';
import { ApiProperty } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsIn, IsString, IsUUID, MaxLength, MinLength } from 'class-validator';
import type { EntityManager } from 'typeorm';
import { BusinessException } from '../../common/exceptions/business.exception';
import { ErrorCodes } from '../../shared/constants';
import { CancelActor, QuotationStatus, Role, ServiceOrderStatus, SupportCaseStatus } from '../../shared/enums';
import type { AuditLogService } from '../audit-log/audit-log.service';
import { invalidateAssistedDraftsForCase } from '../booking-drafts/assisted-draft-closure';
import {
  type GuaranteeView, guaranteeOf, guaranteeView, lockBookingChain, lockCustomer, moveGuaranteeReview, otherQuoteFinding, releaseGuarantee, retainGuarantee,
  settleEndedGuarantee, tell,
} from '../booking-guarantee/booking-guarantee';
import { BookingGuarantee, type GuaranteeStatus } from '../booking-guarantee/entities/booking-guarantee.entity';
import { QuoteDispute, type QuoteDisputeStatus } from '../booking-guarantee/entities/quote-dispute.entity';
import { quoteLines, type QuoteLine } from '../booking-guarantee/quote-dispute';
import { Booking } from '../bookings/entities/booking.entity';
import { recordVisitOutcome } from '../bookings/visit-group-guard';
import { Quotation } from '../quotations/entities/quotation.entity';
import { QuotationItem } from '../quotations/entities/quotation-item.entity';
import { hasFreshServiceManagerPermissions } from '../rbac/fresh-account-permissions';
import { QUOTE_UNREASONABLE_REASON } from '../service-orders/cancel-reasons';
import { closeOrderNoAgreement } from '../service-orders/close-no-agreement';
import { ServiceOrder } from '../service-orders/entities/service-order.entity';
import { hasOnsiteInterruption } from '../service-orders/onsite-interruption';
import { SupportCase } from './entities/support-case.entity';
import { assertGenericRebookClosureAllowed } from './rebook-closure';
import { assertGenericRefundClosureAllowed } from './refund-closure';
import { assertNoSafetyPauseOnCase } from './safety-pause';

/** What a service manager may conclude (contract 09B section 4). RELEASE and RETAIN are for a cancel after departure. */
export const QUOTE_DISPUTE_DECISIONS = ['REASONABLE', 'UNREASONABLE', 'REQUEST_REVISION', 'RELEASE', 'RETAIN'] as const;
export type QuoteDisputeDecision = (typeof QUOTE_DISPUTE_DECISIONS)[number];

/** The codes only this command writes; the generic resolve does not accept them. */
export const GUARANTEE_DECISION_CODES: Record<QuoteDisputeDecision, string> = {
  REASONABLE: 'quote_reasonable', UNREASONABLE: 'quote_unreasonable', REQUEST_REVISION: 'quote_revision_requested',
  RELEASE: 'guarantee_released', RETAIN: 'guarantee_retained',
};

export class QuoteDisputeDecisionDto {
  @ApiProperty({ format: 'uuid', description: 'Mã lệnh do ứng dụng tạo; gửi lại cùng mã trả về kết quả đã có.' })
  @IsUUID() requestId: string;
  @ApiProperty({ enum: QUOTE_DISPUTE_DECISIONS, description: 'Chỉ nhận quyết định có trong allowedDecisions của hồ sơ.' })
  @IsIn(QUOTE_DISPUTE_DECISIONS) decision: QuoteDisputeDecision;
  @ApiProperty({ minLength: 10, maxLength: 500, description: 'Khách và kỹ thuật viên đọc được nội dung này.' })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString() @MinLength(10) @MaxLength(500) reason: string;
}

export interface QuoteDisputeDetail {
  quotationId: string;
  quotationNo: string;
  orderClosed: boolean;
  laborTotal: number;
  partsTotal: number;
  grandTotal: number;
  items: Array<QuoteLine & { reported: boolean }>;
  customerReason: string | null;
  technicianReason: string | null;
  guarantee: GuaranteeView | null;
  allowedDecisions: QuoteDisputeDecision[];
}

export interface CaseGuaranteeViews {
  /** The guarantee of the case's booking or visit, with the shares only staff see. */
  guarantee: GuaranteeView | null;
  quoteDispute: QuoteDisputeDetail | null;
  guaranteeReview: { guarantee: GuaranteeView | null; allowedDecisions: QuoteDisputeDecision[] } | null;
}

interface Subject {
  dispute: QuoteDispute | null;
  quote: Quotation | null;
  order: ServiceOrder | null;
  booking: Booking | null;
  guarantee: BookingGuarantee | null;
  /** The technician stopped the order at the customer's home: it stays as it is for reconciliation and rebooking. */
  stopped: boolean;
}

const isOpenCase = (item: Pick<SupportCase, 'status'>) => [SupportCaseStatus.OPEN, SupportCaseStatus.IN_REVIEW].includes(item.status);
/** The quotation is still the one the customer has to answer. */
const quotePending = (s: Subject) => s.quote?.status === QuotationStatus.SENT && s.order?.status === ServiceOrderStatus.EN_ROUTE && !s.stopped;
const underReviewHere = (s: Subject, caseId: string) => s.guarantee?.status === 'REVIEW_PENDING' && s.guarantee.supportCaseId === caseId;

export async function loadSubject(manager: EntityManager, item: SupportCase, lockGuarantee = false): Promise<Subject> {
  const found = await manager.findOne(QuoteDispute, { where: { supportCaseId: item.id } });
  const dispute = found?.supportCaseId === item.id ? found : null;
  const quote = dispute ? await manager.findOne(Quotation, { where: { id: dispute.quotationId } }) : null;
  const orderId = dispute?.serviceOrderId ?? item.serviceOrderId;
  const order = orderId ? await manager.findOne(ServiceOrder, { where: { id: orderId } }) : null;
  const bookingId = order?.bookingId ?? item.bookingId;
  const booking = bookingId ? await manager.findOne(Booking, { where: { id: bookingId } }) : null;
  return { dispute, quote, order, booking, guarantee: await guaranteeOf(manager, booking, lockGuarantee),
    stopped: !!dispute && !!order && await hasOnsiteInterruption(manager, order.id) };
}

export function allowedDecisions(item: Pick<SupportCase, 'id' | 'status'>, s: Subject): QuoteDisputeDecision[] {
  if (!isOpenCase(item)) return [];
  if (s.dispute) {
    if (s.dispute.status !== 'OPEN') return [];
    return ['REASONABLE', 'UNREASONABLE', ...(quotePending(s) ? ['REQUEST_REVISION' as const] : [])];
  }
  return underReviewHere(s, item.id) ? ['RELEASE', 'RETAIN'] : [];
}

/** The parts of the service manager's case detail this module owns; read only. */
export async function caseGuaranteeViews(manager: EntityManager, item: SupportCase): Promise<CaseGuaranteeViews> {
  const subject = await loadSubject(manager, item);
  const { dispute, quote, order } = subject;
  const guarantee = guaranteeView(subject.guarantee, true);
  const decisions = allowedDecisions(item, subject);
  if (!dispute || !quote || !order) {
    return { guarantee, quoteDispute: null,
      guaranteeReview: subject.guarantee?.supportCaseId === item.id ? { guarantee, allowedDecisions: decisions } : null };
  }
  const reported = new Set(dispute.reportedItemIds ?? []);
  const lines = await quoteLines(manager, quote.id);
  const warrantyFees = (await manager.find(QuotationItem, { where: { quotationId: quote.id } })).reduce((sum, line) => sum + Number(line.warrantyFee ?? 0), 0);
  const laborTotal = Number(quote.laborTotal);
  const partsTotal = Number(quote.partsTotal);
  return { guarantee, guaranteeReview: null, quoteDispute: {
    quotationId: quote.id, quotationNo: `${order.code}-BG${quote.version}`, orderClosed: [ServiceOrderStatus.CANCELLED, ServiceOrderStatus.COMPLETED].includes(order.status),
    laborTotal, partsTotal, grandTotal: laborTotal + partsTotal + warrantyFees,
    items: lines.map(line => ({ ...line, reported: reported.has(line.id) })),
    customerReason: dispute.customerReason ?? null, technicianReason: dispute.technicianReason ?? null, guarantee, allowedDecisions: decisions,
  } };
}

/** This case holds a decision about a quotation or a guarantee that only its owning service manager can make. */
export async function guaranteeDecisionPending(manager: EntityManager, caseId: string): Promise<boolean> {
  return await manager.count(BookingGuarantee, { where: { supportCaseId: caseId, status: 'REVIEW_PENDING' } })
    + await manager.count(QuoteDispute, { where: { supportCaseId: caseId, status: 'OPEN' } }) > 0;
}

/** Caller holds the case. The generic conclusion cannot end a case whose quotation or guarantee still waits for its own. */
export async function assertNoGuaranteeDecisionPending(manager: EntityManager, caseId: string): Promise<void> {
  if (await guaranteeDecisionPending(manager, caseId)) {
    throw new BusinessException(ErrorCodes.GUARANTEE_DECISION_REQUIRED, 'Hồ sơ còn chờ kết luận về báo giá hoặc khoản đảm bảo. Vui lòng kết luận ở mục này trước khi đóng hồ sơ.');
  }
}

const unavailable = (message: string): never => { throw new BusinessException(ErrorCodes.SUPPORT_ACTION_UNAVAILABLE, message); };
const reused = (): never => { throw new BusinessException(ErrorCodes.SUPPORT_COMMAND_REUSED, 'Mã lệnh đã được dùng cho một quyết định khác.'); };
const DISPUTE_STATUS: Partial<Record<QuoteDisputeDecision, QuoteDisputeStatus>> = { REASONABLE: 'REASONABLE', UNREASONABLE: 'UNREASONABLE', REQUEST_REVISION: 'REVISION_REQUESTED' };
const GUARANTEE_STATUS: Partial<Record<QuoteDisputeDecision, GuaranteeStatus>> = { RELEASE: 'RELEASED', RETAIN: 'RETAINED' };

/** The same command again. The same id with another case, manager, decision or text is refused. */
async function isReplay(manager: EntityManager, caseId: string, dto: QuoteDisputeDecisionDto, actorId: string): Promise<boolean> {
  const decisionRequestId = dto.requestId.toLowerCase();
  const dispute = await manager.findOne(QuoteDispute, { where: { decisionRequestId } });
  const settled = dispute ? null : await manager.findOne(BookingGuarantee, { where: { decisionRequestId } });
  const done = dispute ?? settled;
  if (!done) return false;
  const sameDecision = dispute ? dispute.status === DISPUTE_STATUS[dto.decision] && dispute.conclusionText === dto.reason
    : settled!.status === GUARANTEE_STATUS[dto.decision] && settled!.reasonText === dto.reason;
  if (done.supportCaseId !== caseId || done.decidedBy !== actorId || !sameDecision) reused();
  return true;
}

/**
 * The manager's conclusion, whole in one transaction: the dispute, the quotation, the order it may close, the
 * guarantee and the case. Locks: customer, manager's account, booking chain, order, case, dispute, guarantee, wallets.
 */
export async function decideQuoteDispute(manager: EntityManager, audit: Pick<AuditLogService, 'logWithManagerStrict'>, caseId: string, dto: QuoteDisputeDecisionDto,
  actor: { id: string; role: string }): Promise<void> {
  const reference = await manager.findOne(SupportCase, { where: { id: caseId } });
  if (!reference) throw new NotFoundException(`Support case ${caseId} not found`);
  await lockCustomer(manager, reference.customerId);
  // Read again under a lock: a permission taken away a moment ago does not decide about money.
  if (actor.role !== Role.SERVICE_MANAGER || !await hasFreshServiceManagerPermissions(manager, actor.id, ['support:resolve'], { roleDefaults: true })) {
    throw new BusinessException(ErrorCodes.RBAC_FORBIDDEN, 'Tài khoản không còn quyền kết luận hồ sơ hỗ trợ.');
  }
  const before = await loadSubject(manager, reference);
  if (before.booking) await lockBookingChain(manager, before.booking);
  if (before.order) await manager.findOne(ServiceOrder, { where: { id: before.order.id }, lock: { mode: 'pessimistic_write' } });
  const item = await manager.findOneOrFail(SupportCase, { where: { id: caseId }, lock: { mode: 'pessimistic_write' } });
  if (await isReplay(manager, caseId, dto, actor.id)) return;
  if (item.assignedManagerId !== actor.id) {
    throw new BusinessException(ErrorCodes.SUPPORT_CASE_NOT_OWNER, 'Chỉ quản lý đang phụ trách hồ sơ mới được kết luận. Vui lòng nhận hồ sơ trước.');
  }
  if (!isOpenCase(item)) unavailable('Hồ sơ đã kết thúc.');
  if (before.dispute) await manager.findOne(QuoteDispute, { where: { id: before.dispute.id }, lock: { mode: 'pessimistic_write' } });
  const subject = await loadSubject(manager, item, true);
  const { dispute, quote, order, booking, guarantee } = subject;
  if (!order || !booking || !allowedDecisions(item, subject).includes(dto.decision)) unavailable('Quyết định này không còn áp dụng cho hồ sơ. Vui lòng tải lại.');
  await assertNoSafetyPauseOnCase(manager, caseId);
  await assertGenericRebookClosureAllowed(manager, caseId);
  await assertGenericRefundClosureAllowed(manager, caseId);
  await invalidateAssistedDraftsForCase(manager, caseId);

  const now = new Date();
  const requestId = dto.requestId.toLowerCase();
  const here = underReviewHere(subject, caseId);
  const decision = { by: actor.id, requestId };
  const closesOrder = dto.decision === 'UNREASONABLE' && quotePending(subject);
  if (dispute) {
    await manager.update(QuoteDispute, { id: dispute.id }, { status: DISPUTE_STATUS[dto.decision]!, conclusionText: dto.reason, decidedAt: now, decidedBy: actor.id, decisionRequestId: requestId });
  }
  if ((closesOrder || dto.decision === 'REQUEST_REVISION') && quote) await manager.update(Quotation, { id: quote.id }, { status: QuotationStatus.SUPERSEDED });
  if (closesOrder) {
    await closeOrderNoAgreement(manager, order!, actor, CancelActor.SERVICE_MANAGER, QUOTE_UNREASONABLE_REASON);
    await recordVisitOutcome(manager, booking!, 'quote_declined', 'Báo giá không hợp lý');
    await audit.logWithManagerStrict(manager, { actorUserId: actor.id, actorRole: actor.role, action: 'ORDER_TRANSITION', resourceType: 'service_order', resourceId: order!.id,
      before: { status: order!.status }, after: { status: ServiceOrderStatus.CANCELLED, reason: QUOTE_UNREASONABLE_REASON, supportCaseId: caseId } });
  }
  if (guarantee?.status === 'REVIEW_PENDING') {
    const keep = dto.decision === 'REASONABLE' || dto.decision === 'RETAIN';
    const other = await otherQuoteFinding(manager, booking!, caseId);
    if (other?.kind === 'UNREASONABLE') {
      // This conclusion or an earlier one, on this device or another of the visit.
      await releaseGuarantee(manager, guarantee, { reasonText: keep ? 'Quản lý dịch vụ kết luận báo giá không hợp lý.' : dto.reason, actor, decision });
    } else if (here && keep && other) {
      await moveGuaranteeReview(manager, guarantee, other, actor);
    } else if (here && keep) {
      await retainGuarantee(manager, guarantee, { reasonText: dto.reason, technicianId: guarantee.technicianId!, supportCaseId: caseId, actor, decision });
    } else if (here) {
      await releaseGuarantee(manager, guarantee, { reasonText: dto.reason, actor, decision });
    }
  } else {
    // Held with the order just closed here, or nothing to settle yet.
    await settleEndedGuarantee(manager, booking, actor);
  }

  const resolutionCode = GUARANTEE_DECISION_CODES[dto.decision];
  const workflowVersion = (item.workflowVersion ?? 0) + 1;
  await manager.update(SupportCase, { id: caseId }, { status: SupportCaseStatus.RESOLVED, resolutionCode, resolutionReason: dto.reason, resolvedAt: now, holdCompletion: false, workflowVersion });
  await audit.logWithManagerStrict(manager, { actorUserId: actor.id, actorRole: actor.role, action: 'SUPPORT_CASE_RESOLVE', resourceType: 'support_case', resourceId: caseId,
    before: { status: item.status }, after: { status: SupportCaseStatus.RESOLVED, finalStatus: SupportCaseStatus.RESOLVED, resolutionCode, reason: dto.reason, workflowVersion,
      resolutionExecutionKind: 'DOMAIN_ACTION_EXECUTED', guaranteeRequestId: requestId, decision: dto.decision, quotationId: dispute?.quotationId ?? null,
      guaranteeId: guarantee?.id ?? null, guaranteeStatus: guarantee?.status ?? null, orderClosed: closesOrder } });
  if (dispute) await tellConclusion(manager, order!, booking!.customerId, quote?.technicianId ?? null, dto, closesOrder, subject.stopped);
}

async function tellConclusion(manager: EntityManager, order: ServiceOrder, customerId: string, technicianId: string | null, dto: QuoteDisputeDecisionDto, closesOrder: boolean, stopped: boolean): Promise<void> {
  const title = 'Quản lý đã kết luận về báo giá';
  const code = `#${order.code}`;
  const open = order.status === ServiceOrderStatus.EN_ROUTE && !closesOrder && !stopped;
  const [forCustomer, forTechnician] = dto.decision === 'REQUEST_REVISION'
    ? [`Quản lý dịch vụ đã yêu cầu kỹ thuật viên gửi lại báo giá cho đơn ${code}. Bạn chưa cần làm gì.`, `Quản lý dịch vụ yêu cầu bạn gửi lại báo giá cho đơn ${code}. Lý do: ${dto.reason}`]
    : dto.decision === 'REASONABLE'
      ? [`Báo giá đơn ${code} được kết luận là hợp lý.${open ? ' Bạn có thể duyệt hoặc từ chối báo giá.' : ''} Lý do: ${dto.reason}`, `Báo giá đơn ${code} được kết luận là hợp lý. Lý do: ${dto.reason}`]
      : [`Báo giá đơn ${code} được kết luận là chưa hợp lý.${closesOrder ? ' Đơn đã đóng, bạn không phải trả khoản nào.' : ''} Lý do: ${dto.reason}`,
        `Báo giá đơn ${code} được kết luận là chưa hợp lý.${closesOrder ? ' Đơn đã đóng, khách không phải trả khoản nào.' : ''} Lý do: ${dto.reason}`];
  await tell(manager, [customerId], title, forCustomer, 'QUOTE_DISPUTE_DECIDED', 'SERVICE_ORDER', order.id);
  await tell(manager, [technicianId], title, forTechnician, 'QUOTE_DISPUTE_DECIDED', 'SERVICE_ORDER', order.id);
}
