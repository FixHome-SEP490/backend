import { describe, expect, it, vi } from 'vitest';
import { ServiceOrdersService } from './service-orders.service';

type Priv = { technicianNetPreview(o: unknown): Promise<unknown>; technicianNetPreviews(o: unknown[]): Promise<Map<string, unknown>> };

function service() {
  const parts = [
    { serviceOrderId: 'o1', referencePriceVnd: '200000' },
    { serviceOrderId: 'o1', referencePriceVnd: '50000' },
  ];
  const manager = { find: vi.fn(async () => parts) };
  const rates: Record<string, number> = { 'commission.rate_bps': 1000, 'parts.warranty_ops_fee_bps': 150 };
  return Object.assign(Object.create(ServiceOrdersService.prototype), {
    dataSource: { manager },
    configService: { getInt: vi.fn(async (key: string, fallback: number) => rates[key] ?? fallback) },
    billedParts: vi.fn(async (_m: unknown, id: string) => parts.filter(p => p.serviceOrderId === id)),
  }) as unknown as Priv & { dataSource: { manager: { find: ReturnType<typeof vi.fn> } } };
}

describe('technician net preview on a page of orders', () => {
  it('is the same figure the detail shows, read with one query for the page', async () => {
    const s = service();
    const orders = [{ id: 'o1', laborTotal: '500000' }, { id: 'o2', laborTotal: '300000' }];
    const page = await s.technicianNetPreviews(orders);
    for (const order of orders) expect(page.get(order.id)).toEqual(await s.technicianNetPreview(order));
    expect(page.get('o2')).toMatchObject({ partsTotal: 0, partsWarrantyOpsFee: 0, net: 270000 });
    expect(s.dataSource.manager.find).toHaveBeenCalledTimes(1);
  });
  it('reads nothing for an empty page', async () => {
    const s = service();
    expect((await s.technicianNetPreviews([])).size).toBe(0);
    expect(s.dataSource.manager.find).not.toHaveBeenCalled();
  });
});
