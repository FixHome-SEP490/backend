import { describe, expect, it, vi } from 'vitest';
import { Role, SupportCaseStatus } from '../../shared/enums';
import { AuditLog } from '../audit-log/entities/audit-log.entity';
import { User } from '../users/entities/user.entity';
import { SupportCaseAdminResponse } from './entities/support-case-admin-response.entity';
import { readEscalationContext } from './escalation-context';

type Row = Record<string, any>;
const AT = new Date('2026-12-27T02:00:00Z');
const USERS: Row[] = [
  { id: 'customer-1', role: Role.CUSTOMER, fullName: 'Nguyễn Văn A', status: 'active', email: 'khach@example.com', phoneNumber: '0901234567' },
  { id: 'tech-1', role: Role.TECHNICIAN, fullName: 'Trần Thợ', status: 'locked', email: 'tho@example.com', phoneNumber: null },
  { id: 'sm-1', role: Role.SERVICE_MANAGER, fullName: 'Quản lý Một', status: 'active', email: 'sm@example.com', phoneNumber: null },
  { id: 'admin-1', role: Role.ADMIN, fullName: 'Quản trị Một', status: 'active', email: 'admin@example.com', phoneNumber: null },
];
const caseOf = (over: Row = {}) => ({ id: 'case-1', status: SupportCaseStatus.IN_REVIEW, resolutionCode: 'escalate_admin', customerId: 'customer-1',
  technicianId: null, createdByUserId: 'customer-1', contactSource: null, assignedManagerId: 'sm-1', ...over });
const audit = { id: 'audit-1', actorUserId: 'sm-1', createdAt: AT, after: { reason: 'Khách không còn dùng email cũ, cần đổi email.', evidenceRefs: ['ev-1'], commandId: 'c' } };
function managerOf({ escalation = null as Row | null, answer = null as Row | null } = {}) {
  return { findOne: vi.fn(async (entity: unknown, options: Row) => {
    if (entity === AuditLog) return escalation;
    if (entity === SupportCaseAdminResponse) return escalation && options.where.escalationAuditId === escalation.id ? answer : null;
    if (entity === User) return USERS.find((user) => user.id === options.where.id) ?? null;
    throw new Error('unexpected entity');
  }) };
}
const read = (manager: Row, item: Row, showPerson = true) => readEscalationContext(manager as never, item as never, showPerson);

describe('SM-06 what an admin gets with an escalated case', () => {
  it('carries the requester, the manager still in charge, the reason and the evidence', async () => {
    const context = await read(managerOf({ escalation: audit }), caseOf());
    expect(context).toEqual({
      requester: { userId: 'customer-1', role: 'customer', fullName: 'Nguyễn Văn A', status: 'active', emailMasked: 'k***@example.com', phoneMasked: '090••••567' },
      assignedManager: { id: 'sm-1', fullName: 'Quản lý Một' },
      escalation: { state: 'WAITING_ADMIN', escalatedAt: AT, escalatedBy: { id: 'sm-1', fullName: 'Quản lý Một' },
        reason: 'Khách không còn dùng email cũ, cần đổi email.', evidenceRefs: ['ev-1'], adminResponse: null },
    });
    expect(JSON.stringify(context)).not.toMatch(/khach@example|0901234567|sm@example/);
  });

  it('gives only id and role of the person to a reader without user:read_all', async () => {
    const { requester } = await read(managerOf(), caseOf(), false);
    expect(requester).toEqual({ userId: 'customer-1', role: 'customer', fullName: null, status: null, emailMasked: null, phoneMasked: null });
  });

  it('names the technician when the technician asked, and has no escalation before one is made', async () => {
    const context = await read(managerOf(), caseOf({ technicianId: 'tech-1', createdByUserId: 'tech-1', resolutionCode: null, assignedManagerId: null }));
    expect(context).toMatchObject({ requester: { userId: 'tech-1', role: 'technician', status: 'locked', phoneMasked: null }, assignedManager: null, escalation: null });
  });

  it('keeps the reason after the admin answered, and closes an escalation that ended without one', async () => {
    const answer = { escalationAuditId: 'audit-1', adminId: 'admin-1', conclusion: 'SUPPORT_MANAGER_PLAN', note: 'Đã đổi email cho khách.', createdAt: AT };
    const answered = await read(managerOf({ escalation: audit, answer }), caseOf({ resolutionCode: 'admin_responded' }));
    expect(answered.escalation).toMatchObject({ state: 'ANSWERED', reason: audit.after.reason, adminResponse: { conclusion: 'SUPPORT_MANAGER_PLAN', adminName: 'Quản trị Một' } });
    expect(answered.assignedManager?.id).toBe('sm-1');
    const closed = await read(managerOf({ escalation: audit }), caseOf({ status: SupportCaseStatus.RESOLVED, resolutionCode: 'resolved_by_support' }));
    expect(closed.escalation?.state).toBe('CLOSED');
  });
});
