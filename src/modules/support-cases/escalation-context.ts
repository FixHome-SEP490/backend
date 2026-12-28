import type { EntityManager } from 'typeorm';
import { SupportCaseStatus } from '../../shared/enums';
import { AuditLog } from '../audit-log/entities/audit-log.entity';
import { maskEmail, maskPhone } from '../technicians/service-manager-directory.service';
import { User } from '../users/entities/user.entity';
import { personOfCase } from './account-help.service';
import type { SupportCaseEscalationDto, SupportCasePersonDto, SupportCaseRequesterDto } from './dto/support-case-response.dto';
import { SupportCaseAdminResponse } from './entities/support-case-admin-response.entity';
import type { SupportCase } from './entities/support-case.entity';

const ESCALATE_ACTION = 'SUPPORT_CASE_ESCALATE_ADMIN';

/**
 * SM-06: what a reader of the case detail (an admin asked to help above all) needs to know who the case is about, who is
 * in charge and why it was escalated. Read only. The case stays one case and its service manager stays in charge: an
 * escalation never moves `assignedManagerId`. The person's name and masked contact need user:read_all; without it only
 * the id and role are given. Reason and evidence come from the escalation audit, which no later change of the case edits.
 */
export async function readEscalationContext(manager: EntityManager, item: SupportCase, showPerson: boolean):
Promise<{ requester: SupportCaseRequesterDto | null; assignedManager: SupportCasePersonDto | null; escalation: SupportCaseEscalationDto | null }> {
  const requesterId = personOfCase(item);
  const audit = await manager.findOne(AuditLog, {
    where: { resourceType: 'support_case', resourceId: item.id, action: ESCALATE_ACTION }, order: { createdAt: 'DESC' },
  });
  const answer = audit ? await manager.findOne(SupportCaseAdminResponse, { where: { escalationAuditId: audit.id } }) : null;
  const person = async (id: string | null | undefined): Promise<User | null> => (id ? manager.findOne(User, {
    where: { id }, select: { id: true, role: true, fullName: true, status: true, email: true, phoneNumber: true } }) : null);
  const [requester, owner, escalatedBy, admin] = await Promise.all([
    person(requesterId), person(item.assignedManagerId), person(audit?.actorUserId), person(answer?.adminId),
  ]);
  const staff = (id: string | null | undefined, user: User | null) => (id ? { id, fullName: user?.fullName ?? null } : null);
  const open = [SupportCaseStatus.OPEN, SupportCaseStatus.IN_REVIEW].includes(item.status);
  return {
    requester: requester ? {
      userId: requester.id, role: requester.role,
      fullName: showPerson ? requester.fullName : null, status: showPerson ? requester.status : null,
      emailMasked: showPerson ? maskEmail(requester.email) : null, phoneMasked: showPerson ? maskPhone(requester.phoneNumber) : null,
    } : null,
    assignedManager: staff(item.assignedManagerId, owner),
    escalation: audit ? {
      state: answer ? 'ANSWERED' : open && item.resolutionCode === 'escalate_admin' ? 'WAITING_ADMIN' : 'CLOSED',
      escalatedAt: audit.createdAt, escalatedBy: staff(audit.actorUserId, escalatedBy),
      reason: typeof audit.after?.reason === 'string' ? audit.after.reason : null,
      evidenceRefs: Array.isArray(audit.after?.evidenceRefs) ? audit.after.evidenceRefs.filter((ref: unknown): ref is string => typeof ref === 'string') : [],
      adminResponse: answer ? { conclusion: answer.conclusion, note: answer.note, respondedAt: answer.createdAt, adminName: admin?.fullName ?? null } : null,
    } : null,
  };
}
