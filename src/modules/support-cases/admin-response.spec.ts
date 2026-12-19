import 'reflect-metadata';
import { ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { describe, expect, it, vi } from 'vitest';
import { PermissionGuard } from '../../common/guards/permission.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { Role, SupportCaseStatus } from '../../shared/enums';
import { AdminResponseController } from './admin-response.controller';
import { AdminResponseService } from './admin-response.service';
import { publicResolutionReason } from './public-case-text';

const ADMIN = { id: 'admin-1', role: Role.ADMIN };
const COMMAND = '7b2c3d4e-5f6a-4b7c-8d9e-0f1a2b3c4d5e';
const NOTE = 'Đồng ý phương án của quản lý dịch vụ, hoàn tiền theo quy định';

type Row = Record<string, unknown>;
const matches = (row: Row, where: Row = {}) => Object.entries(where).every(([k, v]) => row[k] === v);

function setup(options: { resolutionCode?: string; status?: SupportCaseStatus; allowed?: boolean; escalations?: number } = {}) {
  const supportCase: Row = { id: 'case-1', serviceOrderId: 'order-1', status: options.status ?? SupportCaseStatus.IN_REVIEW,
    assignedManagerId: 'manager-1', resolutionCode: options.resolutionCode ?? 'escalate_admin', resolutionReason: 'Ghi chú SM cho admin',
    holdCompletion: true, workflowVersion: 4 };
  const before = { ...supportCase };
  const escalations = Array.from({ length: options.escalations ?? 1 }, (_, i) => ({ id: `audit-${i + 1}`, createdAt: new Date(2026, 11, 18, 9 + i) }));
  const responses: Row[] = [];
  const writes: string[] = [];
  const manager = {
    findOne: vi.fn(async (entity: { name: string }, query: { where: Row }) => {
      if (entity.name === 'SupportCase') return supportCase;
      if (entity.name === 'AuditLog') return escalations.at(-1) ?? null;
      if (entity.name === 'User') return { id: ADMIN.id, fullName: 'Quản trị A' };
      return [...responses].reverse().find(row => matches(row, query.where)) ?? null;
    }),
    findOneBy: vi.fn(async (_entity: unknown, where: Row) => responses.find(row => matches(row, where)) ?? null),
    count: vi.fn(async (_entity: unknown, query: { where: Row }) => responses.filter(row => matches(row, query.where)).length),
    create: vi.fn((_entity: unknown, values: Row) => values),
    save: vi.fn(async (_entity: unknown, values: Row) => {
      const row = { id: `response-${responses.length + 1}`, createdAt: new Date('2026-12-18T03:00:00Z'), ...values };
      responses.push(row); writes.push('save'); return row;
    }),
    update: vi.fn(async (_entity: unknown, where: Row, values: Row) => {
      writes.push('update:SupportCase');
      if (!matches(supportCase, where)) return { affected: 0 };
      Object.assign(supportCase, values); return { affected: 1 };
    }),
  };
  const audit = { logWithManagerStrict: vi.fn(async () => { writes.push('audit'); }) };
  const notify = { createNotification: vi.fn(async () => undefined) };
  const rbac = { hasPermission: vi.fn(async (role: string, code: string) => (options.allowed ?? true) && role === Role.ADMIN && code === 'support:admin_respond') };
  const service = new AdminResponseService({ transaction: (fn: (m: typeof manager) => unknown) => fn(manager) } as never,
    audit as never, { get: (token: { name: string }) => token.name === 'RbacService' ? rbac : notify } as never);
  return { service, manager, supportCase, before, responses, writes, notify, escalations };
}
const respond = (h: ReturnType<typeof setup>, overrides: Partial<{ commandId: string; expectedVersion: number; note: string }> = {}, actor = ADMIN) =>
  h.service.respond('case-1', { commandId: COMMAND, expectedVersion: 4, conclusion: 'SUPPORT_MANAGER_PLAN', note: NOTE, ...overrides }, actor);

function guardContext(user: Row) {
  return { getHandler: () => AdminResponseController.prototype.respond, getClass: () => AdminResponseController,
    switchToHttp: () => ({ getRequest: () => ({ user }) }) } as never;
}

describe('admin response route guards (D02)', () => {
  it('a service manager calling the route is refused by role (403)', () => {
    expect(() => new RolesGuard(new Reflector()).canActivate(guardContext({ id: 'manager-1', role: Role.SERVICE_MANAGER })))
      .toThrow(ForbiddenException);
    expect(new RolesGuard(new Reflector()).canActivate(guardContext(ADMIN))).toBe(true);
  });

  it('an admin without support:admin_respond is refused by permission (403)', async () => {
    const rbac = { hasPermission: vi.fn(async () => false) };
    const refusal = await new PermissionGuard(new Reflector(), rbac as never).canActivate(guardContext(ADMIN)).catch(error => error);
    expect(refusal.getStatus()).toBe(403);
    expect(rbac.hasPermission).toHaveBeenCalledWith(Role.ADMIN, 'support:admin_respond', ADMIN.id);
  });

  it('the service refuses the same callers on its own, before any read', async () => {
    const h = setup({ allowed: false });
    await expect(respond(h)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(respond(setup(), {}, { id: 'manager-1', role: Role.SERVICE_MANAGER })).rejects.toBeInstanceOf(ForbiddenException);
    expect(h.manager.findOne).not.toHaveBeenCalled();
  });
});

describe('admin response command (D02)', () => {
  it('records one answer for the latest escalation; only code and version change; never closes', async () => {
    const h = setup();
    const result = await respond(h);
    expect(result).toEqual({ replayed: false, receipt: { commandId: COMMAND, kind: 'ADMIN_RESPONDED', caseId: 'case-1', outcome: 'RESPONDED',
      caseVersion: 5, at: '2026-12-18T03:00:00.000Z', responseId: 'response-1' } });
    expect(h.responses[0]).toMatchObject({ escalationAuditId: 'audit-1', adminId: ADMIN.id, conclusion: 'SUPPORT_MANAGER_PLAN', note: NOTE });
    expect(h.supportCase).toEqual({ ...h.before, resolutionCode: 'admin_responded', workflowVersion: 5 });
    expect(h.writes).toEqual(['save', 'update:SupportCase', 'audit']);
    expect(h.notify.createNotification).toHaveBeenCalledWith(expect.objectContaining({ userId: 'manager-1', referenceId: 'case-1' }));
    expect(publicResolutionReason(h.supportCase as never)).toBeNull();
  });

  it('the same commandId returns the old receipt without writing; other content is a reused command', async () => {
    const h = setup();
    const first = await respond(h);
    expect(await respond(h, { expectedVersion: 5 })).toEqual({ ...first, replayed: true });
    await expect(respond(h, { note: `${NOTE} thêm` })).rejects.toMatchObject({ response: { code: 'SUPPORT_COMMAND_REUSED' } });
    expect(h.writes).toHaveLength(3);
    expect(h.notify.createNotification).toHaveBeenCalledTimes(1);
  });

  it('a second answer for the same escalation is unavailable', async () => {
    const h = setup();
    await respond(h);
    await expect(respond(h, { commandId: '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d', expectedVersion: 5 }))
      .rejects.toMatchObject({ response: { code: 'SUPPORT_ACTION_UNAVAILABLE' } });
    // Even if the code were still escalate_admin, the escalation audit already has its answer.
    h.supportCase.resolutionCode = 'escalate_admin';
    await expect(respond(h, { commandId: '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d', expectedVersion: 5 }))
      .rejects.toMatchObject({ response: { code: 'SUPPORT_ACTION_UNAVAILABLE' } });
    expect(h.responses).toHaveLength(1);
  });

  it('a new escalation takes a new answer', async () => {
    const h = setup();
    await respond(h);
    h.escalations.push({ id: 'audit-2', createdAt: new Date() });
    Object.assign(h.supportCase, { resolutionCode: 'escalate_admin', workflowVersion: 6 });
    await expect(respond(h, { commandId: '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d', expectedVersion: 6 }))
      .resolves.toMatchObject({ replayed: false, receipt: { caseVersion: 7, responseId: 'response-2' } });
    expect(h.responses[1]).toMatchObject({ escalationAuditId: 'audit-2' });
  });

  it('a case not waiting on the admin is unavailable; a stale version is a version change', async () => {
    for (const h of [setup({ resolutionCode: 'no_action' }), setup({ resolutionCode: 'admin_responded' }),
      setup({ status: SupportCaseStatus.RESOLVED }), setup({ status: SupportCaseStatus.OPEN }), setup({ escalations: 0 })]) {
      await expect(respond(h)).rejects.toMatchObject({ response: { code: 'SUPPORT_ACTION_UNAVAILABLE' } });
      expect(h.writes).toEqual([]);
    }
    const stale = setup();
    await expect(respond(stale, { expectedVersion: 3 })).rejects.toMatchObject({ response: { code: 'SUPPORT_CASE_VERSION_CHANGED' } });
    expect(stale.writes).toEqual([]);
  });

  it('workbench: the answer for staff, and ADMIN_RESPONDED for the owner only', async () => {
    const h = setup();
    await respond(h);
    const owner = await h.service.workbenchView(h.manager as never, h.supportCase as never, { id: 'manager-1', role: Role.SERVICE_MANAGER });
    expect(owner).toMatchObject({ adminResponse: { conclusion: 'SUPPORT_MANAGER_PLAN', note: NOTE, respondedAt: '2026-12-18T03:00:00.000Z',
      adminName: 'Quản trị A' }, nextAction: 'ADMIN_RESPONDED', canEscalate: true });
    const other = await h.service.workbenchView(h.manager as never, h.supportCase as never, { id: 'manager-2', role: Role.SERVICE_MANAGER });
    expect(other.adminResponse).not.toBeNull();
    expect(other).not.toHaveProperty('nextAction');
    expect(await setup().service.workbenchView(setup().manager as never, { id: 'case-1' } as never, ADMIN)).toEqual({ adminResponse: null });
  });
});
