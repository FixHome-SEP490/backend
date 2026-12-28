import { In, type EntityManager } from 'typeorm';
import { Role, SupportCaseStatus, SupportCaseType, type ServiceOrderStatus } from '../../shared/enums';
import { ServiceOrder } from '../service-orders/entities/service-order.entity';
import { SupportCase } from './entities/support-case.entity';
import { allowedCaseTypes } from './support-case-policy';

export const OPEN_CASE_STATUSES = [SupportCaseStatus.OPEN, SupportCaseStatus.IN_REVIEW];
type Reader = { id: string; role: string };
type ParentFacts = Pick<SupportCase, 'status' | 'caseType' | 'customerId' | 'technicianId'> & Partial<Pick<SupportCase, 'caseScope'>>;

/** Closed, not a technician delay report, not a general case or appeal, and the reader is its customer or its technician (a replaced one included). */
export function isFollowUpParent(parent: ParentFacts, reader: Reader): boolean {
  if (![SupportCaseStatus.RESOLVED, SupportCaseStatus.REJECTED].includes(parent.status)) return false;
  if (parent.caseType === SupportCaseType.TECHNICIAN_DELAY) return false;
  // E2: a general case is asked again as a new general case; a historical appeal has no follow-up (it would add the customer).
  if (parent.caseScope) return false;
  return reader.role === Role.CUSTOMER ? parent.customerId === reader.id
    : reader.role === Role.TECHNICIAN ? parent.technicianId === reader.id : false;
}

/**
 * C06 (docs/SM-R2-HOP-DONG-GIAI-DOAN-2.md §5): the case types this reader may open as a follow-up of this case, or
 * none. The one rule behind both the command and the `canFollowUp` flag: a follow-up parent (above) and the types the
 * reader's role may open at the order's current status. `order` is undefined when the case names an order that cannot
 * be read: then nothing. No time limit after the close.
 */
export function followUpCaseTypes(parent: ParentFacts & Pick<SupportCase, 'serviceOrderId'>, reader: Reader,
  order: { status: ServiceOrderStatus } | null | undefined): SupportCaseType[] {
  if (!isFollowUpParent(parent, reader) || (parent.serviceOrderId && !order)) return [];
  return allowedCaseTypes({ role: reader.role as Role.CUSTOMER | Role.TECHNICIAN, orderStatus: order?.status ?? null });
}

/** `canFollowUp` for each of the reader's cases: two queries whatever their number, none when no case is closed. */
export async function followUpFlags(manager: EntityManager, cases: SupportCase[], reader: Reader): Promise<Set<string>> {
  const parents = cases.filter(item => isFollowUpParent(item, reader));
  if (!parents.length) return new Set();
  const orderIds = [...new Set(parents.map(item => item.serviceOrderId).filter((id): id is string => !!id))];
  const [orders, open] = await Promise.all([
    orderIds.length ? manager.find(ServiceOrder, { where: { id: In(orderIds) }, select: ['id', 'status'] }) : Promise.resolve([] as ServiceOrder[]),
    manager.find(SupportCase, { where: { parentCaseId: In(parents.map(item => item.id)), createdByUserId: reader.id,
      status: In(OPEN_CASE_STATUSES) }, select: ['id', 'parentCaseId'] }),
  ]);
  const orderOf = new Map(orders.map(order => [order.id, order] as const));
  const busy = new Set(open.map(item => item.parentCaseId));
  return new Set(parents.filter(item => !busy.has(item.id)
    && followUpCaseTypes(item, reader, item.serviceOrderId ? orderOf.get(item.serviceOrderId) : null).length)
    .map(item => item.id));
}
