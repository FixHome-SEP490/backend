import 'reflect-metadata';
import { describe, expect, it, vi } from 'vitest';
import { InterruptionRebookSource } from '../bookings/entities/interruption-rebook.entity';
import { Role, SupportCaseStatus, SupportCaseType } from '../../shared/enums';
import { SupportCase } from './entities/support-case.entity';
import { casesAwaitingRebook } from './mine-progress';
import { SupportCasesService } from './support-cases.service';

const draft = vi.hoisted(() => ({ build: vi.fn() }));
vi.mock('../bookings/interruption-draft', () => ({ buildInterruptionDraft: draft.build }));

const CUSTOMER = { id: 'customer-1', role: Role.CUSTOMER };
// A technician replacement case the technician opened: requestIntent is not stop_or_replace, so the public DTO has no
// resolutionCode (the gap review 08 found). The marker must still lead to the interruption rebook.
const closedByManager = (over: Partial<SupportCase> = {}) => ({
  id: 'case-1', caseType: SupportCaseType.TECHNICIAN_REPLACEMENT, status: SupportCaseStatus.RESOLVED,
  resolutionCode: 'interrupted_for_rebook', interruptionCommandId: 'command-1', requestIntent: null,
  bookingId: 'booking-1', serviceOrderId: 'order-1', customerId: 'customer-1', technicianId: 'tech-1', createdByUserId: 'tech-1',
  reason: 'Ngoài kỹ năng', description: null, evidenceRefs: null, isUrgent: true, respondBy: null, resolvedAt: new Date(),
  createdAt: new Date(), updatedAt: new Date(), holdCompletion: false, responsibility: null, ...over,
}) as SupportCase;
const noLinks = { find: vi.fn(async () => [] as Partial<InterruptionRebookSource>[]) };

function service(item: SupportCase) {
  const repository = { findOneBy: vi.fn(async () => item), manager: noLinks };
  return new SupportCasesService(repository as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, { get: vi.fn() } as any);
}

describe('B02: the public rebook marker of a case closed for a new booking', () => {
  it('offers CONFIRM_REBOOK with the closed booking only once the server built the interruption draft for this case', async () => {
    draft.build.mockResolvedValueOnce({ items: [{ sourceBookingId: 'booking-1', sourceCaseId: 'case-1' }] });
    const mine = await service(closedByManager()).findMineById('case-1', CUSTOMER);
    expect(mine).toMatchObject({ waitingOn: 'customer', nextStep: 'CONFIRM_REBOOK', rebookBookingId: 'booking-1' });
    expect(mine).not.toHaveProperty('resolutionCode');
    expect(draft.build).toHaveBeenCalledWith(noLinks, 'booking-1', CUSTOMER);
  });

  it('shows the result, with no marker, when the draft is refused or built for another case', async () => {
    draft.build.mockRejectedValueOnce(new Error('Interrupted order not found or access denied'));
    expect(await service(closedByManager()).findMineById('case-1', CUSTOMER))
      .toMatchObject({ waitingOn: 'none', nextStep: 'VIEW_RESULT', rebookBookingId: null });
    draft.build.mockResolvedValueOnce({ items: [{ sourceBookingId: 'booking-1', sourceCaseId: 'case-other' }] });
    expect(await service(closedByManager()).findMineById('case-1', CUSTOMER))
      .toMatchObject({ nextStep: 'VIEW_RESULT', rebookBookingId: null });
  });

  it('never gives the marker to a technician, nor to a case not closed for a new booking', async () => {
    draft.build.mockClear();
    expect(await service(closedByManager()).findMineById('case-1', { id: 'tech-1', role: Role.TECHNICIAN }))
      .toMatchObject({ nextStep: 'VIEW_RESULT', rebookBookingId: null });
    expect(await service(closedByManager({ resolutionCode: 'no_action' })).findMineById('case-1', CUSTOMER))
      .toMatchObject({ nextStep: 'VIEW_RESULT', rebookBookingId: null });
    expect(draft.build).not.toHaveBeenCalled();
  });

  it('checks the draft only when the customer is known', async () => {
    draft.build.mockClear();
    const awaiting = await casesAwaitingRebook(noLinks as any, [closedByManager()], Role.CUSTOMER);
    expect([...awaiting]).toEqual([['case-1', 'booking-1']]);
    expect(draft.build).not.toHaveBeenCalled();
  });
});
