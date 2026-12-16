import 'reflect-metadata';
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { Role } from '../../shared/enums';
import { readCaseWorkbench } from './support-case-workbench';

function fixture() {
  const actor = { id: randomUUID(), role: Role.SERVICE_MANAGER };
  const item = { id: randomUUID(), workflowVersion: 3, assignedManagerId: randomUUID(), caseType: 'technician_replacement',
    status: 'resolved', resolutionCode: 'interrupted_for_rebook', interruptionCommandId: randomUUID(),
    customerId: randomUUID(), technicianId: randomUUID(), serviceOrderId: randomUUID(), bookingId: randomUUID(),
    evidenceRefs: [randomUUID(), 'https://example.invalid/private', 'unverified'] };
  const source = { id: item.bookingId, status: 'cancelled', customerId: item.customerId, serviceId: randomUUID(),
    serviceNameSnapshot: 'Service A', quantity: 1, visitGroupId: null as string | null };
  const order = { id: item.serviceOrderId, bookingId: source.id, status: 'cancelled' };
  const target = { ...source, id: randomUUID(), status: 'submitted' };
  const receipt = { id: randomUUID(), scopeKind: 'booking', scopeId: source.id, customerId: source.customerId,
    sourceCount: 1, targetVisitGroupId: null as string | null };
  const link = { sourceCaseId: item.id, sourceBookingId: source.id, rebookId: receipt.id,
    targetBookingId: target.id, previousTechnicianId: item.technicianId };
  const rows: Record<string, any[]> = {
    SupportCase: [item], Booking: [source, target], ServiceOrder: [order],
    TechnicianAssignment: [{ id: randomUUID(), serviceOrderId: order.id, technicianId: item.technicianId }],
    InterruptionRebookSource: [link], InterruptionRebook: [receipt],
    User: [{ id: item.customerId, fullName: 'A', role: Role.CUSTOMER, phoneNumber: 'private' },
      { id: item.technicianId, fullName: 'B', role: Role.TECHNICIAN },
      { id: item.assignedManagerId, fullName: 'C', role: Role.SERVICE_MANAGER }],
  };
  const find = (entity: { name: string }, where: Record<string, unknown>) =>
    (rows[entity.name] ?? []).filter(row => Object.entries(where).every(([k, v]: [string, any]) =>
      v?._type === 'in' ? v._value.includes(row[k]) : row[k] === v));
  const manager = {
    findOneBy: vi.fn(async (e, where) => find(e, where)[0] ?? null),
    findOne: vi.fn(async (e, opts) => find(e, opts.where)[0] ?? null),
    find: vi.fn(async (e, opts) => find(e, opts.where)),
    count: vi.fn(async (e, opts) => find(e, opts.where).length),
  };
  const read = (deny: string[] = []) => readCaseWorkbench(manager as never, item.id, actor,
    { hasPermission: async (_, code) => !deny.includes(code) });
  return { rows, manager, actor, item, source, target, order, receipt, link, read };
}

describe('SM workbench read model', () => {
  it('rejects missing read scope or wrong role before looking up a case', async () => {
    const h = fixture();
    await expect(h.read(['support:read_all'])).rejects.toBeInstanceOf(ForbiddenException);
    h.actor.role = Role.ADMIN;
    await expect(h.read()).rejects.toBeInstanceOf(ForbiddenException);
    expect(h.manager.findOneBy).not.toHaveBeenCalled();
  });

  it('does not synthesize missing cases or evidence links', async () => {
    const h = fixture();
    h.rows.SupportCase = [];
    await expect(h.read()).rejects.toBeInstanceOf(NotFoundException);
  });

  it('lets another permitted manager read a confirmed rebook, not act on a closed source', async () => {
    const h = fixture();
    const result = await h.read();
    expect(result).toMatchObject({ caseId: h.item.id, workflowVersion: 3, assignedManagerId: h.item.assignedManagerId,
      nextAction: 'TRACK_REBOOK', canEscalate: false, evidenceCount: 1, ownerName: 'C',
      customerName: 'A', technicianName: 'B', serviceName: 'Service A',
      rebook: { state: 'CONFIRMED', bookingId: h.target.id, visitGroupId: null, status: 'submitted' } });
    expect(JSON.stringify(result)).not.toContain('private');
    expect(JSON.stringify(result)).not.toContain(h.item.evidenceRefs[0]);
    // A confirmed rebook is a new booking; a service order exists only after a technician accepts.
    expect(result.reason).toContain('lịch hẹn mới');
    expect(result.reason).not.toContain('đơn mới');
  });

  it('keeps order-linked names separate from user directory access and omits an unmatched target order', async () => {
    const h = fixture();
    h.rows.ServiceOrder.push({ id: randomUUID(), bookingId: h.target.id, status: 'accepted' });
    expect(await h.read(['user:read_all'])).toMatchObject({ ownerName: null, customerName: 'A', technicianName: 'B',
      rebook: { state: 'CONFIRMED', targetServiceOrderId: null } });
    expect(await h.read(['order:read_related'])).toMatchObject({ ownerName: 'C', customerName: null, technicianName: null,
      rebook: { state: 'UNAVAILABLE', targetServiceOrderId: null } });
  });

  it('only links the exact matched target order and withholds ambiguous, cancelled or unauthorized orders', async () => {
    const h = fixture();
    h.target.status = 'matched';
    const targetOrder = { id: randomUUID(), bookingId: h.target.id, status: 'accepted' };
    h.rows.ServiceOrder.push(targetOrder);
    expect((await h.read()).rebook.targetServiceOrderId).toBe(targetOrder.id);
    expect((await h.read(['booking:read_all'])).rebook.targetServiceOrderId).toBeNull();
    expect((await h.read(['order:read_related'])).rebook.targetServiceOrderId).toBeNull();
    targetOrder.status = 'cancelled';
    expect((await h.read()).rebook.targetServiceOrderId).toBeNull();
    targetOrder.status = 'accepted';
    h.rows.ServiceOrder.push({ ...targetOrder, id: randomUUID() });
    expect((await h.read()).rebook.targetServiceOrderId).toBeNull();
  });

  it('withholds personal context and target when the corresponding permissions are absent', async () => {
    const h = fixture();
    const result = await h.read(['booking:read_all', 'order:read_related', 'user:read_all']);
    expect(result).toMatchObject({ customerName: null, technicianName: null, ownerName: null,
      serviceName: null, rebook: { state: 'UNAVAILABLE', bookingId: null, visitGroupId: null } });
    expect(JSON.stringify(result)).not.toContain(h.target.id);
  });

  it.each(['wrongCase', 'wrongCustomer', 'missingReceipt', 'wrongGroup', 'incompleteGroup', 'wrongTech', 'wrongSource'])(
    'does not link unrelated or incomplete evidence: %s', async scenario => {
      const h = fixture();
      if (scenario === 'wrongCase') h.link.sourceCaseId = randomUUID();
      if (scenario === 'wrongCustomer') h.target.customerId = randomUUID();
      if (scenario === 'missingReceipt') h.rows.InterruptionRebook = [];
      if (scenario === 'wrongGroup') h.target.visitGroupId = randomUUID();
      if (scenario === 'incompleteGroup') h.receipt.sourceCount = 2;
      if (scenario === 'wrongTech') h.link.previousTechnicianId = randomUUID();
      if (scenario === 'wrongSource') h.order.bookingId = randomUUID();
      expect((await h.read()).rebook).toMatchObject({ state: 'UNAVAILABLE', bookingId: null, visitGroupId: null });
    },
  );

  it('keeps a customer-confirmed standalone target when one interrupted group child is selected', async () => {
    const h = fixture();
    h.source.visitGroupId = randomUUID();
    Object.assign(h.receipt, { scopeKind: 'visit_group', scopeId: h.source.visitGroupId });
    h.rows.VisitGroupItem = [{ groupId: h.source.visitGroupId, bookingId: h.source.id, outcome: 'interrupted' }];
    expect((await h.read()).rebook).toMatchObject({ state: 'CONFIRMED', bookingId: h.target.id, visitGroupId: null });
  });

  it('uses the confirmed new visit ID, not the original group or case ID', async () => {
    const h = fixture();
    h.source.visitGroupId = randomUUID();
    h.target.visitGroupId = randomUUID();
    Object.assign(h.receipt, { scopeKind: 'visit_group', scopeId: h.source.visitGroupId,
      targetVisitGroupId: h.target.visitGroupId, sourceCount: 2 });
    h.rows.InterruptionRebookSource.push({ ...h.link, sourceCaseId: randomUUID(), sourceBookingId: randomUUID(),
      targetBookingId: randomUUID() });
    h.rows.VisitGroupItem = [{ groupId: h.source.visitGroupId, bookingId: h.source.id, outcome: 'interrupted' },
      { groupId: h.target.visitGroupId, bookingId: h.target.id }];
    h.rows.VisitGroup = [{ id: h.target.visitGroupId, customerId: h.item.customerId }];
    expect((await h.read()).rebook).toMatchObject({ state: 'CONFIRMED', bookingId: h.target.id, visitGroupId: h.target.visitGroupId });
  });

  it('does not mistake a delay or recorded statement for consent, and never resolves for a customer', async () => {
    const h = fixture();
    Object.assign(h.item, { status: 'in_review', caseType: 'technician_delay', assignedManagerId: h.actor.id,
      resolutionCode: null, interruptionCommandId: null });
    expect(await h.read()).toMatchObject({ nextAction: 'CONTACT_CUSTOMER', canEscalate: false, rebook: { state: 'NOT_APPLICABLE' } });
    h.item.caseType = 'technician_replacement';
    expect(await h.read(['support:resolve'])).toMatchObject({ nextAction: 'READ_ONLY', canEscalate: false });
    expect(await h.read()).toMatchObject({ nextAction: 'CHECK_REPLACEMENT', canEscalate: true, rebook: { state: 'NOT_APPLICABLE' } });
  });
});
