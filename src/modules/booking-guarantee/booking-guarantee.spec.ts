import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import type { EntityManager } from 'typeorm';
import { describe, expect, it, vi } from 'vitest';
import { QUOTE_REJECTED_REASON } from '../finance/inspection-fee-terms';
import {
  DELAY_NOTICE_CANCEL_REASON, ON_BEHALF_OF_CUSTOMER_PREFIX, QUOTE_UNREASONABLE_REASON, SUPPORT_REBOOK_CONSENT_REASON,
} from '../service-orders/cancel-reasons';
import {
  allocateGuarantee, collectible, customerCancelledAfterDeparture, decideGuaranteeEnding, type GuaranteeDevice, guaranteeView, holdGuarantee,
  otherQuoteFinding, previewGuaranteeOnCancel, releaseGuarantee, splitRetained, technicianGuarantees, visitScope,
} from './booking-guarantee';
import { BookingGuarantee } from './entities/booking-guarantee.entity';
import { BookingGuaranteeController } from './booking-guarantee.controller';
import { GuaranteeConsentDto, guaranteeOffer, guaranteeOffered, readGuaranteePolicy } from './guarantee-policy';
import { ReportQuotationDto } from './quote-dispute';

const config = (values: Record<string, string> = {}) => {
  const all: Record<string, string> = { 'booking_guarantee.enabled': 'true', 'booking_guarantee.amount_vnd': '50000', 'booking_guarantee.cohort': 'all',
    'booking_guarantee.technician_share_bps': '9000', ...values };
  return { getString: async (key: string, fallback: string) => all[key] ?? fallback, getInt: async (key: string, fallback: number) => (all[key] === undefined ? fallback : parseInt(all[key], 10)) };
};
const guarantee = (values: Partial<BookingGuarantee> = {}) => Object.assign(new BookingGuarantee(), {
  id: 'g1', customerId: 'c1', bookingId: 'b1', visitGroupId: null, status: 'HELD', policyVersion: 'BG1-50000-9000', amountVnd: 50000, technicianShareBps: 9000,
  appliedVnd: 0, releasedVnd: 0, retainedVnd: 0, technicianShareVnd: 0, platformShareVnd: 0, allocations: [], heldAt: new Date(), settledAt: null, reasonText: null, supportCaseId: null, ...values });
/** An order the technician has set out for, nothing ended. */
const device = (values: Partial<GuaranteeDevice> = {}): GuaranteeDevice => ({ bookingId: 'b1', bookingStatus: 'matched', windowOver: false, orderId: 'o1', orderCode: 'FH-1',
  orderStatus: 'en_route', paid: false, activeTechnicianId: 't1', cancelActor: null, cancelReason: null, stateAtCancel: null, cancelTechnicianId: null,
  quotationId: null, quotationStatus: null, quotationTechnicianId: null, disputeStatus: null, disputeCaseId: null, stopReason: null, stopTechnicianId: null, ...values });
const cancelled = (cancelActor: string, cancelReason: string, stateAtCancel: string, values: Partial<GuaranteeDevice> = {}) =>
  device({ orderStatus: 'cancelled', cancelActor, cancelReason, stateAtCancel, cancelTechnicianId: 't1', activeTechnicianId: null, ...values });
const quoteRefused = (values: Partial<GuaranteeDevice> = {}) => cancelled('customer', QUOTE_REJECTED_REASON, 'en_route',
  { quotationId: 'q1', quotationStatus: 'rejected', quotationTechnicianId: 't1', ...values });
const repaired = (values: Partial<GuaranteeDevice> = {}) => device({ orderStatus: 'completed', paid: true, ...values });

describe('booking guarantee policy (contract 09B section 1)', () => {
  it('names the amount and the share in the version, and is off when the flag, the amount or the share says so', async () => {
    expect(await readGuaranteePolicy(config())).toEqual({ enabled: true, cohort: 'all', amountVnd: 50000, technicianShareBps: 9000, policyVersion: 'BG1-50000-9000' });
    expect((await readGuaranteePolicy(config({ 'booking_guarantee.amount_vnd': '60000' }))).policyVersion).toBe('BG1-60000-9000');
    for (const off of [{ 'booking_guarantee.enabled': 'false' }, { 'booking_guarantee.enabled': 'TRUE' }, { 'booking_guarantee.amount_vnd': '0' }, { 'booking_guarantee.amount_vnd': 'x' },
      { 'booking_guarantee.technician_share_bps': '10001' }, { 'booking_guarantee.technician_share_bps': '-1' }]) {
      expect((await readGuaranteePolicy(config(off))).enabled).toBe(false);
    }
    // The migration has not run yet: every key is missing.
    expect((await readGuaranteePolicy({ getString: async (_key, fallback) => fallback, getInt: async (_key, fallback) => fallback })).enabled).toBe(false);
  });

  it('an unknown cohort is the narrow one, and "off" is offered to nobody without asking who they are', async () => {
    const policy = await readGuaranteePolicy(config({ 'booking_guarantee.cohort': 'everyone' }));
    expect(policy.cohort).toBe('high_risk');
    const query = vi.fn(async () => []);
    expect(await guaranteeOffered({ query } as never, { ...policy, enabled: false }, 'c1')).toBe(false);
    expect(query).not.toHaveBeenCalled();
    expect(await guaranteeOffered({ query } as never, { ...policy, cohort: 'all' }, 'c1')).toBe(true);
    expect(await guaranteeOffered({ query } as never, policy, 'c1')).toBe(false);
  });

  it('the policy read always says whether an invited technician may make contact, offered or not (contract 9.9)', async () => {
    const read = async (values: Record<string, string>) => {
      const query = vi.fn(async (sql: string) => (sql.includes('customer_wallets') ? [{ balance: '20000' }] : []));
      return (await new BookingGuaranteeController({ query, manager: { query } } as never, config(values) as never).policy({ user: { id: 'c1' } })).data;
    };
    expect(await read({ 'invitation_contact.enabled': 'true' })).toMatchObject({ offered: true, availableBalanceVnd: 20000, invitedContact: true });
    expect(await read({ 'invitation_contact.enabled': 'true', 'booking_guarantee.enabled': 'false' })).toMatchObject({ offered: false, invitedContact: true });
    expect(await read({ 'invitation_contact.enabled': 'false' })).toMatchObject({ offered: true, invitedContact: false });
    expect(await read({ 'booking_guarantee.enabled': 'false' })).toMatchObject({ offered: false, invitedContact: false });
  });

  it('the offer says how much is missing, never below zero', async () => {
    const policy = await readGuaranteePolicy(config());
    expect(guaranteeOffer(policy, true, 20000)).toEqual({ offered: true, amountVnd: 50000, policyVersion: 'BG1-50000-9000', availableBalanceVnd: 20000, shortfallVnd: 30000, minTopUpVnd: 10000 });
    expect(guaranteeOffer(policy, true, 70000).shortfallVnd).toBe(0);
  });

  it('consent and report bodies refuse what is not theirs', async () => {
    const errors = async (type: new () => object, body: object) => (await validate(plainToInstance(type, body))).map(e => e.property);
    expect(await errors(GuaranteeConsentDto, { policyVersion: 'BG1-50000-9000' })).toEqual([]);
    expect(await errors(GuaranteeConsentDto, {})).toEqual(['policyVersion']);
    const report = { requestId: '7b1f1f5e-6f0a-4c53-9a35-0c5f3f5f8a11', reason: 'Giá linh kiện cao hơn nơi khác' };
    expect(await errors(ReportQuotationDto, report)).toEqual([]);
    expect(await errors(ReportQuotationDto, { ...report, reason: '   ngắn    ' })).toEqual(['reason']);
    expect(await errors(ReportQuotationDto, { ...report, evidenceRefs: ['https://example.test/a.jpg'] })).toEqual(['evidenceRefs']);
    expect(await errors(ReportQuotationDto, { ...report, itemIds: ['khong-phai-uuid'] })).toEqual(['itemIds']);
  });
});

describe('holding', () => {
  const held = async (balance: string | null, policyVersion = 'BG1-50000-9000', values: Record<string, string> = {}) => {
    const manager = { query: vi.fn(async () => (balance === null ? [] : [{ balance }])), save: vi.fn(), create: vi.fn(), insert: vi.fn() };
    await holdGuarantee(manager as unknown as EntityManager, { customerId: 'c1', policy: await readGuaranteePolicy(config(values)), consent: { policyVersion }, bookingId: 'b1' });
  };
  it('refuses with the code and the figures the app needs, before writing anything', async () => {
    await expect(held('20000')).rejects.toMatchObject({ status: 422, response: { code: 'GUARANTEE_INSUFFICIENT_BALANCE', details: { requiredVnd: 50000, availableVnd: 20000, shortfallVnd: 30000 } } });
    await expect(held(null)).rejects.toMatchObject({ response: { code: 'GUARANTEE_INSUFFICIENT_BALANCE', details: { availableVnd: 0, shortfallVnd: 50000 } } });
    await expect(held('90000', 'BG1-40000-9000')).rejects.toMatchObject({ status: 409, response: { code: 'GUARANTEE_POLICY_CHANGED', details: { policy: { policyVersion: 'BG1-50000-9000', amountVnd: 50000 } } } });
    await expect(held('90000', 'BG1-50000-9000', { 'booking_guarantee.enabled': 'false' })).rejects.toMatchObject({ status: 409, response: { code: 'GUARANTEE_NOT_OFFERED' } });
  });
});

describe('what an ended request does to the guarantee', () => {
  const kind = (...devices: GuaranteeDevice[]) => decideGuaranteeEnding(devices).kind;

  it.each([
    ['still going', [device()], 'OPEN'],
    ['waiting for a technician', [device({ orderId: null, orderStatus: null, activeTechnicianId: null, bookingStatus: 'matching' })], 'OPEN'],
    ['closed without a technician, window still open', [device({ orderId: null, orderStatus: null, activeTechnicianId: null, bookingStatus: 'closed' })], 'OPEN'],
    ['closed without a technician, window over', [device({ orderId: null, orderStatus: null, activeTechnicianId: null, bookingStatus: 'closed', windowOver: true })], 'RELEASE'],
    ['given back by the technician, nobody took it, window over', [device({ orderStatus: 'accepted', activeTechnicianId: null, bookingStatus: 'closed', windowOver: true })], 'RELEASE'],
    ['cancelled before anyone accepted', [device({ orderId: null, orderStatus: null, bookingStatus: 'cancelled' })], 'RELEASE'],
    ['customer cancels before departure', [cancelled('customer', 'Đổi ý', 'accepted')], 'RELEASE'],
    ['customer cancels after departure', [cancelled('customer', 'Đổi ý', 'en_route')], 'REVIEW'],
    ['customer cancels with nobody holding the order', [cancelled('customer', 'Đổi ý', 'en_route', { cancelTechnicianId: null })], 'RELEASE'],
    ['the technician cancels', [cancelled('technician', 'Xe hỏng', 'en_route')], 'RELEASE'],
    ['the system cancels', [cancelled('system', 'Quá hạn', 'en_route')], 'RELEASE'],
    ['a manager cancels', [cancelled('service_manager', 'Lỗi hệ thống', 'en_route')], 'RELEASE'],
    ['a manager cancels for the customer', [cancelled('service_manager', `${ON_BEHALF_OF_CUSTOMER_PREFIX} đổi ý`, 'en_route')], 'REVIEW'],
    ['the customer leaves after a delay notice', [cancelled('customer', DELAY_NOTICE_CANCEL_REASON, 'en_route')], 'RELEASE'],
    ['a rebook the customer agreed to', [cancelled('customer', SUPPORT_REBOOK_CONSENT_REASON, 'en_route')], 'RELEASE'],
    ['quotation refused, nobody has concluded', [quoteRefused()], 'REVIEW'],
    ['quotation refused after "reasonable"', [quoteRefused({ disputeStatus: 'REASONABLE' })], 'RETAIN'],
    ['customer cancels while the technician prepares another quotation', [cancelled('customer', 'Đổi ý', 'en_route', { quotationId: 'q1', quotationStatus: 'superseded', quotationTechnicianId: 't1', disputeStatus: 'REVISION_REQUESTED', disputeCaseId: 's1' })], 'REVIEW'],
    ['closed by "unreasonable"', [cancelled('service_manager', QUOTE_UNREASONABLE_REASON, 'en_route', { disputeStatus: 'UNREASONABLE' })], 'RELEASE'],
    ['repaired and paid', [repaired()], 'RELEASE'],
  ] as Array<[string, GuaranteeDevice[], string]>)('%s', (_name, devices, expected) => {
    expect(kind(...devices)).toBe(expected);
  });

  it('a visit waits for its last device, and a repaired one means nothing is kept for a refused one (T30)', () => {
    expect(kind(quoteRefused(), device({ bookingId: 'b2', orderId: 'o2' }))).toBe('OPEN');
    expect(kind(quoteRefused(), repaired({ bookingId: 'b2', orderId: 'o2' }))).toBe('RELEASE');
    expect(kind(quoteRefused({ disputeStatus: 'REASONABLE' }), quoteRefused({ bookingId: 'b2', orderId: 'o2' }))).toBe('REVIEW');
    expect(kind(quoteRefused({ disputeStatus: 'REASONABLE' }), quoteRefused({ bookingId: 'b2', orderId: 'o2', disputeStatus: 'UNREASONABLE' }))).toBe('RELEASE');
    expect(kind()).toBe('OPEN');
  });

  it('a customer cancel with their own report still open is decided in that same case', () => {
    const ending = decideGuaranteeEnding([cancelled('customer', 'Đổi ý', 'en_route', { quotationId: 'q1', quotationStatus: 'superseded', quotationTechnicianId: 't1', disputeStatus: 'OPEN', disputeCaseId: 's1' })]);
    expect(ending).toMatchObject({ kind: 'REVIEW', by: 'quote', technicianId: 't1', device: { disputeCaseId: 's1' } });
  });

  it('a dispute about an earlier technician\'s quotation does not decide for the one who held the order at the cancel', () => {
    const later = (values: Partial<GuaranteeDevice>) => decideGuaranteeEnding([cancelled('customer', 'Đổi ý', 'en_route',
      { quotationId: 'q1', quotationStatus: 'superseded', quotationTechnicianId: 't1', cancelTechnicianId: 't2', disputeCaseId: 's1', ...values })]);
    expect(later({ disputeStatus: 'OPEN' })).toMatchObject({ kind: 'REVIEW', by: 'cancellation', technicianId: 't2' });
    expect(later({ disputeStatus: 'UNREASONABLE' })).toMatchObject({ kind: 'REVIEW', by: 'cancellation', technicianId: 't2' });
    expect(later({ disputeStatus: 'UNREASONABLE', cancelTechnicianId: 't1' })).toMatchObject({ kind: 'RELEASE' });
  });

  it('an order stopped at the customer\'s home has ended: an absent customer waits for a manager, any other stop gives the money back', () => {
    const stopped = (stopReason: string, values: Partial<GuaranteeDevice> = {}) => device({ activeTechnicianId: null, stopReason, stopTechnicianId: 't1', ...values });
    for (const reason of ['customer_absent', 'customer_unreachable', 'dispute_or_other']) {
      expect(decideGuaranteeEnding([stopped(reason)])).toMatchObject({ kind: 'REVIEW', by: 'cancellation', technicianId: 't1' });
    }
    for (const reason of ['skill_gap', 'device_too_old', 'severe_damage', 'no_compatible_part', 'manufacturer_warranty_or_workshop', 'unknown']) {
      expect(kind(stopped(reason))).toBe('RELEASE');
    }
    const disputed = { quotationId: 'q1', quotationStatus: 'sent', quotationTechnicianId: 't1', disputeCaseId: 's1' };
    expect(decideGuaranteeEnding([stopped('dispute_or_other', { ...disputed, disputeStatus: 'OPEN' })])).toMatchObject({ by: 'quote', device: { disputeCaseId: 's1' } });
    expect(kind(stopped('customer_absent', { ...disputed, disputeStatus: 'UNREASONABLE' }))).toBe('RELEASE');
    // The other devices of the visit keep it held; once all have ended the refused one still waits for a manager.
    expect(kind(stopped('skill_gap'), device({ bookingId: 'b2', orderId: 'o2' }))).toBe('OPEN');
    expect(kind(stopped('skill_gap'), quoteRefused({ bookingId: 'b2', orderId: 'o2' }))).toBe('REVIEW');
  });

  it('while one case is concluded, the other quotations of the visit are heard first', async () => {
    const found = (...devices: GuaranteeDevice[]) => otherQuoteFinding({ query: async () => devices } as unknown as EntityManager, { id: 'v1', visitGroupId: 'v1' }, 's1');
    const first = quoteRefused({ disputeStatus: 'REASONABLE', disputeCaseId: 's1' });
    const second = (values: Partial<GuaranteeDevice>) => quoteRefused({ bookingId: 'b2', orderId: 'o2', quotationId: 'q2', quotationTechnicianId: 't2', cancelTechnicianId: 't2', ...values });
    expect(await found(first, second({ disputeStatus: 'UNREASONABLE', disputeCaseId: 's2' }))).toEqual({ kind: 'UNREASONABLE' });
    expect(await found(first, second({ disputeStatus: 'OPEN', disputeCaseId: 's2' }))).toEqual({ kind: 'DISPUTED', supportCaseId: 's2', technicianId: 't2' });
    // Refused with nobody disputing it, or already found reasonable: this conclusion is the one that counts.
    expect(await found(first, second({}))).toBeNull();
    expect(await found(first, second({ disputeStatus: 'REASONABLE', disputeCaseId: 's2' }))).toBeNull();
    expect(await found(quoteRefused({ disputeStatus: 'OPEN', disputeCaseId: 's1' }))).toBeNull();
  });

  it('only a customer cancel with a technician on the way counts as one after departure', () => {
    const base = { actor: 'customer', reason: 'Đổi ý', state: 'en_route', technicianId: 't1' };
    expect(customerCancelledAfterDeparture(base)).toBe(true);
    expect(customerCancelledAfterDeparture({ ...base, state: 'under_repair' })).toBe(true);
    expect(customerCancelledAfterDeparture({ ...base, state: 'accepted' })).toBe(false);
    expect(customerCancelledAfterDeparture({ ...base, technicianId: null })).toBe(false);
    expect(customerCancelledAfterDeparture({ ...base, actor: 'admin' })).toBe(false);
  });

  it('the cancel preview applies the same rules to what is still open, and tells staff both outcomes', async () => {
    const manager = (devices: GuaranteeDevice[], row: BookingGuarantee | null = guarantee()) => ({ findOne: async () => row, query: async () => devices }) as unknown as EntityManager;
    const preview = (devices: GuaranteeDevice[], role: string, row?: BookingGuarantee | null) => previewGuaranteeOnCancel(manager(devices, row), { id: 'b1' }, role);
    expect(await preview([device()], 'customer')).toEqual({ amountVnd: 50000, outcome: 'REVIEW' });
    expect(await preview([device({ orderStatus: 'accepted' })], 'customer')).toEqual({ amountVnd: 50000, outcome: 'RELEASE' });
    expect(await preview([device()], 'service_manager')).toEqual({ amountVnd: 50000, outcome: 'RELEASE', outcomeIfOnBehalf: 'REVIEW' });
    expect(await preview([device()], 'customer', null)).toBeNull();
    expect(await preview([device()], 'customer', guarantee({ status: 'REVIEW_PENDING' }))).toBeNull();
  });
});

describe('amounts', () => {
  it('splits a kept guarantee 90/10 and never loses a đồng', () => {
    expect(splitRetained(50000, 9000)).toEqual({ technicianShareVnd: 45000, platformShareVnd: 5000 });
    for (const [amount, bps] of [[50001, 9000], [33333, 9000], [99999, 8765], [10000, 0], [10000, 10000]]) {
      const split = splitRetained(amount, bps);
      expect(split.technicianShareVnd + split.platformShareVnd).toBe(amount);
      expect(Number.isInteger(split.technicianShareVnd)).toBe(true);
    }
  });

  it('spreads over a visit\'s invoices in order, never above an invoice or the amount held', () => {
    const invoice = (id: string, amount: number) => ({ invoiceId: id, serviceOrderId: `o-${id}`, amount });
    expect(allocateGuarantee(50000, [invoice('a', 30000), invoice('b', 0), invoice('c', 90000)])).toEqual([
      { invoiceId: 'a', serviceOrderId: 'o-a', amountVnd: 30000 }, { invoiceId: 'c', serviceOrderId: 'o-c', amountVnd: 20000 }]);
    expect(allocateGuarantee(50000, [invoice('a', 0)])).toEqual([]);
  });

  it('what any payment collects is the invoice less the guarantee; without one it is the invoice', async () => {
    const reader = (row: BookingGuarantee | null) => ({ findOne: async () => row }) as unknown as EntityManager;
    const invoices = [{ invoiceId: 'a', serviceOrderId: 'o-a', amount: 120000 }];
    expect(await collectible(reader(guarantee()), { id: 'b1' }, invoices)).toMatchObject({ dueVnd: 70000, held: { appliedVnd: 50000 }, allocations: [{ amount: 70000 }] });
    expect(await collectible(reader(guarantee()), { id: 'b1' }, [{ ...invoices[0], amount: 30000 }])).toMatchObject({ dueVnd: 0, held: { appliedVnd: 30000 } });
    expect(await collectible(reader(null), { id: 'b1' }, invoices)).toMatchObject({ dueVnd: 120000, held: null });
    // Under review or already ended, it pays nothing.
    expect(await collectible(reader(guarantee({ status: 'REVIEW_PENDING' })), { id: 'b1' }, invoices)).toMatchObject({ dueVnd: 120000, held: null });
  });

  it('an ended guarantee is not settled again, and a lost race is refused', async () => {
    const manager = { update: vi.fn(async () => ({ affected: 0 })), insert: vi.fn(), query: vi.fn(async () => []) };
    expect(await releaseGuarantee(manager as unknown as EntityManager, guarantee({ status: 'APPLIED' }), { reasonText: 'x' })).toBe(false);
    expect(manager.update).not.toHaveBeenCalled();
    await expect(releaseGuarantee(manager as unknown as EntityManager, guarantee(), { reasonText: 'x' })).rejects.toMatchObject({ status: 409, response: { code: 'CONFLICT' } });
    expect(manager.insert).not.toHaveBeenCalled();
  });
});

describe('who sees what', () => {
  it('the shares are for staff, and a review shows them what keeping it would pay', () => {
    expect(guaranteeView(null, true)).toBeNull();
    const kept = guarantee({ status: 'RETAINED', retainedVnd: 50000, technicianShareVnd: 45000, platformShareVnd: 5000 });
    expect(guaranteeView(kept, true)).toMatchObject({ status: 'RETAINED', retainedVnd: 50000, technicianShareVnd: 45000, platformShareVnd: 5000 });
    expect(guaranteeView(kept, false)).not.toHaveProperty('technicianShareVnd');
    expect(guaranteeView(kept, false)).not.toHaveProperty('platformShareVnd');
    expect(guaranteeView(guarantee({ status: 'REVIEW_PENDING', supportCaseId: 's1' }), true)).toMatchObject({ technicianShareVnd: 45000, platformShareVnd: 5000, supportCaseId: 's1' });
  });

  it('bug 470: while held, staff see what keeping it would pay from the share agreed at booking, never a fixed 90/10', () => {
    const held = guarantee({ status: 'HELD', technicianShareBps: 8000, amountVnd: 60000 });
    expect(guaranteeView(held, true)).toMatchObject({ technicianShareVnd: 0, platformShareVnd: 0, retainSplit: { technicianShareBps: 8000, technicianShareVnd: 48000, platformShareVnd: 12000 } });
    expect(guaranteeView(held, false)).not.toHaveProperty('retainSplit');
    expect(guaranteeView(guarantee({ status: 'RETAINED', retainedVnd: 50000, technicianShareVnd: 45000, platformShareVnd: 5000 }), true)?.retainSplit).toBeNull();
    expect(guaranteeView(guarantee({ status: 'RELEASED' }), true)?.retainSplit).toBeNull();
  });

  /** Answers the two reads technicianGuarantees makes: the held rows, then the flag. */
  const reader = (rows: unknown, flag: string | null) => ({ query: vi.fn(async (sql: string) => (sql.includes('system_configs') ? (flag === null ? [] : [{ value: flag }]) : rows)) });
  const seen = async (rows: unknown, flag: string | null, scope = { id: 'b1' } as { id: string; visitGroupId?: string | null }) =>
    (await technicianGuarantees(reader(rows, flag) as unknown as EntityManager, [scope])).get(scope.id);
  const heldRow = { bookingId: 'b1', visitGroupId: null, amountVnd: '50000' };

  it('contract section 9.8: feature off and nothing held leaves both fields out, so the technician\'s screens stay as before', async () => {
    for (const flag of ['false', null]) {
      const view = await seen([], flag);
      expect(view).toEqual({});
      expect(Object.keys({ id: 'b1', ...view })).toEqual(['id']);
    }
    expect(await seen([], 'true')).toEqual({ guaranteeStatus: 'NONE' });
  });

  it('something held is told whatever the flag says, for a booking and for a visit', async () => {
    expect(await seen([heldRow], 'false')).toEqual({ guaranteeStatus: 'HELD', guaranteeAmountVnd: 50000 });
    expect(await seen([{ ...heldRow, bookingId: null, visitGroupId: 'v1' }], 'false', { id: 'b7', visitGroupId: 'v1' })).toEqual({ guaranteeStatus: 'HELD', guaranteeAmountVnd: 50000 });
    // One page: a held booking beside one without, feature off.
    const page = await technicianGuarantees(reader([heldRow], 'false') as unknown as EntityManager, [{ id: 'b1' }, { id: 'b2' }]);
    expect([...page]).toEqual([['b1', { guaranteeStatus: 'HELD', guaranteeAmountVnd: 50000 }], ['b2', {}]]);
  });

  it('a read that failed says UNKNOWN, never NONE', async () => {
    const failing = { query: vi.fn(async () => { throw new Error('timeout'); }) };
    expect((await technicianGuarantees(failing as unknown as EntityManager, [{ id: 'b1' }])).get('b1')).toEqual({ guaranteeStatus: 'UNKNOWN' });
  });

  it('a visit is looked up by its group', () => {
    expect(visitScope('v1')).toEqual({ id: 'v1', visitGroupId: 'v1' });
  });
});
