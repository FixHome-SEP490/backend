import { In, type EntityManager } from 'typeorm';
import { InterruptionRebookSource } from '../bookings/entities/interruption-rebook.entity';
import { ServiceOrder } from '../service-orders/entities/service-order.entity';
import { Role, SupportCaseStatus } from '../../shared/enums';
import type { SupportCase } from './entities/support-case.entity';

/** Who the case waits for, as its customer or technician may know it. An admin review is still FixHome. */
export type CaseWaitingOn = 'fixhome' | 'customer' | 'none';
export type CaseNextStep = 'WAIT_FOR_REVIEW' | 'BEING_HANDLED' | 'CONFIRM_REBOOK' | 'VIEW_RESULT';
export const CASE_WAITING_ON: readonly CaseWaitingOn[] = ['fixhome', 'customer', 'none'];
export const CASE_NEXT_STEPS: readonly CaseNextStep[] = ['WAIT_FOR_REVIEW', 'BEING_HANDLED', 'CONFIRM_REBOOK', 'VIEW_RESULT'];

type ProgressSource = Pick<SupportCase, 'id' | 'status' | 'resolutionCode' | 'interruptionCommandId' | 'bookingId' | 'serviceOrderId'>;

/** The manager closed the order for a new booking; the customer books it through the interruption draft. */
const closedForRebook = (item: ProgressSource) => item.status === SupportCaseStatus.RESOLVED
  && item.resolutionCode === 'interrupted_for_rebook' && !!item.interruptionCommandId;

export function mineProgress(item: ProgressSource, role: string, awaitingRebook: boolean): { waitingOn: CaseWaitingOn; nextStep: CaseNextStep } {
  if (item.status === SupportCaseStatus.OPEN) return { waitingOn: 'fixhome', nextStep: 'WAIT_FOR_REVIEW' };
  if (item.status === SupportCaseStatus.IN_REVIEW) return { waitingOn: 'fixhome', nextStep: 'BEING_HANDLED' };
  if (role === Role.CUSTOMER && awaitingRebook && closedForRebook(item)) return { waitingOn: 'customer', nextStep: 'CONFIRM_REBOOK' };
  return { waitingOn: 'none', nextStep: 'VIEW_RESULT' };
}

/**
 * The customer's cases closed for a new booking that the customer has not booked yet: no rebook source row for
 * the closed booking nor for the case (the same links the interruption rebook writes). Reads only; a technician
 * never has this step.
 */
export async function casesAwaitingRebook(manager: EntityManager, items: ProgressSource[], role: string): Promise<Set<string>> {
  const candidates = role === Role.CUSTOMER ? items.filter(closedForRebook) : [];
  if (!candidates.length) return new Set();
  const orderIds = candidates.filter(item => !item.bookingId && item.serviceOrderId).map(item => item.serviceOrderId!);
  const orders = orderIds.length
    ? await manager.find(ServiceOrder, { where: { id: In(orderIds) }, select: ['id', 'bookingId'] }) : [];
  const bookingOf = new Map(orders.map(order => [order.id, order.bookingId]));
  const sources = new Map(candidates.map(item => [item.id, item.bookingId ?? bookingOf.get(item.serviceOrderId ?? '') ?? null]));
  const bookingIds = [...new Set([...sources.values()].filter((id): id is string => !!id))];
  const links = await manager.find(InterruptionRebookSource, {
    where: [
      { sourceCaseId: In(candidates.map(item => item.id)) },
      ...(bookingIds.length ? [{ sourceBookingId: In(bookingIds) }] : []),
    ],
    select: ['sourceCaseId', 'sourceBookingId'],
  });
  const usedCases = new Set(links.map(link => link.sourceCaseId));
  const usedBookings = new Set(links.map(link => link.sourceBookingId));
  // Without a known closed booking the step cannot be offered truthfully.
  return new Set(candidates
    .filter(item => sources.get(item.id) && !usedCases.has(item.id) && !usedBookings.has(sources.get(item.id)!))
    .map(item => item.id));
}
