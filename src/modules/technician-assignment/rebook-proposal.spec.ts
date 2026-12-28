import 'reflect-metadata';
import { describe, expect, it, vi } from 'vitest';
import { CancelActor, Role, ServiceOrderStatus, SupportCaseStatus, SupportCaseType } from '../../shared/enums';
import { RebookProposalService } from './rebook-proposal.service';

const MANAGER = { id: 'manager-1', role: Role.SERVICE_MANAGER };
const CUSTOMER = { id: 'customer-1', role: Role.CUSTOMER };
const ids = {
  propose: '0b6f5f3e-3d55-4d39-9d39-0f0a9a0b7c11', accept: '1c7a6f4e-4e66-4e4a-8e4a-1a1b0b1c8d22',
  decline: '2d8b7a5f-5f77-4f5b-9f5b-2b2c1c2d9e33', close: '3e9c8b6a-6a88-4a6c-8a6c-3c3d2d3eaf44',
};
const REASON = 'FixHome đề xuất dừng đơn này để bạn đặt lịch với kỹ thuật viên khác.';

type Row = Record<string, unknown>;
const matches = (row: Row, where: Row | Row[] | undefined) =>
  !where || (Array.isArray(where) ? where : [where]).some(w => Object.entries(w).every(([k, v]) => row[k] === v));

/**
 * One in-memory store per test, keyed by entity name. Each write is recorded in order so a test can say what a
 * command wrote and, more often, that a refused command wrote nothing.
 */
function setup(options: { technicianId?: string | null; assignedTo?: string; group?: boolean; closeAllowed?: boolean;
  owner?: string; status?: SupportCaseStatus; escalated?: boolean; version?: number } = {}) {
  const flags = { paused: false };
  const booking = { id: 'booking-1', customerId: CUSTOMER.id, visitGroupId: options.group ? 'group-1' : null, status: 'matched' };
  const order = { id: 'order-1', bookingId: booking.id, code: 'FH-1', status: ServiceOrderStatus.UNDER_REPAIR,
    laborTotal: 100, partsTotal: 0, grandTotal: 100 };
  const supportCase: Row = { id: 'case-1', bookingId: booking.id, serviceOrderId: order.id, customerId: CUSTOMER.id,
    technicianId: options.technicianId === undefined ? 'tech-1' : options.technicianId,
    caseType: SupportCaseType.MID_JOB_INTERRUPTION, requestIntent: 'stop_or_replace',
    status: options.status ?? SupportCaseStatus.IN_REVIEW, assignedManagerId: options.owner ?? MANAGER.id,
    resolutionCode: options.escalated ? 'escalate_admin' : null, workflowVersion: options.version ?? 4, rebookServiceOrderId: null };
  const assignment = { id: 'assignment-1', serviceOrderId: order.id, technicianId: options.assignedTo ?? 'tech-1', isActive: true };
  const proposals: Row[] = [];
  const audits: Row[] = [];
  const writes: Array<[string, string, unknown]> = [];
  const one = (name: string, where?: Row | Row[]) => {
    if (name === 'SupportCase') return matches(supportCase, where) ? supportCase : null;
    if (name === 'ServiceOrder') return matches(order, where) ? { ...order } : null;
    if (name === 'Booking') return matches(booking, where) ? booking : null;
    if (name === 'TechnicianAssignment') return assignment.isActive && matches(assignment, where) ? assignment : null;
    if (name === 'SupportCaseRebookProposal') return proposals.find(row => matches(row, where)) ?? null;
    if (name === 'AuditLog') return audits.find(row => matches(row, where)) ?? null;
    return null;
  };
  const manager = {
    findOne: vi.fn(async (entity: { name: string }, query: { where?: Row }) => one(entity.name, query?.where)),
    findOneBy: vi.fn(async (entity: { name: string }, where: Row) => one(entity.name, where)),
    find: vi.fn(async (entity: { name: string }, query: { where?: Row | Row[] }) =>
      entity.name === 'SupportCaseRebookProposal' ? proposals.filter(row => matches(row, query?.where)) : []),
    count: vi.fn(async (entity: { name: string }) => (entity.name === 'SupportCaseSafetyPause' && flags.paused ? 1 : 0)),
    create: vi.fn((_entity: unknown, values: Row) => values),
    save: vi.fn(async (entity: { name: string }, values: Row) => {
      writes.push(['save', entity.name, values]);
      if (entity.name === 'SupportCaseRebookProposal') { const row = { id: `proposal-${proposals.length + 1}`, ...values }; proposals.push(row); return row; }
      return values;
    }),
    update: vi.fn(async (entity: { name: string }, criteria: unknown, values: Row) => {
      writes.push(['update', entity.name, values]);
      if (entity.name === 'SupportCase') Object.assign(supportCase, values);
      if (entity.name === 'ServiceOrder') Object.assign(order, values);
      if (entity.name === 'TechnicianAssignment') Object.assign(assignment, values);
      if (entity.name === 'SupportCaseRebookProposal') Object.assign(proposals.find(row => row.id === criteria)!, values);
      return { affected: 1 };
    }),
    insert: vi.fn(async (entity: { name: string }, values: unknown) => { writes.push(['insert', entity.name, values]); }),
  };
  const audit = { logWithManagerStrict: vi.fn(async (_m: unknown, entry: Row) => {
    writes.push(['audit', String(entry.action), entry]); audits.push({ ...entry, createdAt: new Date() });
  }) };
  const assignments = { interruptionOptions: vi.fn(async () => ({ actions: { CLOSE_FOR_REBOOK: { allowed: options.closeAllowed ?? true } } })) };
  const rbac = { hasPermission: vi.fn(async () => true) };
  const dataSource = { manager, transaction: (fn: (m: typeof manager) => unknown) => fn(manager) };
  const service = new RebookProposalService(dataSource as never, audit as never, assignments as never, { get: () => rbac } as never);
  return { service, manager, writes, supportCase, order, assignment, proposals, assignments, flags };
}

const propose = (h: ReturnType<typeof setup>, version = 4) =>
  h.service.propose('case-1', { commandId: ids.propose, expectedVersion: version, publicReason: REASON }, MANAGER);

describe('rebook proposal (SM R2 B01/B03)', () => {
  it('proposes without touching the order, its technician or money', async () => {
    const h = setup();
    const { receipt, replayed } = await propose(h);
    expect(replayed).toBe(false);
    expect(receipt).toMatchObject({ kind: 'REBOOK_PROPOSED', caseId: 'case-1', caseVersion: 5, proposalVersion: 1, outcome: 'PENDING' });
    expect(h.order.status).toBe(ServiceOrderStatus.UNDER_REPAIR);
    expect(h.assignment.isActive).toBe(true);
    expect(h.writes.map(([kind, name]) => `${kind}:${name}`)).toEqual([
      'save:SupportCaseRebookProposal', 'update:SupportCase', 'audit:SUPPORT_REBOOK_PROPOSED', 'insert:Notification']);
    // The customer's notification never carries the proposal text.
    expect(JSON.stringify(h.writes[3][2])).not.toContain(REASON);
  });

  it('replays the same command without writing again, and refuses the same id with other content', async () => {
    const h = setup();
    const first = await propose(h);
    const writes = h.writes.length;
    const again = await propose(h, 5);
    expect(again.replayed).toBe(true);
    expect(again.receipt.proposalId).toBe(first.receipt.proposalId);
    await expect(h.service.propose('case-1', { commandId: ids.propose, expectedVersion: 5, publicReason: `${REASON} Khác.` }, MANAGER))
      .rejects.toMatchObject({ response: { code: 'SUPPORT_COMMAND_REUSED' } });
    expect(h.writes).toHaveLength(writes);
  });

  it('refuses a stale version, another owner, an escalated case, a visit group or a closed legacy option, writing nothing', async () => {
    for (const [h, code] of [
      [setup(), 'SUPPORT_CASE_VERSION_CHANGED'],
      [setup({ owner: 'manager-2' }), 'SUPPORT_CASE_NOT_OWNER'],
      [setup({ escalated: true }), 'SUPPORT_ACTION_UNAVAILABLE'],
      [setup({ group: true }), 'SUPPORT_ACTION_UNAVAILABLE'],
      [setup({ closeAllowed: false }), 'SUPPORT_ACTION_UNAVAILABLE'],
      [setup({ assignedTo: 'tech-9' }), 'SUPPORT_ACTION_UNAVAILABLE'],
    ] as const) {
      await expect(propose(h, code === 'SUPPORT_CASE_VERSION_CHANGED' ? 3 : 4)).rejects.toMatchObject({ response: { code } });
      expect(h.writes).toEqual([]);
    }
  });

  it('takes the technician holding the order for a case opened before anyone held it, and keeps the case without one', async () => {
    const h = setup({ technicianId: null, assignedTo: 'tech-7' });
    await propose(h);
    expect(h.proposals[0]).toMatchObject({ previousTechnicianId: 'tech-7' });
    expect(h.supportCase.technicianId).toBeNull();
    // FINAL F01: the consent path reads the shared conditions with consentFlow, so the legacy guard never blocks it.
    expect(h.assignments.interruptionOptions).toHaveBeenCalledWith(h.manager, expect.objectContaining({ technicianId: 'tech-7' }), expect.anything(), expect.anything(), true);
  });

  it('declining leaves the order, the technician and money as they are', async () => {
    const h = setup();
    const { receipt } = await propose(h);
    const before = h.writes.length;
    const declined = await h.service.decline('case-1', receipt.proposalId!, { commandId: ids.decline, expectedVersion: 1, note: 'Tôi muốn giữ thợ hiện tại' }, CUSTOMER);
    expect(declined.receipt).toMatchObject({ kind: 'REBOOK_DECLINED', outcome: 'DECLINED', proposalVersion: 2 });
    expect(h.order.status).toBe(ServiceOrderStatus.UNDER_REPAIR);
    expect(h.assignment.isActive).toBe(true);
    expect(h.writes.slice(before).map(([, name]) => name)).not.toContain('ServiceOrder');
    expect(h.writes.slice(before).map(([, name]) => name)).not.toContain('Cancellation');
  });

  it('accepting stops the order once, as the customer with the consent reason, and a replay writes nothing', async () => {
    const h = setup();
    const { receipt } = await propose(h);
    const accept = () => h.service.accept('case-1', receipt.proposalId!, { commandId: ids.accept, expectedVersion: 1 }, CUSTOMER);
    const first = await accept();
    expect(first.receipt).toMatchObject({ kind: 'REBOOK_ACCEPTED', outcome: 'ACCEPTED', proposalVersion: 2, rebookBookingId: 'booking-1' });
    expect(h.order.status).toBe(ServiceOrderStatus.CANCELLED);
    expect(h.assignment.isActive).toBe(false);
    // The case stays open and owned; the legacy resolution code is never written.
    expect(h.supportCase).toMatchObject({ status: SupportCaseStatus.IN_REVIEW, assignedManagerId: MANAGER.id, resolutionCode: null });
    const cancellation = h.writes.find(([kind, name]) => kind === 'save' && name === 'Cancellation')![2];
    expect(cancellation).toMatchObject({ actor: CancelActor.CUSTOMER, actorUserId: CUSTOMER.id, reason: 'SUPPORT_REBOOK_CONSENT' });
    const notified = h.writes.filter(([kind, name, values]) => kind === 'insert' && name === 'Notification' && Array.isArray(values))
      .flatMap(([, , values]) => values as Row[]);
    const toTechnician = notified.find(row => row.userId === 'tech-1')!;
    expect(JSON.stringify(toTechnician)).not.toContain(REASON);
    expect(toTechnician.message).toBe('Công việc của đơn #FH-1 đã dừng theo xác nhận của khách.');
    const writes = h.writes.length;
    expect((await accept()).replayed).toBe(true);
    expect(h.writes).toHaveLength(writes);
  });

  it('refuses a stale proposal version or a changed order without writing', async () => {
    const h = setup();
    const { receipt } = await propose(h);
    const before = h.writes.length;
    await expect(h.service.accept('case-1', receipt.proposalId!, { commandId: ids.accept, expectedVersion: 0 }, CUSTOMER))
      .rejects.toMatchObject({ response: { code: 'SUPPORT_CASE_VERSION_CHANGED' } });
    h.assignment.technicianId = 'tech-2';
    await expect(h.service.accept('case-1', receipt.proposalId!, { commandId: ids.accept, expectedVersion: 1 }, CUSTOMER))
      .rejects.toMatchObject({ response: { code: 'SUPPORT_ACTION_UNAVAILABLE' } });
    expect(h.writes).toHaveLength(before);
    expect(h.order.status).toBe(ServiceOrderStatus.UNDER_REPAIR);
  });

  it('answers 404 to another customer, never 409 that would confirm the case exists', async () => {
    const h = setup();
    const { receipt } = await propose(h);
    await expect(h.service.accept('case-1', receipt.proposalId!, { commandId: ids.accept, expectedVersion: 1 }, { id: 'customer-2', role: Role.CUSTOMER }))
      .rejects.toThrow('Support case not found');
  });

  it('closes as rebooked only with the new order linked, and never over a proposal still waiting for the customer', async () => {
    const h = setup();
    const { receipt } = await propose(h);
    const close = (outcome: 'REBOOKED' | 'NOT_REBOOKED', version: number) =>
      h.service.closeRebook('case-1', { commandId: ids.close, expectedVersion: version, outcome, publicNote: 'Khách đã có lịch hẹn mới với thợ khác.' }, MANAGER);
    await expect(close('NOT_REBOOKED', 5)).rejects.toMatchObject({ response: { code: 'SUPPORT_ACTION_UNAVAILABLE' } });
    await h.service.accept('case-1', receipt.proposalId!, { commandId: ids.accept, expectedVersion: 1 }, CUSTOMER);
    await expect(close('REBOOKED', 6)).rejects.toMatchObject({ response: { code: 'SUPPORT_ACTION_UNAVAILABLE' } });
    await expect(close('NOT_REBOOKED', 6)).rejects.toMatchObject({ response: { code: 'SUPPORT_ACTION_UNAVAILABLE' } });
    h.supportCase.rebookServiceOrderId = 'order-2';
    await expect(close('NOT_REBOOKED', 6)).rejects.toMatchObject({ response: { code: 'SUPPORT_ACTION_UNAVAILABLE' } });
    const closed = await close('REBOOKED', 6);
    expect(closed.receipt).toMatchObject({ kind: 'REBOOK_CASE_CLOSED', outcome: SupportCaseStatus.RESOLVED, caseVersion: 7 });
    expect(h.supportCase).toMatchObject({ status: SupportCaseStatus.RESOLVED, resolutionCode: 'rebooked_after_consent' });
    expect((await close('REBOOKED', 6)).replayed).toBe(true);
  });

  it('gives the owner capabilities from the same conditions as the commands, and nothing to anyone else', async () => {
    const h = setup();
    const view = () => h.service.workbenchView(h.manager as never, h.supportCase as never, MANAGER, true);
    expect(await view()).toMatchObject({ rebookProposal: null, canProposeRebook: true, canWithdrawProposal: false, canCloseRebook: false });
    expect(await view()).not.toHaveProperty('nextAction');
    const { receipt } = await propose(h);
    expect(await view()).toMatchObject({ canProposeRebook: false, canWithdrawProposal: true, nextAction: 'WAIT_CUSTOMER_DECISION',
      rebookProposal: { status: 'PENDING', version: 1, declineNote: null } });
    expect(await h.service.workbenchView(h.manager as never, h.supportCase as never, { id: 'manager-2', role: Role.SERVICE_MANAGER }, true))
      .toMatchObject({ canProposeRebook: false, canWithdrawProposal: false, canCloseRebook: false, rebookProposal: { status: 'PENDING' } });
    await h.service.accept('case-1', receipt.proposalId!, { commandId: ids.accept, expectedVersion: 1 }, CUSTOMER);
    expect(await view()).toMatchObject({ canCloseRebook: false, nextAction: 'FOLLOW_UP_REBOOK' });
    h.supportCase.rebookServiceOrderId = 'order-2';
    expect(await view()).toMatchObject({ rebookServiceOrderId: 'order-2', nextAction: 'CONFIRM_AND_CLOSE' });
    const blocked = setup({ closeAllowed: false });
    expect(await blocked.service.workbenchView(blocked.manager as never, blocked.supportCase as never, MANAGER, true))
      .toMatchObject({ canProposeRebook: false });
  });
});

describe('A01 contract freeze: versions, contention and capability parity', () => {
  const WITHDRAW = '4fad9c7b-7b99-4b7d-9b7d-4d4e3e4fb055';
  const OTHER = '5abe0d8c-8caa-4c8e-8c8e-5e5f4f5a0166';
  const acceptable = async (h: ReturnType<typeof setup>) =>
    h.service.acceptableProposalIds(h.manager as never, h.proposals.map(proposal => ({ supportCase: h.supportCase, proposal })) as never);

  it('treats case version 0 as a real version, not a missing one', async () => {
    const h = setup({ version: 0 });
    const { receipt } = await propose(h, 0);
    expect(receipt).toMatchObject({ kind: 'REBOOK_PROPOSED', caseVersion: 1, proposalVersion: 1 });
    const stale = setup({ version: 0 });
    await expect(propose(stale, 1)).rejects.toMatchObject({ response: { code: 'SUPPORT_CASE_VERSION_CHANGED' } });
    expect(stale.writes).toEqual([]);
  });

  it('lets only one of two commands sent with the same case version through; the loser writes nothing', async () => {
    const h = setup();
    await propose(h, 4);
    const before = h.writes.length;
    await expect(h.service.propose('case-1', { commandId: OTHER, expectedVersion: 4, publicReason: REASON }, MANAGER))
      .rejects.toMatchObject({ response: { code: 'SUPPORT_CASE_VERSION_CHANGED' } });
    expect(h.writes).toHaveLength(before);
    expect(h.proposals).toHaveLength(1);
  });

  it('lets only one customer decision through for the same proposal version, and the old order stays as the winner left it', async () => {
    const h = setup();
    const { receipt } = await propose(h);
    await h.service.decline('case-1', receipt.proposalId!, { commandId: ids.decline, expectedVersion: 1 }, CUSTOMER);
    const before = h.writes.length;
    await expect(h.service.accept('case-1', receipt.proposalId!, { commandId: ids.accept, expectedVersion: 1 }, CUSTOMER))
      .rejects.toMatchObject({ response: { code: 'SUPPORT_ACTION_UNAVAILABLE' } });
    expect(h.writes).toHaveLength(before);
    expect(h.order.status).toBe(ServiceOrderStatus.UNDER_REPAIR);
    expect(h.assignment.isActive).toBe(true);
  });

  it('refuses both decisions on a withdrawn proposal and a stale withdraw, writing nothing', async () => {
    const h = setup();
    const { receipt } = await propose(h);
    await expect(h.service.withdraw('case-1', receipt.proposalId!, { commandId: WITHDRAW, expectedVersion: 4 }, MANAGER))
      .rejects.toMatchObject({ response: { code: 'SUPPORT_CASE_VERSION_CHANGED' } });
    await h.service.withdraw('case-1', receipt.proposalId!, { commandId: WITHDRAW, expectedVersion: 5 }, MANAGER);
    const before = h.writes.length;
    for (const decide of [
      () => h.service.accept('case-1', receipt.proposalId!, { commandId: ids.accept, expectedVersion: 1 }, CUSTOMER),
      () => h.service.decline('case-1', receipt.proposalId!, { commandId: ids.decline, expectedVersion: 1 }, CUSTOMER),
    ]) await expect(decide()).rejects.toMatchObject({ response: { code: 'SUPPORT_ACTION_UNAVAILABLE' } });
    expect(h.writes).toHaveLength(before);
    expect(h.order.status).toBe(ServiceOrderStatus.UNDER_REPAIR);
    expect(await acceptable(h)).toEqual(new Set());
  });

  it('reads canAccept from the accept policy: a safety pause, a changed technician or owner turns it off while decline still works', async () => {
    const h = setup();
    const { receipt } = await propose(h);
    const id = receipt.proposalId!;
    expect(await acceptable(h)).toEqual(new Set([id]));
    h.flags.paused = true;
    expect(await acceptable(h)).toEqual(new Set());
    const before = h.writes.length;
    await expect(h.service.accept('case-1', id, { commandId: ids.accept, expectedVersion: 1 }, CUSTOMER))
      .rejects.toMatchObject({ response: { code: 'SUPPORT_ACTION_UNAVAILABLE' } });
    expect(h.writes).toHaveLength(before);
    h.flags.paused = false;
    expect(await acceptable(h)).toEqual(new Set([id]));
    h.assignment.technicianId = 'tech-2';
    expect(await acceptable(h)).toEqual(new Set());
    h.assignment.technicianId = 'tech-1';
    h.supportCase.assignedManagerId = 'manager-2';
    expect(await acceptable(h)).toEqual(new Set());
    h.supportCase.assignedManagerId = MANAGER.id;
    h.flags.paused = true;
    const declined = await h.service.decline('case-1', id, { commandId: ids.decline, expectedVersion: 1 }, CUSTOMER);
    expect(declined.receipt).toMatchObject({ kind: 'REBOOK_DECLINED', proposalVersion: 2 });
    expect(await acceptable(h)).toEqual(new Set());
  });
});
