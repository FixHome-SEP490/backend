import { In, type EntityManager } from 'typeorm';
import { InterruptionRebookSource } from '../bookings/entities/interruption-rebook.entity';
import { ServiceOrder } from '../service-orders/entities/service-order.entity';
import { Role, SupportCaseStatus } from '../../shared/enums';
import type { SupportCase } from './entities/support-case.entity';
import { buildInterruptionDraft } from '../bookings/interruption-draft';
import type { RebookConsentState } from './rebook-consent';

/** Who the case waits for, as its customer or technician may know it. An admin review is still FixHome. */
// SM R2 phase 2 adds values only (technician; CONFIRM_PROPOSAL, WAIT_FOR_TECHNICIAN, VIEW_NEW_ORDER); old clients map
// an unknown value to null (mobile) or fall back on the status (web).
export type CaseWaitingOn = 'fixhome' | 'customer' | 'technician' | 'none';
export type CaseNextStep = 'WAIT_FOR_REVIEW' | 'BEING_HANDLED' | 'CONFIRM_PROPOSAL' | 'CONFIRM_REBOOK' | 'WAIT_FOR_TECHNICIAN'
  | 'VIEW_NEW_ORDER' | 'VIEW_RESULT';
export const CASE_WAITING_ON: readonly CaseWaitingOn[] = ['fixhome', 'customer', 'technician', 'none'];
export const CASE_NEXT_STEPS: readonly CaseNextStep[] = ['WAIT_FOR_REVIEW', 'BEING_HANDLED', 'CONFIRM_PROPOSAL', 'CONFIRM_REBOOK',
  'WAIT_FOR_TECHNICIAN', 'VIEW_NEW_ORDER', 'VIEW_RESULT'];

type ProgressSource = Pick<SupportCase, 'id' | 'status' | 'resolutionCode' | 'interruptionCommandId' | 'bookingId' | 'serviceOrderId'>;

/** The manager closed the order for a new booking; the customer books it through the interruption draft. */
const closedForRebook = (item: ProgressSource) => item.status === SupportCaseStatus.RESOLVED
  && item.resolutionCode === 'interrupted_for_rebook' && !!item.interruptionCommandId;

type Progress = { waitingOn: CaseWaitingOn; nextStep: CaseNextStep };

/**
 * B01/B03 (contract §1.5): an open case with a proposal in force. The customer sees each step of the consent; the
 * case's technician sees FixHome handling it until the customer agrees, then only the result (the order stopped).
 */
function consentProgress(role: string, consent: RebookConsentState, awaitingRebook: boolean): Progress {
  const accepted = consent.status === 'ACCEPTED';
  if (role !== Role.CUSTOMER) return accepted ? { waitingOn: 'none', nextStep: 'VIEW_RESULT' } : { waitingOn: 'fixhome', nextStep: 'BEING_HANDLED' };
  if (consent.status === 'PENDING') return { waitingOn: 'customer', nextStep: 'CONFIRM_PROPOSAL' };
  if (!accepted) return { waitingOn: 'fixhome', nextStep: 'BEING_HANDLED' };
  if (consent.rebookServiceOrderId) return { waitingOn: 'fixhome', nextStep: 'VIEW_NEW_ORDER' };
  if (consent.rebooked) return { waitingOn: 'technician', nextStep: 'WAIT_FOR_TECHNICIAN' };
  // Accepted but the rebook screen would refuse now: FixHome follows up rather than offering a dead button.
  return awaitingRebook ? { waitingOn: 'customer', nextStep: 'CONFIRM_REBOOK' } : { waitingOn: 'fixhome', nextStep: 'BEING_HANDLED' };
}

export function mineProgress(item: ProgressSource, role: string, awaitingRebook: boolean, consent?: RebookConsentState | null): Progress {
  if (role === Role.CUSTOMER && consent?.rebookServiceOrderId
    && [SupportCaseStatus.RESOLVED, SupportCaseStatus.REJECTED].includes(item.status)) {
    return { waitingOn: 'none', nextStep: 'VIEW_NEW_ORDER' };
  }
  if (item.status === SupportCaseStatus.OPEN) return { waitingOn: 'fixhome', nextStep: 'WAIT_FOR_REVIEW' };
  if (item.status === SupportCaseStatus.IN_REVIEW) {
    return consent ? consentProgress(role, consent, awaitingRebook) : { waitingOn: 'fixhome', nextStep: 'BEING_HANDLED' };
  }
  if (role === Role.CUSTOMER && awaitingRebook && closedForRebook(item)) return { waitingOn: 'customer', nextStep: 'CONFIRM_REBOOK' };
  return { waitingOn: 'none', nextStep: 'VIEW_RESULT' };
}

/**
 * The customer's cases closed for a new booking that the customer has not booked yet: no rebook source row for
 * the closed booking nor for the case (the same links the interruption rebook writes), mapped to that closed booking.
 * B02: with the customer's id, a case also needs the interruption draft the rebook screen opens to build now, so the
 * step is never offered when that screen would refuse. Reads only; a technician never has this step.
 */
export async function casesAwaitingRebook(
  manager: EntityManager, items: ProgressSource[], role: string, customerId?: string,
  consent: ReadonlyMap<string, RebookConsentState> = new Map(),
): Promise<Map<string, string>> {
  if (role !== Role.CUSTOMER) return new Map();
  // B01/B03: an open case the customer agreed to stop, not booked again yet; its closed booking is the proposal's.
  const consented = new Map(items
    .filter(item => item.status === SupportCaseStatus.IN_REVIEW)
    .map(item => [item.id, consent.get(item.id)] as const)
    .filter((entry): entry is readonly [string, RebookConsentState] =>
      entry[1]?.status === 'ACCEPTED' && !entry[1].rebooked && !entry[1].rebookServiceOrderId)
    .map(([id, state]) => [id, state.proposal.bookingId] as const));
  const candidates = items.filter(closedForRebook);
  if (!candidates.length) return verifiedByDraft(manager, consented, role, customerId);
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
  const awaiting = new Map(candidates
    .filter(item => sources.get(item.id) && !usedCases.has(item.id) && !usedBookings.has(sources.get(item.id)!))
    .map(item => [item.id, sources.get(item.id)!] as const));
  for (const [caseId, bookingId] of consented) awaiting.set(caseId, bookingId);
  return verifiedByDraft(manager, awaiting, role, customerId);
}

/** Keeps only the cases the rebook screen would open for this customer now (both the legacy and the consent branch). */
async function verifiedByDraft(manager: EntityManager, awaiting: Map<string, string>, role: string, customerId?: string) {
  if (customerId) {
    for (const [caseId, bookingId] of awaiting) {
      const draft = await buildInterruptionDraft(manager, bookingId, { id: customerId, role }).catch(() => null);
      if (!draft?.items.some(entry => entry.sourceCaseId === caseId)) awaiting.delete(caseId);
    }
  }
  return awaiting;
}
