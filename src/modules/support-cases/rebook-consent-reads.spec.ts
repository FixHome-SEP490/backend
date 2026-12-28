import 'reflect-metadata';
import { describe, expect, it, vi } from 'vitest';
import { BookingStatus, Role, ServiceOrderStatus, SupportCaseStatus } from '../../shared/enums';
import { BookingsService } from '../bookings/bookings.service';
import { buildInterruptionDraft } from '../bookings/interruption-draft';
import { supportChatReadOnlyReason } from './chat/support-case-chat.policy';
import { mineProgress } from './mine-progress';
import { linkConsentedRebookOrder, type RebookConsentState } from './rebook-consent';

vi.mock('../service-orders/onsite-interruption', async (original) => ({
  ...await original<object>(), hasOnsiteInterruption: vi.fn(async () => false), verifiedOnsiteInterruption: vi.fn(async () => null),
}));

type Row = Record<string, unknown>;
const inReview = { id: 'case-1', status: SupportCaseStatus.IN_REVIEW, resolutionCode: null, interruptionCommandId: null,
  bookingId: 'booking-1', serviceOrderId: 'order-1' };
const consent = (status: RebookConsentState['status'], extra: Partial<RebookConsentState> = {}): RebookConsentState =>
  ({ proposal: { id: 'proposal-1', bookingId: 'booking-1' } as never, status, rebooked: false, rebookServiceOrderId: null, ...extra });

describe('progress of a consented rebook (contract §1.5)', () => {
  it('walks the customer and the replaced technician through each state', () => {
    const rows: Array<[string, RebookConsentState | null, boolean, string, string]> = [
      ['PENDING', consent('PENDING'), false, 'customer/CONFIRM_PROPOSAL', 'fixhome/BEING_HANDLED'],
      ['DECLINED', consent('DECLINED'), false, 'fixhome/BEING_HANDLED', 'fixhome/BEING_HANDLED'],
      ['ACCEPTED, not rebooked', consent('ACCEPTED'), true, 'customer/CONFIRM_REBOOK', 'none/VIEW_RESULT'],
      ['ACCEPTED, draft refused now', consent('ACCEPTED'), false, 'fixhome/BEING_HANDLED', 'none/VIEW_RESULT'],
      ['rebooked, waiting for a technician', consent('ACCEPTED', { rebooked: true }), false, 'technician/WAIT_FOR_TECHNICIAN', 'none/VIEW_RESULT'],
      ['new order linked', consent('ACCEPTED', { rebooked: true, rebookServiceOrderId: 'order-2' }), false, 'fixhome/VIEW_NEW_ORDER', 'none/VIEW_RESULT'],
      ['no proposal', null, false, 'fixhome/BEING_HANDLED', 'fixhome/BEING_HANDLED'],
    ];
    for (const [label, state, awaiting, customer, technician] of rows) {
      const read = (role: string) => { const p = mineProgress(inReview, role, awaiting, state); return `${p.waitingOn}/${p.nextStep}`; };
      expect(`${label}: ${read(Role.CUSTOMER)}`).toBe(`${label}: ${customer}`);
      expect(`${label}: ${read(Role.TECHNICIAN)}`).toBe(`${label}: ${technician}`);
    }
    // FINAL F03/COM-02: a closed case keeps the server-linked new order for its customer only; the replaced technician
    // never gets it, and a closed case without a linked order is only a result.
    const closedCase = { ...inReview, status: SupportCaseStatus.RESOLVED, resolutionCode: 'rebooked_after_consent' };
    const linked = consent('ACCEPTED', { rebooked: true, rebookServiceOrderId: 'order-2' });
    expect(mineProgress(closedCase, Role.CUSTOMER, false, linked)).toEqual({ waitingOn: 'none', nextStep: 'VIEW_NEW_ORDER' });
    expect(mineProgress(closedCase, Role.TECHNICIAN, false, linked)).toEqual({ waitingOn: 'none', nextStep: 'VIEW_RESULT' });
    expect(mineProgress(closedCase, Role.CUSTOMER, false, consent('ACCEPTED'))).toEqual({ waitingOn: 'none', nextStep: 'VIEW_RESULT' });
    expect(mineProgress({ ...closedCase, status: SupportCaseStatus.REJECTED }, Role.CUSTOMER, false, consent('DECLINED')))
      .toEqual({ waitingOn: 'none', nextStep: 'VIEW_RESULT' });
  });
});

describe('chat after the customer agreed (contract §1.6)', () => {
  const facts = { status: SupportCaseStatus.IN_REVIEW, caseType: 'mid_job_interruption', customerId: 'customer-1',
    technicianId: 'tech-1', assignedManagerId: 'manager-1' } as never;
  it('makes only the technician thread read-only, for the technician and the owner, and closing still wins', () => {
    const technician = { id: 'tech-1', role: Role.TECHNICIAN, staff: false };
    const owner = { id: 'manager-1', role: Role.SERVICE_MANAGER, staff: true };
    const customer = { id: 'customer-1', role: Role.CUSTOMER, staff: false };
    expect(supportChatReadOnlyReason(facts, technician, 'technician', true)).toBe('technician_replaced');
    expect(supportChatReadOnlyReason(facts, owner, 'technician', true)).toBe('technician_replaced');
    expect(supportChatReadOnlyReason(facts, owner, 'customer', true)).toBeNull();
    expect(supportChatReadOnlyReason(facts, customer, 'customer', true)).toBeNull();
    expect(supportChatReadOnlyReason(facts, technician, 'technician', false)).toBeNull();
    expect(supportChatReadOnlyReason({ ...(facts as Row), status: SupportCaseStatus.RESOLVED } as never, technician, 'technician', true))
      .toBe('case_closed');
  });
});

describe('linking the new order to the consented case (B03)', () => {
  function store(caseOverrides: Row = {}) {
    const supportCase: Row = { id: 'case-1', status: SupportCaseStatus.IN_REVIEW, rebookServiceOrderId: null,
      workflowVersion: 6, assignedManagerId: 'manager-1', ...caseOverrides };
    const writes: Array<[string, string, Row]> = [];
    const manager = {
      findOneBy: vi.fn(async (entity: { name: string }) => entity.name === 'InterruptionRebookSource'
        ? { sourceCaseId: 'case-1', targetBookingId: 'booking-2' }
        : entity.name === 'SupportCaseRebookProposal' ? { id: 'proposal-1', caseId: 'case-1', status: 'ACCEPTED' } : null),
      findOne: vi.fn(async () => supportCase),
      update: vi.fn(async (entity: { name: string }, _id: unknown, values: Row) => { writes.push(['update', entity.name, values]); Object.assign(supportCase, values); }),
      insert: vi.fn(async (entity: { name: string }, values: Row) => { writes.push(['insert', entity.name, values]); }),
    };
    return { manager, supportCase, writes };
  }
  const technician = { id: 'tech-2', role: Role.TECHNICIAN };

  it('links one order once, and never overwrites another one', async () => {
    const h = store();
    await linkConsentedRebookOrder(h.manager as never, 'booking-2', 'order-2', technician);
    expect(h.supportCase).toMatchObject({ rebookServiceOrderId: 'order-2', workflowVersion: 7 });
    expect(h.writes.map(([kind, name, values]) => `${kind}:${name}:${values.action ?? ''}`))
      .toEqual(['update:SupportCase:', 'insert:AuditLog:SUPPORT_REBOOK_ORDER_LINKED', 'insert:Notification:']);
    await linkConsentedRebookOrder(h.manager as never, 'booking-2', 'order-2', technician);
    expect(h.writes).toHaveLength(3);
    await linkConsentedRebookOrder(h.manager as never, 'booking-2', 'order-3', technician);
    expect(h.supportCase.rebookServiceOrderId).toBe('order-2');
    expect(h.writes.at(-1)![2]).toMatchObject({ action: 'SUPPORT_REBOOK_ORDER_LINKED_SKIPPED' });
  });

  it('only records a skip once the case is closed', async () => {
    const h = store({ status: SupportCaseStatus.RESOLVED });
    await linkConsentedRebookOrder(h.manager as never, 'booking-2', 'order-2', technician);
    expect(h.supportCase.rebookServiceOrderId).toBeNull();
    expect(h.writes.map(([kind, name]) => `${kind}:${name}`)).toEqual(['insert:AuditLog']);
  });
});

describe('the rebook draft for an order stopped on consent (B03)', () => {
  function draft(caseTechnicianId: string | null, lockSources = false) {
    const booking = { id: 'booking-1', customerId: 'customer-1', status: BookingStatus.CANCELLED, visitGroupId: null,
      serviceId: 'service-1', addressId: null, description: 'Máy lạnh chảy nước', quantity: 1 };
    const rows: Record<string, (where: Row) => unknown> = {
      Booking: () => booking,
      ServiceOrder: () => ({ id: 'order-1', bookingId: booking.id, status: ServiceOrderStatus.CANCELLED }),
      InterruptionRebookSource: () => null,
      SupportCaseRebookProposal: () => ({ id: 'proposal-1', caseId: 'case-1', previousTechnicianId: 'tech-7', status: 'ACCEPTED' }),
      SupportCase: (where) => where.status === SupportCaseStatus.IN_REVIEW
        ? { id: 'case-1', bookingId: booking.id, technicianId: caseTechnicianId, status: SupportCaseStatus.IN_REVIEW } : null,
      Service: () => ({ id: 'service-1', isActive: true }),
    };
    const locks: string[] = [];
    const manager = {
      findOneBy: vi.fn(async (entity: { name: string }, where: Row) => rows[entity.name]?.(where) ?? null),
      findOne: vi.fn(async (entity: { name: string }, query: { where: Row; lock?: unknown }) => {
        if (query.lock) locks.push(entity.name);
        return rows[entity.name]?.(query.where) ?? null;
      }),
      find: vi.fn(async () => []),
    };
    return { locks, result: buildInterruptionDraft(manager as never, 'booking-1', { id: 'customer-1', role: Role.CUSTOMER }, lockSources) };
  }

  it('builds from the open case and excludes the technician the proposal recorded', async () => {
    const { result, locks } = draft(null);
    expect((await result).items).toEqual([expect.objectContaining({ sourceCaseId: 'case-1', previousTechnicianId: 'tech-7' })]);
    expect(locks).toEqual([]);
  });

  it('confirming locks the old booking, its order and the consented case (FINAL F03), in that order', async () => {
    const { result, locks } = draft(null, true);
    expect((await result).items).toEqual([expect.objectContaining({ sourceCaseId: 'case-1' })]);
    expect(locks).toEqual(['Booking', 'ServiceOrder', 'SupportCase']);
  });

  it('refuses when the case names another technician than the proposal', async () => {
    await expect(draft('tech-1').result).rejects.toThrow();
  });
});

describe('the ordinary rebook (B03)', () => {
  it('sends an order stopped on consent to its draft, so the replaced technician is not invited again', async () => {
    const service = Object.create(BookingsService.prototype) as BookingsService;
    Object.assign(service, {
      bookingRepo: { findOneBy: async () => ({ id: 'old', customerId: 'c', status: BookingStatus.CANCELLED, addressId: 'a', serviceId: 's' }) },
      dataSource: { manager: {
        findOneBy: async (entity: { name: string }) => entity.name === 'ServiceOrder' ? { id: 'order-1', bookingId: 'old' }
          : entity.name === 'SupportCaseRebookProposal' ? { id: 'proposal-1', status: 'ACCEPTED' } : null,
      } },
    });
    const create = vi.spyOn(service, 'create');
    await expect(service.rebook('old', { id: 'c', role: Role.CUSTOMER }, { mode: 'scheduled', date: '2030-10-15', slot: 'morning' } as never))
      .rejects.toThrow('Đơn dừng sửa cần đặt lại qua bản nháp riêng.');
    expect(create).not.toHaveBeenCalled();
  });
});
