import { describe, expect, it, vi } from 'vitest';
import { ServiceOrderStatus, WARRANTY_CLAIM_ACTIVE_STATUSES } from '../../shared/enums';
import { contactClosedOrders, contactClosedReason, hideParticipantPhones } from './order-contact-lock';

describe('Contact between customer and technician only while the order is going on (PO 30/12/2026)', () => {
  it('names why an ended order closes contact, and nothing for an order still going on', () => {
    expect(contactClosedReason(ServiceOrderStatus.COMPLETED)).toBe('order_completed');
    expect(contactClosedReason(ServiceOrderStatus.CANCELLED)).toBe('order_cancelled');
    for (const status of [ServiceOrderStatus.ACCEPTED, ServiceOrderStatus.EN_ROUTE, ServiceOrderStatus.UNDER_REPAIR, undefined, null]) {
      expect(contactClosedReason(status)).toBeNull();
    }
  });

  it('reads nothing when every order is still going on', async () => {
    const query = vi.fn(async () => []);
    const closed = await contactClosedOrders({ query } as never, [{ id: 'a', status: ServiceOrderStatus.EN_ROUTE }]);
    expect(closed.size).toBe(0);
    expect(query).not.toHaveBeenCalled();
  });

  it('closes completed and cancelled orders in one read, except one with a warranty claim in progress', async () => {
    const query = vi.fn(async () => [{ id: 'done-claim' }]);
    const closed = await contactClosedOrders({ query } as never, [
      { id: 'done', status: ServiceOrderStatus.COMPLETED },
      { id: 'done-claim', status: ServiceOrderStatus.COMPLETED },
      { id: 'cancelled', status: ServiceOrderStatus.CANCELLED },
      { id: 'running', status: ServiceOrderStatus.UNDER_REPAIR },
    ]);
    expect([...closed]).toEqual([['done', 'order_completed'], ['cancelled', 'order_cancelled']]);
    expect(query).toHaveBeenCalledOnce();
    expect(query).toHaveBeenCalledWith(expect.stringContaining('FROM warranty_claims'), [['done', 'done-claim', 'cancelled'], [...WARRANTY_CLAIM_ACTIVE_STATUSES]]);
  });

  it('blanks both phones and keeps the names', () => {
    const view = hideParticipantPhones({ customerName: 'Khách', customerPhone: '0901234567', technician: { id: 't', fullName: 'Thợ', phoneNumber: '0907654321' } });
    expect(view).toEqual({ customerName: 'Khách', customerPhone: '', technician: { id: 't', fullName: 'Thợ', phoneNumber: '' } });
    expect(hideParticipantPhones({ customerPhone: '0901234567' })).toEqual({ customerPhone: '' });
  });
});
