import { describe, expect, it, vi } from 'vitest';
import { ServiceOrdersService } from './service-orders.service';
import { ServiceOrder } from './entities/service-order.entity';
import { AuditLog } from '../audit-log/entities/audit-log.entity';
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

  it('bills nothing and takes no fee when no part was declared, but records the parts rate of the first issue (bug 468)', async () => {
    const h = harness([]);
    await h.service.generateInvoice('o1', h.manager);
    // PO 30/12/2026: parts added at a reopened handover carry the rate of the first issue, so it is kept even at 0 parts.
    expect(h.created()).toMatchObject({ partsTotal: 0, grandTotal: 500000, partsWarrantyOpsFee: 0, partsWarrantyOpsRateSnapshot: 0.015 });
  });

  it('bug 467 (PO 30/12/2026): a reissue at handover keeps the rates of the invoice it replaces, even after an admin changed them', async () => {
    const h = harness([part('a', 200000)], 300);
    h.service.configService.getInt = vi.fn(async (key: string, fallback: number) => (key === 'commission.rate_bps' ? 1500 : key === 'parts.warranty_ops_fee_bps' ? 300 : fallback));
    const reissue = { id: 'inv-old', commissionRateSnapshot: '0.1000', partsWarrantyOpsRateSnapshot: '0.0150', technicianPartsTotal: 0 };
    await h.service.generateInvoice('o1', h.manager, reissue);
    const [, id, figures] = h.manager.update.mock.calls.find((c: unknown[]) => c[0] === Invoice)!;
    expect(id).toBe('inv-old');
    // 500.000 labour at 10%, 200.000 parts at 1,5%: not the 15% and 3% set since.
    expect(figures).toMatchObject({ laborTotal: 500000, partsTotal: 200000, commissionRateSnapshot: 0.1, commissionAmount: 50000, partsWarrantyOpsRateSnapshot: 0.015, partsWarrantyOpsFee: 3000 });
    expect(h.service.configService.getInt).not.toHaveBeenCalledWith('commission.rate_bps', expect.anything());
  });

  describe('P1-01: a parts rate of 0% recorded at the first issue is a rate, not a missing one', () => {
    const zeroRate = { id: 'inv', commissionRateSnapshot: '0.1000', partsWarrantyOpsRateSnapshot: '0.0000', technicianPartsTotal: '0' };
    /** An audit store: what the first issue records is what a reissue finds. */
    function audited(parts: Array<Partial<OrderPartDeclaration>>, bps: number, log: Array<Record<string, unknown>> = []) {
      const h = harness(parts, bps);
      h.service.auditLogService = { logWithManagerStrict: vi.fn(async (_m: unknown, entry: Record<string, unknown>) => { log.push(entry); }) };
      const find = h.manager.find;
      h.manager.find = vi.fn(async (entity: unknown) => (entity === AuditLog ? log : find(entity)));
      return { ...h, log };
    }
    const figuresOf = (h: ReturnType<typeof harness>) => h.manager.update.mock.calls.find((c: unknown[]) => c[0] === Invoice)![2];

    it('issued at 0% with no parts, then the rate is set to 3% and a part is added: the fee stays 0', async () => {
      const issued = audited([], 0);
      await issued.service.generateInvoice('o1', issued.manager);
      expect(issued.log).toEqual([expect.objectContaining({ resourceType: 'invoice', resourceId: 'inv' })]);
      const h = audited([part('a', 200000)], 300, issued.log);
      await h.service.generateInvoice('o1', h.manager, zeroRate);
      expect(figuresOf(h)).toMatchObject({ partsTotal: 200000, partsWarrantyOpsRateSnapshot: 0, partsWarrantyOpsFee: 0, commissionAmount: 50000 });
      // Reissued again: still one record.
      expect(h.log).toHaveLength(1);
    });

    it('an older invoice that recorded no rate still takes the current one', async () => {
      const h = audited([part('a', 200000)], 300);
      await h.service.generateInvoice('o1', h.manager, zeroRate);
      expect(figuresOf(h)).toMatchObject({ partsWarrantyOpsRateSnapshot: 0.03, partsWarrantyOpsFee: 6000 });
      expect(h.log).toEqual([]);
    });

    it('an invoice issued at a rate above 0% needs no record', async () => {
      const h = audited([], 150);
      await h.service.generateInvoice('o1', h.manager);
      expect(h.log).toEqual([]);
    });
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
