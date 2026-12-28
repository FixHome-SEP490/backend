import { describe, expect, it, vi } from 'vitest';
import { QuotationsService } from './quotations.service';
import { Quotation } from './entities/quotation.entity';
import { QuotationItem } from './entities/quotation-item.entity';
import { ServiceOrder } from '../service-orders/entities/service-order.entity';
import { Booking } from '../bookings/entities/booking.entity';
import { TechnicianAssignment } from '../service-orders/entities/technician-assignment.entity';
import { ArrivalCheckIn } from '../service-orders/entities/arrival-check-in.entity';
import { OrderPartDeclaration } from '../service-orders/entities/order-part-declaration.entity';
import { Service } from '../services/entities/service.entity';
import { CostItemType, PartDeclarationSource, PartDeclarationStatus, Role, ServiceOrderStatus, ServicePricingMode } from '../../shared/enums';

const tech = { id: 'tech', role: Role.TECHNICIAN };
const labor = (unitPrice: number) => ({ type: CostItemType.LABOR, description: 'Tiền công', quantity: 1, unitPrice });
const part = { name: ' Tụ điện ', quantity: 1, source: PartDeclarationSource.TECHNICIAN_BOUGHT, referencePriceVnd: 800000 };

function setup(minPrice: number | null) {
  const order: any = { id: 'order', code: 'FH-1', bookingId: 'booking', status: ServiceOrderStatus.EN_ROUTE, completionRequestedAt: null, laborWarrantyDays: 30 };
  const booking: any = { id: 'booking', customerId: 'customer', serviceId: 'service', pricingModeSnapshot: ServicePricingMode.INSPECTION_REQUIRED };
  const saved: any[] = [];
  const one = async (entity: any, _where?: any) => {
    if (entity === ServiceOrder) return order;
    if (entity === Booking) return booking;
    if (entity === Service) return { id: 'service', minPrice: minPrice == null ? null : String(minPrice) };
    if (entity === TechnicianAssignment) return { technicianId: tech.id, isActive: true };
    if (entity === ArrivalCheckIn) return { result: 'valid' };
    return null;
  };
  const manager: any = {
    findOne: vi.fn((entity, { where }) => one(entity, where)), findOneBy: vi.fn(one),
    findOneOrFail: vi.fn((entity, { where }) => one(entity, where)), findOneByOrFail: vi.fn(one),
    count: vi.fn(async () => 0), create: (_e: any, value: any) => ({ ...value }),
    save: vi.fn(async (entity, value) => {
      if (entity === Quotation) value.id = 'quote-1';
      if (entity === OrderPartDeclaration) { value.forEach((v: any, i: number) => { v.id = 'decl-' + i; v.createdAt = new Date(); saved.push(v); }); }
      if (entity === QuotationItem) value.forEach((v: any, i: number) => { v.id = 'item-' + i; });
      return value;
    }),
    update: vi.fn(async () => undefined),
    find: vi.fn(async () => []),
  };
  const service = new QuotationsService({} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any,
    { transaction: (work: any) => work(manager) } as any, { getInt: async (_k: string, d: number) => d } as any, { logWithManager: vi.fn() } as any);
  return { service, manager, saved };
}

describe('quotation labor floor and part declarations', () => {
  it('refuses a quotation whose labor is below the service minimum', async () => {
    const s = setup(180000);
    await expect(s.service.createQuotation('order', { items: [labor(10000)] as any, partDeclarations: [part] as any }, tech))
      .rejects.toMatchObject({ status: 422, response: { code: 'LABOR_BELOW_SERVICE_MINIMUM', details: { minimumVnd: 180000 } } });
    expect(s.saved).toHaveLength(0);
  });

  it('skips the floor when the service has no minimum', async () => {
    const s = setup(null);
    await expect(s.service.createQuotation('order', { items: [labor(10000)] as any }, tech)).resolves.toMatchObject({ id: 'quote-1', laborTotal: 10000 });
  });

  it('adds the declared parts price to the quotation parts total and marks them billed', async () => {
    const s = setup(180000);
    const quote: any = await s.service.createQuotation('order', { items: [labor(200000)] as any, partDeclarations: [part] as any }, tech);
    expect(quote.laborTotal).toBe(200000);
    expect(quote.partsTotal).toBe(800000);
    expect(s.saved).toMatchObject([{ name: 'Tụ điện', quotationId: 'quote-1', additionalCostRequestId: null, status: PartDeclarationStatus.DECLARED, serviceOrderId: 'order', billed: true }]);
    expect(quote.partDeclarations).toMatchObject([{ name: 'Tụ điện', status: 'declared', referencePriceVnd: 800000, receiptRequired: true, missing: [] }]);
  });
});
