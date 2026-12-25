import { createHash } from 'node:crypto';
import { ConflictException } from '@nestjs/common';
import { EntityManager } from 'typeorm';
import { PaymentAttemptStatus } from '../../shared/enums';
import { Payment } from '../finance/entities/payment.entity';
import { isAbandonedVnpayAttempt, verifySignature, VNPAY_URL_EXPIRED } from '../finance/vnpay/vnpay.util';
import { VisitGroupPayment } from '../visit-groups/entities/visit-group-payment.entity';
import { VoucherFundingEntry, VoucherPaymentLink } from './entities/voucher-funding.entity';
import { ReservationState } from './voucher.types';
import { evaluateSignedVoucherVnpayCallback, type SignedVoucherVnpayResult } from './voucher-vnpay-evidence';
import { linkCollected } from './voucher-collectible';
import { lockVoucherFundingReservation } from './voucher-funding-lock';

const QUARANTINE: SignedVoucherVnpayResult = Object.freeze({
  decision: 'QUARANTINE', providerReference: null, providerPaidAt: null,
});

/**
 * Persist authenticated provider evidence in the caller's transaction. The
 * reservation lock serializes duplicate IPNs and the append-only ledger makes
 * terminal outcomes durable. This does not mark any Payment or voucher paid.
 */
export async function recordSignedVoucherVnpayOutcome(
  manager: EntityManager,
  reservationId: string,
  query: Record<string, string>,
  merchantCode: string,
  hashSecret: string,
): Promise<SignedVoucherVnpayResult> {
  if (!query || typeof query !== 'object' || !verifySignature(query, hashSecret)) return QUARANTINE;
  if (!manager.queryRunner?.isTransactionActive) {
    throw new ConflictException('Chứng cứ VNPay cần giao dịch cơ sở dữ liệu.');
  }
  const reservation = await lockVoucherFundingReservation(manager, reservationId);
  const link = await manager.findOne(VoucherPaymentLink, {
    where: { reservationId }, lock: { mode: 'pessimistic_write' },
  });
  if (!reservation || !link || link.rail !== 'VNPAY' ||
      link.reservationId !== reservation.id || link.attemptId !== reservation.attemptId ||
      link.customerId !== reservation.customerId || link.scopeId !== reservation.scopeId ||
      !link.providerTxnRef || query.vnp_TxnRef !== link.providerTxnRef ||
      query.vnp_TmnCode !== merchantCode || !merchantCode) return QUARANTINE;
  const pending = await manager.findOne(VoucherFundingEntry, {
    where: { linkId: link.id, kind: 'PROVIDER_PENDING' },
  });
  if (!pending || pending.amountVnd !== 0 || pending.evidenceSha256 !== link.allocationSha256) {
    throw new ConflictException('Bằng chứng khởi tạo thanh toán ưu đãi không nhất quán.');
  }
  const observedAt = new Date((await manager.query('SELECT clock_timestamp() AS now'))[0]?.now);
  if (!Number.isFinite(+observedAt)) return QUARANTINE;
  const digest = createHash('sha256').update(JSON.stringify(
    Object.entries(query).filter(([key]) => key.startsWith('vnp_')).sort(([a], [b]) => a.localeCompare(b)),
  )).digest('hex');
  const entries = await manager.find(VoucherFundingEntry, { where: { linkId: link.id } });
  if (entries.some(entry => entry.kind === 'QUARANTINED')) return QUARANTINE;
  const evaluated = evaluateSignedVoucherVnpayCallback({
    attemptId: link.providerTxnRef,
    customerDueVnd: linkCollected(link),
    reservedAt: reservation.reservedAt,
    expiresAt: reservation.expiresAt,
    initiatedAt: link.providerInitiatedAt,
    merchantCode,
  }, query, hashSecret, observedAt);
  const result = reservation.state === ReservationState.RESERVED ||
    (reservation.state === ReservationState.REDEEMED && evaluated.decision === 'SETTLE')
    ? evaluated : QUARANTINE;
  const terminal = entries.find(entry => entry.kind === 'PROVIDER_PAID' || entry.kind === 'PROVIDER_FAILED');
  if (!terminal && result.decision === 'KEEP_PENDING') return result;
  if (terminal && terminal.evidenceSha256 === digest &&
      ((terminal.kind === 'PROVIDER_PAID' && result.decision === 'SETTLE') ||
       (terminal.kind === 'PROVIDER_FAILED' && result.decision === 'RELEASE'))) {
    return result;
  }
  const decision = terminal ? 'QUARANTINE' : result.decision;
  const kind = decision === 'SETTLE' ? 'PROVIDER_PAID' :
    decision === 'RELEASE' ? 'PROVIDER_FAILED' : 'QUARANTINED';
  await manager.save(VoucherFundingEntry, manager.create(VoucherFundingEntry, {
    linkId: link.id, invoiceId: null, kind, amountVnd: 0,
    idempotencyKey: `VOUCHER_VNPAY:${link.id}:${digest}`,
    providerReference: decision === 'RELEASE' ? null : evaluated.providerReference,
    providerPaidAt: decision === 'RELEASE' ? null : evaluated.providerPaidAt,
    evidenceSha256: digest,
    walletTransactionId: null, customerWalletTransactionId: null, refundSourceId: null,
  }));
  return decision === 'QUARANTINE' ? { decision, providerReference: evaluated.providerReference,
    providerPaidAt: evaluated.providerPaidAt } : result;
}

/** Unknown, in-flight, paid, or contradictory evidence always keeps the slot. */
export async function canReleaseVoucherReservation(
  manager: EntityManager,
  reservationId: string,
): Promise<boolean> {
  const reservation = await lockVoucherFundingReservation(manager, reservationId);
  if (!reservation || reservation.state !== ReservationState.RESERVED) return false;
  const link = await manager.findOne(VoucherPaymentLink, { where: { reservationId } });
  if (!link || link.rail !== 'VNPAY' || link.reservationId !== reservation.id ||
      link.attemptId !== reservation.attemptId || link.customerId !== reservation.customerId ||
      link.scopeId !== reservation.scopeId || !link.providerTxnRef ||
      !Number.isSafeInteger(linkCollected(link)) || linkCollected(link) <= 0) return false;
  const entries = await manager.find(VoucherFundingEntry, { where: { linkId: link.id } });
  const pending = entries.filter(entry => entry.kind === 'PROVIDER_PENDING');
  const failed = entries.filter(entry => entry.kind === 'PROVIDER_FAILED');
  if (pending.length !== 1 || pending[0].amountVnd !== 0 ||
      pending[0].evidenceSha256 !== link.allocationSha256 ||
      failed.length !== 1 || failed[0].amountVnd !== 0 ||
      !failed[0].evidenceSha256 ||
      entries.some(entry => entry.kind === 'PROVIDER_PAID' || entry.kind === 'QUARANTINED')) return false;
  if (link.paymentId && !link.visitGroupPaymentId) {
    const payment = await manager.findOne(Payment, {
      where: { id: link.paymentId }, lock: { mode: 'pessimistic_read' },
    });
    return !!payment && payment.provider === 'vnpay' &&
      payment.requestedByUserId === reservation.customerId &&
      payment.idempotencyKey === link.providerTxnRef &&
      Number(payment.amount) === linkCollected(link) &&
      [PaymentAttemptStatus.FAILED, PaymentAttemptStatus.CANCELLED].includes(payment.status);
  }
  if (link.visitGroupPaymentId && !link.paymentId) {
    const payment = await manager.findOne(VisitGroupPayment, {
      where: { id: link.visitGroupPaymentId }, lock: { mode: 'pessimistic_read' },
    });
    return !!payment && payment.rail === 'vnpay' &&
      payment.visitGroupId === reservation.scopeId &&
      payment.requestedByUserId === reservation.customerId &&
      payment.idempotencyKey === link.providerTxnRef &&
      Number(payment.amount) === linkCollected(link) &&
      ['failed', 'cancelled'].includes(payment.status);
  }
  return false;
}

export interface AbandonedVoucherVnpay {
  readonly attemptKind: 'payment' | 'visit_group_payment';
  readonly attemptId: string;
  readonly expiresAt: Date;
}

/**
 * FIN-03: VNPay sends no IPN for a link the customer opened and walked away from, so the hold
 * never got its PROVIDER_FAILED and the order could not be paid any way. VNPay refuses payment
 * after vnp_ExpireDate (the attempt's expiresAt), so once the attempt is past that plus
 * VNPAY_EXPIRY_GRACE_MS it is closed as cancelled VNPAY_URL_EXPIRED, exactly like an attempt
 * without voucher, and PROVIDER_FAILED is recorded with the local expiry as evidence; the
 * reservation can then be released by the normal expiry. A signed success that still arrives is
 * quarantined by recordSignedVoucherVnpayOutcome and held for staff with a support case.
 * Runs in the caller's transaction; anything inconsistent or already terminal is left alone.
 */
export async function closeAbandonedVoucherVnpay(
  manager: EntityManager,
  reservationId: string,
  now: Date,
): Promise<AbandonedVoucherVnpay | null> {
  if (!manager.queryRunner?.isTransactionActive) return null;
  const reservation = await lockVoucherFundingReservation(manager, reservationId);
  if (!reservation || reservation.state !== ReservationState.RESERVED) return null;
  const link = await manager.findOne(VoucherPaymentLink, {
    where: { reservationId }, lock: { mode: 'pessimistic_write' },
  });
  if (!link || link.rail !== 'VNPAY' || link.attemptId !== reservation.attemptId ||
      link.customerId !== reservation.customerId || !link.providerTxnRef) return null;
  const entries = await manager.find(VoucherFundingEntry, { where: { linkId: link.id } });
  const pending = entries.filter(entry => entry.kind === 'PROVIDER_PENDING');
  if (pending.length !== 1 || pending[0].evidenceSha256 !== link.allocationSha256 ||
      entries.some(entry => ['PROVIDER_PAID', 'PROVIDER_FAILED', 'QUARANTINED'].includes(entry.kind))) return null;
  let closed: AbandonedVoucherVnpay;
  if (link.paymentId && !link.visitGroupPaymentId) {
    const payment = await manager.findOne(Payment, { where: { id: link.paymentId }, lock: { mode: 'pessimistic_write' } });
    if (!payment || payment.provider !== 'vnpay' || payment.idempotencyKey !== link.providerTxnRef ||
        payment.status !== PaymentAttemptStatus.PENDING || !isAbandonedVnpayAttempt(payment.expiresAt, now)) return null;
    payment.status = PaymentAttemptStatus.CANCELLED;
    payment.failureCode = VNPAY_URL_EXPIRED;
    await manager.save(Payment, payment);
    closed = { attemptKind: 'payment', attemptId: payment.id, expiresAt: new Date(payment.expiresAt!) };
  } else if (link.visitGroupPaymentId && !link.paymentId) {
    const payment = await manager.findOne(VisitGroupPayment, { where: { id: link.visitGroupPaymentId }, lock: { mode: 'pessimistic_write' } });
    if (!payment || payment.rail !== 'vnpay' || payment.idempotencyKey !== link.providerTxnRef ||
        payment.status !== 'pending' || !isAbandonedVnpayAttempt(payment.expiresAt, now)) return null;
    payment.status = 'cancelled';
    payment.failureCode = VNPAY_URL_EXPIRED;
    await manager.save(VisitGroupPayment, payment);
    closed = { attemptKind: 'visit_group_payment', attemptId: payment.id, expiresAt: new Date(payment.expiresAt!) };
  } else return null;
  const digest = createHash('sha256').update(JSON.stringify(
    [VNPAY_URL_EXPIRED, link.providerTxnRef, closed.expiresAt.toISOString()],
  )).digest('hex');
  await manager.save(VoucherFundingEntry, manager.create(VoucherFundingEntry, {
    linkId: link.id, invoiceId: null, kind: 'PROVIDER_FAILED', amountVnd: 0,
    idempotencyKey: `VOUCHER_VNPAY_EXPIRED:${link.id}`,
    providerReference: null, providerPaidAt: null, evidenceSha256: digest,
    walletTransactionId: null, customerWalletTransactionId: null, refundSourceId: null,
  }));
  return closed;
}
