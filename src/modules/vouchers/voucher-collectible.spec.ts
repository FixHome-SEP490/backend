import { describe, expect, it } from 'vitest';
import { BookingGuarantee } from '../booking-guarantee/entities/booking-guarantee.entity';
import { Invoice } from '../service-orders/entities/invoice.entity';
import { ServiceOrder } from '../service-orders/entities/service-order.entity';
import { collectibleAfterVoucher, heldByLink, invoiceCollected, linkCollected, linkCollection } from './voucher-collectible';

const manager = (status: string | null) => ({
  findOne: async (entity: unknown) => (entity === BookingGuarantee && status ? { id: 'g1', status, amountVnd: 50000 } : null),
  findOneBy: async (entity: unknown) => (entity === ServiceOrder ? { id: 'o1', bookingId: 'b1' } : null),
  findBy: async (entity: unknown) => (entity === Invoice ? [{ id: 'i1', serviceOrderId: 'o1' }, { id: 'i2', serviceOrderId: 'o2' }] : []),
}) as never;

/** Contract 09B section 9.3: the voucher first, then the guarantee on what is left. */
describe('voucher and booking guarantee on one invoice', () => {
  it('120.000đ less a 10.000đ voucher less the 50.000đ guarantee leaves 60.000đ', async () => {
    const due = await collectibleAfterVoucher(manager('HELD'), 'o1', false, [{ invoiceId: 'i1', customerDueVnd: 110000 }]);
    expect(due).toMatchObject({ dueVnd: 60000, held: { appliedVnd: 50000, allocations: [{ invoiceId: 'i1', serviceOrderId: 'o1', amountVnd: 50000 }] } });
  });

  it('what the voucher leaves can be less than the guarantee: nothing to pay, the rest is not used', async () => {
    expect(await collectibleAfterVoucher(manager('HELD'), 'o1', false, [{ invoiceId: 'i1', customerDueVnd: 30000 }])).toMatchObject({ dueVnd: 0, held: { appliedVnd: 30000 } });
  });

  it('a visit spreads one guarantee over its invoices, each with its own order', async () => {
    const due = await collectibleAfterVoucher(manager('HELD'), 'v1', true, [{ invoiceId: 'i1', customerDueVnd: 20000 }, { invoiceId: 'i2', customerDueVnd: 90000 }]);
    expect(due.dueVnd).toBe(60000);
    expect(due.held!.allocations).toEqual([{ invoiceId: 'i1', serviceOrderId: 'o1', amountVnd: 20000 }, { invoiceId: 'i2', serviceOrderId: 'o2', amountVnd: 30000 }]);
    expect(due.allocations).toEqual([{ invoiceId: 'i1', serviceOrderId: 'o1', amount: 0 }, { invoiceId: 'i2', serviceOrderId: 'o2', amount: 60000 }]);
  });

  it('without a guarantee held the voucher amount is what is collected', async () => {
    for (const status of [null, 'RELEASED', 'REVIEW_PENDING']) {
      expect(await collectibleAfterVoucher(manager(status), 'o1', false, [{ invoiceId: 'i1', customerDueVnd: 110000 }])).toMatchObject({ held: null, dueVnd: 110000 });
    }
  });

  it('a link keeps the amount after the voucher and collects less the guarantee frozen with it; old links are unchanged', () => {
    const link = { customerDueVnd: 110000, originalGrossVnd: 120000, guaranteeVnd: 50000, guaranteeAllocations: [{ invoiceId: 'i1', serviceOrderId: 'o1', amountVnd: 50000 }],
      allocationSnapshot: [{ invoiceId: 'i1', customerDueVnd: 110000 }] } as never;
    expect(linkCollected(link)).toBe(60000);
    expect(invoiceCollected(link, { invoiceId: 'i1', customerDueVnd: 110000 })).toBe(60000);
    expect(linkCollection(link)).toMatchObject({ invoices: [{ customerDueVnd: 60000 }], total: { originalGrossVnd: 120000, customerDueVnd: 60000 } });
    expect(linkCollected({ customerDueVnd: 110000 } as never)).toBe(110000);
  });

  it('a guarantee that ended while the payment was open stops that payment instead of being used twice', async () => {
    const link = (guaranteeVnd: number) => ({ scopeId: 'o1', scopeKind: 'SOLO', guaranteeVnd, guaranteeAllocations: [] }) as never;
    await expect(heldByLink(manager('RELEASED'), link(50000))).rejects.toMatchObject({ status: 409 });
    expect(await heldByLink(manager('RELEASED'), link(0))).toBeNull();
    expect(await heldByLink(manager('HELD'), link(50000))).toMatchObject({ appliedVnd: 50000 });
  });
});
