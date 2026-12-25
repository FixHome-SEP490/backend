import { describe, expect, it, vi } from 'vitest';
import { CashSettlementStatus, PaymentStatus, Role, ServiceOrderStatus } from '../../shared/enums';
import { BookingGuarantee } from '../booking-guarantee/entities/booking-guarantee.entity';
import { Booking } from '../bookings/entities/booking.entity';
import { CashSettlement } from '../service-orders/entities/cash-settlement.entity';
import { Invoice } from '../service-orders/entities/invoice.entity';
import { ServiceOrder } from '../service-orders/entities/service-order.entity';
import { TechnicianAssignment } from '../service-orders/entities/technician-assignment.entity';
import { VisitGroup } from '../visit-groups/entities/visit-group.entity';
import { WalletTransaction } from '../wallet/entities/wallet-transaction.entity';
import { Wallet } from '../wallet/entities/wallet.entity';
import { CashPaymentIntent } from './entities/cash-payment-intent.entity';
import { Payment } from './entities/payment.entity';
import { FinanceService } from './finance.service';

/** Contract 09B section 9.10: every payment method asks for what is left after the guarantee, never the gross invoice. */
const CUSTOMER = { id: 'customer-1', role: Role.CUSTOMER }, TECHNICIAN = { id: 'technician-1', role: Role.TECHNICIAN };

function harness(options: { held?: boolean; declared?: number } = {}) {
  const guarantee = { id: 'guarantee-1', customerId: CUSTOMER.id, bookingId: 'booking-1', visitGroupId: null, status: options.held === false ? 'RELEASED' : 'HELD',
    amountVnd: 50000, technicianShareBps: 9000, appliedVnd: 0, releasedVnd: 0, allocations: [] };
  const rows = new Map<unknown, any>([
    [Invoice, { id: 'invoice-1', serviceOrderId: 'order-1', grandTotal: 120000, laborTotal: 120000, commissionAmount: 12000, paymentStatus: PaymentStatus.UNPAID, items: [] }],
    [ServiceOrder, { id: 'order-1', code: 'FH-1', bookingId: 'booking-1', status: ServiceOrderStatus.UNDER_REPAIR }],
    [Booking, { id: 'booking-1', customerId: CUSTOMER.id, visitGroupId: null }],
    [TechnicianAssignment, { technicianId: TECHNICIAN.id }],
    [CashSettlement, options.declared === undefined ? null : { id: 'cash-1', serviceOrderId: 'order-1', declaredByTechnicianId: TECHNICIAN.id, declaredAmount: options.declared,
      status: CashSettlementStatus.PENDING_CONFIRMATION }],
    [BookingGuarantee, guarantee], [VisitGroup, { id: 'visit-1', customerId: CUSTOMER.id }], [Wallet, { id: 'wallet-1', balance: 0 }],
  ]);
  const saved: Array<{ entity: unknown; value: any }> = [];
  const save = async (entity: unknown, value: any) => { saved.push({ entity, value }); return { id: `${saved.length}`, ...value }; };
  const repository = (entity: unknown): any => ({
    findOne: async () => rows.get(entity) ?? null, findOneBy: async () => rows.get(entity) ?? null, findOneOrFail: async () => rows.get(entity),
    exists: async () => false, create: (value: any) => ({ ...value }), save: (value: any) => save(entity, value), update: async () => ({ affected: 1 }),
  });
  const manager: any = {
    queryRunner: { isTransactionActive: true }, getRepository: repository, query: async () => [],
    findOne: async (entity: unknown) => rows.get(entity) ?? null, exists: async () => false, find: async () => [], count: async () => 0,
    create: (_entity: unknown, value: any) => ({ ...value }), save, insert: async () => undefined,
    update: async (entity: unknown, _where: unknown, value: any) => { if (rows.get(entity)) Object.assign(rows.get(entity), value); return { affected: 1 }; },
  };
  const db = { manager, getRepository: repository, query: manager.query, transaction: (work: (m: any) => unknown) => work(manager) };
  const wallet = { apply: vi.fn(async () => ({ id: 'tx-1', balanceAfter: 0 })) };
  const cases = { openCase: vi.fn(async () => undefined) };
  const audit = { logWithManager: vi.fn(async () => undefined), logWithManagerStrict: vi.fn(async () => undefined) };
  const env: Record<string, string> = { VNPAY_TMN_CODE: 'TEST', VNPAY_HASH_SECRET: 'secret', VNPAY_PAYMENT_URL: 'https://pay.example.test/pay', VNPAY_RETURN_URL: 'https://api.example.test/return' };
  const service = new FinanceService(repository(Invoice), repository(ServiceOrder), repository(Booking), repository(TechnicianAssignment), repository(CashSettlement), {} as never,
    repository(Payment), {} as never, db as never, { getInt: async (_k: string, f: number) => f, getString: async (_k: string, f: string) => f } as never,
    cases as never, audit as never, {} as never, { get: (key: string) => env[key] } as never, {} as never, undefined, undefined, wallet as never, undefined);
  const inside = service as any;
  // The guards about other attempts and the bookkeeping after a payment have their own tests; here only the amount matters.
  for (const guard of ['assertNewCollectionAllowed', 'assertLegacyCollectionAllowed', 'assertNoActiveCashIntent', 'assertNotAwaitingHandoverUpdate', 'markInvoicePaidOnline', 'applyConfirmedCash', 'openCashMismatchCase']) {
    vi.spyOn(inside, guard).mockResolvedValue(undefined);
  }
  vi.spyOn(inside, 'findOptionalVoucherPaymentLink').mockResolvedValue(null);
  return { service, inside, wallet, guarantee, saved, manager, rows, env, of: (entity: unknown) => saved.filter(s => s.entity === entity).map(s => s.value) };
}

describe('what each payment method collects while a guarantee is held', () => {
  it('cash: 70.000đ of a 120.000đ invoice is the exact amount, and the technician is credited the 50.000đ they did not collect', async () => {
    const h = harness({ declared: 70000 });
    expect(await h.service.confirmCashSettlement('order-1', { agreed: true } as never, CUSTOMER)).toMatchObject({ status: CashSettlementStatus.CONFIRMED, confirmedAmount: 70000 });
    expect(h.inside.applyConfirmedCash).toHaveBeenCalledWith(h.manager, expect.objectContaining({ collectedAmount: 70000 }));
    expect(h.guarantee).toMatchObject({ status: 'APPLIED', appliedVnd: 50000, releasedVnd: 0 });
    expect(h.of(WalletTransaction)).toEqual([expect.objectContaining({ amount: 50000, balanceAfter: 50000, referenceType: 'BOOKING_GUARANTEE' })]);
  });

  it('cash: the gross amount is a mismatch against 70.000đ and leaves the guarantee held', async () => {
    const h = harness({ declared: 120000 });
    await expect(h.service.confirmCashSettlement('order-1', { agreed: true } as never, CUSTOMER)).rejects.toMatchObject({ response: { code: 'CASH_SETTLEMENT_MISMATCH' } });
    expect(h.inside.openCashMismatchCase.mock.calls[0].at(-1)).toBe(70000);
    expect(h.guarantee.status).toBe('HELD');
  });

  it('cash without a guarantee held is the whole invoice, as before', async () => {
    const h = harness({ declared: 120000, held: false });
    expect(await h.service.confirmCashSettlement('order-1', { agreed: true } as never, CUSTOMER)).toMatchObject({ confirmedAmount: 120000 });
    expect(h.of(WalletTransaction)).toEqual([]);
  });

  it.each(['SOLO', 'VISIT_GROUP'] as const)('cash chosen by the customer with a voucher (%s): the voucher is bound while the guarantee is still held', async scopeKind => {
    const h = harness();
    h.env.CASH_FIRST_ENABLED = 'true';
    const scopeId = scopeKind === 'SOLO' ? 'order-1' : 'visit-1';
    const allocation = { invoiceId: 'invoice-1', serviceOrderId: 'order-1' };
    h.rows.set(CashPaymentIntent, { id: 'intent-1', scopeKind, scopeId, customerId: CUSTOMER.id, technicianId: TECHNICIAN.id, status: 'pending', grossVnd: 120000,
      customerDueVnd: 60000, voucherReservationId: 'reservation-1', allocations: [{ ...allocation, originalGrossVnd: 120000, customerDueVnd: 60000 }] });
    Object.assign(h.rows.get(ServiceOrder), { completionRequestedAt: new Date() });
    h.rows.set(CashSettlement, null);
    h.manager.find = async () => [];
    h.manager.findOneOrFail = h.manager.findOne;
    if (scopeKind === 'VISIT_GROUP') h.rows.get(Booking).visitGroupId = scopeId;
    vi.spyOn(h.inside, 'visitAccess').mockResolvedValue({ id: 'visit-1', customerId: CUSTOMER.id });
    vi.spyOn(h.inside, 'readyVisitCharge').mockResolvedValue({ ready: true, waiting: 0, paid: false, total: 120000, allocations: [{ ...allocation, amount: 120000 }] });
    vi.spyOn(h.inside, 'assertFundedCollectionReady').mockResolvedValue(undefined);
    vi.spyOn(h.inside, 'quoteVoucherRail').mockResolvedValue({ total: { originalGrossVnd: 120000, voucherVnd: 10000, customerDueVnd: 60000 },
      invoices: [{ ...allocation, originalGrossVnd: 120000, customerDueVnd: 60000 }],
      held: { guarantee: h.guarantee, appliedVnd: 50000, allocations: [{ ...allocation, amountVnd: 50000 }] } });
    const seen: string[] = [];
    vi.spyOn(h.inside, 'bindVoucherPaymentAfterRecord').mockImplementation(async () => { seen.push(`bound while ${h.guarantee.status}`); });
    h.inside.applyConfirmedCash.mockImplementation(async () => { seen.push(`paid while ${h.guarantee.status}`); throw new Error('far enough'); });
    await expect(h.service.receiveCashIntent(scopeKind, scopeId, { intentId: 'intent-1', commandId: '7de9bf22-54ed-4a7f-af84-641706aac559', receivedAmountVnd: 60000 }, TECHNICIAN)).rejects.toThrow('far enough');
    expect(seen).toEqual(['bound while HELD', 'paid while APPLIED']);
  });

  it('wallet: 70.000đ is debited', async () => {
    const h = harness();
    expect(await h.service.payInvoiceWithWallet('invoice-1', CUSTOMER)).toMatchObject({ amount: 70000 });
    expect(h.wallet.apply).toHaveBeenCalledWith(h.manager, expect.objectContaining({ type: 'invoice_payment', amount: 70000 }));
    expect(h.of(Payment)).toEqual([expect.objectContaining({ amount: 70000, provider: 'wallet' })]);
  });

  it('VNPay: the link and the attempt ask for 70.000đ', async () => {
    const h = harness();
    const { paymentUrl } = await h.service.createVnpayPaymentUrl('invoice-1', CUSTOMER, '127.0.0.1');
    expect(new URL(paymentUrl).searchParams.get('vnp_Amount')).toBe('7000000');
    expect(h.of(Payment)).toEqual([expect.objectContaining({ amount: 70000, provider: 'vnpay' })]);
  });

  it('a visit: the technician declares 70.000đ of 120.000đ, and the gross amount is refused', async () => {
    const h = harness();
    vi.spyOn(h.inside, 'visitAccess').mockResolvedValue({ id: 'visit-1', customerId: CUSTOMER.id });
    vi.spyOn(h.inside, 'readyVisitCharge').mockResolvedValue({ total: 120000, allocations: [{ invoiceId: 'invoice-1', serviceOrderId: 'order-1', amount: 80000 }, { invoiceId: 'invoice-2', serviceOrderId: 'order-2', amount: 40000 }] });
    await expect(h.service.declareVisitCash('visit-1', { declaredAmount: 120000 } as never, TECHNICIAN)).rejects.toMatchObject({ response: { code: 'CASH_SETTLEMENT_MISMATCH' } });
    vi.spyOn(h.manager, 'findOne').mockImplementation(async (entity: unknown) => (entity === BookingGuarantee ? h.guarantee : null));
    expect(await h.service.declareVisitCash('visit-1', { declaredAmount: 70000 } as never, TECHNICIAN)).toMatchObject({ amount: 70000 });
    expect(h.saved.at(-1)!.value).toMatchObject({ amount: 70000, allocations: [{ invoiceId: 'invoice-1', amount: 30000 }, { invoiceId: 'invoice-2', amount: 40000 }] });
  });
});
