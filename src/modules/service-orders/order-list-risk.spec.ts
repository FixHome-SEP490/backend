import { describe, expect, it, vi } from 'vitest';
import { Role, ServiceOrderStatus } from '../../shared/enums';

vi.mock('../customer-risk/customer-risk', async (original) => ({
  ...(await original<typeof import('../customer-risk/customer-risk')>()),
  isCustomerHighRisk: vi.fn(async (_m: unknown, customerId: string) => customerId === 'risky'),
  customerHighRiskMap: vi.fn(async (_m: unknown, ids: string[]) => new Map(ids.map(id => [id, id === 'risky']))),
}));

import { customerHighRiskMap } from '../customer-risk/customer-risk';
import { ServiceOrdersService } from './service-orders.service';

// CI 897: GET /service-orders/my must show a held order exactly as GET /service-orders/:id does, customerHighRisk included.
const orders = [
  { id: 'o-risky', bookingId: 'b-risky', code: 'SO-1', status: ServiceOrderStatus.ACCEPTED, createdAt: new Date('2030-01-01T00:00:00Z') },
  { id: 'o-calm', bookingId: 'b-calm', code: 'SO-2', status: ServiceOrderStatus.ACCEPTED, createdAt: new Date('2030-01-01T00:00:00Z') },
  { id: 'o-old', bookingId: 'b-old', code: 'SO-3', status: ServiceOrderStatus.ACCEPTED, createdAt: new Date('2030-01-01T00:00:00Z') },
];
const owner: Record<string, string> = { 'b-risky': 'risky', 'b-calm': 'calm', 'b-old': 'risky' };

function harness() {
  const active = (orderId: string) => orderId !== 'o-old';
  const manager = {
    findOneBy: vi.fn(async (entity: { name: string }, q: Record<string, unknown>) => {
      if (entity.name !== 'TechnicianAssignment' || q.technicianId !== 'tech-1') return null;
      if (q.isActive === true && !active(String(q.serviceOrderId))) return null;
      return { serviceOrderId: q.serviceOrderId, technicianId: 'tech-1', isActive: active(String(q.serviceOrderId)), assignedAt: new Date('2030-01-01T01:00:00Z') };
    }),
    findOne: vi.fn(async (_e: unknown, o: { where: { id: string } }) => ({ id: o.where.id, customerId: owner[o.where.id] })),
    find: vi.fn(async (entity: { name: string }, o: { where: { id?: { _value: string[] } } }) => {
      if (entity.name === 'TechnicianAssignment') return orders.map(x => ({ serviceOrderId: x.id, technicianId: 'tech-1', isActive: active(x.id), assignedAt: new Date('2030-01-01T01:00:00Z') }));
      if (entity.name === 'BookingGuarantee') return [{ id: 'g-1', bookingId: 'b-risky', visitGroupId: null, status: 'REVIEW_PENDING', amountVnd: 50000,
        technicianShareBps: 9000, appliedVnd: 0, releasedVnd: 0, retainedVnd: 0, heldAt: new Date('2030-01-01T00:00:00Z') }];
      if (entity.name === 'Booking') return (o.where.id?._value ?? []).map(id => ({ id, customerId: owner[id] }));
      return [];
    }),
  };
  // Any builder call chains; only the two reads return rows.
  const qb: Record<string, unknown> = new Proxy({}, {
    get: (_t, key) => key === 'getManyAndCount' ? async () => [orders, orders.length]
      : key === 'getRawMany' || key === 'getMany' ? async () => []
      : key === 'then' ? undefined : () => qb,
  });
  const present = (o: { id: string }) => ({ ...o, addressSummary: 'held' });
  return Object.assign(Object.create(ServiceOrdersService.prototype), {
    orderRepo: { find: vi.fn(async () => []), findOneBy: vi.fn(async (q: { id: string }) => orders.find(o => o.id === q.id)), createQueryBuilder: vi.fn(() => qb) },
    dataSource: { manager },
    configService: { getInt: vi.fn(async () => 60) },
    cancelOverdueOrders: vi.fn(async () => undefined),
    presentOrder: vi.fn(async (o: { id: string }) => present(o)),
    presentOrders: vi.fn(async (list: Array<{ id: string }>) => list.map(present)),
    technicianNetPreview: vi.fn(async () => ({ net: 1 })),
    technicianNetPreviews: vi.fn(async (list: Array<{ id: string }>) => new Map(list.map(o => [o.id, { net: 1 }]))),
    presentHistoricalOrder: vi.fn(async (o: { id: string }) => ({ id: o.id, historical: true })),
  }) as ServiceOrdersService;
}

describe('customerHighRisk: technician order list equals detail', () => {
  it('every held row equals its detail; the former order has no key; one batch for the page', async () => {
    const service = harness();
    const actor = { id: 'tech-1', role: Role.TECHNICIAN };
    const list = await service.findMyOrders(actor.id, actor.role, {});
    for (const id of ['o-risky', 'o-calm', 'o-old']) {
      expect(list.data.find((row: { id: string }) => row.id === id)).toEqual(await service.findById(id, actor));
    }
    expect(list.data.find((row: { id: string }) => row.id === 'o-risky')).toMatchObject({ customerHighRisk: true });
    expect(list.data.find((row: { id: string }) => row.id === 'o-calm')).toMatchObject({ customerHighRisk: false });
    expect('customerHighRisk' in (list.data.find((row: { id: string }) => row.id === 'o-old') as object)).toBe(false);
    expect(customerHighRiskMap).toHaveBeenCalledTimes(1);
    expect(vi.mocked(customerHighRiskMap).mock.calls[0][1]).toEqual(['risky', 'calm']);
  });

  it('the customer reads the list without the key', async () => {
    for (const role of [Role.CUSTOMER]) {
      const list = await harness().findMyOrders('someone', role, {});
      for (const row of list.data) expect('customerHighRisk' in (row as object)).toBe(false);
    }
  });
});

describe('guarantee on every row of the order lists', () => {
  const held = { id: 'g-1', status: 'REVIEW_PENDING', amountVnd: 50000 };
  const byId = (list: { data: unknown[] }) => new Map((list.data as Array<{ id: string; guarantee?: object | null }>).map(row => [row.id, row.guarantee]));

  it('the customer sees theirs, without the shares; null where there is none', async () => {
    const rows = byId(await harness().findMyOrders('risky', Role.CUSTOMER, {}));
    expect(rows.get('o-risky')).toMatchObject(held);
    expect(rows.get('o-risky')).not.toHaveProperty('technicianShareVnd');
    expect(rows.get('o-calm')).toBeNull();
  });

  it('staff see it on the board and on the older list, with the shares', async () => {
    for (const read of ['findBoard', 'findAll'] as const) {
      const rows = byId(await harness()[read]({}));
      expect(rows.get('o-risky')).toMatchObject({ ...held, technicianShareVnd: 45000, platformShareVnd: 5000 });
      expect(rows.get('o-calm')).toBeNull();
    }
  });
});
