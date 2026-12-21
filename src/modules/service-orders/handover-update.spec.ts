import { describe, expect, it, vi } from 'vitest';
import { ServiceOrdersService } from './service-orders.service';
import { ServiceOrder } from './entities/service-order.entity';
import { Booking } from '../bookings/entities/booking.entity';
import { TechnicianAssignment } from './entities/technician-assignment.entity';
import { Invoice } from './entities/invoice.entity';
import { PaymentStatus, Role, ServiceOrderStatus, ServicePricingMode } from '../../shared/enums';

// PO 21/12/2026: the customer may ask the technician to update the declared parts before paying; the handover reopens.
function harness(over: { order?: Partial<ServiceOrder>; invoice?: Partial<Invoice> | null; started?: boolean } = {}) {
  const order: any = {
    id: 'o1', code: 'FH-1', bookingId: 'b1', status: ServiceOrderStatus.UNDER_REPAIR, paymentStatus: PaymentStatus.UNPAID,
    completionRequestedAt: new Date(), ...over.order,
  };
  const booking: any = { id: 'b1', customerId: 'c1', pricingModeSnapshot: ServicePricingMode.FIXED_PRICE, visitGroupId: null };
  const invoice = over.invoice === null ? null : { id: 'inv', paymentStatus: PaymentStatus.UNPAID, ...over.invoice };
  const manager: any = {
    findOne: vi.fn(async (entity: unknown, opts?: any) => (entity === ServiceOrder ? order : entity === Booking ? (!opts?.where?.customerId || opts.where.customerId === 'c1' ? booking : null) : null)),
    findOneBy: vi.fn(async (entity: unknown, where?: any) => (entity === Booking ? (!where?.customerId || where.customerId === 'c1' ? booking : null) : entity === TechnicianAssignment ? { technicianId: 't1', isActive: true } : entity === Invoice ? invoice : null)),
    findOneByOrFail: vi.fn(async () => order),
    update: vi.fn(async (_e: unknown, _id: unknown, patch: any) => { Object.assign(order, patch); }),
    query: vi.fn(async () => (over.started ? [{ '?column?': 1 }] : [])),
  };
  const notificationsService = { createNotification: vi.fn(async () => ({})) };
  const audit = { logWithManager: vi.fn() };
  const service = Object.assign(Object.create(ServiceOrdersService.prototype), {
    dataSource: { transaction: async (work: (m: unknown) => Promise<unknown>) => work(manager), manager },
    auditLogService: audit, notificationsService,
  }) as ServiceOrdersService;
  return { service, order, manager, notificationsService, audit };
}
const customer = { id: 'c1', role: Role.CUSTOMER };

describe('requestHandoverUpdate', () => {
  it('reopens the handover, keeps the note, audits and tells the technician', async () => {
    const h = harness();
    await h.service.requestHandoverUpdate('o1', '  Thiếu tụ khởi động  ', customer);
    expect(h.manager.update).toHaveBeenCalledWith(ServiceOrder, 'o1', expect.objectContaining({ completionRequestedAt: null, handoverUpdateNote: 'Thiếu tụ khởi động', handoverUpdateRequestedAt: expect.any(Date) }));
    expect(h.audit.logWithManager).toHaveBeenCalledWith(h.manager, expect.objectContaining({ action: 'HANDOVER_UPDATE_REQUESTED' }));
    expect(h.notificationsService.createNotification).toHaveBeenCalledWith(expect.objectContaining({ userId: 't1', type: 'HANDOVER_UPDATE_REQUESTED' }));
  });

  it('refuses when no handover was sent, the invoice is paid, or a payment has started', async () => {
    const none = harness({ order: { completionRequestedAt: null } });
    await expect(none.service.requestHandoverUpdate('o1', 'Thiếu linh kiện', customer)).rejects.toMatchObject({ response: { code: 'ORDER_INVALID_TRANSITION' } });

    const paid = harness({ invoice: { paymentStatus: PaymentStatus.PAID } });
    await expect(paid.service.requestHandoverUpdate('o1', 'Thiếu linh kiện', customer)).rejects.toMatchObject({ response: { code: 'ORDER_INVALID_TRANSITION' } });

    const started = harness({ started: true });
    await expect(started.service.requestHandoverUpdate('o1', 'Thiếu linh kiện', customer)).rejects.toMatchObject({ response: { code: 'ORDER_INVALID_TRANSITION' } });
    expect(started.manager.update).not.toHaveBeenCalled();
  });
});
