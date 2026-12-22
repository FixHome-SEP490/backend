import { describe, expect, it, vi } from 'vitest';
import { ErrorCodes } from '../../shared/constants/error-codes';
import { WarrantyClaimStatus, WarrantyVisitStatus } from '../../shared/enums';
import { WarrantyClaimsService } from './warranty-claims.service';

const CUSTOMER = { id: 'customer-1', role: 'customer' } as never;
const DAY = new Date(Date.now() + 5 * 86_400_000).toISOString().slice(0, 10);

const claim = (overrides: Record<string, unknown> = {}) => ({
  id: 'claim-1', serviceOrderId: 'order-1', customerId: 'customer-1', technicianId: 'tech-1',
  status: WarrantyClaimStatus.SUBMITTED, preferredDate: DAY, preferredSlot: 'morning', customerRescheduleCount: 0,
  ...overrides,
});

const make = (options: { claim?: unknown; visit?: unknown; max?: number; clash?: boolean } = {}) => {
  const claimTx = { update: vi.fn().mockResolvedValue({ affected: 1 }) };
  const visitTx = { update: vi.fn().mockResolvedValue({ affected: 1 }) };
  const row = 'claim' in options ? options.claim : claim();
  const claimRepo = {
    findOne: vi.fn().mockResolvedValue(row),
    findOneOrFail: vi.fn().mockResolvedValue(row),
    manager: { find: vi.fn().mockResolvedValue(options.visit ? [options.visit] : []), findOneBy: vi.fn().mockResolvedValue({ id: 'order-1', code: 'FH-1' }) },
  };
  const dataSource = {
    transaction: vi.fn(async (_i: string, cb: any) => cb({ getRepository: (e: { name: string }) => (e.name === 'WarrantyVisit' ? visitTx : claimTx) })),
  };
  const notifier = { toUser: vi.fn().mockResolvedValue(undefined), toManagers: vi.fn() };
  const slots = {
    reserve: vi.fn(async () => {
      if (options.clash) throw Object.assign(new Error('taken'), { response: { code: ErrorCodes.TECHNICIAN_NOT_ELIGIBLE } });
    }),
    availableSessions: vi.fn().mockResolvedValue({ technicianId: 'tech-1', sessions: [] }),
  };
  const config = { getInt: vi.fn().mockResolvedValue(options.max ?? 1) };
  const service = new WarrantyClaimsService(dataSource as never, claimRepo as never, notifier as never, undefined, slots as never, config as never);
  return { service, claimTx, visitTx, notifier, slots };
};

describe('customer moves a warranty visit', () => {
  it('holds the new session (leaving its own out), moves the visit and tells the technician', async () => {
    const visit = { id: 'visit-1', warrantyClaimId: 'claim-1', status: WarrantyVisitStatus.SCHEDULED, enRouteAt: null };
    const { service, claimTx, visitTx, slots, notifier } = make({ claim: claim({ status: WarrantyClaimStatus.ACCEPTED }), visit });
    await service.customerReschedule('claim-1', { date: DAY, slot: 'afternoon' }, CUSTOMER);
    expect(slots.reserve).toHaveBeenCalledWith(expect.anything(), 'order-1', 'tech-1', DAY, 'afternoon', 'claim-1');
    expect(claimTx.update).toHaveBeenCalledWith(expect.anything(), { preferredDate: DAY, preferredSlot: 'afternoon', customerSlotRequired: false, customerRescheduleCount: 1 });
    expect(visitTx.update).toHaveBeenCalled();
    expect(notifier.toUser).toHaveBeenCalledWith('tech-1', expect.any(String), expect.any(String), 'WARRANTY_RESCHEDULED', 'order-1', expect.anything());
  });

  it('lets the customer choose again after a manager accepted the technician reason, outside the limit', async () => {
    const cancelled = { id: 'visit-1', warrantyClaimId: 'claim-1', status: WarrantyVisitStatus.CANCELLED, enRouteAt: null };
    const { service, claimTx, visitTx, notifier } = make({ claim: claim({ customerSlotRequired: true, customerRescheduleCount: 1 }), visit: cancelled });
    await service.customerReschedule('claim-1', { date: DAY, slot: 'afternoon' }, CUSTOMER);
    expect(claimTx.update).toHaveBeenCalledWith(expect.anything(), { preferredDate: DAY, preferredSlot: 'afternoon', customerSlotRequired: false, customerRescheduleCount: 1, awaitingSince: null, lastReminderAt: null });
    expect(visitTx.update).not.toHaveBeenCalled();
    expect(notifier.toUser).toHaveBeenCalledWith('tech-1', expect.any(String), expect.any(String), 'WARRANTY_RESCHEDULED', 'order-1', expect.anything());
  });

  it('refuses once the allowed number of moves is used', async () => {
    const { service, slots } = make({ claim: claim({ customerRescheduleCount: 1 }) });
    await expect(service.customerReschedule('claim-1', { date: DAY, slot: 'afternoon' }, CUSTOMER)).rejects.toMatchObject({ response: { code: ErrorCodes.CONFLICT } });
    expect(slots.reserve).not.toHaveBeenCalled();
  });

  it('refuses after the technician set out', async () => {
    const visit = { id: 'visit-1', status: WarrantyVisitStatus.SCHEDULED, enRouteAt: new Date() };
    const { service } = make({ claim: claim({ status: WarrantyClaimStatus.ACCEPTED }), visit });
    await expect(service.customerReschedule('claim-1', { date: DAY, slot: 'afternoon' }, CUSTOMER)).rejects.toMatchObject({ response: { code: ErrorCodes.CONFLICT } });
  });

  it('does not show or move a claim of another customer', async () => {
    const { service } = make({ claim: claim({ customerId: 'someone-else' }) });
    await expect(service.customerReschedule('claim-1', { date: DAY, slot: 'afternoon' }, CUSTOMER)).rejects.toMatchObject({ response: { code: ErrorCodes.NOT_FOUND } });
    await expect(service.get('claim-1', CUSTOMER)).rejects.toMatchObject({ response: { code: ErrorCodes.NOT_FOUND } });
  });

  it('leaves the claim unchanged when the session was taken in the meantime', async () => {
    const { service, claimTx } = make({ clash: true });
    await expect(service.customerReschedule('claim-1', { date: DAY, slot: 'afternoon' }, CUSTOMER)).rejects.toMatchObject({ response: { code: ErrorCodes.TECHNICIAN_NOT_ELIGIBLE } });
    expect(claimTx.update).not.toHaveBeenCalled();
  });

  it('reads one claim with its order and whether it can still be moved', async () => {
    const { service } = make();
    const view = await service.get('claim-1', CUSTOMER);
    expect(view).toMatchObject({ order: { id: 'order-1', code: 'FH-1' }, canReschedule: true, preferredSlot: 'morning' });
  });
});
