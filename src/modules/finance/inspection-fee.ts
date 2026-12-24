import type { EntityManager } from 'typeorm';
import { BusinessException } from '../../common/exceptions/business.exception';
import { ErrorCodes } from '../../shared/constants';
import {
  CancelActor, CheckInResult, CostItemType, InvoiceKind, PaymentStatus, QuotationStatus, Role,
  ServiceOrderStatus, ServicePricingMode,
} from '../../shared/enums';
import { AuditLog } from '../audit-log/entities/audit-log.entity';
import { guaranteeOf } from '../booking-guarantee/booking-guarantee';
import { Booking } from '../bookings/entities/booking.entity';
import { Quotation } from '../quotations/entities/quotation.entity';
import { ArrivalCheckIn } from '../service-orders/entities/arrival-check-in.entity';
import { Cancellation } from '../service-orders/entities/cancellation.entity';
import { InvoiceItem } from '../service-orders/entities/invoice-item.entity';
import { Invoice } from '../service-orders/entities/invoice.entity';
import { OrderStatusHistory } from '../service-orders/entities/order-status-history.entity';
import { ServiceOrder } from '../service-orders/entities/service-order.entity';
import { TechnicianAssignment } from '../service-orders/entities/technician-assignment.entity';
import {
  INSPECTION_FEE_ACK_ACTION, INSPECTION_FEE_LINE_LABEL, INSPECTION_FEE_SOURCE_TYPE, QUOTE_REJECTED_REASON,
  readInspectionFeeTerms, type InspectionFeeTerms,
} from './inspection-fee-terms';

/** Why one cancelled order may carry the inspection fee, and who earns it. */
export interface InspectionFeeBasis {
  serviceOrderId: string;
  bookingId: string;
  visitGroupId: string | null;
  /** invoice_items.source_item_id of the fee line: the visit group, else the solo booking. */
  scopeId: string;
  /** The technician who sent the refused quotation and checked in on this order. */
  technicianId: string;
  quotationId: string;
  amountVnd: number;
  terms: InspectionFeeTerms;
}

const byNewest = { createdAt: 'DESC' as const };

/**
 * The single source of "this order may carry the inspection fee" (mục 4.1, five
 * groups; group C5 is checked by the visit charge). Returns null on any doubt.
 */
export async function inspectionFeeBasis(manager: EntityManager, serviceOrderId: string): Promise<InspectionFeeBasis | null> {
  const order = await manager.findOneBy(ServiceOrder, { id: serviceOrderId });
  if (!order || order.status !== ServiceOrderStatus.CANCELLED || order.completionRequestedAt) return null;
  const booking = await manager.findOneBy(Booking, { id: order.bookingId });
  const terms = readInspectionFeeTerms(booking?.inspectionFeeTerms);
  // 4. The fee the customer agreed to, on an inspection-required device only.
  if (!booking || !terms || booking.pricingModeSnapshot !== ServicePricingMode.INSPECTION_REQUIRED) return null;
  // A booking with a guarantee never pays an inspection fee as well.
  if (await guaranteeOf(manager, booking)) return null;

  // 1. Cancelled by the customer refusing the quotation: status, history and cancellation agree.
  const [history] = await manager.find(OrderStatusHistory, {
    where: { serviceOrderId, toStatus: ServiceOrderStatus.CANCELLED }, order: byNewest, take: 1,
  });
  if (!history || history.reason !== QUOTE_REJECTED_REASON || history.actorRole !== Role.CUSTOMER ||
      history.actorUserId !== booking.customerId || history.fromStatus !== ServiceOrderStatus.EN_ROUTE) return null;
  const [cancellation] = await manager.find(Cancellation, { where: { serviceOrderId }, order: byNewest, take: 1 });
  if (!cancellation || cancellation.reason !== QUOTE_REJECTED_REASON || cancellation.actor !== CancelActor.CUSTOMER ||
      cancellation.actorUserId !== booking.customerId || cancellation.stateAtCancel !== ServiceOrderStatus.EN_ROUTE) return null;

  // 2. Exactly one sent quotation the customer refused; none approved.
  const quotations = await manager.findBy(Quotation, { serviceOrderId });
  if (quotations.some((quote) => quote.status === QuotationStatus.APPROVED)) return null;
  const refused = quotations.filter((quote) => quote.status === QuotationStatus.REJECTED);
  if (refused.length !== 1 || !refused[0].sentAt || !refused[0].decidedAt || !refused[0].technicianId) return null;
  const quotation = refused[0];

  // 3. That technician held the order and checked in validly after the customer agreed to the fee.
  const [assignment] = await manager.find(TechnicianAssignment, { where: { serviceOrderId }, order: { assignedAt: 'DESC' }, take: 1 });
  if (!assignment || assignment.technicianId !== quotation.technicianId) return null;
  const checkIns = await manager.findBy(ArrivalCheckIn, { serviceOrderId, technicianId: quotation.technicianId, result: CheckInResult.VALID });
  const agreedAt = Date.parse(terms.acceptedAt);
  if (!checkIns.some((checkIn) => new Date(checkIn.checkedInAt).getTime() >= agreedAt)) return null;

  // 4. The customer acknowledged this exact fee when refusing (strict receipt).
  const receipts = await manager.findBy(AuditLog, { action: INSPECTION_FEE_ACK_ACTION, resourceType: 'quotation', resourceId: quotation.id });
  const after = receipts[0]?.after as Record<string, unknown> | undefined;
  if (receipts.length !== 1 || receipts[0].actorUserId !== booking.customerId || receipts[0].actorRole !== Role.CUSTOMER ||
      after?.version !== 1 || after.serviceOrderId !== order.id || after.amountVnd !== terms.amountVnd ||
      after.policyVersion !== terms.policyVersion) return null;

  return {
    serviceOrderId: order.id,
    bookingId: booking.id,
    visitGroupId: booking.visitGroupId ?? null,
    scopeId: booking.visitGroupId ?? booking.id,
    technicianId: quotation.technicianId,
    quotationId: quotation.id,
    amountVnd: terms.amountVnd,
    terms,
  };
}

export type VisitInspectionStatus = 'pending' | 'included_in_labor' | 'not_applicable' | 'due' | 'paid';

export interface VisitInspectionCandidate {
  serviceOrderId: string;
  basis: InspectionFeeBasis | null;
  invoice: Pick<Invoice, 'id' | 'kind' | 'paymentStatus'> | null;
}

/**
 * C5, checked top to bottom, first match wins:
 * 1 open device → pending; 2 any repaired → included_in_labor; 3 any interrupted →
 * not_applicable; 4 a valid refused quotation → one fee (due/paid); 5 otherwise not_applicable.
 * Candidates are the refused devices in sequence order.
 */
export function decideVisitInspection(input: {
  waiting: number;
  anySucceeded: boolean;
  anyInterrupted: boolean;
  candidates: VisitInspectionCandidate[];
}): { status: VisitInspectionStatus; host: VisitInspectionCandidate | null } {
  if (input.waiting > 0) return { status: 'pending', host: null };
  if (input.anySucceeded) return { status: 'included_in_labor', host: null };
  if (input.anyInterrupted) return { status: 'not_applicable', host: null };
  const host = input.candidates.find((candidate) => candidate.basis) ?? null;
  if (!host) return { status: 'not_applicable', host: null };
  if (host.invoice && host.invoice.kind !== InvoiceKind.INSPECTION) return { status: 'not_applicable', host: null };
  return { status: host.invoice?.paymentStatus === PaymentStatus.PAID ? 'paid' : 'due', host };
}

/**
 * Writes the INSPECTION invoice and its one line. The DB triggers refuse any
 * other shape, a second fee for the same scope, or an order that is not cancelled.
 */
export async function issueInspectionInvoice(manager: EntityManager, basis: InspectionFeeBasis, commissionRateBps: number, now = new Date()): Promise<Invoice> {
  if (!Number.isSafeInteger(commissionRateBps) || commissionRateBps < 0 || commissionRateBps > 10000) {
    throw new BusinessException(ErrorCodes.VALIDATION_FAILED, 'Invalid commission configuration');
  }
  const rate = commissionRateBps / 10000;
  const amount = basis.amountVnd;
  const invoice = await manager.save(Invoice, manager.create(Invoice, {
    serviceOrderId: basis.serviceOrderId,
    kind: InvoiceKind.INSPECTION,
    laborTotal: amount,
    partsTotal: 0,
    fixHomePartsTotal: 0,
    technicianPartsTotal: 0,
    technicianPartWarrantyFeeTotal: 0,
    shippingFee: 0,
    shippingPolicyVersion: 'LEGACY_100_0',
    customerShippingShare: 0,
    technicianShippingShare: 0,
    shippingShipments: null,
    grandTotal: amount,
    // Option A: the fee is labour, commission at the current rate on the fee actually collected.
    commissionBase: 'LABOR',
    commissionRateSnapshot: rate,
    commissionAmount: Math.round(amount * rate),
    paymentStatus: PaymentStatus.UNPAID,
    issuedAt: now,
  }));
  await manager.insert(InvoiceItem, {
    invoiceId: invoice.id,
    sourceType: INSPECTION_FEE_SOURCE_TYPE,
    sourceItemId: basis.scopeId,
    type: CostItemType.LABOR,
    description: INSPECTION_FEE_LINE_LABEL,
    quantity: 1,
    unitPrice: amount,
    lineTotal: amount,
    warrantyDaysSnapshot: 0,
    partSource: null,
    partWarrantyOption: null,
    warrantyFee: null,
  });
  return invoice;
}
