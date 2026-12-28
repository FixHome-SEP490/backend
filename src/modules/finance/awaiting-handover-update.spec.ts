import { describe, expect, it } from 'vitest';
import { FinanceService } from './finance.service';

// A reopened handover must not let the customer pay the invoice about to be reissued.
const check = (order: object | null) => (Object.create(FinanceService.prototype) as any)
  .assertNotAwaitingHandoverUpdate({ findOne: async () => order }, 'o1') as Promise<void>;

describe('assertNotAwaitingHandoverUpdate', () => {
  it('blocks only while the technician still owes an update', async () => {
    await expect(check({ handoverUpdateRequestedAt: new Date(), completionRequestedAt: null })).rejects.toMatchObject({ response: { code: 'CONFLICT' } });
    await expect(check({ handoverUpdateRequestedAt: null, completionRequestedAt: new Date() })).resolves.toBeUndefined();
    await expect(check(null)).resolves.toBeUndefined();
  });
});
