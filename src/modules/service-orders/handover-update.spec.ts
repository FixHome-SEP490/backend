import { describe, expect, it, vi } from 'vitest';
import { ServiceOrdersService } from './service-orders.service';
import { ServiceOrder } from './entities/service-order.entity';
import { Booking } from '../bookings/entities/booking.entity';
import { TechnicianAssignment } from './entities/technician-assignment.entity';
import { Invoice } from './entities/invoice.entity';
import { OrderPartDeclaration } from './entities/order-part-declaration.entity';
import { AuditLog } from '../audit-log/entities/audit-log.entity';
import { VoucherReservation } from '../vouchers/entities/voucher.entity';
import { ReservationState } from '../vouchers/voucher.types';
import { PaymentStatus, Role, ServiceOrderStatus, ServicePricingMode } from '../../shared/enums';

// PO 21/12/2026: the customer may ask the technician to update the declared parts before paying; the handover reopens.
function harness(over: { order?: Partial<ServiceOrder>; invoice?: Partial<Invoice> | null; started?: boolean; visitGroupId?: string; expiredBefore?: boolean } = {}) {
  const order: any = {
    id: 'o1', code: 'FH-1', bookingId: 'b1', status: ServiceOrderStatus.UNDER_REPAIR, paymentStatus: PaymentStatus.UNPAID,
    completionRequestedAt: new Date(), ...over.order,
  };
  const booking: any = { id: 'b1', customerId: 'c1', pricingModeSnapshot: ServicePricingMode.FIXED_PRICE, visitGroupId: over.visitGroupId ?? null };
  const invoice = over.invoice === null ? null : { id: 'inv', paymentStatus: PaymentStatus.UNPAID, ...over.invoice };
  const manager: any = {
    findOne: vi.fn(async (entity: unknown, opts?: any) => (entity === ServiceOrder ? order : entity === Invoice ? invoice : entity === AuditLog ? (over.expiredBefore ? { id: 'a' } : null) : entity === Booking ? (!opts?.where?.customerId || opts.where.customerId === 'c1' ? booking : null) : null)),
    findOneBy: vi.fn(async (entity: unknown, where?: any) => (entity === Booking ? (!where?.customerId || where.customerId === 'c1' ? booking : null) : entity === TechnicianAssignment ? { technicianId: 't1', isActive: true } : entity === Invoice ? invoice : null)),
    findOneByOrFail: vi.fn(async (entity: unknown) => (entity === Booking ? booking : order)),
    update: vi.fn(async (e: unknown, _id: unknown, patch: any) => { if (e === ServiceOrder) Object.assign(order, patch); }),
    query: vi.fn(async () => (over.started ? [{ '?column?': 1 }] : [])),
  };
  const notificationsService = { createNotification: vi.fn(async () => ({})) };
  const audit = { logWithManager: vi.fn() };
  const service = Object.assign(Object.create(ServiceOrdersService.prototype), {
    dataSource: { transaction: async (work: (m: unknown) => Promise<unknown>) => work(manager), manager },
    auditLogService: audit, notificationsService,
  }) as ServiceOrdersService;
  return { service, order, invoice, manager, notificationsService, audit };
}
const customer = { id: 'c1', role: Role.CUSTOMER };

describe('sweepStaleHandoverUpdates', () => {
  function sweepHarness(over: { order?: Partial<ServiceOrder>; invoice?: Partial<Invoice> | null } = {}) {
    const h = harness({ order: { completionRequestedAt: null, handoverUpdateRequestedAt: new Date(0), handoverUpdateNote: 'Thiếu tụ', ...over.order } as any, invoice: over.invoice });
    h.manager.findOne = vi.fn(async (e: unknown) => (e === Invoice ? h.invoice : h.order));
    h.manager.findOneByOrFail = vi.fn(async () => ({ grandTotal: 1, partsTotal: 1, laborTotal: 0 }));
    (h.service as any).assertCompletionReady = vi.fn(async () => {});
    (h.service as any).dataSource.query = vi.fn(async () => [{ id: 'o1' }]);
    (h.service as any).generateInvoice = vi.fn(async () => ({}));
    (h.service as any).logger = { warn: vi.fn() };
    (h.service as any).notifyCustomerForOrder = vi.fn(async () => {});
    return h;
  }

  it('reissues the invoice, sends the handover again and tells both sides', async () => {
    const h = sweepHarness();
    expect(await h.service.sweepStaleHandoverUpdates()).toBe(1);
    expect((h.service as any).generateInvoice).toHaveBeenCalledWith('o1', h.manager, expect.objectContaining({ id: 'inv' }));
    expect(h.manager.update).toHaveBeenCalledWith(ServiceOrder, 'o1', expect.objectContaining({ completionRequestedAt: expect.any(Date), handoverUpdateRequestedAt: null, handoverUpdateNote: null }));
    expect(h.audit.logWithManager).toHaveBeenCalledWith(h.manager, expect.objectContaining({ action: 'HANDOVER_UPDATE_EXPIRED' }));
    expect((h.service as any).notifyCustomerForOrder).toHaveBeenCalledWith('o1', expect.any(String), expect.any(String), 'HANDOVER_UPDATE_EXPIRED');
    expect(h.notificationsService.createNotification).toHaveBeenCalledWith(expect.objectContaining({ userId: 't1', type: 'HANDOVER_UPDATE_EXPIRED' }));
  });

  it('closes parts approved but never installed before reissuing', async () => {
    const h = sweepHarness();
    await h.service.sweepStaleHandoverUpdates();
    expect(h.manager.update).toHaveBeenCalledWith(OrderPartDeclaration, expect.objectContaining({ serviceOrderId: 'o1' }), expect.objectContaining({ notUsedReason: expect.any(String) }));
  });

  it('does not resend when the handover is not complete (after photo missing)', async () => {
    const h = sweepHarness();
    (h.service as any).assertCompletionReady = vi.fn(async () => { throw new Error('AFTER evidence required'); });
    expect(await h.service.sweepStaleHandoverUpdates()).toBe(0);
    expect((h.service as any).generateInvoice).not.toHaveBeenCalled();
  });

  it('leaves an order alone when the technician already handed over again or the invoice is paid', async () => {
    const answered = sweepHarness({ order: { completionRequestedAt: new Date() } });
    expect(await answered.service.sweepStaleHandoverUpdates()).toBe(0);
    expect(answered.manager.update).not.toHaveBeenCalled();

    const paid = sweepHarness({ invoice: { paymentStatus: PaymentStatus.PAID } });
    expect(await paid.service.sweepStaleHandoverUpdates()).toBe(0);
    expect(paid.manager.update).not.toHaveBeenCalled();
  });
});

describe('requestHandoverUpdate', () => {
  it('reopens the handover, keeps the note, audits and tells the technician', async () => {
    const h = harness();
    await h.service.requestHandoverUpdate('o1', '  Thiếu tụ khởi động  ', customer);
    expect(h.manager.update).toHaveBeenCalledWith(ServiceOrder, 'o1', expect.objectContaining({ completionRequestedAt: null, handoverUpdateNote: 'Thiếu tụ khởi động', handoverUpdateRequestedAt: expect.any(Date) }));
    expect(h.audit.logWithManager).toHaveBeenCalledWith(h.manager, expect.objectContaining({ action: 'HANDOVER_UPDATE_REQUESTED' }));
    expect(h.notificationsService.createNotification).toHaveBeenCalledWith(expect.objectContaining({ userId: 't1', type: 'HANDOVER_UPDATE_REQUESTED' }));
  });

  it('releases a voucher hold on the order so it is re-applied on the reissued total', async () => {
    const h = harness();
    await h.service.requestHandoverUpdate('o1', 'Thiếu tụ khởi động', customer);
    expect(h.manager.update).toHaveBeenCalledWith(VoucherReservation, { scopeId: 'o1', state: ReservationState.RESERVED }, { state: ReservationState.RELEASED });
  });

  it('refuses a device of a multi-device visit and a second report after one timed out', async () => {
    const visit = harness({ visitGroupId: 'g1' });
    await expect(visit.service.requestHandoverUpdate('o1', 'Thiếu linh kiện', customer)).rejects.toMatchObject({ response: { code: 'ORDER_INVALID_TRANSITION' } });
    const again = harness({ expiredBefore: true });
    await expect(again.service.requestHandoverUpdate('o1', 'Thiếu linh kiện', customer)).rejects.toMatchObject({ response: { code: 'ORDER_INVALID_TRANSITION' } });
    expect(again.manager.update).not.toHaveBeenCalled();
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
