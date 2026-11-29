import { describe, expect, it, vi } from 'vitest';
import { loadEligibilityPreload } from './technician-eligibility';

/** A technician's held sessions include the warranty visits the customers scheduled with them (PO 29/11/2026). */
describe('held sessions of a technician', () => {
  const make = (warrantyRows: unknown[]) => {
    const builder: Record<string, any> = {};
    for (const m of ['select', 'addSelect', 'innerJoin', 'where', 'andWhere', 'leftJoin']) builder[m] = vi.fn(() => builder);
    builder.getRawMany = vi.fn().mockResolvedValue([]);
    builder.getMany = vi.fn().mockResolvedValue([]);
    return {
      findOneBy: vi.fn().mockResolvedValue(null),
      find: vi.fn().mockResolvedValue([]),
      createQueryBuilder: vi.fn(() => builder),
      query: vi.fn().mockResolvedValue(warrantyRows),
    };
  };
  const range = { start: new Date(), end: new Date(Date.now() + 86_400_000) };

  it('counts an open warranty claim as a scheduled job in its session', async () => {
    const manager = make([{ technicianId: 'tech-1', claimId: 'claim-1', date: '2030-03-04', slot: 'afternoon' }]);
    const preload = await loadEligibilityPreload(manager as never, 'tech-1', range);
    expect(preload.orders).toEqual([expect.objectContaining({ orderId: 'claim-1', slot: 'afternoon', mode: 'scheduled', status: 'warranty' })]);
    expect(new Date(preload.orders[0].busyStart as Date).toISOString()).toBe('2030-03-04T06:00:00.000Z');
  });

  it('leaves the claim being moved out so it never blocks its own new session', async () => {
    const manager = make([]);
    await loadEligibilityPreload(manager as never, 'tech-1', range, undefined, undefined, 'claim-1');
    expect(manager.query).toHaveBeenCalledWith(expect.stringContaining('warranty_claims'), [['tech-1'], expect.any(Array), 'claim-1']);
  });
});
