import { describe, expect, it, vi } from 'vitest';
import { ServiceOrdersService } from './service-orders.service';
import { User } from '../users/entities/user.entity';
import { ServiceOrder } from './entities/service-order.entity';
import { TechnicianAssignment } from './entities/technician-assignment.entity';

// The cancellation and strike review lists are read by Service Managers, who
// may not read user records. The lists therefore carry the name, role and order
// code they show, in two batched lookups rather than one request per row.
const people = [
  { id: 'cust-1', fullName: 'Khách Hàng 1', role: 'customer' },
  { id: 'tech-1', fullName: 'Thợ Điện Lạnh 1', role: 'technician', bookingSuspendedUntil: new Date('2026-10-20T00:00:00Z') },
  { id: 'tech-2', fullName: 'Thợ Thay Thế 2', role: 'technician' },
  { id: 'sm-1', fullName: 'Quản Lý 1', role: 'service_manager' },
];
// L02: assignments the cancellations name (a-other belongs to another order).
const assignmentRows = [
  { id: 'a1', serviceOrderId: 'order-1', technicianId: 'tech-1', assignedAt: new Date('2026-12-01T01:00:00Z'), unassignedAt: new Date('2026-12-01T02:00:00Z') },
  { id: 'a-other', serviceOrderId: 'order-9', technicianId: 'tech-2', assignedAt: new Date('2026-12-01T03:00:00Z'), unassignedAt: null },
];
const orders = [
  { id: 'order-1', code: 'FH-20261001-AAAA0001' },
  { id: 'order-2', code: 'FH-20261001-AAAA0002' },
];

function harness(cancellations: Record<string, unknown>[], strikes: Record<string, unknown>[] = [], countsRow: Record<string, number> = {}) {
  const userFind = vi.fn(async ({ where }: { where: { id: { _value: string[] } } }) => people.filter((p) => where.id._value.includes(p.id)));
  const assignmentFind = vi.fn(async ({ where }: { where: { id: { _value: string[] } } }) => assignmentRows.filter((a) => where.id._value.includes(a.id)));
  const orderFind = vi.fn(async ({ where }: { where: { id: { _value: string[] } } }) => orders.filter((o) => where.id._value.includes(o.id)));
  // Points each cancellation cost, from reputation_events (PO 09/10/2026).
  const costs = [{ cancellation_id: 'c1', delta: '-10' }, { cancellation_id: 'c2', delta: '-10' }];
  const pointsQuery = vi.fn(async (_sql: string, [ids]: [string[]]) => costs.filter((c) => ids.includes(c.cancellation_id)));
  const countsQuery = vi.fn(async (_sql: string, _params: string[]) => [countsRow]);
  const dataSource = {
    query: vi.fn((sql: string, params: unknown[]) => (sql.includes('COUNT(*)') ? countsQuery(sql, params as string[]) : pointsQuery(sql, params as [string[]]))),
    getRepository: vi.fn((entity: unknown) => (entity === User ? { find: userFind } : entity === ServiceOrder ? { find: orderFind } : entity === TechnicianAssignment ? { find: assignmentFind } : null)),
  };
  const listQb = {
    andWhere: vi.fn(() => listQb), orderBy: vi.fn(() => listQb), addOrderBy: vi.fn(() => listQb), skip: vi.fn(() => listQb), take: vi.fn(() => listQb),
    getManyAndCount: vi.fn(async () => [cancellations, cancellations.length]),
  };
  const cancellationRepo = {
    createQueryBuilder: vi.fn(() => listQb),
    find: vi.fn(async ({ where }: { where: { id: { _value: string[] } } }) => cancellations.filter((c) => where.id._value.includes(c.id as string))),
  };
  const qb = {
    where: vi.fn(() => qb), orderBy: vi.fn(() => qb), skip: vi.fn(() => qb), take: vi.fn(() => qb),
    getManyAndCount: vi.fn(async () => [strikes, strikes.length]),
  };
  const strikeRepo = { createQueryBuilder: vi.fn(() => qb) };
  const service = Object.assign(Object.create(ServiceOrdersService.prototype), { dataSource, cancellationRepo, strikeRepo }) as ServiceOrdersService;
  return { service, userFind, orderFind, pointsQuery, countsQuery, assignmentFind, listQb };
}

describe('Cancellation review lists for Service Managers', () => {
  it('carries who cancelled and which order, looked up once for the whole page', async () => {
    const h = harness([
      { id: 'c1', serviceOrderId: 'order-1', actorUserId: 'cust-1', reason: 'Đổi ý' },
      { id: 'c2', serviceOrderId: 'order-2', actorUserId: 'tech-1', reason: 'Bận' },
      { id: 'c3', serviceOrderId: 'order-1', actorUserId: 'cust-1', reason: 'Lại đổi ý' },
    ]);
    const { data, total } = await h.service.getCancellations({});
    expect(total).toBe(3);
    expect(data[0]).toMatchObject({ id: 'c1', actorName: 'Khách Hàng 1', actorRole: 'customer', orderCode: 'FH-20261001-AAAA0001' });
    expect(data[1]).toMatchObject({ actorName: 'Thợ Điện Lạnh 1', actorRole: 'technician', orderCode: 'FH-20261001-AAAA0002' });
    expect(data.map((c) => c.reputationDelta)).toEqual([-10, -10, null]);
    expect(h.userFind).toHaveBeenCalledTimes(1);
    expect(h.orderFind).toHaveBeenCalledTimes(1);
    expect(h.pointsQuery).toHaveBeenCalledTimes(1);
  });

  it('leaves names empty, not invented, when a person or order is gone', async () => {
    const h = harness([{ id: 'c7', serviceOrderId: 'order-missing', actorUserId: 'user-missing' }]);
    const { data } = await h.service.getCancellations({});
    expect(data[0]).toMatchObject({ actorName: null, actorRole: null, orderCode: null, reputationDelta: null });
  });

  it('does not query people or orders for an empty page', async () => {
    const h = harness([]);
    expect((await h.service.getCancellations({})).data).toEqual([]);
    expect(h.userFind).not.toHaveBeenCalled();
    expect(h.orderFind).not.toHaveBeenCalled();
    expect(h.pointsQuery).not.toHaveBeenCalled();
    expect(h.assignmentFind).not.toHaveBeenCalled();
  });

  it('L02: names the technician at cancel only from the recorded assignment, with one user lookup', async () => {
    const h = harness([
      { id: 'c1', serviceOrderId: 'order-1', actorUserId: 'cust-1', technicianAssignmentId: 'a1', assignmentRecorded: true },
      { id: 'c2', serviceOrderId: 'order-1', actorUserId: 'sm-1', technicianAssignmentId: 'a-other', assignmentRecorded: true },
      { id: 'c3', serviceOrderId: 'order-2', actorUserId: 'cust-1', technicianAssignmentId: null, assignmentRecorded: true },
      { id: 'c4', serviceOrderId: 'order-2', actorUserId: 'cust-1', technicianAssignmentId: null, assignmentRecorded: false },
    ]);
    const { data } = await h.service.getCancellations({});
    expect(data[0].technicianAtCancel).toEqual({ status: 'recorded', assignmentId: 'a1', technicianId: 'tech-1', technicianName: 'Thợ Điện Lạnh 1',
      assignedAt: new Date('2026-12-01T01:00:00Z'), unassignedAt: new Date('2026-12-01T02:00:00Z') });
    // An id that belongs to another order is shown as a mismatch, never as that other order's technician.
    expect(data[1].technicianAtCancel).toEqual({ status: 'mismatch', assignmentId: 'a-other', technicianId: null, technicianName: null, assignedAt: null, unassignedAt: null });
    expect(data[2].technicianAtCancel.status).toBe('none_at_cancel');
    // Rows saved before the flag existed: no history, never guessed from timestamps.
    expect(data[3].technicianAtCancel).toEqual({ status: 'not_recorded', assignmentId: null, technicianId: null, technicianName: null, assignedAt: null, unassignedAt: null });
    expect(h.assignmentFind).toHaveBeenCalledTimes(1);
    expect(h.userFind).toHaveBeenCalledTimes(1);
    expect(h.userFind.mock.calls[0][0].where.id._value.sort()).toEqual(['cust-1', 'sm-1', 'tech-1', 'tech-2']);
  });

  it('L02: returns the mini-card counts of the whole list, whatever the filter', async () => {
    const h = harness([{ id: 'c1', serviceOrderId: 'order-1', actorUserId: 'cust-1' }], [],
      { all: 7, customer: 3, technician: 2, service_manager: 1, admin: 1, boostReviewPending: 2 });
    const { counts, total } = await h.service.getCancellations({ actor: 'customer' as never, boostPending: true });
    expect(total).toBe(1);
    expect(counts).toEqual({ all: 7, byActor: { customer: 3, technician: 2, service_manager: 1, admin: 1 }, boostReviewPending: 2 });
    expect(h.countsQuery).toHaveBeenCalledTimes(1);
    const [sql, params] = h.countsQuery.mock.calls[0];
    expect(params).toEqual(['customer', 'technician', 'service_manager', 'admin']);
    // The filter and the count use the same Boost fragment.
    const boostWhere = (h.listQb.andWhere.mock.calls as unknown as Array<[string]>).map(([where]) => where).find((where) => where.includes('reviewed_by_user_id'));
    expect(boostWhere).toBeDefined();
    expect(sql).toContain(boostWhere!.slice(1, -1));
    expect(h.listQb.andWhere).toHaveBeenCalledWith('c.actor = :actor', { actor: 'customer' });
  });

  it('L02: applies no filter when none is asked', async () => {
    const h = harness([]);
    await h.service.getCancellations({});
    expect(h.listQb.andWhere).not.toHaveBeenCalled();
  });

  it('carries whose strike it is and the order it came from', async () => {
    const h = harness(
      [{ id: 'c9', serviceOrderId: 'order-2', actorUserId: 'tech-1' }],
      [{ id: 's1', userId: 'tech-1', cancellationId: 'c9', reason: 'Huỷ sát giờ' }],
    );
    const { data } = await h.service.getStrikes({});
    expect(data[0]).toMatchObject({
      id: 's1', userName: 'Thợ Điện Lạnh 1', userRole: 'technician', serviceOrderId: 'order-2', orderCode: 'FH-20261001-AAAA0002',
      userSuspendedUntil: new Date('2026-10-20T00:00:00Z'),
    });
  });
});

describe('L02 assignment history (Service Manager / Admin)', () => {
  function history(cancellationRows: Record<string, unknown>[]) {
    const assignments = [
      { id: 'a1', serviceOrderId: 'order-1', technicianId: 'tech-1', assignedAt: new Date('2026-12-01T01:00:00Z'), unassignedAt: new Date('2026-12-01T02:00:00Z'), unassignReason: 'Rút', isActive: false },
      { id: 'a2', serviceOrderId: 'order-1', technicianId: 'tech-2', assignedAt: new Date('2026-12-01T03:00:00Z'), unassignedAt: null, unassignReason: null, isActive: true },
    ];
    const userFind = vi.fn(async ({ where }: { where: { id: { _value: string[] } } }) => people.filter((p) => where.id._value.includes(p.id)));
    const assignmentFind = vi.fn(async (_options: Record<string, unknown>) => assignments);
    const orderFindOne = vi.fn(async ({ where }: { where: { id: string } }) => (where.id === 'order-1' ? { id: 'order-1', code: 'FH-1', status: 'accepted' } : null));
    const dataSource = {
      getRepository: vi.fn((entity: unknown) => (entity === User ? { find: userFind } : entity === ServiceOrder ? { findOne: orderFindOne } : { find: assignmentFind })),
    };
    const cancellationRepo = { find: vi.fn(async () => cancellationRows) };
    const service = Object.assign(Object.create(ServiceOrdersService.prototype), { dataSource, cancellationRepo }) as ServiceOrdersService;
    return { service, userFind, assignmentFind };
  }

  it('lists every technician oldest first and names the one each cancellation ended, ids and names only', async () => {
    const h = history([
      { id: 'c1', serviceOrderId: 'order-1', actor: 'technician', actorUserId: 'tech-1', reason: 'Rút', stateAtCancel: 'accepted', technicianAssignmentId: 'a1', assignmentRecorded: true, createdAt: new Date('2026-12-01T02:00:00Z') },
      { id: 'c0', serviceOrderId: 'order-1', actor: 'customer', actorUserId: 'cust-1', reason: 'Cũ', stateAtCancel: 'accepted', technicianAssignmentId: null, assignmentRecorded: false, createdAt: new Date('2026-11-01T00:00:00Z') },
    ]);
    const result = await h.service.assignmentHistory('order-1');
    expect(result).toMatchObject({ orderId: 'order-1', orderCode: 'FH-1', currentAssignmentId: 'a2' });
    expect(result.assignments.map((a) => [a.id, a.technician.fullName, a.isActive])).toEqual([['a1', 'Thợ Điện Lạnh 1', false], ['a2', 'Thợ Thay Thế 2', true]]);
    expect(Object.keys(result.assignments[0].technician)).toEqual(['id', 'fullName']);
    expect(result.cancellations[0].assignmentAtCancel).toMatchObject({ status: 'recorded', assignmentId: 'a1', technicianName: 'Thợ Điện Lạnh 1' });
    expect(result.cancellations[1].assignmentAtCancel.status).toBe('not_recorded');
    expect(h.assignmentFind.mock.calls[0][0]).toMatchObject({ order: { assignedAt: 'ASC', createdAt: 'ASC', id: 'ASC' } });
    expect(h.userFind).toHaveBeenCalledTimes(1);
  });

  it('refuses an order that does not exist', async () => {
    const h = history([]);
    await expect(h.service.assignmentHistory('order-x')).rejects.toMatchObject({ response: { code: 'NOT_FOUND' } });
  });
});
