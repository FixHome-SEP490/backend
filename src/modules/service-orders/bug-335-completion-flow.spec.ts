import { describe, expect, it, vi } from 'vitest';
import { ServiceOrdersService } from './service-orders.service';
import { ServiceOrder } from './entities/service-order.entity';
import { Booking } from '../bookings/entities/booking.entity';
import { TechnicianAssignment } from './entities/technician-assignment.entity';
import { RepairEvidence } from './entities/repair-evidence.entity';
import { CustomerServiceConfirmation } from './entities/customer-service-confirmation.entity';
import { Invoice } from './entities/invoice.entity';
import { EvidenceType, PaymentStatus, Role, ServiceOrderStatus, ServicePricingMode } from '../../shared/enums';

function createHarness(overrides: {
  order?: Partial<ServiceOrder>;
  booking?: Partial<Booking>;
  confirmation?: Partial<CustomerServiceConfirmation> | null;
  paidInvoice?: Partial<Invoice> | null;
} = {}) {
  const order: Partial<ServiceOrder> = {
    id: 'order-335',
    code: 'FH-335',
    bookingId: 'booking-335',
    status: ServiceOrderStatus.UNDER_REPAIR,
    paymentStatus: PaymentStatus.UNPAID,
    completionRequestedAt: null,
    ...overrides.order,
  };
  const booking: Partial<Booking> = {
    id: 'booking-335',
    customerId: 'customer-1',
    pricingModeSnapshot: ServicePricingMode.FIXED_PRICE,
    visitGroupId: null,
    ...overrides.booking,
  };
  let savedConfirmation: Partial<CustomerServiceConfirmation> | null = overrides.confirmation ?? null;

  const manager = {
    findOne: vi.fn(async (entity: unknown, opts?: { where?: Record<string, unknown> }) => {
      if (entity === ServiceOrder) return order;
      if (entity === Booking) {
        return !opts?.where?.customerId || opts.where.customerId === booking.customerId ? booking : null;
      }
      return null;
    }),
    findOneBy: vi.fn(async (entity: unknown, where?: Record<string, unknown>) => {
      if (entity === TechnicianAssignment) return { technicianId: 'tech-1', isActive: true };
      if (entity === Booking) {
        return !where?.customerId || where.customerId === booking.customerId ? booking : null;
      }
      if (entity === CustomerServiceConfirmation) return savedConfirmation;
      if (entity === Invoice && where?.paymentStatus === PaymentStatus.PAID) return overrides.paidInvoice ?? null;
      return null;
    }),
    findOneByOrFail: vi.fn(async (entity: unknown) => {
      if (entity === Booking) return booking;
      return order;
    }),
    find: vi.fn(async () => []),
    count: vi.fn(async (entity: unknown, { where }: { where?: { type?: EvidenceType } } = {}) =>
      entity === RepairEvidence && where?.type === EvidenceType.AFTER ? 1 : 0,
    ),
    create: vi.fn((_entity: unknown, value: Record<string, unknown>) => value),
    save: vi.fn(async (entity: unknown, value: Record<string, unknown>) => {
      if (entity === CustomerServiceConfirmation) {
        savedConfirmation = { id: 'confirm-1', ...value };
        return savedConfirmation;
      }
      return value;
    }),
    update: vi.fn(async (entity: unknown, _id: unknown, patch: Record<string, unknown>) => {
      if (entity === ServiceOrder) Object.assign(order, patch);
    }),
    insert: vi.fn(async () => ({})),
    query: vi.fn(async () => []),
  };

  const notificationsService = {
    createNotification: vi.fn(async (_dto: { userId: string; type: string; message: string }) => ({})),
  };
  const generateInvoice = vi.fn(async () => ({ id: 'inv-335', paymentStatus: PaymentStatus.UNPAID }));
  const commitTransition = vi.fn(async (_mgr: unknown, o: ServiceOrder, next: ServiceOrderStatus) => {
    o.status = next;
  });

  const service = Object.assign(Object.create(ServiceOrdersService.prototype), {
    dataSource: { transaction: async (work: (m: unknown) => Promise<unknown>) => work(manager), manager },
    orderRepo: { findOneBy: vi.fn(async () => order) },
    configService: { getInt: vi.fn(async (_k: string, fallback: number) => fallback) },
    auditLogService: { logWithManager: vi.fn() },
    notificationsService,
    generateInvoice,
    commitTransition,
  }) as ServiceOrdersService;

  return { service, order, booking, manager, notificationsService, generateInvoice, commitTransition };
}

describe('Bug #335 completion & acceptance flow', () => {
  it('TC335-01: requestCompletion sends acceptance notification without requesting payment and keeps UNDER_REPAIR', async () => {
    const h = createHarness();

    await h.service.requestCompletion('order-335', { completionNote: 'Đã sửa xong' }, { id: 'tech-1', role: Role.TECHNICIAN });

    expect(h.order.status).toBe(ServiceOrderStatus.UNDER_REPAIR);
    expect(h.order.completionRequestedAt).toBeInstanceOf(Date);
    expect(h.notificationsService.createNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'customer-1',
        type: 'COMPLETION_REQUESTED',
        message: 'Kỹ thuật viên đã hoàn thành công việc cho đơn #FH-335 và gửi ảnh sau sửa. Vui lòng kiểm tra kết quả và xác nhận nghiệm thu để tiếp tục hoàn tất đơn.',
      }),
    );
    const sentMessage = h.notificationsService.createNotification.mock.calls[0]?.[0]?.message ?? '';
    expect(sentMessage).not.toContain('thanh toán');
  });

  it('TC335-06: repeated requestCompletion does not duplicate notification or invoice', async () => {
    const h = createHarness({ order: { completionRequestedAt: new Date('2026-12-03T10:00:00Z') } });

    await h.service.requestCompletion('order-335', {}, { id: 'tech-1', role: Role.TECHNICIAN });

    expect(h.generateInvoice).not.toHaveBeenCalled();
    expect(h.notificationsService.createNotification).not.toHaveBeenCalled();
  });

  it('TC335-03 / TC335-08: confirmCompletion records CustomerServiceConfirmation without marking PAID or COMPLETED when unpaid', async () => {
    const h = createHarness({ order: { completionRequestedAt: new Date('2026-12-03T10:00:00Z'), paymentStatus: PaymentStatus.UNPAID } });

    const res = await h.service.confirmCompletion('order-335', {}, { id: 'customer-1', role: Role.CUSTOMER });

    expect(res.confirmation).toMatchObject({ serviceOrderId: 'order-335', customerId: 'customer-1' });
    expect(h.order.paymentStatus).toBe(PaymentStatus.UNPAID);
    expect(h.order.status).toBe(ServiceOrderStatus.UNDER_REPAIR);
    expect(h.commitTransition).not.toHaveBeenCalled();
  });

  it('TC335-07: confirmCompletion transitions to COMPLETED only when invoice and order are PAID', async () => {
    const h = createHarness({
      order: { completionRequestedAt: new Date('2026-12-03T10:00:00Z'), paymentStatus: PaymentStatus.PAID },
      paidInvoice: { id: 'inv-335', paymentStatus: PaymentStatus.PAID },
    });

    await h.service.confirmCompletion('order-335', {}, { id: 'customer-1', role: Role.CUSTOMER });

    expect(h.commitTransition).toHaveBeenCalledWith(
      h.manager,
      h.order,
      ServiceOrderStatus.COMPLETED,
      { id: 'customer-1', role: Role.CUSTOMER },
      expect.any(String),
    );
  });

  it('TC335-09: rejects confirmCompletion from another customer', async () => {
    const h = createHarness({ order: { completionRequestedAt: new Date('2026-12-03T10:00:00Z') } });

    await expect(
      h.service.confirmCompletion('order-335', {}, { id: 'other-customer', role: Role.CUSTOMER }),
    ).rejects.toThrow();
  });
});
