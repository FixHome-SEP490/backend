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
  it('is the same figure the detail shows, read with the invoices, the parts and the bookings once for the page', async () => {
    const s = service();
    const orders = [{ id: 'o1', bookingId: 'b1', laborTotal: '500000' }, { id: 'o2', bookingId: 'b2', laborTotal: '300000' }];
    const page = await s.technicianNetPreviews(orders);
    // T5 27/12: the bookings are read for every open order (a fixed-price one with approved extras has labour too), still one read for the page.
    expect(s.dataSource.manager.find).toHaveBeenCalledTimes(3);
    for (const order of orders) expect(page.get(order.id)).toEqual(await s.technicianNetPreview(order));
    expect(page.get('o1')).toMatchObject({ partsTotal: 250000, partsWarrantyOpsFee: 3750, net: 500000 + 250000 - 50000 - 3750 });
    expect(page.get('o2')).toMatchObject({ partsTotal: 0, partsWarrantyOpsFee: 0, net: 270000 });
  });

  it('422: a fixed-price order without labour yet is previewed with its package price', async () => {
    const s = service([], [{ id: 'b3', pricingModeSnapshot: ServicePricingMode.FIXED_PRICE, fixedUnitPriceSnapshot: '300000', quantity: 1 }]);
    const page = await s.technicianNetPreviews([{ id: 'o3', bookingId: 'b3', laborTotal: '0' }]);
    expect(page.get('o3')).toMatchObject({ laborTotal: 300000, commissionAmount: 30000, net: 270000 });
  });

  it('T5 27/12: a fixed-price order with approved extra labour is previewed with the package plus the extra', async () => {
    const s = service([], [{ id: 'b5', pricingModeSnapshot: ServicePricingMode.FIXED_PRICE, fixedUnitPriceSnapshot: '449000', quantity: 1 }]);
    const page = await s.technicianNetPreviews([{ id: 'o5', bookingId: 'b5', laborTotal: '100000' }]);
    expect(page.get('o5')).toMatchObject({ laborTotal: 549000, commissionAmount: 54900, net: 549000 - 54900 });
  });

  it('T5 27/12: an order whose booking cannot be read keeps its recorded labour', async () => {
    const s = service([], []);
    const page = await s.technicianNetPreviews([{ id: 'o6', bookingId: 'gone', laborTotal: '200000' }]);
    expect(page.get('o6')).toMatchObject({ laborTotal: 200000, commissionAmount: 20000, net: 180000 });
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
