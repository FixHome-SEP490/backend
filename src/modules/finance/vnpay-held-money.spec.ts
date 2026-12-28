import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PaymentAttemptStatus } from '../../shared/enums';
import { VisitGroupPayment } from '../visit-groups/entities/visit-group-payment.entity';
import { VoucherPaymentLink } from '../vouchers/entities/voucher-funding.entity';
import { Payment } from './entities/payment.entity';
import { FinanceService } from './finance.service';

vi.mock('../vouchers/voucher-provider-ledger', async (original) => ({
  ...(await original<typeof import('../vouchers/voucher-provider-ledger')>()),
  recordSignedVoucherVnpayOutcome: vi.fn(),
}));
import { recordSignedVoucherVnpayOutcome } from '../vouchers/voucher-provider-ledger';

const success = { vnp_TxnRef: 'txn-1', vnp_Amount: '12000000', vnp_ResponseCode: '00', vnp_TransactionStatus: '00', vnp_TransactionNo: '14000003' };

function service(rows: { payment?: any; visit?: any; link?: any }) {
  const repo = (entity: unknown) => ({
    findOneBy: vi.fn(async () => entity === Payment ? rows.payment : entity === VisitGroupPayment ? rows.visit
      : entity === VoucherPaymentLink ? rows.link : null),
  });
  const svc = Object.assign(Object.create(FinanceService.prototype), {
    config: { get: (key: string) => ({ VNPAY_TMN_CODE: 'TMN', VNPAY_HASH_SECRET: 'secret' } as Record<string, string>)[key] },
    vouchersService: {},
    dataSource: { getRepository: repo, transaction: async (work: (m: unknown) => unknown) => work({ findOneBy: vi.fn(async () => rows.link), update: vi.fn() }) },
    findOptionalVoucherPaymentLink: vi.fn(async () => null),
    logger: { warn: vi.fn() },
  }) as any;
  svc.holdLateVnpayPayment = vi.fn(async () => ({ RspCode: '02', Message: 'Order already confirmed' }));
  return svc;
}

describe('FIN-04: VNPay money for a visit whose invoices changed is held with a case', () => {
  it('closes the attempt and hands the IPN to the hold that opens the case', async () => {
    const visit = { id: 'vgp-1', status: 'pending', amount: 120_000, idempotencyKey: 'txn-1' };
    const svc = service({ visit });
    svc.applyVisitVnpay = vi.fn(async () => 'held');
    expect(await svc.handleVisitVnpayIpn(success)).toEqual({ RspCode: '02', Message: 'Order already confirmed' });
    expect(svc.holdLateVnpayPayment).toHaveBeenCalledExactlyOnceWith('visit_group_payment', 'vgp-1', success);
  });

  it('confirms an applied payment without any hold', async () => {
    const svc = service({ visit: { id: 'vgp-1', status: 'pending', amount: 120_000, idempotencyKey: 'txn-1' } });
    svc.applyVisitVnpay = vi.fn(async () => 'applied');
    expect((await svc.handleVisitVnpayIpn(success)).RspCode).toBe('00');
    expect(svc.holdLateVnpayPayment).not.toHaveBeenCalled();
  });
});

describe('FIN-03: a voucher VNPay success for a link already closed as abandoned goes to staff', () => {
  beforeEach(() => vi.mocked(recordSignedVoucherVnpayOutcome).mockReset());

  it('holds a quarantined success on a cancelled solo attempt', async () => {
    vi.mocked(recordSignedVoucherVnpayOutcome).mockResolvedValue({ decision: 'QUARANTINE', providerReference: null, providerPaidAt: null });
    const svc = service({ link: { reservationId: 'r-1', paymentId: 'pay-1' }, payment: { id: 'pay-1', status: PaymentAttemptStatus.CANCELLED } });
    expect((await svc.handleVoucherVnpayIpn('r-1', success)).RspCode).toBe('02');
    expect(svc.holdLateVnpayPayment).toHaveBeenCalledExactlyOnceWith('payment', 'pay-1', success);
  });

  it('holds a quarantined success on a cancelled visit attempt', async () => {
    vi.mocked(recordSignedVoucherVnpayOutcome).mockResolvedValue({ decision: 'QUARANTINE', providerReference: null, providerPaidAt: null });
    const svc = service({ link: { reservationId: 'r-1', visitGroupPaymentId: 'vgp-1' }, visit: { id: 'vgp-1', status: 'cancelled' } });
    await svc.handleVoucherVnpayIpn('r-1', success);
    expect(svc.holdLateVnpayPayment).toHaveBeenCalledExactlyOnceWith('visit_group_payment', 'vgp-1', success);
  });

  it('keeps only the evidence for a failure or an attempt that is still open', async () => {
    vi.mocked(recordSignedVoucherVnpayOutcome).mockResolvedValue({ decision: 'QUARANTINE', providerReference: null, providerPaidAt: null });
    const open = service({ link: { reservationId: 'r-1', paymentId: 'pay-1' }, payment: { id: 'pay-1', status: PaymentAttemptStatus.PENDING } });
    expect((await open.handleVoucherVnpayIpn('r-1', success)).RspCode).toBe('00');
    const failed = service({ link: { reservationId: 'r-1', paymentId: 'pay-1' }, payment: { id: 'pay-1', status: PaymentAttemptStatus.CANCELLED } });
    expect((await failed.handleVoucherVnpayIpn('r-1', { ...success, vnp_ResponseCode: '24', vnp_TransactionStatus: '02' })).RspCode).toBe('00');
    expect(open.holdLateVnpayPayment).not.toHaveBeenCalled();
    expect(failed.holdLateVnpayPayment).not.toHaveBeenCalled();
  });
});
