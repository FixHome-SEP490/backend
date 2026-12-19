import 'reflect-metadata';
import { describe, expect, it, vi } from 'vitest';
import { InterruptionRebookSource } from '../bookings/entities/interruption-rebook.entity';
import { ServiceOrder } from '../service-orders/entities/service-order.entity';
import { Role, SupportCaseStatus, SupportCaseType } from '../../shared/enums';
import { QueryMySupportCasesDto } from './dto';
import { SupportCase } from './entities/support-case.entity';
import { casesAwaitingRebook, mineProgress } from './mine-progress';
import { SupportCasesService } from './support-cases.service';

// B02: the step needs the interruption draft to build; this file's cases have one unless a test says otherwise.
const draft = vi.hoisted(() => ({ build: vi.fn(async (_m: unknown, bookingId: string) => ({ items: [{ sourceBookingId: bookingId, sourceCaseId: 'case-1' }] })) }));
vi.mock('../bookings/interruption-draft', () => ({ buildInterruptionDraft: draft.build }));

const closed = (overrides: Partial<SupportCase> = {}) => ({
  id: 'case-1', status: SupportCaseStatus.RESOLVED, resolutionCode: 'interrupted_for_rebook',
  interruptionCommandId: 'command-1', bookingId: 'booking-1', serviceOrderId: 'order-1', ...overrides,
}) as SupportCase;

const managerWith = (links: Array<Partial<InterruptionRebookSource>> = [], orders: Array<Partial<ServiceOrder>> = []) => ({
  find: vi.fn(async (entity: unknown) => (entity === InterruptionRebookSource ? links : entity === ServiceOrder ? orders : [])),
});

describe('what a customer or technician is told the case waits for', () => {
  it('waits for FixHome while open, whoever looks, and says whether someone took it', () => {
    for (const role of [Role.CUSTOMER, Role.TECHNICIAN]) {
      expect(mineProgress(closed({ status: SupportCaseStatus.OPEN, resolutionCode: null }), role, false))
        .toEqual({ waitingOn: 'fixhome', nextStep: 'WAIT_FOR_REVIEW' });
      // An admin review is still FixHome to the parties.
      expect(mineProgress(closed({ status: SupportCaseStatus.IN_REVIEW, resolutionCode: 'escalate_admin' }), role, false))
        .toEqual({ waitingOn: 'fixhome', nextStep: 'BEING_HANDLED' });
    }
  });

  it('asks only the customer to book again, and only while the closed order has no new booking', () => {
    expect(mineProgress(closed(), Role.CUSTOMER, true)).toEqual({ waitingOn: 'customer', nextStep: 'CONFIRM_REBOOK' });
    expect(mineProgress(closed(), Role.CUSTOMER, false)).toEqual({ waitingOn: 'none', nextStep: 'VIEW_RESULT' });
    expect(mineProgress(closed(), Role.TECHNICIAN, true)).toEqual({ waitingOn: 'none', nextStep: 'VIEW_RESULT' });
    expect(mineProgress(closed({ resolutionCode: 'no_action' }), Role.CUSTOMER, true)).toEqual({ waitingOn: 'none', nextStep: 'VIEW_RESULT' });
    expect(mineProgress(closed({ status: SupportCaseStatus.REJECTED }), Role.CUSTOMER, true)).toEqual({ waitingOn: 'none', nextStep: 'VIEW_RESULT' });
  });

  it('finds the closed booking through the order when the case has none, and drops a case already booked again', async () => {
    const pending = closed({ id: 'case-pending', bookingId: null, serviceOrderId: 'order-2' });
    const booked = closed({ id: 'case-booked', bookingId: 'booking-3' });
    const usedByCase = closed({ id: 'case-linked', bookingId: 'booking-4' });
    const manager = managerWith(
      [{ sourceCaseId: 'other-case', sourceBookingId: 'booking-3' }, { sourceCaseId: 'case-linked', sourceBookingId: 'booking-9' }],
      [{ id: 'order-2', bookingId: 'booking-2' }],
    );
    const awaiting = await casesAwaitingRebook(manager as any, [pending, booked, usedByCase], Role.CUSTOMER);
    // The case maps to the closed booking its rebook opens from.
    expect([...awaiting]).toEqual([['case-pending', 'booking-2']]);
  });

  it('reads nothing for a technician or for cases that were not closed for a new booking', async () => {
    const manager = managerWith();
    expect((await casesAwaitingRebook(manager as any, [closed()], Role.TECHNICIAN)).size).toBe(0);
    expect((await casesAwaitingRebook(manager as any, [closed({ interruptionCommandId: null })], Role.CUSTOMER)).size).toBe(0);
    expect(manager.find).not.toHaveBeenCalled();
  });

  it('does not offer the step when the closed booking cannot be found', async () => {
    const manager = managerWith([], []);
    expect((await casesAwaitingRebook(manager as any, [closed({ bookingId: null, serviceOrderId: 'gone' })], Role.CUSTOMER)).size).toBe(0);
  });

  it('adds both fields to the customer list and detail', async () => {
    const supportCase = {
      ...closed(), caseType: SupportCaseType.MID_JOB_INTERRUPTION, customerId: 'customer-1', technicianId: 'technician-1',
      createdByUserId: 'customer-1', reason: 'Khách muốn dừng sửa', description: null, resolutionReason: 'Đóng đơn để đặt lại',
      evidenceRefs: null, isUrgent: false, respondBy: null, resolvedAt: new Date(), createdAt: new Date(), updatedAt: new Date(),
    } as unknown as SupportCase;
    const queryBuilder = {
      where: vi.fn().mockReturnThis(), andWhere: vi.fn().mockReturnThis(), orderBy: vi.fn().mockReturnThis(),
      skip: vi.fn().mockReturnThis(), take: vi.fn().mockReturnThis(), getManyAndCount: vi.fn().mockResolvedValue([[supportCase], 1]),
    };
    const repository = { createQueryBuilder: vi.fn(() => queryBuilder), findOneBy: vi.fn().mockResolvedValue(supportCase), manager: managerWith() };
    const service = new SupportCasesService(repository as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, { get: vi.fn() } as any);
    const customer = { id: 'customer-1', role: Role.CUSTOMER };
    expect((await service.findMine(customer, new QueryMySupportCasesDto())).data[0])
      .toMatchObject({ waitingOn: 'customer', nextStep: 'CONFIRM_REBOOK', rebookBookingId: 'booking-1' });
    expect(await service.findMineById('case-1', customer)).toMatchObject({ waitingOn: 'customer', nextStep: 'CONFIRM_REBOOK', rebookBookingId: 'booking-1' });
    expect(await service.findMineById('case-1', { id: 'technician-1', role: Role.TECHNICIAN }))
      .toMatchObject({ waitingOn: 'none', nextStep: 'VIEW_RESULT', rebookBookingId: null });
  });
});
