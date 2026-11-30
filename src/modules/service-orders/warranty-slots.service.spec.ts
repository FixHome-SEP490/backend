import { describe, expect, it, vi } from 'vitest';
import { ErrorCodes } from '../../shared/constants/error-codes';

const eligibility = vi.hoisted(() => ({ technicianEligibility: vi.fn(), loadEligibilityPreload: vi.fn().mockResolvedValue({}) }));
vi.mock('../bookings/technician-eligibility', () => eligibility);

import { WarrantySlotsService } from './warranty-slots.service';

const DAY = new Date(Date.now() + 5 * 86_400_000).toISOString().slice(0, 10);

const make = () => {
  const userRepo = { findOne: vi.fn().mockResolvedValue({ id: 'tech-1' }) };
  const manager = {
    getRepository: vi.fn(() => userRepo),
    findOneByOrFail: vi.fn(async (entity: { name: string }) => (entity.name === 'ServiceOrder' ? { id: 'order-1', bookingId: 'booking-1' } : { id: 'booking-1' })),
  };
  return { service: new WarrantySlotsService({ manager } as never), manager, userRepo };
};

describe('holding a warranty session', () => {
  it('locks the technician, then asks the booking eligibility rule with the claim being moved left out', async () => {
    eligibility.technicianEligibility.mockResolvedValueOnce({ eligible: true });
    const { service, manager, userRepo } = make();
    await service.reserve(manager as never, 'order-1', 'tech-1', DAY, 'evening', 'claim-1');
    expect(eligibility.technicianEligibility).toHaveBeenCalledWith(expect.anything(), 'tech-1', expect.objectContaining({ slot: 'evening', bookingMode: 'scheduled' }), undefined, { keepingExistingOrder: true, excludeWarrantyClaimId: 'claim-1' });
    expect(userRepo.findOne).toHaveBeenCalledWith(expect.objectContaining({ lock: { mode: 'pessimistic_write' } }));
  });

  it('refuses a busy session with the technician-not-eligible error', async () => {
    eligibility.technicianEligibility.mockResolvedValueOnce({ eligible: false, reason: 'Session already booked' });
    const { service, manager } = make();
    await expect(service.reserve(manager as never, 'order-1', 'tech-1', DAY, 'evening')).rejects.toMatchObject({ response: { code: ErrorCodes.TECHNICIAN_NOT_ELIGIBLE } });
    expect(manager.getRepository).toHaveBeenCalled();
  });

  it('holds nothing for a claim without a technician', async () => {
    const { service, manager } = make();
    eligibility.technicianEligibility.mockClear();
    await service.reserve(manager as never, 'order-1', null, DAY, 'evening');
    expect(eligibility.technicianEligibility).not.toHaveBeenCalled();
  });

  it('refuses a session that is already over', async () => {
    const { service, manager } = make();
    await expect(service.reserve(manager as never, 'order-1', 'tech-1', '2020-01-01', 'morning')).rejects.toMatchObject({ response: { code: ErrorCodes.VALIDATION_FAILED } });
  });
});
