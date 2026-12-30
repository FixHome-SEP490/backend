import 'reflect-metadata';
import { describe, expect, it, vi } from 'vitest';
import { ErrorCodes } from '../../shared/constants/error-codes';
import { PaymentStatus, WalletTransactionType, WarrantyStatus } from '../../shared/enums';
import { WarrantyCostService } from './warranty-cost.service';

const CLAIM = { id: 'claim-1', serviceOrderId: 'order-1', warrantyCoverageId: null, coveredCoverageIds: ['cov-1'], technicianId: 'tech-2', declinedByTechnicianId: 'tech-9' } as any;

const make = (options: { paid?: boolean; grandTotal?: number; refunded?: number; line?: unknown; funded?: boolean; charged?: boolean } = {}) => {
  const entities: Record<string, unknown> = {
    ServiceOrder: { id: 'order-1', code: 'SO-1', bookingId: 'booking-1' },
    WarrantyCoverage: { id: 'cov-1', invoiceItemId: 'line-1' },
    InvoiceItem: 'line' in options ? options.line : { id: 'line-1', lineTotal: '300000' },
    Booking: { id: 'booking-1', customerId: 'customer-1' },
    WalletTransaction: options.charged === false ? null : { id: 'tx-1' },
  };
  const manager: any = {
    findOneBy: vi.fn(async (entity: { name: string }) => entities[entity.name] ?? null),
    findOne: vi.fn(async (entity: { name: string }) => {
      if (entity.name === 'Invoice') {
        return { id: 'inv-1', paymentStatus: options.paid === false ? PaymentStatus.UNPAID : PaymentStatus.PAID, grandTotal: String(options.grandTotal ?? 500_000),
          laborTotal: '300000', commissionRateSnapshot: '0.1000', commissionAmount: '30000', partsTotal: '200000', technicianPartsTotal: '200000',
          fixHomePartsTotal: '0', shippingFee: '0', partsWarrantyOpsFee: '3000', partsWarrantyOpsRateSnapshot: '0.0150' };
      }
      if (entity.name === 'TechnicianAssignment') return { technicianId: 'tech-1' };
      return entities[entity.name] ?? null;
    }),
    find: vi.fn(async (entity: { name: string }) => (
      entity.name === 'WarrantyCoverage' ? [entities.WarrantyCoverage]
        : entity.name === 'InvoiceItem' ? (entities.InvoiceItem ? [entities.InvoiceItem] : []) : [])),
    update: vi.fn().mockResolvedValue({ affected: 1 }),
    query: vi.fn(async () => (options.funded ? [{ rel: 'voucher_payment_links' }] : [{ rel: null }])),
  };
  const walletService = {
    getOrCreateWallet: vi.fn(async (technicianId: string) => ({ id: `wallet-of-${technicianId}` })),
    // The ledger answers with the entry it holds for the key; here always a new one.
    mutateBalance: vi.fn(async (entry: Record<string, unknown>) => ({ transaction: entry })),
  };
  const customerWallet = { refundedForOrder: vi.fn().mockResolvedValue(options.refunded ?? 0), apply: vi.fn().mockResolvedValue({}) };
  const reputation = { penalizeWarranty: vi.fn().mockResolvedValue(null) };
  const config = { getInt: vi.fn(async (_key: string, fallback: number) => fallback) };
  const service = new WarrantyCostService(walletService as any, customerWallet as any, reputation as any, config as any);
  return { service, manager, walletService, customerWallet, reputation, config };
};

describe('settleUnfixed', () => {
  it('refunds everything the customer paid and charges the original technician only what they received', async () => {
    const { service, manager, walletService, customerWallet } = make();

    const refund = await service.settleUnfixed(manager, CLAIM);

    expect(refund).toBe(500_000);
    expect(customerWallet.apply).toHaveBeenCalledWith(manager, expect.objectContaining({
      userId: 'customer-1', type: 'refund', amount: 500_000, idempotencyKey: 'REFUND:WARRANTY_claim-1', referenceId: 'order-1',
    }));
    // The technician who did the job pays, not the one who failed the re-service.
    expect(walletService.getOrCreateWallet).toHaveBeenCalledWith('tech-1', manager);
    expect(walletService.mutateBalance).toHaveBeenCalledWith(expect.objectContaining({
      walletId: 'wallet-of-tech-1', type: WalletTransactionType.ADJUSTMENT, debit: true, amount: 467_000, // 300.000 labour less 10% + 200.000 parts less 1,5%; FixHome bears 33.000
      allowNegative: true, idempotencyKey: 'WARRANTY_CHARGE:claim-1:UNFIXED', referenceType: 'WARRANTY_CLAIM', referenceId: 'claim-1',
    }));
  });

  it('defaults to what is still unrefunded and never charges the technician more than their payout', async () => {
    const part = make({ refunded: 200_000 });
    expect(await part.service.settleUnfixed(part.manager, CLAIM)).toBe(300_000);
    // The first 200.000 of the invoice were refunded already (net 180.000), so this one takes the rest of the 467.000.
    expect(part.walletService.mutateBalance).toHaveBeenCalledWith(expect.objectContaining({ amount: 287_000 }));

    const labourOnly = make();
    expect(await labourOnly.service.settleUnfixed(labourOnly.manager, CLAIM, 200_000)).toBe(200_000);
    // The owner's example: the customer gets 200.000 back, the technician is debited the 180.000 they received.
    expect(labourOnly.walletService.mutateBalance).toHaveBeenCalledWith(expect.objectContaining({ amount: 180_000 }));
  });

  it('refunds the amount the manager chose and keeps the coverage when only part of the invoice is refunded', async () => {
    const { service, manager, customerWallet } = make();

    expect(await service.settleUnfixed(manager, CLAIM, 120_000)).toBe(120_000);

    expect(customerWallet.apply).toHaveBeenCalledWith(manager, expect.objectContaining({ amount: 120_000 }));
    expect(manager.update).not.toHaveBeenCalled();
  });

  it('voids the warranty once the whole invoice has been refunded', async () => {
    const { service, manager } = make({ refunded: 200_000 });

    await service.settleUnfixed(manager, CLAIM);

    expect(manager.update).toHaveBeenCalledWith(expect.anything(), { serviceOrderId: 'order-1' }, { status: WarrantyStatus.VOIDED });
  });

  it('refuses an unpaid order, a refund above what the customer paid, a bad amount and a voucher funded invoice', async () => {
    const unpaid = make({ paid: false });
    await expect(unpaid.service.settleUnfixed(unpaid.manager, CLAIM)).rejects.toMatchObject({ response: { code: ErrorCodes.VALIDATION_FAILED } });

    const tooMuch = make({ refunded: 300_000 });
    await expect(tooMuch.service.settleUnfixed(tooMuch.manager, CLAIM, 250_000)).rejects.toMatchObject({ response: { code: ErrorCodes.VALIDATION_FAILED } });
    expect(tooMuch.customerWallet.apply).not.toHaveBeenCalled();

    for (const amount of [0, -5, 1.5]) {
      const bad = make();
      await expect(bad.service.settleUnfixed(bad.manager, CLAIM, amount)).rejects.toMatchObject({ response: { code: ErrorCodes.VALIDATION_FAILED } });
    }

    const funded = make({ funded: true });
    await expect(funded.service.settleUnfixed(funded.manager, CLAIM)).rejects.toThrow();
    expect(funded.customerWallet.apply).not.toHaveBeenCalled();
    expect(funded.walletService.mutateBalance).not.toHaveBeenCalled();
  });

  it('does not charge anyone when the order never had a technician', async () => {
    const { service, manager, walletService } = make();
    manager.findOne.mockImplementation(async (entity: { name: string }) =>
      entity.name === 'Invoice' ? { id: 'inv-1', paymentStatus: PaymentStatus.PAID, grandTotal: '500000' } : null);

    await service.settleUnfixed(manager, { ...CLAIM, technicianId: null });

    expect(walletService.mutateBalance).not.toHaveBeenCalled();
  });
});

describe('penalize', () => {
  it('penalizes the technician recorded at the decline or no-show, and the claim technician for an unfixed claim', async () => {
    const { service, manager, reputation } = make();

    await service.penalize(manager, CLAIM, 'decline', 'sm-1', 'từ chối');
    await service.penalize(manager, CLAIM, 'no_show', 'sm-1', 'vắng mặt');
    await service.penalize(manager, CLAIM, 'unfixed', 'sm-1', 'không sửa được');

    expect(reputation.penalizeWarranty.mock.calls.map(([, input]) => [input.cause, input.technicianId])).toEqual([
      ['decline', 'tech-9'], ['no_show', 'tech-9'], ['unfixed', 'tech-2'],
    ]);
  });

  it('skips when nobody is to blame', async () => {
    const { service, manager, reputation } = make();
    await service.penalize(manager, { ...CLAIM, technicianId: null, declinedByTechnicianId: null }, 'unfixed', 'sm-1', 'x');
    await service.penalize(manager, { ...CLAIM, declinedByTechnicianId: null }, 'decline', 'sm-1', 'x');
    expect(reputation.penalizeWarranty).not.toHaveBeenCalled();
  });
});

describe('handover money', () => {
  const claim = { ...CLAIM, technicianId: 'tech-1', handoverCount: 0, coveredCoverageIds: null } as any;
  const withLabor = (labor: number) => {
    const m = make();
    const find = m.manager.findOne;
    m.manager.findOne = vi.fn(async (entity: { name: string }) => (entity.name === 'Invoice' ? { id: 'inv-1', laborTotal: String(labor) } : find(entity)));
    return m;
  };

  it('charges the original technician the labour, capped, on the first handover only', async () => {
    const { service, manager, walletService } = withLabor(800_000);

    expect(await service.handover(manager, claim, { id: 'tech-2' }, 'sm-1', { justified: false, reasonCode: 'busy' })).toBe(500_000);
    expect(walletService.mutateBalance).toHaveBeenCalledWith(expect.objectContaining({
      walletId: 'wallet-of-tech-1', debit: true, amount: 500_000, allowNegative: true, idempotencyKey: 'WARRANTY_HANDOVER:claim-1:1',
    }));
    expect(manager.update).toHaveBeenCalledWith(expect.anything(), 'claim-1', { handoverCount: 1 });

    const again = withLabor(800_000);
    expect(await again.service.handover(again.manager, { ...claim, handoverCount: 1 }, { id: 'tech-3' }, 'sm-1', { justified: false, reasonCode: null })).toBe(0);
    expect(again.walletService.mutateBalance).not.toHaveBeenCalled();
  });

  it('does not charge when the reason is justified', async () => {
    const { service, manager, walletService } = withLabor(300_000);
    expect(await service.handover(manager, claim, { id: 'tech-2' }, 'sm-1', { justified: true, reasonCode: 'sick' })).toBe(0);
    expect(walletService.mutateBalance).not.toHaveBeenCalled();
  });

  it('gives the charge back once', async () => {
    const { service, manager, walletService } = make();
    manager.query.mockResolvedValueOnce([[{ sequence: 1, advance_amount: '500000' }], 1]).mockResolvedValueOnce([[], 1]).mockResolvedValueOnce([[], 0]);
    await service.refundHandover(manager, 'claim-1', 'tech-1');
    expect(walletService.mutateBalance).toHaveBeenCalledWith(expect.objectContaining({
      walletId: 'wallet-of-tech-1', amount: 500_000, idempotencyKey: 'WARRANTY_HANDOVER_REFUND:claim-1:1',
    }));
    await service.refundHandover(manager, 'claim-1', 'tech-1');
    expect(walletService.mutateBalance).toHaveBeenCalledTimes(1);
  });

  it('pays the replacement technician the faulty labour, or the visit fee, and nobody on a claim never handed over', async () => {
    const handed = { ...claim, technicianId: 'tech-2', handoverCount: 1, coveredCoverageIds: ['cov-1'] };
    const work = make();
    work.manager.find.mockImplementation(async (e: { name: string }) => (e.name === 'WarrantyCoverage' ? [{ id: 'cov-1', invoiceItemId: 'line-1' }] : e.name === 'InvoiceItem' ? [{ id: 'line-1', type: 'labor', lineTotal: '120000' }] : []));
    work.manager.findOne = vi.fn(async (e: { name: string }) => (e.name === 'Invoice' ? { id: 'inv-1', laborTotal: '900000' } : null));
    expect(await work.service.payReplacement(work.manager, handed, 'work')).toBe(120_000);
    expect(work.walletService.mutateBalance).toHaveBeenCalledWith(expect.objectContaining({ walletId: 'wallet-of-tech-2', amount: 120_000, idempotencyKey: 'WARRANTY_PAYOUT:claim-1' }));

    const visit = make();
    expect(await visit.service.payReplacement(visit.manager, handed, 'visit')).toBe(100_000);
    expect(visit.walletService.mutateBalance).toHaveBeenCalledWith(expect.objectContaining({ idempotencyKey: 'WARRANTY_VISIT:claim-1' }));

    const none = make();
    expect(await none.service.payReplacement(none.manager, { ...handed, handoverCount: 0 }, 'work')).toBe(0);
    expect(none.walletService.mutateBalance).not.toHaveBeenCalled();
  });

  it('pays the new technician the parts too; the old technician funds it first and FixHome bears the rest', async () => {
    const handed = { ...claim, technicianId: 'tech-2', handoverCount: 1, coveredCoverageIds: null };
    const m = make();
    m.manager.findOne = vi.fn(async (e: { name: string }) => (e.name === 'Invoice' ? { id: 'inv-1', laborTotal: '300000' } : null));
    // The new part cost 250.000 and replaces a 200.000 part; the labour advance charged at handover was 100.000.
    m.manager.query = vi.fn(async (sql: string) => (sql.includes('SELECT from_technician_id') ? [{ from_technician_id: 'tech-1' }] : []));
    m.manager.find = vi.fn(async (e: { name: string; }, o?: any) => (e.name === 'OrderPartDeclaration'
      ? (o?.where?.warrantyClaimId ? [{ id: 'new-1', referencePriceVnd: '250000', replacesId: 'old-1' }] : [{ id: 'old-1', referencePriceVnd: '200000' }]) : []));

    // Labour 300.000 (the cap is 500.000) + parts 250.000 are paid to the new technician.
    expect(await m.service.payReplacement(m.manager, handed, 'work')).toBe(550_000);
    expect(m.walletService.mutateBalance).toHaveBeenCalledWith(expect.objectContaining({ walletId: 'wallet-of-tech-2', amount: 550_000, idempotencyKey: 'WARRANTY_PAYOUT:claim-1' }));
    // The old technician pays the old part's price (the lower of the two), not the extra 50.000.
    expect(m.walletService.mutateBalance).toHaveBeenCalledWith(expect.objectContaining({ walletId: 'wallet-of-tech-1', debit: true, amount: 200_000, idempotencyKey: 'WARRANTY_PARTS_CHARGE:claim-1' }));
    // FixHome's share is worked out in SQL from the ledger: its figures are proven in warranty-handover-money.postgres.spec.ts.
    expect(m.manager.query).toHaveBeenCalledWith(expect.stringContaining('platform_covered_amount'), ['claim-1']);
  });
});
