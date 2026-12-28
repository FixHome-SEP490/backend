import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Role, ServiceOrderStatus } from '../../shared/enums';

vi.mock('./customer-risk', async (original) => ({
  ...(await original<typeof import('./customer-risk')>()),
  isCustomerHighRisk: vi.fn(async () => true),
}));

import { isCustomerHighRisk } from './customer-risk';
import { ServiceOrdersService } from '../service-orders/service-orders.service';
import { BookingsService } from '../bookings/bookings.service';
import { toTechnicianInvitationPreview } from '../bookings/booking-privacy.dto';

// PO 24/12/2026: customerHighRisk is for the invited or assigned technician only; every other actor never gets the key.
const order = { id: 'order-1', bookingId: 'booking-1', code: 'SO-1', status: ServiceOrderStatus.ACCEPTED };

function orders(active: boolean) {
  const manager = {
    findOneBy: vi.fn(async (entity: { name: string }, q: Record<string, unknown>) =>
      entity.name === 'TechnicianAssignment' && q.technicianId === 'tech-1' && (q.isActive === undefined || q.isActive === active)
        ? { isActive: active, assignedAt: new Date('2030-01-01T00:00:00Z') } : null),
    findOne: vi.fn(async () => ({ id: 'booking-1', customerId: 'customer-1' })),
  };
  return Object.assign(Object.create(ServiceOrdersService.prototype), {
    orderRepo: { findOneBy: vi.fn(async () => order) },
    dataSource: { manager },
    cancelOverdueOrders: vi.fn(async () => undefined),
    presentOrder: vi.fn(async () => ({ ...order })),
    technicianNetPreview: vi.fn(async () => null),
    presentHistoricalOrder: vi.fn(async () => ({ id: order.id, historical: true })),
    checkOrderAccess: vi.fn(async () => undefined),
  }) as ServiceOrdersService;
}

beforeEach(() => vi.mocked(isCustomerHighRisk).mockClear());

describe('customerHighRisk on GET /service-orders/:id', () => {
  it('the technician holding the order gets the label at the root of the order', async () => {
    const detail = await orders(true).findById(order.id, { id: 'tech-1', role: Role.TECHNICIAN });
    expect(detail).toMatchObject({ id: order.id, customerHighRisk: true });
    expect(isCustomerHighRisk).toHaveBeenCalledWith(expect.anything(), 'customer-1');
  });

  it('a former technician, the customer, a manager and an admin never get the key', async () => {
    const reads = [
      await orders(false).findById(order.id, { id: 'tech-1', role: Role.TECHNICIAN }),
      await orders(false).findById(order.id, { id: 'customer-1', role: Role.CUSTOMER }),
      await orders(false).findById(order.id, { id: 'sm-1', role: Role.SERVICE_MANAGER }),
      await orders(false).findById(order.id, { id: 'admin-1', role: Role.ADMIN }),
    ];
    for (const read of reads) expect('customerHighRisk' in (read as object)).toBe(false);
    expect(isCustomerHighRisk).not.toHaveBeenCalled();
  });
});

describe('customerHighRisk on GET /bookings/:id', () => {
  it('the customer, a manager and an admin read the booking without the key', async () => {
    const full = { id: 'booking-1', customerId: 'customer-1' };
    const service = Object.assign(Object.create(BookingsService.prototype), {
      closeOverdueBookings: vi.fn(async () => undefined),
      bookingRepo: { findOne: vi.fn(async () => ({ id: 'booking-1', customerId: 'customer-1' })) },
      findFullBooking: vi.fn(async () => ({ ...full })),
    }) as BookingsService;
    for (const actor of [{ id: 'customer-1', role: Role.CUSTOMER }, { id: 'sm-1', role: Role.SERVICE_MANAGER }, { id: 'admin-1', role: Role.ADMIN }]) {
      expect('customerHighRisk' in (await service.findById('booking-1', actor) as object)).toBe(false);
    }
    expect(isCustomerHighRisk).not.toHaveBeenCalled();
  });
});

describe('invitation preview mapper', () => {
  it('adds the key only when the caller computed it', () => {
    const invitation = { id: 'i', bookingId: 'b', priorityOrder: 1, status: 'pending', invitedAt: new Date(), expiresAt: null,
      booking: { id: 'b', quantity: 1, media: [] } } as never;
    expect('customerHighRisk' in toTechnicianInvitationPreview(invitation)).toBe(false);
    expect(toTechnicianInvitationPreview(invitation, { customerHighRisk: true })).toMatchObject({ customerHighRisk: true });
    expect('customerHighRisk' in toTechnicianInvitationPreview(invitation, { customerHighRisk: true }).booking).toBe(false);
  });
});
