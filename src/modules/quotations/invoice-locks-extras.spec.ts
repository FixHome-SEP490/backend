import { describe, expect, it } from 'vitest';
import { QuotationsService } from './quotations.service';
import { PaymentStatus } from '../../shared/enums';

// A reopened handover (customer reported missing parts) must still take extras although its unpaid invoice exists.
const locks = (invoice: { paymentStatus: PaymentStatus } | null, order: { handoverUpdateRequestedAt?: Date | null }) => {
  const service = Object.create(QuotationsService.prototype) as any;
  return service.invoiceLocksExtras({ findOneBy: async () => invoice }, order) as Promise<boolean>;
};

describe('invoiceLocksExtras', () => {
  it('locks once an invoice exists, unless it is the unpaid invoice of a reopened handover', async () => {
    expect(await locks(null, {})).toBe(false);
    expect(await locks({ paymentStatus: PaymentStatus.UNPAID }, {})).toBe(true);
    expect(await locks({ paymentStatus: PaymentStatus.UNPAID }, { handoverUpdateRequestedAt: new Date() })).toBe(false);
    expect(await locks({ paymentStatus: PaymentStatus.PAID }, { handoverUpdateRequestedAt: new Date() })).toBe(true);
  });
});
