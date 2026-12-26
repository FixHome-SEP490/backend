import { describe, expect, it, vi } from 'vitest';
import { ServiceOrdersService } from './service-orders.service';
import { Invoice } from './entities/invoice.entity';
import { Booking } from '../bookings/entities/booking.entity';
import { ServicePricingMode } from '../../shared/enums';

type Priv = { technicianNetPreview(o: unknown): Promise<unknown>; technicianNetPreviews(o: unknown[]): Promise<Map<string, unknown>> };

function service(invoices: object[] = [], bookings: object[] = []) {
  const parts = [
    { serviceOrderId: 'o1', referencePriceVnd: '200000' },
    { serviceOrderId: 'o1', referencePriceVnd: '50000' },
  ];
  const manager = { find: vi.fn(async (entity: unknown) => entity === Invoice ? invoices : entity === Booking ? bookings : parts) };
  const rates: Record<string, number> = { 'commission.rate_bps': 1000, 'parts.warranty_ops_fee_bps': 150 };
  return Object.assign(Object.create(ServiceOrdersService.prototype), {
    dataSource: { manager },
    configService: { getInt: vi.fn(async (key: string, fallback: number) => rates[key] ?? fallback) },
  }) as unknown as Priv & { dataSource: { manager: { find: ReturnType<typeof vi.fn> } } };
}

describe('technician net preview on a page of orders', () => {
  it('is the same figure the detail shows, read with the invoices and the parts once for the page', async () => {
    const s = service();
    const orders = [{ id: 'o1', laborTotal: '500000' }, { id: 'o2', laborTotal: '300000' }];
    const page = await s.technicianNetPreviews(orders);
    expect(s.dataSource.manager.find).toHaveBeenCalledTimes(2);
    for (const order of orders) expect(page.get(order.id)).toEqual(await s.technicianNetPreview(order));
    expect(page.get('o1')).toMatchObject({ partsTotal: 250000, partsWarrantyOpsFee: 3750, net: 500000 + 250000 - 50000 - 3750 });
    expect(page.get('o2')).toMatchObject({ partsTotal: 0, partsWarrantyOpsFee: 0, net: 270000 });
  });

  it('422: a fixed-price order without labour yet is previewed with its package price', async () => {
    const s = service([], [{ id: 'b3', pricingModeSnapshot: ServicePricingMode.FIXED_PRICE, fixedUnitPriceSnapshot: '300000', quantity: 1 }]);
    const page = await s.technicianNetPreviews([{ id: 'o3', bookingId: 'b3', laborTotal: '0' }]);
    expect(page.get('o3')).toMatchObject({ laborTotal: 300000, commissionAmount: 30000, net: 270000 });
  });

  it('423: an issued invoice is previewed with its frozen rates, not the config', async () => {
    const s = service([{ serviceOrderId: 'o4', laborTotal: '350000', partsTotal: '150000', grandTotal: '500000', commissionAmount: '35000', fixHomePartsTotal: '0', shippingFee: '0', partsWarrantyOpsFee: '2250', partsWarrantyOpsRateSnapshot: '0.0150' }]);
    const page = await s.technicianNetPreviews([{ id: 'o4', laborTotal: '350000' }]);
    expect(page.get('o4')).toMatchObject({ net: 462750, partsWarrantyOpsFeeBps: 150 });
    expect(s.dataSource.manager.find).toHaveBeenCalledTimes(1);
  });

  it('reads nothing for an empty page', async () => {
    const s = service();
    expect((await s.technicianNetPreviews([])).size).toBe(0);
    expect(s.dataSource.manager.find).not.toHaveBeenCalled();
  });
});
