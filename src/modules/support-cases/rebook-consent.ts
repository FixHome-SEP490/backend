import { In, Not, type EntityManager } from 'typeorm';
import { InterruptionRebookSource } from '../bookings/entities/interruption-rebook.entity';
import { AuditLog } from '../audit-log/entities/audit-log.entity';
import { Notification } from '../notifications/entities/notification.entity';
import { SupportCaseStatus } from '../../shared/enums';
import { SupportCase } from './entities/support-case.entity';
import { SupportCaseRebookProposal, type RebookProposalStatus } from './entities/support-case-rebook-proposal.entity';

/** B01/B03: where a case stands in the consented rebook, read from the proposal, the rebook source and the linked order. */
export type RebookConsentState = {
  proposal: SupportCaseRebookProposal;
  status: Exclude<RebookProposalStatus, 'INVALIDATED'>;
  /** The customer confirmed the new booking (an interruption_rebook_sources row points at this case). */
  rebooked: boolean;
  rebookServiceOrderId: string | null;
};

/**
 * The latest proposal that is still in force per case (an invalidated one is history). One query for the proposals and
 * one for the rebook sources, whatever the number of cases.
 */
export async function rebookConsentStates(
  manager: EntityManager, cases: Array<Pick<SupportCase, 'id' | 'rebookServiceOrderId'>>,
): Promise<Map<string, RebookConsentState>> {
  const states = new Map<string, RebookConsentState>();
  if (!cases.length) return states;
  const proposals = await manager.find(SupportCaseRebookProposal, {
    where: { caseId: In(cases.map(item => item.id)), status: Not('INVALIDATED') }, order: { proposedAt: 'DESC' },
  });
  const latest = new Map<string, SupportCaseRebookProposal>();
  for (const proposal of proposals) if (!latest.has(proposal.caseId)) latest.set(proposal.caseId, proposal);
  const accepted = [...latest.values()].filter(proposal => proposal.status === 'ACCEPTED').map(proposal => proposal.caseId);
  const sources = accepted.length
    ? await manager.find(InterruptionRebookSource, { where: { sourceCaseId: In(accepted) }, select: ['sourceCaseId'] }) : [];
  const rebooked = new Set(sources.map(source => source.sourceCaseId));
  for (const item of cases) {
    const proposal = latest.get(item.id);
    if (!proposal) continue;
    states.set(item.id, {
      proposal, status: proposal.status as RebookConsentState['status'], rebooked: rebooked.has(item.id),
      rebookServiceOrderId: proposal.status === 'ACCEPTED' ? item.rebookServiceOrderId ?? null : null,
    });
  }
  return states;
}

/** Since the customer accepted, the old technician's thread is history (chat readOnlyReason technician_replaced). */
export async function technicianReplacedByConsent(manager: EntityManager, caseId: string): Promise<boolean> {
  return await manager.count(SupportCaseRebookProposal, { where: { caseId, status: 'ACCEPTED' } }) > 0;
}

export const SUPPORT_REBOOK_ORDER_LINKED = 'SUPPORT_REBOOK_ORDER_LINKED';

/**
 * B03: inside the transaction where a technician takes a booking (its row already locked, the order just ensured):
 * when that booking is the confirmed rebook of a consented case, link its one order to the case. Never creates an
 * order or assigns anyone, never overwrites another linked order, and never makes the acceptance fail.
 */
export async function linkConsentedRebookOrder(
  manager: EntityManager, bookingId: string, serviceOrderId: string, actor: { id: string; role: string },
): Promise<void> {
  const source = await manager.findOneBy(InterruptionRebookSource, { targetBookingId: bookingId });
  if (!source) return;
  const proposal = await manager.findOneBy(SupportCaseRebookProposal, { caseId: source.sourceCaseId, status: 'ACCEPTED' });
  if (!proposal) return;
  // Booking, then order, then case: the order every case command uses.
  const supportCase = await manager.findOne(SupportCase, { where: { id: proposal.caseId }, lock: { mode: 'pessimistic_write' } });
  if (!supportCase || supportCase.rebookServiceOrderId === serviceOrderId) return;
  const open = [SupportCaseStatus.OPEN, SupportCaseStatus.IN_REVIEW].includes(supportCase.status);
  if (supportCase.rebookServiceOrderId || !open) {
    await manager.insert(AuditLog, { actorUserId: actor.id, actorRole: actor.role, action: `${SUPPORT_REBOOK_ORDER_LINKED}_SKIPPED`,
      resourceType: 'support_case', resourceId: supportCase.id, before: null, ip: null, userAgent: null,
      after: { serviceOrderId, linkedServiceOrderId: supportCase.rebookServiceOrderId ?? null, caseStatus: supportCase.status } });
    return;
  }
  const version = supportCase.workflowVersion ?? 0;
  await manager.update(SupportCase, supportCase.id, { rebookServiceOrderId: serviceOrderId, workflowVersion: version + 1 });
  await manager.insert(AuditLog, { actorUserId: actor.id, actorRole: actor.role, action: SUPPORT_REBOOK_ORDER_LINKED,
    resourceType: 'support_case', resourceId: supportCase.id, before: { rebookServiceOrderId: null }, ip: null, userAgent: null,
    after: { rebookServiceOrderId: serviceOrderId, proposalId: proposal.id, workflowVersion: version + 1 } });
  if (supportCase.assignedManagerId) {
    await manager.insert(Notification, { userId: supportCase.assignedManagerId, title: 'Kỹ thuật viên mới đã nhận việc',
      message: 'Lịch hẹn đặt lại của hồ sơ hỗ trợ đã có kỹ thuật viên nhận. Xác nhận và đóng hồ sơ.',
      type: 'SUPPORT_REBOOK_ORDER_LINKED', referenceType: 'SUPPORT_CASE', referenceId: supportCase.id, isRead: false });
  }
}
