import { In, IsNull, Not, type EntityManager } from 'typeorm';
import { CancelActor, Role, ServiceOrderStatus, SupportCaseType } from '../../shared/enums';
import { QuoteDispute, type QuoteDisputeStatus } from '../booking-guarantee/entities/quote-dispute.entity';
import { QUOTE_REJECTED_REASON } from '../finance/inspection-fee-terms';
import { Quotation } from '../quotations/entities/quotation.entity';
import { SupportCase } from '../support-cases/entities/support-case.entity';
import {
  DELAY_NOTICE_CANCEL_REASON, DELAY_NOTICE_VISIT_CANCEL_REASON, ON_BEHALF_OF_CUSTOMER_PREFIX, QUOTE_UNREASONABLE_REASON, SUPPORT_REBOOK_CONSENT_REASON,
} from './cancel-reasons';
import type { Cancellation } from './entities/cancellation.entity';
import type { ServiceOrder } from './entities/service-order.entity';
import { NO_DEPARTURE_CANCEL_REASON } from './no-departure';

/** FH-03: why a cancelled order ended, for whoever may read the order; null for an order that is not cancelled. */
export interface CancellationView {
  /** Null when it is not known, an admin did it, or another technician did and the reader is a technician. */
  by: 'customer' | 'technician' | 'service_manager' | 'system' | null;
  /** A sentence the server writes, or the reader's own words; staff read what was typed. */
  reason: string | null;
  at: string | null;
  /** The manager's latest conclusion about a quotation of this order, in the words both parties were told. */
  quoteDispute: { decision: Exclude<QuoteDisputeStatus, 'OPEN'>; decidedAt: string; caseId: string | null; conclusionText: string | null } | null;
}

/** Reasons the server writes itself, as every party may read them. */
const STANDARD_REASONS: Record<string, string> = {
  [NO_DEPARTURE_CANCEL_REASON]: NO_DEPARTURE_CANCEL_REASON,
  [DELAY_NOTICE_CANCEL_REASON]: DELAY_NOTICE_CANCEL_REASON,
  [DELAY_NOTICE_VISIT_CANCEL_REASON]: DELAY_NOTICE_VISIT_CANCEL_REASON,
  [QUOTE_UNREASONABLE_REASON]: QUOTE_UNREASONABLE_REASON,
  [QUOTE_REJECTED_REASON]: 'Khách từ chối báo giá',
  [SUPPORT_REBOOK_CONSENT_REASON]: 'Khách đồng ý đặt lại lịch theo đề xuất hỗ trợ',
};

type Reader = { id: string; role: string };
const isStaff = (reader: Reader) => reader.role === Role.SERVICE_MANAGER || reader.role === Role.ADMIN;
const iso = (value: Date | string | null | undefined): string | null => (value ? new Date(value).toISOString() : null);

export function cancelReasonFor(cancellation: Pick<Cancellation, 'reason' | 'actorUserId'>, reader: Reader): string | null {
  const standard = STANDARD_REASONS[cancellation.reason];
  if (standard) return standard;
  if (isStaff(reader) || cancellation.actorUserId === reader.id) return cancellation.reason;
  return cancellation.reason?.startsWith(ON_BEHALF_OF_CUSTOMER_PREFIX) ? 'Quản lý dịch vụ hủy theo yêu cầu của khách' : null;
}

function cancelledBy(cancellation: Pick<Cancellation, 'reason' | 'actor' | 'actorUserId'>, reader: Reader): CancellationView['by'] {
  if (cancellation.reason === NO_DEPARTURE_CANCEL_REASON) return 'system';
  if (cancellation.actor === CancelActor.ADMIN) return null;
  // Someone who left the order learns nothing about the technician who came after them.
  if (cancellation.actor === CancelActor.TECHNICIAN && reader.role === Role.TECHNICIAN && cancellation.actorUserId !== reader.id) return null;
  return cancellation.actor;
}

/** `staffReadsCases`: the staff reader has support:read_all, so the case can be opened. */
export async function cancellationView(manager: EntityManager, order: Pick<ServiceOrder, 'id' | 'status' | 'cancelledAt'>, cancellation: Cancellation | null,
  reader: Reader, staffReadsCases = false): Promise<CancellationView | null> {
  if (order.status !== ServiceOrderStatus.CANCELLED) return null;
  return {
    by: cancellation ? cancelledBy(cancellation, reader) : null,
    reason: cancellation ? cancelReasonFor(cancellation, reader) : null,
    at: iso(order.cancelledAt ?? cancellation?.createdAt),
    quoteDispute: await concludedDispute(manager, order.id, reader, staffReadsCases),
  };
}

async function concludedDispute(manager: EntityManager, orderId: string, reader: Reader, staffReadsCases: boolean): Promise<CancellationView['quoteDispute']> {
  // A conclusion about an additional cost never ended an order.
  let disputes = await manager.find(QuoteDispute, { where: { serviceOrderId: orderId, targetType: 'INITIAL_QUOTATION', decidedAt: Not(IsNull()) }, order: { decidedAt: 'DESC' } });
  if (disputes.length && reader.role === Role.TECHNICIAN) {
    // Only a conclusion about their own quotation.
    const own = new Set((await manager.find(Quotation, { where: { id: In(disputes.map(d => d.quotationId)), technicianId: reader.id }, select: { id: true } })).map(q => q.id));
    disputes = disputes.filter(d => own.has(d.quotationId));
  }
  const dispute = disputes.find(d => d.status !== 'OPEN');
  if (!dispute) return null;
  let canOpen = isStaff(reader) && staffReadsCases;
  if (!isStaff(reader)) {
    // The same rule as GET /support/cases/mine/:id.
    const item = await manager.findOne(SupportCase, { where: { id: dispute.supportCaseId }, select: { id: true, customerId: true, technicianId: true, caseType: true } });
    canOpen = !!item && item.caseType !== SupportCaseType.TECHNICIAN_DELAY && (reader.role === Role.CUSTOMER ? item.customerId : item.technicianId) === reader.id;
  }
  return { decision: dispute.status as Exclude<QuoteDisputeStatus, 'OPEN'>, decidedAt: iso(dispute.decidedAt)!, caseId: canOpen ? dispute.supportCaseId : null,
    conclusionText: dispute.conclusionText ?? null };
}
