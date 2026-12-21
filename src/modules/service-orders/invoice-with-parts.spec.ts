import { describe, expect, it, vi } from 'vitest';
import { ServiceOrdersService } from './service-orders.service';
import { ServiceOrder } from './entities/service-order.entity';
import { Booking } from '../bookings/entities/booking.entity';
import { Invoice } from './entities/invoice.entity';
import { InvoiceItem } from './entities/invoice-item.entity';
import { OrderPartDeclaration } from './entities/order-part-declaration.entity';
import { ServicePricingMode } from '../../shared/enums';

// PO 21/12/2026: declared parts join the invoice; the 1-2% operations fee is withheld from the technician, not added to the total.
function harness(parts: Array<Partial<OrderPartDeclaration>>, bps = 150) {
  const inserted: Array<Record<string, unknown>> = [];
  let created: Record<string, unknown> = {};
  const manager: any = {
    findOneBy: vi.fn(async () => null),
    findOne: vi.fn(async (entity: unknown) => (entity === ServiceOrder ? { id: 'o1', bookingId: 'b1', laborWarrantyDays: 30 }
      : entity === Booking ? { id: 'b1', pricingModeSnapshot: ServicePricingMode.FIXED_PRICE, fixedUnitPriceSnapshot: 500000, quantity: 1, scopeSnapshot: 'Sửa máy' } : null)),
    find: vi.fn(async (entity: unknown) => (entity === OrderPartDeclaration ? parts : [])),
    create: vi.fn((_e: unknown, v: Record<string, unknown>) => { created = v; return v; }),
    save: vi.fn(async (_e: unknown, v: Record<string, unknown>) => ({ id: 'inv', ...v })),
    insert: vi.fn(async (entity: unknown, v: Record<string, unknown>) => { if (entity === InvoiceItem) inserted.push(v); }),
    update: vi.fn(),
    query: vi.fn(async () => []),
    delete: vi.fn(),
    findOneByOrFail: vi.fn(async () => ({ id: 'inv' })),
  };
  const service: any = Object.assign(Object.create(ServiceOrdersService.prototype), {
    configService: { getInt: vi.fn(async (key: string, fallback: number) => (key === 'parts.warranty_ops_fee_bps' ? bps : fallback)) },
  });
  return { service, manager, inserted, created: () => created };
}
const part = (id: string, price: number): Partial<OrderPartDeclaration> => ({ id, name: `Linh kiện ${id}`, referencePriceVnd: price, billed: true });

describe('generateInvoice with declared parts', () => {
  it('adds the parts to the total, lines them up and keeps the fee out of the grand total', async () => {
    const h = harness([part('a', 150000), part('b', 50000)]);
    await h.service.generateInvoice('o1', h.manager);

    expect(h.created()).toMatchObject({
      laborTotal: 500000, partsTotal: 200000, technicianPartsTotal: 200000, grandTotal: 700000,
      partsWarrantyOpsFee: 3000, partsWarrantyOpsRateSnapshot: 0.015, commissionAmount: 50000, commissionBase: 'LABOR',
    });
    const lines = h.inserted.filter(l => l.sourceType === 'PART_DECLARATION');
    expect(lines).toHaveLength(2);
    expect(lines.every(l => l.warrantyDaysSnapshot === 0)).toBe(true);
    expect(h.inserted.reduce((sum, l) => sum + Number(l.lineTotal), 0)).toBe(700000);
  });

  it('bills nothing and takes no fee when no part was declared', async () => {
    const h = harness([]);
    await h.service.generateInvoice('o1', h.manager);
    expect(h.created()).toMatchObject({ partsTotal: 0, grandTotal: 500000, partsWarrantyOpsFee: 0, partsWarrantyOpsRateSnapshot: 0 });
  });

  it('rounds the fee and follows the configured rate', async () => {
    const h = harness([part('a', 333)], 200);
    await h.service.generateInvoice('o1', h.manager);
    expect(h.created()).toMatchObject({ partsWarrantyOpsFee: 7, partsWarrantyOpsRateSnapshot: 0.02 });
  });

  it('reissues an unpaid invoice in place, behind the transaction-local flag', async () => {
    const h = harness([part('a', 100000)]);
    h.manager.findOneBy = vi.fn(async () => ({ id: 'inv' }));
    await h.service.generateInvoice('o1', h.manager, { id: 'inv' });

    const flags = h.manager.query.mock.calls.map((c: unknown[]) => String(c[0]));
    expect(flags[0]).toContain("'app.invoice_reissue', 'on'");
    expect(flags[1]).toContain("'app.invoice_reissue', 'off'");
    expect(h.manager.delete).toHaveBeenCalledWith(InvoiceItem, { invoiceId: 'inv' });
    expect(h.manager.update).toHaveBeenCalledWith(Invoice, 'inv', expect.objectContaining({ partsTotal: 100000, grandTotal: 600000, partsWarrantyOpsFee: 1500 }));
    expect(h.manager.save).not.toHaveBeenCalled();
  });
});
