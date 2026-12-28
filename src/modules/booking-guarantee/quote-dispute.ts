import { ForbiddenException } from '@nestjs/common';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { ArrayMaxSize, ArrayUnique, IsArray, IsOptional, IsString, IsUUID, Matches, MaxLength, MinLength } from 'class-validator';
import { In, type EntityManager } from 'typeorm';
import { BusinessException } from '../../common/exceptions/business.exception';
import { ErrorCodes } from '../../shared/constants';
import { AdditionalCostStatus, CostItemType, QuotationStatus, Role, ServiceOrderStatus, SupportCaseStatus, SupportCaseType } from '../../shared/enums';
import { AuditLog } from '../audit-log/entities/audit-log.entity';
import { Booking } from '../bookings/entities/booking.entity';
import { QuotationItem } from '../quotations/entities/quotation-item.entity';
import { Quotation } from '../quotations/entities/quotation.entity';
import { AdditionalCostItem } from '../service-orders/entities/additional-cost-item.entity';
import { AdditionalCostRequest } from '../service-orders/entities/additional-cost-request.entity';
import { OrderPartDeclaration } from '../service-orders/entities/order-part-declaration.entity';
import { ServiceOrder } from '../service-orders/entities/service-order.entity';
import { authorizeOrder } from '../service-orders/order-access';
import { SupportCase } from '../support-cases/entities/support-case.entity';
import { UPLOADED_PHOTO } from '../support-cases/dto/scoped-support-case.dto';
import { SUPPORT_CASE_MAX_EVIDENCE_REFS, SUPPORT_CASE_MAX_EVIDENCE_REF_LENGTH } from '../support-cases/support-case.constants';
import { respondByFor } from '../support-cases/support-case-policy';
import { activeManagerIds, lockBookingChain, openQuoteDispute, openReviewCase, tell } from './booking-guarantee';
import { QuoteDispute, type QuoteDisputeStatus } from './entities/quote-dispute.entity';

/** How long after a refusal the technician may ask a manager to look at it. */
export const QUOTE_REPORT_WINDOW_DAYS = 7;
const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);
type Actor = { id: string; role: string };

export class ReportQuotationDto {
  @ApiProperty({ format: 'uuid', description: 'Mã lệnh do ứng dụng tạo; gửi lại cùng mã trả về cùng kết quả.' })
  @IsUUID() requestId: string;
  @ApiProperty({ minLength: 10, maxLength: 500 })
  @Transform(trim) @IsString() @MinLength(10) @MaxLength(500) reason: string;
  @ApiPropertyOptional({ type: [String], description: 'Id dòng báo giá hoặc id khai báo linh kiện của đúng báo giá này.' })
  @IsOptional() @IsArray() @ArrayMaxSize(100) @ArrayUnique() @IsUUID(undefined, { each: true }) itemIds?: string[];
  @ApiPropertyOptional({ type: [String], maxItems: 3, description: 'Ảnh đã tải lên qua POST /media/upload, chỉ quản lý dịch vụ xem.' })
  @IsOptional() @IsArray() @ArrayMaxSize(3, { message: 'Tối đa 3 ảnh cho một báo cáo.' }) @ArrayUnique({ message: 'Ảnh báo cáo bị trùng.' })
  @IsString({ each: true }) @MaxLength(SUPPORT_CASE_MAX_EVIDENCE_REF_LENGTH, { each: true })
  @Matches(UPLOADED_PHOTO, { each: true, message: 'Ảnh báo cáo chưa hợp lệ, hãy tải ảnh lên trước khi gửi.' }) evidenceRefs?: string[];
}

export interface QuoteDisputeView {
  supportCaseId: string;
  caseCode: string;
  status: QuoteDisputeStatus;
  conclusionText: string | null;
  decidedAt: Date | null;
}

/** The short code the support screens search by. */
export const caseCode = (caseId: string) => caseId.slice(0, 8).toUpperCase();

export const quoteDisputeView = (d: QuoteDispute | null | undefined): QuoteDisputeView | null => (d ? {
  supportCaseId: d.supportCaseId, caseCode: caseCode(d.supportCaseId), status: d.status, conclusionText: d.conclusionText ?? null, decidedAt: d.decidedAt ?? null,
} : null);

const isDispute = (row: unknown): row is QuoteDispute => typeof (row as QuoteDispute | null)?.supportCaseId === 'string' && typeof (row as QuoteDispute).quotationId === 'string';

export async function disputesOf(manager: EntityManager, quotationIds: string[]): Promise<Map<string, QuoteDispute>> {
  if (!quotationIds.length) return new Map();
  const rows = await manager.find(QuoteDispute, { where: { quotationId: In(quotationIds) } });
  return new Map((Array.isArray(rows) ? rows : []).filter(isDispute).map(row => [row.quotationId, row]));
}

/** Every Quotation the apps read carries `dispute`, null when there is none: they show the report button only when the key exists. */
export async function withDisputes<T extends { id: string }>(manager: EntityManager, quotes: T[]): Promise<Array<T & { dispute: QuoteDisputeView | null }>> {
  const byId = await disputesOf(manager, quotes.map(q => q.id));
  return quotes.map(q => Object.assign(q, { dispute: quoteDisputeView(byId.get(q.id)) }));
}

/** A quotation being looked at by a manager can be neither approved, refused nor replaced. */
export async function assertQuotationNotUnderReview(manager: EntityManager, quotationId: string): Promise<void> {
  if ((await disputesOf(manager, [quotationId])).get(quotationId)?.status === 'OPEN') {
    throw new BusinessException(ErrorCodes.QUOTATION_UNDER_REVIEW, 'Báo giá đang được quản lý dịch vụ xem xét. Vui lòng chờ kết luận.');
  }
}

/** The dispute of each additional cost, keyed by the cost's id. */
export async function costDisputesOf(manager: EntityManager, costIds: string[]): Promise<Map<string, QuoteDispute>> {
  if (!costIds.length) return new Map();
  const rows = await manager.find(QuoteDispute, { where: { additionalCostRequestId: In(costIds) } });
  return new Map((Array.isArray(rows) ? rows : [])
    .filter(row => typeof row?.supportCaseId === 'string' && typeof row.additionalCostRequestId === 'string').map(row => [row.additionalCostRequestId!, row]));
}

/** Every additional cost the apps read carries `dispute`, like a quotation does. */
export async function withCostDisputes<T extends { id: string }>(manager: EntityManager, costs: T[]): Promise<Array<T & { dispute: QuoteDisputeView | null }>> {
  const byId = await costDisputesOf(manager, costs.map(c => c.id));
  return costs.map(c => Object.assign(c, { dispute: quoteDisputeView(byId.get(c.id)) }));
}

/** An additional cost being looked at by a manager can be neither approved, refused nor replaced. */
export async function assertCostNotUnderReview(manager: EntityManager, costId: string): Promise<void> {
  if ((await costDisputesOf(manager, [costId])).get(costId)?.status === 'OPEN') {
    throw new BusinessException(ErrorCodes.QUOTATION_UNDER_REVIEW, 'Chi phí phát sinh đang được quản lý dịch vụ xem xét. Vui lòng chờ kết luận.');
  }
}

export interface QuoteLine { id: string; name: string; type: string; quantity: number; unitPrice: number; amount: number }

/** Every priced line of a quotation: its labour lines and the parts declared with it that are billed. */
export async function quoteLines(manager: EntityManager, quotationId: string): Promise<QuoteLine[]> {
  const items = await manager.find(QuotationItem, { where: { quotationId }, order: { createdAt: 'ASC' } });
  return pricedLines(items, await manager.find(OrderPartDeclaration, { where: { quotationId, billed: true }, order: { createdAt: 'ASC' } }));
}

/** The same lines of an additional cost. */
export async function costLines(manager: EntityManager, additionalCostRequestId: string): Promise<QuoteLine[]> {
  const items = await manager.find(AdditionalCostItem, { where: { requestId: additionalCostRequestId }, order: { createdAt: 'ASC' } });
  return pricedLines(items, await manager.find(OrderPartDeclaration, { where: { additionalCostRequestId, billed: true }, order: { createdAt: 'ASC' } }));
}

function pricedLines(items: Array<Pick<QuotationItem, 'id' | 'description' | 'type' | 'quantity' | 'unitPrice' | 'lineTotal'>>, parts: OrderPartDeclaration[]): QuoteLine[] {
  return [
    ...items.map(i => ({ id: i.id, name: i.description, type: i.type as string, quantity: i.quantity, unitPrice: Number(i.unitPrice), amount: Number(i.lineTotal) })),
    // The declared price is the price of the whole line.
    ...parts.map(p => ({ id: p.id, name: [p.name, p.brandModel].filter(Boolean).join(' '), type: CostItemType.PARTS_EQUIPMENT as string, quantity: p.quantity,
      unitPrice: Math.round(p.referencePriceVnd / Math.max(1, p.quantity)), amount: p.referencePriceVnd })),
  ];
}

async function auditReport(manager: EntityManager, actor: Actor, dispute: QuoteDispute, dto: ReportQuotationDto): Promise<void> {
  await manager.insert(AuditLog, { actorUserId: actor.id, actorRole: actor.role, action: 'QUOTATION_REPORTED', resourceType: 'quotation', resourceId: dispute.quotationId,
    before: null, after: { requestId: dto.requestId, supportCaseId: dispute.supportCaseId, itemIds: dto.itemIds ?? [], reason: dto.reason } as never, ip: null, userAgent: null });
}

/**
 * "Báo cáo báo giá". The order's customer, while the quotation waits for them: the order stays open and the decision
 * is blocked until a manager concludes. The quotation's technician, within 7 days of a refusal: joins the open case of
 * the same quotation when there is one. Never moves money and needs no guarantee.
 */
export async function reportQuotation(manager: EntityManager, quotationId: string, dto: ReportQuotationDto, actor: Actor): Promise<QuoteDispute> {
  const ref = await manager.findOneBy(Quotation, { id: quotationId });
  const refOrder = ref && await manager.findOneBy(ServiceOrder, { id: ref.serviceOrderId });
  const booking = refOrder && await manager.findOneBy(Booking, { id: refOrder.bookingId });
  if (!ref || !refOrder || !booking) throw new ForbiddenException('Quotation not found');
  const byCustomer = actor.role === Role.CUSTOMER && booking.customerId === actor.id;
  const byTechnician = actor.role === Role.TECHNICIAN && ref.technicianId === actor.id;
  if (!byCustomer && !byTechnician) throw new ForbiddenException('Quotation not found');
  await lockBookingChain(manager, booking);
  const order = byCustomer ? await authorizeOrder(manager, refOrder.id, actor, 'customer', true)
    : await manager.findOneOrFail(ServiceOrder, { where: { id: refOrder.id }, lock: { mode: 'pessimistic_write' } });
  const quote = await manager.findOneByOrFail(Quotation, { id: quotationId });
  const existing = (await disputesOf(manager, [quotationId])).get(quotationId) ?? null;
  // The same command again gets the finished result.
  if (existing && (byCustomer ? existing.customerRequestId : existing.technicianRequestId) === dto.requestId) return existing;
  if (existing && existing.status !== 'OPEN') throw new BusinessException(ErrorCodes.CONFLICT, 'Báo giá này đã có kết luận của quản lý dịch vụ.');
  if (dto.itemIds?.length) {
    const known = new Set((await quoteLines(manager, quotationId)).map(line => line.id));
    if (dto.itemIds.some(id => !known.has(id))) throw new BusinessException(ErrorCodes.VALIDATION_FAILED, 'Có dòng không thuộc báo giá này.');
  }
  const base = { quotationId, serviceOrderId: order.id, bookingId: booking.id, orderCode: order.code, customerId: booking.customerId, technicianId: quote.technicianId,
    createdByUserId: actor.id, itemIds: dto.itemIds, evidenceRefs: dto.evidenceRefs };

  if (byCustomer) {
    if (existing) throw new BusinessException(ErrorCodes.QUOTATION_UNDER_REVIEW, 'Bạn đã báo cáo báo giá này. Vui lòng chờ quản lý dịch vụ kết luận.');
    if (quote.status !== QuotationStatus.SENT || order.status !== ServiceOrderStatus.EN_ROUTE) {
      throw new BusinessException(ErrorCodes.ADDITIONAL_COST_ALREADY_DECIDED, 'Báo giá không còn chờ bạn quyết định.');
    }
    const dispute = await openQuoteDispute(manager, { ...base, declined: false, customerReason: dto.reason, customerRequestId: dto.requestId, respondBy: respondByFor(order.status, true) ?? undefined });
    await auditReport(manager, actor, dispute, dto);
    await tell(manager, [quote.technicianId], 'Khách nhờ quản lý xem báo giá', `Khách của đơn #${order.code} thấy báo giá chưa hợp lý. Đơn tạm chờ quản lý dịch vụ kết luận, bạn chưa cần gửi báo giá mới.`,
      'QUOTE_DISPUTE_OPENED', 'SERVICE_ORDER', order.id);
    return dispute;
  }

  if (quote.status !== QuotationStatus.REJECTED || !quote.decidedAt) throw new BusinessException(ErrorCodes.ORDER_INVALID_TRANSITION, 'Chỉ gửi được sau khi khách từ chối báo giá.');
  if (Date.now() - new Date(quote.decidedAt).getTime() > QUOTE_REPORT_WINDOW_DAYS * 86_400_000) {
    throw new BusinessException(ErrorCodes.ORDER_INVALID_TRANSITION, `Đã quá ${QUOTE_REPORT_WINDOW_DAYS} ngày kể từ khi khách từ chối báo giá.`);
  }
  if (!existing) {
    const dispute = await openQuoteDispute(manager, { ...base, declined: true, technicianReason: dto.reason, technicianRequestId: dto.requestId });
    await auditReport(manager, actor, dispute, dto);
    await tell(manager, [booking.customerId], 'Kỹ thuật viên nhờ quản lý xem báo giá', `Kỹ thuật viên của đơn #${order.code} nhờ quản lý dịch vụ xem lại việc từ chối báo giá.`,
      'QUOTE_DISPUTE_OPENED', 'SERVICE_ORDER', order.id);
    return dispute;
  }
  if (existing.technicianRequestId) throw new BusinessException(ErrorCodes.CONFLICT, 'Bạn đã gửi ý kiến về báo giá này. Vui lòng chờ quản lý dịch vụ kết luận.');
  // One case per quotation: the technician's side joins the case the refusal or the customer opened.
  const supportCase = await manager.findOneOrFail(SupportCase, { where: { id: existing.supportCaseId }, lock: { mode: 'pessimistic_write' } });
  if (![SupportCaseStatus.OPEN, SupportCaseStatus.IN_REVIEW].includes(supportCase.status)) throw new BusinessException(ErrorCodes.CONFLICT, 'Hồ sơ của báo giá này đã đóng.');
  const joined = { technicianReason: dto.reason, technicianRequestId: dto.requestId, reportedItemIds: [...new Set([...(existing.reportedItemIds ?? []), ...(dto.itemIds ?? [])])] };
  await manager.update(QuoteDispute, { id: existing.id }, joined);
  if (dto.evidenceRefs?.length) {
    await manager.update(SupportCase, { id: supportCase.id }, { evidenceRefs: [...new Set([...(supportCase.evidenceRefs ?? []), ...dto.evidenceRefs])].slice(0, SUPPORT_CASE_MAX_EVIDENCE_REFS) });
  }
  const dispute = Object.assign(existing, joined);
  await auditReport(manager, actor, dispute, dto);
  await tell(manager, supportCase.assignedManagerId ? [supportCase.assignedManagerId] : await activeManagerIds(manager), 'Kỹ thuật viên đã gửi ý kiến về báo giá',
    `Hồ sơ báo giá đơn #${order.code} có thêm ý kiến của kỹ thuật viên.`, 'QUOTE_DISPUTE_OPENED', 'SUPPORT_CASE', supportCase.id);
  return dispute;
}

async function auditCostReport(manager: EntityManager, actor: Actor, dispute: QuoteDispute, dto: ReportQuotationDto): Promise<void> {
  await manager.insert(AuditLog, { actorUserId: actor.id, actorRole: actor.role, action: 'ADDITIONAL_COST_REPORTED', resourceType: 'additional_cost_request',
    resourceId: dispute.additionalCostRequestId!, before: null,
    after: { requestId: dto.requestId, supportCaseId: dispute.supportCaseId, itemIds: dto.itemIds ?? [], reason: dto.reason } as never, ip: null, userAgent: null });
}

/**
 * "Báo chi phí phát sinh không hợp lý" (SM-03, 27/12/2026), on the same form, case and conclusion as a quotation. The
 * order's customer, while the cost waits for them: that one cost is locked until a manager concludes. The technician who
 * sent it, within 7 days of a refusal: a finding only. One case per cost. The order, its approved work and any guarantee
 * are never touched here. The locks are those of a report on a quotation.
 */
export async function reportAdditionalCost(manager: EntityManager, costId: string, dto: ReportQuotationDto, actor: Actor): Promise<QuoteDispute> {
  const ref = await manager.findOneBy(AdditionalCostRequest, { id: costId });
  const refOrder = ref && await manager.findOneBy(ServiceOrder, { id: ref.serviceOrderId });
  const booking = refOrder && await manager.findOneBy(Booking, { id: refOrder.bookingId });
  if (!ref || !refOrder || !booking) throw new ForbiddenException('Additional cost not found');
  const byCustomer = actor.role === Role.CUSTOMER && booking.customerId === actor.id;
  const byTechnician = actor.role === Role.TECHNICIAN && ref.technicianId === actor.id;
  if (!byCustomer && !byTechnician) throw new ForbiddenException('Additional cost not found');
  await lockBookingChain(manager, booking);
  const order = await manager.findOneOrFail(ServiceOrder, { where: { id: refOrder.id }, lock: { mode: 'pessimistic_write' } });
  const cost = await manager.findOneByOrFail(AdditionalCostRequest, { id: costId });
  const existing = (await costDisputesOf(manager, [costId])).get(costId) ?? null;
  const requestId = dto.requestId.toLowerCase();
  // The same command again gets the finished result, whatever has happened to the order since.
  if (existing && (byCustomer ? existing.customerRequestId : existing.technicianRequestId) === requestId) return existing;
  if (existing?.status === 'OPEN') throw new BusinessException(ErrorCodes.QUOTATION_UNDER_REVIEW, 'Chi phí phát sinh này đã được báo cáo. Vui lòng chờ quản lý dịch vụ kết luận.');
  if (existing) throw new BusinessException(ErrorCodes.CONFLICT, 'Chi phí phát sinh này đã có kết luận của quản lý dịch vụ.');
  if (byCustomer) {
    if (cost.status !== AdditionalCostStatus.PENDING_APPROVAL || new Date(cost.expiresAt) <= new Date() || order.status !== ServiceOrderStatus.UNDER_REPAIR) {
      throw new BusinessException(ErrorCodes.ADDITIONAL_COST_ALREADY_DECIDED, 'Chi phí phát sinh không còn chờ bạn quyết định.');
    }
    // An order stopped at the customer's home takes no more decisions.
    await authorizeOrder(manager, order.id, actor, 'customer', true);
  } else {
    if (cost.status !== AdditionalCostStatus.REJECTED || !cost.decidedAt) throw new BusinessException(ErrorCodes.ORDER_INVALID_TRANSITION, 'Chỉ gửi được sau khi khách từ chối chi phí phát sinh.');
    if (Date.now() - new Date(cost.decidedAt).getTime() > QUOTE_REPORT_WINDOW_DAYS * 86_400_000) {
      throw new BusinessException(ErrorCodes.ORDER_INVALID_TRANSITION, `Đã quá ${QUOTE_REPORT_WINDOW_DAYS} ngày kể từ khi khách từ chối chi phí phát sinh.`);
    }
  }
  if (dto.itemIds?.length) {
    const known = new Set((await costLines(manager, costId)).map(line => line.id));
    if (dto.itemIds.some(id => !known.has(id))) throw new BusinessException(ErrorCodes.VALIDATION_FAILED, 'Có dòng không thuộc chi phí phát sinh này.');
  }
  const supportCase = await openReviewCase(manager, { caseType: SupportCaseType.QUOTE_DISPUTE, noticeTitle: 'Chi phí phát sinh cần xem xét', bookingId: booking.id, serviceOrderId: order.id,
    customerId: booking.customerId, technicianId: cost.technicianId, createdByUserId: actor.id, orderCode: order.code,
    reason: byCustomer ? `Khách báo chi phí phát sinh không hợp lý, đơn #${order.code}` : `Khách từ chối chi phí phát sinh đơn #${order.code}`,
    description: dto.reason, evidenceRefs: dto.evidenceRefs, respondBy: byCustomer ? respondByFor(order.status, true) ?? undefined : undefined });
  const dispute = await manager.save(QuoteDispute, manager.create(QuoteDispute, { targetType: 'ADDITIONAL_COST', quotationId: null, additionalCostRequestId: costId,
    serviceOrderId: order.id, supportCaseId: supportCase.id, status: 'OPEN', customerReason: byCustomer ? dto.reason : null, technicianReason: byCustomer ? null : dto.reason,
    customerRequestId: byCustomer ? requestId : null, technicianRequestId: byCustomer ? null : requestId, reportedItemIds: dto.itemIds ?? [] }));
  await auditCostReport(manager, actor, dispute, dto);
  // The open order screens of both sides follow this row, so they read the lock again.
  await manager.update(AdditionalCostRequest, { id: costId }, { updatedAt: new Date() });
  if (byCustomer) {
    await tell(manager, [cost.technicianId], 'Khách nhờ quản lý xem chi phí phát sinh', `Khách của đơn #${order.code} thấy chi phí phát sinh chưa hợp lý. Đề xuất tạm chờ quản lý dịch vụ kết luận, bạn tiếp tục phần việc đã chốt.`,
      'QUOTE_DISPUTE_OPENED', 'SERVICE_ORDER', order.id);
  } else {
    await tell(manager, [booking.customerId], 'Kỹ thuật viên nhờ quản lý xem chi phí phát sinh', `Kỹ thuật viên của đơn #${order.code} nhờ quản lý dịch vụ xem lại việc từ chối chi phí phát sinh.`,
      'QUOTE_DISPUTE_OPENED', 'SERVICE_ORDER', order.id);
  }
  return dispute;
}

/** "Kết thúc đơn": the technician has read the refusal. The order already ended with it; nothing else changes. */
export async function acknowledgeDecline(manager: EntityManager, quotationId: string, actor: Actor): Promise<Quotation> {
  const quote = await manager.findOne(Quotation, { where: { id: quotationId }, relations: ['items'] });
  if (!quote || actor.role !== Role.TECHNICIAN || quote.technicianId !== actor.id) throw new ForbiddenException('Quotation not found');
  if (quote.status !== QuotationStatus.REJECTED) throw new BusinessException(ErrorCodes.ORDER_INVALID_TRANSITION, 'Khách chưa từ chối báo giá này.');
  if (!quote.declineAcknowledgedAt) {
    await manager.query('UPDATE quotations SET decline_acknowledged_at = now() WHERE id = $1 AND decline_acknowledged_at IS NULL', [quotationId]);
    quote.declineAcknowledgedAt = (await manager.findOneByOrFail(Quotation, { id: quotationId })).declineAcknowledgedAt;
  }
  return quote;
}

export interface QuoteDeclined {
  quotationId: string;
  declinedAt: Date | null;
  reason: string | null;
  acknowledgedAt: Date | null;
  canReport: boolean;
  supportCaseId: string | null;
}

/** For the technician whose quotation the customer refused, keyed by order id; orders without one are left out. */
export async function quoteDeclinedFor(manager: EntityManager, serviceOrderIds: string[], technicianId: string): Promise<Map<string, QuoteDeclined>> {
  if (!serviceOrderIds.length) return new Map();
  const found = await manager.find(Quotation, { where: { serviceOrderId: In(serviceOrderIds), technicianId, status: QuotationStatus.REJECTED }, order: { version: 'DESC' } });
  const quotes = (Array.isArray(found) ? found : []).filter(q => q?.status === QuotationStatus.REJECTED && !!q.id);
  const disputes = await disputesOf(manager, quotes.map(q => q.id));
  const out = new Map<string, QuoteDeclined>();
  for (const quote of quotes) {
    if (out.has(quote.serviceOrderId)) continue;
    const dispute = disputes.get(quote.id) ?? null;
    const inTime = !!quote.decidedAt && Date.now() - new Date(quote.decidedAt).getTime() <= QUOTE_REPORT_WINDOW_DAYS * 86_400_000;
    out.set(quote.serviceOrderId, { quotationId: quote.id, declinedAt: quote.decidedAt ?? null, reason: quote.declineReason ?? null, acknowledgedAt: quote.declineAcknowledgedAt ?? null,
      canReport: inTime && (!dispute || (dispute.status === 'OPEN' && !dispute.technicianRequestId)), supportCaseId: dispute?.supportCaseId ?? null });
  }
  return out;
}
