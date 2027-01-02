import { CustomerWalletService } from '../customer-wallet/customer-wallet.service';
import { User } from '../users/entities/user.entity';
import { BadRequestException, forwardRef, Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { vnDayRange } from '../../shared/utils/vn-time';
import { HttpService } from '@nestjs/axios';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { randomUUID } from 'crypto';
import { firstValueFrom, timeout } from 'rxjs';
import { DataSource, EntityManager, In, IsNull, Not, Repository } from 'typeorm';
import { BusinessException } from '../../common/exceptions/business.exception';
import { ErrorCodes } from '../../shared/constants';
import {
  CashSettlementStatus,
  CommissionDueStatus,
  PaymentAttemptStatus,
  PaymentMode,
  PaymentPurpose,
  PaymentStatus,
  PlatformDueStatus,
  Role,
  ServiceOrderStatus,
  SupportCaseType,
} from '../../shared/enums';
import { BusinessConfigService } from '../system-config/business-config.service';
import { AuditLogService } from '../audit-log/audit-log.service';
import { Booking } from '../bookings/entities/booking.entity';
import { TechnicianAssignment } from '../service-orders/entities/technician-assignment.entity';
import { CashSettlement } from '../service-orders/entities/cash-settlement.entity';
import { CommissionDue } from '../service-orders/entities/commission-due.entity';
import { Invoice } from '../service-orders/entities/invoice.entity';
import { readInvoiceFinancialSnapshot } from './invoice-financial-snapshot';
import { ServiceOrder } from '../service-orders/entities/service-order.entity';
import { ServiceOrderStateMachine } from '../service-orders/service-order-state-machine';
import { OrderStatusHistory } from '../service-orders/entities/order-status-history.entity';
import { isCompletionHeld } from '../support-cases/completion-hold';
import { isSafetyPaused } from '../support-cases/safety-pause';
import { hasOnsiteInterruption } from '../service-orders/onsite-interruption';
import { assertPartRecordsComplete } from '../service-orders/part-records';
import { applyOrderCompletionEffects } from '../service-orders/order-completion-effects';
import { Payment } from './entities/payment.entity';
import { CashPaymentIntent, type CashIntentScope } from './entities/cash-payment-intent.entity';
import { assertCashReceiptMatchesIntent, type CashIntentAllocation } from './cash-intent-policy';
import { PlatformDue } from './entities/platform-due.entity';
import {
  CashSettlementConfirmationDto,
  CashSettlementDeclarationDto,
  CommissionDueResponseDto,
  InitiatePaymentDto,
  InvoiceResponseDto,
  PaymentResponseDto,
  PlatformDueQueryDto,
  PlatformDueResponseDto,
  VoucherCashReservationResponseDto,
  toCashSettlementResponse,
  toCommissionDueResponse,
  toInvoiceResponse,
  toPaymentResponse,
  toPlatformDueResponse,
} from './dto';
import { PaymentVerificationPort, PAYMENT_VERIFICATION_PORT } from './payment-verification.port';
import { SupportCasesService } from '../support-cases/support-cases.service';
import {
  buildPaymentUrl, buildQueryDrRequest, isAbandonedVnpayAttempt, verifyQueryDrResponse, verifySignature, vnpayExpiry, withWebOrigin,
  VNPAY_EXPIRY_GRACE_MS, VNPAY_PAID_AFTER_EXPIRY, VNPAY_URL_EXPIRED, VNPAY_PAID_AFTER_CLOSE, VNPAY_LINK_OPEN_MESSAGE,
  isHeldVnpayCode, reusableVnpayAttempt, vnpayLinkStillPayable,
} from './vnpay/vnpay.util';
import { loadVisitCharge, sameAllocations, type VisitCharge } from './visit-charge';
import { inspectionInvoiceBasis, isPayableInspectionInvoice } from './inspection-invoice-guard';
import { inspectionFeeBasis, issueInspectionInvoice, type InspectionFeeBasis } from './inspection-fee';
import { VisitGroup } from '../visit-groups/entities/visit-group.entity';
import { VisitGroupItem } from '../visit-groups/entities/visit-group-item.entity';
import { VisitGroupPayment } from '../visit-groups/entities/visit-group-payment.entity';
import { Notification } from '../notifications/entities/notification.entity';
import { SettlementService } from '../wallet/settlement.service';
import { WalletService } from '../wallet/wallet.service';
import { AuditLog } from '../audit-log/entities/audit-log.entity';
import { Quotation } from '../quotations/entities/quotation.entity';
import { AdditionalCostRequest } from '../service-orders/entities/additional-cost-request.entity';
import { InvoiceItem } from '../service-orders/entities/invoice-item.entity';
import { RepairEvidence } from '../service-orders/entities/repair-evidence.entity';
import { AdditionalCostStatus, CostItemType, EvidenceType, InvoiceKind, PartSource, QuotationStatus, ServicePricingMode } from '../../shared/enums';
import { NoChargeInvoiceResponseDto } from './dto';
import { bindVoucherPaymentLink } from '../vouchers/voucher-payment-link';
import { VoucherPaymentLink, type VoucherFundingRail, type VoucherFundingScopeKind } from '../vouchers/entities/voucher-funding.entity';
import { ReservationState } from '../vouchers/voucher.types';
import { VoucherReservation } from '../vouchers/entities/voucher.entity';
import { loadVoucherPreviewInvoices } from '../vouchers/voucher-checkout-preview';
import { allocateVoucherFunding, type VoucherFundingAllocation } from '../vouchers/voucher-funding-allocation';
import { lockVoucherFundingReservation } from '../vouchers/voucher-funding-lock';
import { commitVerifiedVoucherFunding } from '../vouchers/voucher-settlement-evidence';
import { VouchersService } from '../vouchers/vouchers.service';
import { allocateFundedVisitCharge } from './visit-charge';
import { recordSignedVoucherVnpayOutcome } from '../vouchers/voucher-provider-ledger';
import { commitConfirmedCashVoucherFunding } from '../vouchers/voucher-cash-credit';
import { assertVoucherFundingSchemaReady } from '../vouchers/voucher-funding-readiness';
import { collectibleAfterVoucher, heldByLink, linkCollected, linkCollection } from '../vouchers/voucher-collectible';
import { appliedTo, applyGuarantee, collectible, guaranteeOf, lockGuaranteeCustomer, settleEndedGuarantee, visitScope, type Collectible, type GuaranteeSettler } from '../booking-guarantee/booking-guarantee';

export interface FinanceActor {
  id: string;
  role: string;
}

/** A voucher quote whose amounts due are already net of the booking guarantee `held` pays with. */
export type VoucherRailQuote = VoucherFundingAllocation & { held?: Collectible['held'] };

const GUARANTEE_COVERS_ALL = 'Khoản đảm bảo đã chi trả đủ hóa đơn này. Hệ thống đang ghi nhận, bạn không cần thanh toán thêm.';

@Injectable()
export class FinanceService implements GuaranteeSettler {
  private readonly logger = new Logger(FinanceService.name);

  private cashFirstEnabled(): boolean {
    return this.config?.get<string>('CASH_FIRST_ENABLED') === 'true';
  }

  isCashFirstEnabled(): boolean {
    return this.cashFirstEnabled();
  }

  private legacyCashCompatibilityEnabled(): boolean {
    return this.config?.get<string>('CASH_LEGACY_COMPAT_ENABLED') === 'true';
  }

  /** Called only after the same invoice/VisitGroup locks used by new intent creation. */
  private async assertLegacyCashCompatibility(manager: EntityManager, scopeKind: CashIntentScope, scopeId: string): Promise<void> {
    if (!this.cashFirstEnabled()) return;
    if (!this.legacyCashCompatibilityEnabled()) {
      throw new BusinessException(ErrorCodes.CONFLICT, 'Vui lòng chờ khách chọn tiền mặt trước khi xác nhận đã nhận.');
    }
    await this.assertNoActiveCashIntent(manager, scopeKind, scopeId);
  }

  async assertFundedCollectionReady(): Promise<void> {
    if (!this.vouchersService || !this.walletService ||
        !this.customerWalletService || !this.settlementService) {
      throw new BusinessException(ErrorCodes.PAYMENT_PROVIDER_UNAVAILABLE,
        'Thanh toán ưu đãi chưa sẵn sàng, vui lòng thử lại sau.');
    }
    await assertVoucherFundingSchemaReady(this.dataSource);
  }

  /** Legacy payment routes also run before the additive F4 schema exists.
   * Missing ONLY the new funding table means there cannot be a funded link.
   * Do not hide any other database failure or weaken funded route readiness. */
  private async findOptionalVoucherPaymentLink(where: { paymentId?: string; cashSettlementId?: string; visitGroupPaymentId?: string }): Promise<VoucherPaymentLink | null> {
    try {
      return await this.dataSource.getRepository(VoucherPaymentLink).findOne({ where });
    } catch (error) {
      const db = error as { driverError?: { code?: string; message?: string }; code?: string; message?: string };
      const code = db.driverError?.code ?? db.code;
      const message = db.driverError?.message ?? db.message ?? '';
      if (code === '42P01' && /relation ["']?[^"'\s]*voucher_payment_links["']? does not exist/i.test(message)) return null;
      throw error;
    }
  }
  /** Caller holds the scope's invoice locks, shared with Apply/checkout. */
  private async assertLegacyCollectionAllowed(manager: EntityManager, scopeId: string): Promise<void> {
    // A hold past its 15 minutes (and with no payment in flight) must not block the order; nothing else releases it.
    await this.vouchersService?.expireOverdueForScope(manager, scopeId);
    const held = await manager.findOne(VoucherReservation, {
      where: { scopeId, state: ReservationState.RESERVED },
    });
    if (held) {
      throw new BusinessException(ErrorCodes.VOUCHER_HOLD_ACTIVE,
        'Đơn đang áp dụng ưu đãi. Vui lòng tiếp tục thanh toán ưu đãi hoặc hủy áp dụng trước.');
    }
  }

  /** New initiation only; existing cash/provider confirmation keeps its original guards. */
  /** The customer reopened the handover: the invoice on file is about to be reissued, so paying it would strand the order. */
  private async assertNotAwaitingHandoverUpdate(manager: EntityManager, orderId: string): Promise<void> {
    const order = await manager.findOne(ServiceOrder, { where: { id: orderId } });
    if (order?.handoverUpdateRequestedAt && !order.completionRequestedAt) {
      throw new BusinessException(ErrorCodes.CONFLICT, 'Đơn đang chờ kỹ thuật viên cập nhật linh kiện. Bạn thanh toán sau khi có bàn giao mới.');
    }
  }

  private async assertNewCollectionAllowed(manager: EntityManager, scopeId: string, scopeKind: CashIntentScope = 'SOLO'): Promise<void> {
    if (scopeKind === 'SOLO') await this.assertNotAwaitingHandoverUpdate(manager, scopeId);
    await this.assertNoStoppedCollection(manager, scopeId, scopeKind);
    await this.assertLegacyCollectionAllowed(manager, scopeId);
  }

  private async assertNoStoppedCollection(manager: EntityManager, scopeId: string, scopeKind: CashIntentScope = 'SOLO'): Promise<void> {
    // Group callers already hold the group lock. Reuse T8's locked invoice/child
    // exposure proof: an unbilled stopped child must not block successful siblings.
    const held = scopeKind === 'VISIT_GROUP'
      ? (await loadVisitCharge(manager, scopeId, true)).financialFollowupRequired
      : await hasOnsiteInterruption(manager, scopeId);
    if (held) {
      throw new BusinessException(ErrorCodes.CONFLICT, 'Công việc đã gián đoạn. Không tạo khoản thu mới; nghĩa vụ cũ cần FixHome đối soát.');
    }
  }

  private async assertNoActiveCashIntent(manager: EntityManager, scopeKind: CashIntentScope, scopeId: string): Promise<void> {
    if (!this.cashFirstEnabled()) return;
    if (await manager.findOne(CashPaymentIntent, { where: { scopeKind, scopeId, status: 'pending' } })) {
      throw new BusinessException(ErrorCodes.CONFLICT, 'Khách đã chọn tiền mặt. Vui lòng hủy lựa chọn đó trước khi đổi phương thức.');
    }
  }

  /**
   * FIN-01: a VNPay link still inside its time (or its IPN grace) can still take the customer's
   * money. While one is open no other rail may pay the same invoices, otherwise the customer could
   * be charged twice. Links past expiry + grace are closed first, exactly as cash intents do.
   */
  private async assertNoLiveVnpayAttempt(manager: EntityManager, invoiceIds: string[], visitGroupId: string | null,
    actor: FinanceActor): Promise<void> {
    // An attempt with no stored expiry predates vnp_ExpireDate (before 01/11/2026) and can no longer be paid.
    const anyOpen = async () => (invoiceIds.length > 0 && await manager.exists(Payment, { where: {
      invoiceId: In(invoiceIds), purpose: PaymentPurpose.INVOICE, provider: 'vnpay', status: PaymentAttemptStatus.PENDING,
      expiresAt: Not(IsNull()),
    } })) || (!!visitGroupId && await manager.exists(VisitGroupPayment, { where: {
      visitGroupId, rail: 'vnpay', status: 'pending', expiresAt: Not(IsNull()),
    } }));
    // One cheap read in the usual case; the expiry sweep only runs when a link is actually open.
    if (!await anyOpen()) return;
    await this.closeAbandonedVnpayAttempts(manager, invoiceIds, actor);
    if (visitGroupId) await this.closeAbandonedVisitVnpayAttempts(manager, visitGroupId, actor);
    if (await anyOpen()) throw new BusinessException(ErrorCodes.CONFLICT, VNPAY_LINK_OPEN_MESSAGE);
  }

  /** Invoice ids of one order, for the VNPay guard of a cash declaration. */
  private async orderInvoiceIds(manager: EntityManager, orderId: string): Promise<string[]> {
    return (await manager.find(Invoice, { where: { serviceOrderId: orderId }, select: { id: true } })).map(row => row.id);
  }

  /** A customer selection is durable, but it never proves that physical cash changed hands. */
  async createCashIntent(scopeKind: CashIntentScope, scopeId: string,
    input: { commandId: string; voucherReservationId?: string }, actor: FinanceActor): Promise<CashPaymentIntent> {
    if (!this.cashFirstEnabled()) {
      throw new BusinessException(ErrorCodes.CONFLICT, 'Thanh toán tiền mặt theo bước mới chưa được mở.');
    }
    if (actor.role !== Role.CUSTOMER) {
      throw new BusinessException(ErrorCodes.OWNERSHIP_DENIED, 'Chỉ khách hàng được chọn thanh toán tiền mặt.');
    }
    if (input.voucherReservationId) await this.assertFundedCollectionReady();
    const replay = await this.dataSource.getRepository(CashPaymentIntent).findOne({
      where: { customerId: actor.id, commandId: input.commandId },
    });
    if (replay) {
      if (replay.scopeKind === scopeKind && replay.scopeId === scopeId &&
          replay.voucherReservationId === (input.voucherReservationId ?? null)) {
        await this.assertCashIntentReplayShippingAllowed(replay);
        return replay;
      }
      throw new BusinessException(ErrorCodes.CONFLICT, 'Mã thao tác đã được dùng.');
    }
    return this.dataSource.transaction(async manager => {
      await lockGuaranteeCustomer(manager, scopeKind === 'SOLO' ? { serviceOrderId: scopeId } : { visitGroupId: scopeId });
      let customerId: string;
      let technicianId: string;
      let gross: number;
      let due: number;
      let allocations: CashIntentAllocation[];
      let orderCode: string | null = null;
      if (scopeKind === 'SOLO') {
        const reference = await manager.findOneBy(Invoice, { serviceOrderId: scopeId });
        if (!reference) throw new BusinessException(ErrorCodes.NOT_FOUND, 'Không tìm thấy hóa đơn.');
        const quote = input.voucherReservationId ? await this.quoteVoucherRail(manager, {
          reservationId: input.voucherReservationId, customerId: actor.id, scopeId,
          scopeKind, rail: 'CASH', invoiceId: reference.id,
        }) : null;
        const invoice = await manager.findOne(Invoice, { where: { id: reference.id }, lock: { mode: 'pessimistic_write' } });
        const order = await manager.findOne(ServiceOrder, { where: { id: scopeId }, lock: { mode: 'pessimistic_write' } });
        const booking = order && await manager.findOne(Booking, { where: { id: order.bookingId } });
        if (!invoice || !order || !booking || booking.customerId !== actor.id || booking.visitGroupId ||
            invoice.serviceOrderId !== scopeId) {
          throw new BusinessException(ErrorCodes.OWNERSHIP_DENIED, 'Không tìm thấy đơn sửa chữa.');
        }
        await this.assertNoStoppedCollection(manager, scopeId, scopeKind);
        orderCode = order.code ?? null;
        const assignment = await manager.findOne(TechnicianAssignment, { where: { serviceOrderId: scopeId, isActive: true } });
        if (!assignment || !order.completionRequestedAt ||
            ![ServiceOrderStatus.UNDER_REPAIR, ServiceOrderStatus.COMPLETED].includes(order.status) ||
            invoice.paymentStatus === PaymentStatus.PAID || await isCompletionHeld(manager, scopeId)) {
          throw new BusinessException(ErrorCodes.CONFLICT, 'Đơn chưa sẵn sàng thanh toán tiền mặt.');
        }
        customerId = booking.customerId;
        technicianId = assignment.technicianId;
        gross = this.requireWholeVnd(invoice.grandTotal, 'Invoice amount');
        due = quote?.total.customerDueVnd ?? (await this.dueForInvoice(manager, booking, invoice)).dueVnd;
        if (quote && quote.total.originalGrossVnd !== gross) {
          throw new BusinessException(ErrorCodes.CONFLICT, 'Hóa đơn đã thay đổi.');
        }
        allocations = [{ invoiceId: invoice.id, serviceOrderId: scopeId, originalGrossVnd: gross, customerDueVnd: due }];
        if (await manager.findOne(CashSettlement, { where: { serviceOrderId: scopeId } })) {
          throw new BusinessException(ErrorCodes.CONFLICT, 'Đơn đã có khai báo tiền mặt cần được xử lý trước.');
        }
      } else {
        const reference = await manager.findOneBy(VisitGroup, { id: scopeId });
        if (!reference || reference.customerId !== actor.id) {
          throw new BusinessException(ErrorCodes.OWNERSHIP_DENIED, 'Không tìm thấy lượt sửa.');
        }
        const quote = input.voucherReservationId ? await this.quoteVoucherRail(manager, {
          reservationId: input.voucherReservationId, customerId: actor.id, scopeId,
          scopeKind, rail: 'CASH',
        }) : null;
        await this.visitAccess(manager, scopeId, actor, true);
        await this.assertNoStoppedCollection(manager, scopeId, scopeKind);
        const charge = await this.readyVisitCharge(manager, scopeId);
        const funded = quote ? allocateFundedVisitCharge(charge, quote) : null;
        gross = charge.total;
        const share = funded ? null : await this.dueForVisit(manager, scopeId, charge);
        due = funded?.customerDue ?? share!.dueVnd;
        allocations = charge.allocations.map(item => ({
          invoiceId: item.invoiceId, serviceOrderId: item.serviceOrderId,
          originalGrossVnd: item.amount,
          customerDueVnd: (funded ?? share!).allocations.find(a => a.invoiceId === item.invoiceId)?.amount ?? item.amount,
        }));
        customerId = reference.customerId;
        const assignments: string[] = [];
        for (const item of allocations) {
          const order = await manager.findOne(ServiceOrder, { where: { id: item.serviceOrderId } });
          const booking = order && await manager.findOne(Booking, { where: { id: order.bookingId } });
          const assignment = await manager.findOne(TechnicianAssignment, { where: { serviceOrderId: item.serviceOrderId, isActive: true } });
          if (!order || !booking || booking.visitGroupId !== scopeId || booking.customerId !== actor.id ||
              !order.completionRequestedAt || !assignment || await isCompletionHeld(manager, item.serviceOrderId) ||
              await manager.findOne(CashSettlement, { where: { serviceOrderId: item.serviceOrderId } })) {
            throw new BusinessException(ErrorCodes.CONFLICT, 'Lượt sửa chưa sẵn sàng thanh toán tiền mặt.');
          }
          assignments.push(assignment.technicianId);
        }
        if (!assignments.length || assignments.some(id => id !== assignments[0])) {
          throw new BusinessException(ErrorCodes.CONFLICT, 'Kỹ thuật viên của lượt sửa không nhất quán.');
        }
        technicianId = assignments[0];
        await this.closeAbandonedVisitVnpayAttempts(manager, scopeId, actor);
        const previous = await manager.find(VisitGroupPayment, { where: { visitGroupId: scopeId } });
        if (previous.some(row => row.rail === 'cash' || row.status === 'verified' || row.status === 'pending')) {
          throw new BusinessException(ErrorCodes.CONFLICT, 'Lượt sửa có thanh toán đang xử lý.');
        }
      }
      if (due <= 0 && gross > 0 && !input.voucherReservationId) throw new BusinessException(ErrorCodes.CONFLICT, GUARANTEE_COVERS_ALL);
      if (due <= 0 || gross <= 0 || !Number.isSafeInteger(due) || !Number.isSafeInteger(gross)) {
        throw new BusinessException(ErrorCodes.VALIDATION_FAILED, 'Khoản 0 ₫ dùng bước xác nhận miễn phí.');
      }
      if (!input.voucherReservationId) await this.assertLegacyCollectionAllowed(manager, scopeId);
      const invoiceIds = allocations.map(item => item.invoiceId);
      await this.closeAbandonedVnpayAttempts(manager, invoiceIds, actor);
      const attempts = await manager.find(Payment, { where: { invoiceId: In(invoiceIds), purpose: PaymentPurpose.INVOICE } });
      if (attempts.some(row => row.status === PaymentAttemptStatus.PENDING || row.status === PaymentAttemptStatus.VERIFIED)) {
        throw new BusinessException(ErrorCodes.CONFLICT, 'Có giao dịch thanh toán đang xử lý. Vui lòng kiểm tra lại.');
      }
      if (input.voucherReservationId && await manager.findOne(VoucherPaymentLink, { where: { reservationId: input.voucherReservationId } })) {
        throw new BusinessException(ErrorCodes.CONFLICT, 'Ưu đãi đã có thanh toán đang xử lý.');
      }
      const previous = await manager.findOne(CashPaymentIntent, {
        where: { scopeKind, scopeId, status: 'pending' }, lock: { mode: 'pessimistic_write' },
      });
      if (previous) {
        if (previous.customerId === actor.id && previous.commandId === input.commandId &&
            previous.voucherReservationId === (input.voucherReservationId ?? null)) return previous;
        throw new BusinessException(ErrorCodes.CONFLICT, 'Đã chọn thanh toán tiền mặt cho đơn này.');
      }
      const reused = await manager.findOne(CashPaymentIntent, { where: { customerId: actor.id, commandId: input.commandId } });
      if (reused) throw new BusinessException(ErrorCodes.CONFLICT, 'Mã thao tác đã được dùng.');
      const intent = await manager.save(CashPaymentIntent, manager.create(CashPaymentIntent, {
        scopeKind, scopeId, customerId, technicianId, status: 'pending', grossVnd: gross,
        customerDueVnd: due, allocations, voucherReservationId: input.voucherReservationId ?? null,
        commandId: input.commandId, receiptCommandId: null, cancelCommandId: null, receivedAmountVnd: null,
        receiptEvidenceUrl: null, receivedAt: null, cashSettlementId: null, visitGroupPaymentId: null,
      }));
      await this.auditLogService.logWithManager(manager, { actorUserId: actor.id, actorRole: actor.role,
        action: 'CASH_INTENT_CREATED', resourceType: 'cash_payment_intent', resourceId: intent.id,
        after: { scopeKind, scopeId, amount: due, voucherReservationId: input.voucherReservationId ?? null } });
      await manager.insert(Notification, { userId: technicianId,
        title: 'Khách đã chọn thanh toán tiền mặt',
        message: `${cashIntentScopeLabel(scopeKind, orderCode)}: khách đã chọn trả ${due.toLocaleString('vi-VN')} ₫ bằng tiền mặt. Chỉ xác nhận sau khi đã thực nhận đủ tiền.`,
        type: 'CASH_INTENT_CREATED', referenceType: scopeKind, referenceId: scopeId, isRead: false });
      return intent;
    });
  }

  /** The only new cash-to-PAID path: a current technician acknowledges actual receipt. */
  async receiveCashIntent(scopeKind: CashIntentScope, scopeId: string,
    input: { intentId: string; commandId: string; receivedAmountVnd: number; receiptEvidenceUrl?: string },
    actor: FinanceActor): Promise<CashPaymentIntent> {
    if (!this.cashFirstEnabled()) {
      throw new BusinessException(ErrorCodes.CONFLICT, 'Thanh toán tiền mặt theo bước mới chưa được mở.');
    }
    if (actor.role !== Role.TECHNICIAN) {
      throw new BusinessException(ErrorCodes.OWNERSHIP_DENIED, 'Chỉ kỹ thuật viên phụ trách được xác nhận đã nhận tiền.');
    }
    const sameReplay = (intent: CashPaymentIntent) => intent.status === 'received' &&
      intent.scopeKind === scopeKind && intent.scopeId === scopeId &&
      intent.technicianId === actor.id && intent.receiptCommandId === input.commandId &&
      Number(intent.receivedAmountVnd) === input.receivedAmountVnd &&
      (intent.receiptEvidenceUrl ?? null) === (input.receiptEvidenceUrl ?? null);
    const reference = await this.dataSource.getRepository(CashPaymentIntent).findOneBy({ id: input.intentId });
    if (!reference || reference.scopeKind !== scopeKind || reference.scopeId !== scopeId ||
        reference.technicianId !== actor.id) {
      throw new BusinessException(ErrorCodes.OWNERSHIP_DENIED, 'Không tìm thấy yêu cầu tiền mặt.');
    }
    if (sameReplay(reference)) {
      await this.assertCashIntentReplayShippingAllowed(reference);
      return reference;
    }
    if (reference.status !== 'pending') throw new BusinessException(ErrorCodes.CONFLICT, 'Yêu cầu tiền mặt không còn chờ nhận.');
    if (reference.voucherReservationId) await this.assertFundedCollectionReady();
    try {
      return await this.dataSource.transaction(async manager => {
        await lockGuaranteeCustomer(manager, scopeKind === 'SOLO' ? { serviceOrderId: scopeId } : { visitGroupId: scopeId });
        // Voucher rails take campaign and reservation locks before invoice locks.
        const quote = reference.voucherReservationId ? await this.quoteVoucherRail(manager, {
          reservationId: reference.voucherReservationId, customerId: reference.customerId,
          scopeId, scopeKind, rail: 'CASH',
          invoiceId: scopeKind === 'SOLO' ? reference.allocations[0]?.invoiceId : undefined,
        }) : null;
        let allocations: CashIntentAllocation[];
        let held: Collectible['held'] = quote?.held ?? null;
        let group: VisitGroup | null = null;
        if (scopeKind === 'SOLO') {
          const invoice = await manager.findOne(Invoice, { where: { id: reference.allocations[0]?.invoiceId }, lock: { mode: 'pessimistic_write' } });
          const order = await manager.findOne(ServiceOrder, { where: { id: scopeId }, lock: { mode: 'pessimistic_write' } });
          const booking = order && await manager.findOne(Booking, { where: { id: order.bookingId } });
          const assignment = order && await manager.findOne(TechnicianAssignment, { where: {
            serviceOrderId: scopeId, technicianId: actor.id, isActive: true,
          } });
          if (!invoice || !order || !booking || booking.customerId !== reference.customerId || booking.visitGroupId ||
              invoice.serviceOrderId !== scopeId || !assignment || !order.completionRequestedAt ||
              ![ServiceOrderStatus.UNDER_REPAIR, ServiceOrderStatus.COMPLETED].includes(order.status) ||
              invoice.paymentStatus === PaymentStatus.PAID || await isCompletionHeld(manager, scopeId)) {
            throw new BusinessException(ErrorCodes.CONFLICT, 'Đơn hoặc kỹ thuật viên đã thay đổi.');
          }
          const gross = this.requireWholeVnd(invoice.grandTotal, 'Invoice amount');
          const share = quote ? null : await this.dueForInvoice(manager, booking, invoice);
          held ??= share?.held ?? null;
          allocations = [{ invoiceId: invoice.id, serviceOrderId: scopeId,
            originalGrossVnd: gross, customerDueVnd: quote?.total.customerDueVnd ?? share!.dueVnd }];
        } else {
          group = await this.visitAccess(manager, scopeId, actor, true);
          if (group.customerId !== reference.customerId) {
            throw new BusinessException(ErrorCodes.CONFLICT, 'Chủ lượt sửa đã thay đổi.');
          }
          const charge = await this.readyVisitCharge(manager, scopeId);
          const share = quote ? null : await this.dueForVisit(manager, scopeId, charge);
          held ??= share?.held ?? null;
          const funded = quote ? allocateFundedVisitCharge(charge, quote) : share!;
          allocations = charge.allocations.map(item => ({ invoiceId: item.invoiceId,
            serviceOrderId: item.serviceOrderId, originalGrossVnd: item.amount,
            customerDueVnd: funded.allocations.find(a => a.invoiceId === item.invoiceId)?.amount ?? item.amount }));
        }
        const intent = await manager.findOne(CashPaymentIntent, { where: { id: input.intentId }, lock: { mode: 'pessimistic_write' } });
        if (!intent || intent.scopeKind !== scopeKind || intent.scopeId !== scopeId ||
            intent.customerId !== reference.customerId) {
          throw new BusinessException(ErrorCodes.OWNERSHIP_DENIED, 'Không tìm thấy yêu cầu tiền mặt.');
        }
        if (sameReplay(intent)) return intent;
        if (intent.status !== 'pending') throw new BusinessException(ErrorCodes.CONFLICT, 'Yêu cầu tiền mặt không còn chờ nhận.');
        assertCashReceiptMatchesIntent(intent, actor.id, input.receivedAmountVnd, allocations);
        if (!intent.voucherReservationId) await this.assertLegacyCollectionAllowed(manager, scopeId);
        const invoiceIds = allocations.map(item => item.invoiceId);
        await this.closeAbandonedVnpayAttempts(manager, invoiceIds, actor);
        const attempts = await manager.find(Payment, { where: { invoiceId: In(invoiceIds), purpose: PaymentPurpose.INVOICE } });
        if (attempts.some(row => row.status === PaymentAttemptStatus.PENDING || row.status === PaymentAttemptStatus.VERIFIED)) {
          throw new BusinessException(ErrorCodes.CONFLICT, 'Có thanh toán khác chưa ngã ngũ. Vui lòng kiểm tra lại.');
        }
        if (scopeKind === 'SOLO') {
          if (await manager.findOne(CashSettlement, { where: { serviceOrderId: scopeId } })) {
            throw new BusinessException(ErrorCodes.CONFLICT, 'Đã có khai báo tiền mặt khác.');
          }
        } else {
          await this.closeAbandonedVisitVnpayAttempts(manager, scopeId, actor);
          const otherPayments = await manager.find(VisitGroupPayment, { where: { visitGroupId: scopeId } });
          if (otherPayments.some(row => row.rail === 'cash' || row.status === 'pending' || row.status === 'verified')) {
            throw new BusinessException(ErrorCodes.CONFLICT, 'Lượt sửa có thanh toán khác đang xử lý.');
          }
        }
        const groupOrders = new Map<string, { order: ServiceOrder; invoice: Invoice }>();
        if (scopeKind === 'VISIT_GROUP') {
          // All order locks precede the technician custody/user lock.
          for (const allocation of [...allocations].sort((a, b) => a.serviceOrderId.localeCompare(b.serviceOrderId))) {
            const order = await manager.findOne(ServiceOrder, { where: { id: allocation.serviceOrderId }, lock: { mode: 'pessimistic_write' } });
            const invoice = await manager.findOne(Invoice, { where: { id: allocation.invoiceId } });
            const booking = order && await manager.findOne(Booking, { where: { id: order.bookingId } });
            const assignment = order && await manager.findOne(TechnicianAssignment, { where: {
              serviceOrderId: order.id, technicianId: actor.id, isActive: true,
            } });
            if (!order || !invoice || !booking || booking.customerId !== intent.customerId ||
                booking.visitGroupId !== scopeId || !assignment || !order.completionRequestedAt ||
                await isCompletionHeld(manager, order.id) ||
                await manager.findOne(CashSettlement, { where: { serviceOrderId: order.id } })) {
              throw new BusinessException(ErrorCodes.CONFLICT, 'Một thiết bị hoặc kỹ thuật viên đã thay đổi.');
            }
            groupOrders.set(order.id, { order, invoice });
          }
        }
        const now = new Date();
        // The technician holds only the rest in cash: the part the guarantee paid goes to their wallet. After the
        // voucher is bound (binding reads what the held guarantee pays), before the first invoice is marked paid.
        const applyHeld = () => applyGuarantee(manager, held, { cashTechnicians: new Map(allocations.map(item => [item.invoiceId, actor.id])), actor });
        if (scopeKind === 'SOLO') {
          const allocation = allocations[0];
          const order = await manager.findOneOrFail(ServiceOrder, { where: { id: scopeId } });
          const invoice = await manager.findOneOrFail(Invoice, { where: { id: allocation.invoiceId } });
          const settlement = await manager.save(CashSettlement, manager.create(CashSettlement, {
            serviceOrderId: scopeId, declaredByTechnicianId: actor.id,
            declaredAmount: allocation.customerDueVnd, declaredAt: now,
            receiptEvidenceUrl: input.receiptEvidenceUrl ?? null,
            status: CashSettlementStatus.PENDING_CONFIRMATION,
          }));
          if (intent.voucherReservationId) {
            await this.bindVoucherPaymentAfterRecord(manager, { reservationId: intent.voucherReservationId,
              rail: 'CASH', sourceId: settlement.id, customerId: intent.customerId,
              scopeId, scopeKind: 'SOLO' });
          }
          await applyHeld();
          settlement.status = CashSettlementStatus.CONFIRMED;
          // The customer confirmed the intent before this receipt; there is no later approval.
          settlement.confirmedByCustomerId = intent.customerId;
          settlement.confirmedAmount = allocation.customerDueVnd;
          settlement.confirmedAt = now;
          await manager.save(CashSettlement, settlement);
          await this.applyConfirmedCash(manager, { order, invoice, settlement, actor, now,
            collectedAmount: allocation.customerDueVnd });
          intent.cashSettlementId = settlement.id;
        } else {
          const payment = await manager.save(VisitGroupPayment, manager.create(VisitGroupPayment, {
            visitGroupId: scopeId, rail: 'cash', status: 'pending_confirmation',
            amount: intent.customerDueVnd, allocations: allocations.map(item => ({
              invoiceId: item.invoiceId, serviceOrderId: item.serviceOrderId, amount: item.customerDueVnd,
            })), idempotencyKey: `CASH_INTENT:${intent.id}`, requestedByUserId: actor.id,
            requestedAt: now,
          }));
          if (intent.voucherReservationId) {
            await this.bindVoucherPaymentAfterRecord(manager, { reservationId: intent.voucherReservationId,
              rail: 'CASH', sourceId: payment.id, customerId: intent.customerId,
              scopeId, scopeKind: 'VISIT_GROUP' });
          }
          await applyHeld();
          for (const allocation of allocations) {
            const locked = groupOrders.get(allocation.serviceOrderId);
            if (!locked || locked.invoice.id !== allocation.invoiceId) {
              throw new BusinessException(ErrorCodes.CONFLICT, 'Phân bổ lượt sửa đã thay đổi.');
            }
            const { order, invoice } = locked;
            const settlement = await manager.save(CashSettlement, manager.create(CashSettlement, {
              serviceOrderId: order.id, declaredByTechnicianId: actor.id,
              declaredAmount: allocation.customerDueVnd, declaredAt: now,
              status: CashSettlementStatus.CONFIRMED,
              confirmedByCustomerId: intent.customerId,
              confirmedAmount: allocation.customerDueVnd, confirmedAt: now,
              receiptEvidenceUrl: input.receiptEvidenceUrl ?? null,
              technicianNotes: `Thu chung lượt sửa ${scopeId}`,
            }));
            await this.applyConfirmedCash(manager, { order, invoice, settlement, actor, now,
              collectedAmount: allocation.customerDueVnd });
          }
          payment.status = 'verified';
          payment.verifiedAt = now;
          await manager.save(VisitGroupPayment, payment);
          intent.visitGroupPaymentId = payment.id;
        }
        if (intent.voucherReservationId) {
          if (!this.walletService || !this.vouchersService) {
            throw new BusinessException(ErrorCodes.PAYMENT_PROVIDER_UNAVAILABLE, 'Thanh toán ưu đãi chưa sẵn sàng.');
          }
          await commitConfirmedCashVoucherFunding(manager, intent.voucherReservationId, this.walletService);
          await this.vouchersService.redeemSettled(intent.cashSettlementId ?? intent.visitGroupPaymentId!, manager);
        }
        intent.status = 'received';
        intent.receiptCommandId = input.commandId;
        intent.receivedAmountVnd = input.receivedAmountVnd;
        intent.receiptEvidenceUrl = input.receiptEvidenceUrl ?? null;
        intent.receivedAt = now;
        const saved = await manager.save(CashPaymentIntent, intent);
        await this.auditLogService.logWithManager(manager, { actorUserId: actor.id, actorRole: actor.role,
          action: 'CASH_INTENT_RECEIVED', resourceType: 'cash_payment_intent', resourceId: intent.id,
          after: { scopeKind, scopeId, amount: intent.customerDueVnd } });
        await manager.insert(Notification, { userId: intent.customerId,
          title: 'Đã ghi nhận thanh toán tiền mặt',
          message: 'Kỹ thuật viên đã xác nhận thực nhận tiền mặt. Thanh toán của bạn đã được ghi nhận.',
          type: 'CASH_INTENT_RECEIVED', referenceType: scopeKind, referenceId: scopeId, isRead: false });
        return saved;
      });
    } catch (error) {
      const latest = await this.dataSource.getRepository(CashPaymentIntent).findOneBy({ id: input.intentId });
      if (latest && sameReplay(latest)) {
        await this.assertCashIntentReplayShippingAllowed(latest);
        return latest;
      }
      throw error;
    }
  }

  /** Replays acknowledge an existing receipt, never collect again. Check immutable invoice
   * money after ownership; lock Order first and avoid adding an invoice write lock to replay. */
  private async assertCashIntentReplayShippingAllowed(intent: CashPaymentIntent): Promise<void> {
    await this.dataSource.transaction(async manager => {
      if (intent.scopeKind === 'VISIT_GROUP') {
        const invalid = (): never => { throw new BusinessException(ErrorCodes.OWNERSHIP_DENIED, 'Không tìm thấy phân bổ tiền mặt hợp lệ của lượt sửa.'); };
        // Group lock precedes child reads. Replay never acquires invoice write locks.
        const group = await manager.findOne(VisitGroup, { where: { id: intent.scopeId }, lock: { mode: 'pessimistic_write' } });
        if (!group || group.customerId !== intent.customerId) invalid();
        const items = await manager.find(VisitGroupItem, { where: { groupId: group.id } });
        const bookings = await manager.find(Booking, { where: { visitGroupId: group.id } });
        const bookingIds = new Set(bookings.map(row => row.id));
        if (!items.length || items.length !== bookings.length || bookingIds.size !== bookings.length ||
            new Set(items.map(row => row.bookingId)).size !== items.length ||
            items.some(row => row.groupId !== group.id || !bookingIds.has(row.bookingId)) ||
            bookings.some(row => row.customerId !== group.customerId || row.visitGroupId !== group.id)) invalid();
        const orders = await manager.find(ServiceOrder, { where: { bookingId: In([...bookingIds]) }, order: { id: 'ASC' } });
        const orderIds = new Set(orders.map(row => row.id));
        if (!orders.length || orderIds.size !== orders.length || orders.some(row => !bookingIds.has(row.bookingId))) invalid();
        const invoices = await manager.find(Invoice, { where: { serviceOrderId: In([...orderIds]) }, order: { id: 'ASC' } });
        const byInvoice = new Map(invoices.map(row => [row.id, row]));
        if (byInvoice.size !== invoices.length || invoices.some(row => !orderIds.has(row.serviceOrderId)) ||
            !Array.isArray(intent.allocations) || !intent.allocations.length ||
            new Set(intent.allocations.map(row => row?.invoiceId)).size !== intent.allocations.length ||
            new Set(intent.allocations.map(row => row?.serviceOrderId)).size !== intent.allocations.length) invalid();
        let gross = 0n, due = 0n;
        for (const allocation of intent.allocations) {
          const invoice = allocation && byInvoice.get(allocation.invoiceId);
          if (!invoice || invoice.serviceOrderId !== allocation.serviceOrderId || !orderIds.has(allocation.serviceOrderId)) invalid();
          const original = this.requireWholeVnd(allocation.originalGrossVnd, 'Cash allocation gross');
          const customerDue = this.requireWholeVnd(allocation.customerDueVnd, 'Cash allocation due');
          if (original !== this.requireWholeVnd(invoice.grandTotal, 'Invoice amount') || customerDue > original) invalid();
          gross += BigInt(original); due += BigInt(customerDue);
        }
        if (gross !== BigInt(this.requireWholeVnd(intent.grossVnd, 'Cash intent gross')) ||
            due !== BigInt(this.requireWholeVnd(intent.customerDueVnd, 'Cash intent due'))) invalid();
        // Scan the COMPLETE owned membership, not only the untrusted allocation subset.
        // Even a forged reduced intent/payment must not hide an omitted W3 child.
        let expected: { invoiceId: string; serviceOrderId: string; amount: number }[];
        if (intent.status === 'received') {
          if (!intent.visitGroupPaymentId) invalid();
          const payment = await manager.findOne(VisitGroupPayment, { where: { id: intent.visitGroupPaymentId } });
          if (!payment || payment.id !== intent.visitGroupPaymentId || payment.visitGroupId !== group.id ||
              payment.rail !== 'cash' || payment.status !== 'verified' || payment.requestedByUserId !== intent.technicianId ||
              payment.idempotencyKey !== `CASH_INTENT:${intent.id}` ||
              this.requireWholeVnd(payment.amount, 'Cash payment amount') !== intent.customerDueVnd) invalid();
          expected = payment.allocations; // Frozen receipt, including invoices now PAID.
        } else {
          // Discover omitted current charges, but retain owned frozen allocations that are no
          // longer chargeable (e.g. already paid/cancelled). Replay is not a new checkout.
          const current = (await loadVisitCharge(manager, group.id)).allocations;
          const currentIds = new Set(current.map(row => row.invoiceId));
          expected = [...current, ...intent.allocations.filter(row => !currentIds.has(row.invoiceId)).map(row => ({
            invoiceId: row.invoiceId, serviceOrderId: row.serviceOrderId,
            amount: this.requireWholeVnd(byInvoice.get(row.invoiceId).grandTotal, 'Invoice amount'),
          }))];
        }
        if (!Array.isArray(expected) || expected.length !== intent.allocations.length ||
            new Set(expected.map(row => row?.invoiceId)).size !== expected.length ||
            expected.some(row => !row || !intent.allocations.some(allocation => allocation.invoiceId === row.invoiceId &&
              allocation.serviceOrderId === row.serviceOrderId && this.requireWholeVnd(row.amount, 'Cash replay allocation') ===
              (intent.status === 'received' ? allocation.customerDueVnd : allocation.originalGrossVnd)))) invalid();
        return;
      }
      if (intent.scopeKind !== 'SOLO') throw new BusinessException(ErrorCodes.OWNERSHIP_DENIED, 'Không tìm thấy đơn sửa chữa.');
      const order = await manager.findOne(ServiceOrder, { where: { id: intent.scopeId }, lock: { mode: 'pessimistic_write' } });
      const booking = order && await manager.findOne(Booking, { where: { id: order.bookingId } });
      const allocation = intent.allocations?.[0];
      if (!order || !booking || booking.customerId !== intent.customerId || booking.visitGroupId ||
          intent.allocations?.length !== 1 || !allocation?.invoiceId || allocation.serviceOrderId !== order.id) {
        throw new BusinessException(ErrorCodes.OWNERSHIP_DENIED, 'Không tìm thấy đơn sửa chữa.');
      }
      const invoice = await manager.findOne(Invoice, { where: { id: allocation.invoiceId, serviceOrderId: order.id } });
      if (!invoice || invoice.id !== allocation.invoiceId || invoice.serviceOrderId !== order.id) {
        throw new BusinessException(ErrorCodes.OWNERSHIP_DENIED, 'Không tìm thấy đơn sửa chữa.');
      }
    });
  }

  async cancelCashIntent(scopeKind: CashIntentScope, scopeId: string,
    input: { intentId: string; commandId: string }, actor: FinanceActor): Promise<CashPaymentIntent> {
    if (actor.role !== Role.CUSTOMER) {
      throw new BusinessException(ErrorCodes.OWNERSHIP_DENIED, 'Chỉ khách hàng được hủy lựa chọn tiền mặt.');
    }
    return this.dataSource.transaction(async manager => {
      const intent = await manager.findOne(CashPaymentIntent, { where: { id: input.intentId }, lock: { mode: 'pessimistic_write' } });
      if (!intent || intent.scopeKind !== scopeKind || intent.scopeId !== scopeId || intent.customerId !== actor.id) {
        throw new BusinessException(ErrorCodes.OWNERSHIP_DENIED, 'Không tìm thấy yêu cầu tiền mặt.');
      }
      if (intent.status === 'cancelled' && intent.cancelCommandId === input.commandId) return intent;
      if (intent.status !== 'pending') {
        throw new BusinessException(ErrorCodes.CONFLICT, 'Yêu cầu tiền mặt không thể hủy ở trạng thái hiện tại.');
      }
      intent.status = 'cancelled';
      intent.cancelCommandId = input.commandId;
      const saved = await manager.save(CashPaymentIntent, intent);
      await this.auditLogService.logWithManager(manager, { actorUserId: actor.id, actorRole: actor.role,
        action: 'CASH_INTENT_CANCELLED', resourceType: 'cash_payment_intent', resourceId: intent.id,
        after: { scopeKind, scopeId } });
      // Bug 448: the technician saw only the "customer chose cash" notice and could still collect cash
      // after the customer switched to wallet/VNPay. Tell them in the same transaction.
      const order = scopeKind === 'SOLO' ? await manager.findOne(ServiceOrder, { where: { id: scopeId } }) : null;
      await manager.insert(Notification, { userId: intent.technicianId,
        title: 'Khách đã hủy thanh toán tiền mặt',
        message: `${cashIntentScopeLabel(scopeKind, order?.code ?? null)}: khách đã hủy lựa chọn trả ${Number(intent.customerDueVnd).toLocaleString('vi-VN')} ₫ bằng tiền mặt. Không thu tiền mặt cho yêu cầu này.`,
        type: 'CASH_INTENT_CANCELLED', referenceType: scopeKind, referenceId: scopeId, isRead: false });
      return saved;
    });
  }

  async getCashIntent(scopeKind: CashIntentScope, scopeId: string, actor: FinanceActor): Promise<CashPaymentIntent | null> {
    if (scopeKind === 'SOLO') {
      const order = await this.dataSource.manager.findOneBy(ServiceOrder, { id: scopeId });
      const booking = order && await this.dataSource.manager.findOneBy(Booking, { id: order.bookingId });
      if (!booking || booking.visitGroupId ||
          (actor.role === Role.CUSTOMER && booking.customerId !== actor.id) ||
          (actor.role === Role.TECHNICIAN && !await this.dataSource.manager.findOne(TechnicianAssignment, {
            where: { serviceOrderId: scopeId, technicianId: actor.id, isActive: true },
          })) || ![Role.CUSTOMER, Role.TECHNICIAN, Role.SERVICE_MANAGER, Role.ADMIN].includes(actor.role as Role)) {
        throw new BusinessException(ErrorCodes.OWNERSHIP_DENIED, 'Không tìm thấy đơn sửa chữa.');
      }
    } else if (actor.role === Role.SERVICE_MANAGER || actor.role === Role.ADMIN) {
      const group = await this.dataSource.manager.findOneBy(VisitGroup, { id: scopeId });
      if (!group) throw new BusinessException(ErrorCodes.OWNERSHIP_DENIED, 'Không tìm thấy lượt sửa.');
    } else {
      await this.visitAccess(this.dataSource.manager, scopeId, actor);
    }
    return this.dataSource.getRepository(CashPaymentIntent).findOne({
      where: { scopeKind, scopeId, status: In(['pending', 'received']) }, order: { createdAt: 'DESC' },
    });
  }

  /** Read-only discovery, never a declaration or permission to collect without POST validation. */
  async getVoucherCashReservation(scopeKind: VoucherFundingScopeKind, scopeId: string,
    actor: FinanceActor): Promise<VoucherCashReservationResponseDto> {
    if (actor.role !== Role.TECHNICIAN) {
      throw new BusinessException(ErrorCodes.RBAC_FORBIDDEN, 'Chỉ kỹ thuật viên được xem thông tin thu tiền.');
    }
    const denied = (): never => { throw new BusinessException(ErrorCodes.OWNERSHIP_DENIED, 'Không tìm thấy công việc.'); };
    const conflict = (): never => { throw new BusinessException(ErrorCodes.CONFLICT, 'Thông tin thu tiền đã thay đổi. Vui lòng kiểm tra lại.'); };
    return this.dataSource.transaction(async manager => {
      let customerId: string;
      let invoiceId: string | undefined;
      if (scopeKind === 'SOLO') {
        const order = await manager.findOneBy(ServiceOrder, { id: scopeId });
        const booking = order && await manager.findOneBy(Booking, { id: order.bookingId });
        const assignment = order && await manager.findOne(TechnicianAssignment, {
          where: { serviceOrderId: order.id, technicianId: actor.id, isActive: true },
        });
        if (!order || !booking || booking.visitGroupId || !assignment) denied();
        customerId = booking.customerId;
        const invoice = await manager.findOneBy(Invoice, { serviceOrderId: scopeId });
        if (!invoice) conflict();
        invoiceId = invoice.id;
      } else {
        customerId = (await this.visitAccess(manager, scopeId, actor)).customerId;
      }
      await this.assertFundedCollectionReady();
      // Do not filter by customer: a mismatched live owner is a conflict, never NONE.
      const reservations = await manager.find(VoucherReservation, {
        where: { scopeId, state: In([ReservationState.RESERVED, ReservationState.REDEEMED]) }, take: 2,
      });
      if (reservations.length > 1) conflict();
      const reservation = reservations[0];
      if (reservation && (reservation.state !== ReservationState.RESERVED || reservation.customerId !== customerId)) conflict();
      const quote = reservation ? await this.quoteVoucherRail(manager, {
        reservationId: reservation.id, customerId, scopeId, scopeKind, rail: 'CASH', invoiceId,
      }) : null;
      const facts = quote ?? await loadVoucherPreviewInvoices(manager, customerId, scopeId, true);
      const invoiceIds = facts.invoices.map(invoice => invoice.invoiceId);
      const invoices = await manager.find(Invoice, { where: { id: In(invoiceIds) } });
      if (!invoiceIds.length || invoices.length !== invoiceIds.length) conflict();
      // Recheck current assignment and ownership after acquiring frozen invoice locks.
      for (const invoice of invoices) {
        const order = await manager.findOne(ServiceOrder, { where: { id: invoice.serviceOrderId }, lock: { mode: 'pessimistic_read' } });
        const booking = order && await manager.findOne(Booking, { where: { id: order.bookingId }, lock: { mode: 'pessimistic_read' } });
        const assignment = order && await manager.findOne(TechnicianAssignment, {
          where: { serviceOrderId: order.id, technicianId: actor.id, isActive: true }, lock: { mode: 'pessimistic_read' },
        });
        if (!order || !booking || !assignment || booking.customerId !== customerId ||
            (scopeKind === 'SOLO' ? order.id !== scopeId || !!booking.visitGroupId : booking.visitGroupId !== scopeId)) denied();
      }
      // Apply may have committed while this lookup waited for the invoice locks.
      // Retry discovery without reversing the campaign -> invoice lock order.
      if (!reservation && await manager.findOne(VoucherReservation, {
        where: { scopeId, state: In([ReservationState.RESERVED, ReservationState.REDEEMED]) },
      })) conflict();
      if (await manager.exists(VoucherPaymentLink, { where: { scopeId } }) ||
          await manager.exists(Payment, { where: { invoiceId: In(invoiceIds) } }) ||
          await manager.exists(CashSettlement, { where: { serviceOrderId: In(invoices.map(invoice => invoice.serviceOrderId)) } }) ||
          (scopeKind === 'VISIT_GROUP' && await manager.exists(VisitGroupPayment, { where: { visitGroupId: scopeId } }))) conflict();
      return reservation && quote
        ? { voucherReservationId: reservation.id, customerDueVnd: quote.total.customerDueVnd }
        : { voucherReservationId: null, customerDueVnd: null };
    });
  }

  /** Server money quote from a locked reservation and frozen invoices. */
  async quoteVoucherRail(
    manager: EntityManager,
    input: {
      reservationId: string;
      customerId: string;
      scopeId: string;
      scopeKind: VoucherFundingScopeKind;
      rail: VoucherFundingRail;
      invoiceId?: string;
    },
  ): Promise<VoucherRailQuote> {
    const unavailable = (): never => {
      throw new BusinessException(ErrorCodes.CONFLICT, 'Ưu đãi chưa sẵn sàng thanh toán.');
    };
    if (!manager.queryRunner?.isTransactionActive ||
        !(['WALLET', 'VNPAY', 'CASH', 'ZERO'] as string[]).includes(input.rail) ||
        !input.reservationId || !input.customerId || !input.scopeId) unavailable();
    const reservation = await lockVoucherFundingReservation(manager, input.reservationId);
    const now = new Date((await manager.query('SELECT clock_timestamp() AS now'))[0]?.now);
    if (!reservation || reservation.state !== ReservationState.RESERVED ||
        reservation.customerId !== input.customerId || reservation.scopeId !== input.scopeId ||
        !Number.isFinite(+now) || +now < +reservation.reservedAt || +now >= +reservation.expiresAt) unavailable();
    const group = await manager.findOneBy(VisitGroup, { id: input.scopeId });
    if ((input.scopeKind === 'VISIT_GROUP') !== !!group ||
        (group && group.customerId !== input.customerId)) unavailable();
    // PO: no voucher ever reduces an inspection fee. A visit's fee invoice belongs to a CANCELLED
    // order, which loadVoucherPreviewInvoices below already refuses for every allocation.
    if (!group && input.invoiceId && (await manager.findOneBy(Invoice, { id: input.invoiceId }))?.kind === InvoiceKind.INSPECTION) {
      throw new BusinessException(ErrorCodes.VOUCHER_NOT_APPLICABLE_INSPECTION_FEE, 'Ưu đãi không áp dụng cho phí kiểm tra.');
    }
    const facts = await loadVoucherPreviewInvoices(manager, input.customerId, input.scopeId, true);
    const priced = allocateVoucherFunding({ policy: reservation.policySnapshot, invoices: facts.invoices });
    // Voucher first, then the booking guarantee; every rail below collects what is left after both.
    const due = await collectibleAfterVoucher(manager, input.scopeId, !!group, priced.invoices, true);
    const quote: VoucherRailQuote = !due.held ? priced : { held: due.held,
      invoices: priced.invoices.map(invoice => ({ ...invoice, customerDueVnd: invoice.customerDueVnd - appliedTo(due.held!.allocations, invoice.invoiceId) })),
      total: { ...priced.total, customerDueVnd: due.dueVnd } };
    if (quote.total.eligibleBaseVnd !== reservation.checkoutSnapshot.eligibleSubtotalVnd ||
        (input.scopeKind === 'SOLO' &&
          (quote.invoices.length !== 1 || quote.invoices[0].invoiceId !== input.invoiceId)) ||
        (input.rail === 'ZERO' ? quote.total.customerDueVnd !== 0 : quote.total.customerDueVnd <= 0) ||
        (input.rail === 'VNPAY' && quote.total.customerDueVnd < 5000)) unavailable();
    return quote;
  }

  /** Bind a created rail record in its transaction before debit completion or provider URL. */
  async bindVoucherPaymentAfterRecord(
    manager: EntityManager,
    input: {
      reservationId: string;
      rail: Exclude<VoucherFundingRail, 'ZERO'>;
      sourceId: string;
      customerId: string;
      scopeId: string;
      scopeKind: VoucherFundingScopeKind;
    },
  ): Promise<VoucherPaymentLink> {
    if (!manager.queryRunner?.isTransactionActive ||
        !(['WALLET', 'VNPAY', 'CASH'] as string[]).includes(input.rail) ||
        !input.reservationId || !input.sourceId || !input.customerId || !input.scopeId) {
      throw new BusinessException(ErrorCodes.CONFLICT, 'Không thể liên kết thanh toán ưu đãi.');
    }
    const link = await bindVoucherPaymentLink(manager, input.reservationId, input.rail, input.sourceId);
    const sourceField = input.scopeKind === 'VISIT_GROUP' ? 'visitGroupPaymentId'
      : input.rail === 'CASH' ? 'cashSettlementId' : 'paymentId';
    if (link.reservationId !== input.reservationId ||
        link.customerId !== input.customerId || link.scopeId !== input.scopeId ||
        link.scopeKind !== input.scopeKind || link.rail !== input.rail ||
        link[sourceField] !== input.sourceId) {
      throw new BusinessException(ErrorCodes.CONFLICT, 'Không thể liên kết thanh toán ưu đãi.');
    }
    return link;
  }

  constructor(
    @InjectRepository(Invoice)
    private readonly invoiceRepository: Repository<Invoice>,
    @InjectRepository(ServiceOrder)
    private readonly serviceOrderRepository: Repository<ServiceOrder>,
    @InjectRepository(Booking)
    private readonly bookingRepository: Repository<Booking>,
    @InjectRepository(TechnicianAssignment)
    private readonly assignmentRepository: Repository<TechnicianAssignment>,
    @InjectRepository(CashSettlement)
    private readonly cashSettlementRepository: Repository<CashSettlement>,
    @InjectRepository(CommissionDue)
    private readonly commissionDueRepository: Repository<CommissionDue>,
    @InjectRepository(Payment)
    private readonly paymentRepository: Repository<Payment>,
    @InjectRepository(PlatformDue)
    private readonly platformDueRepository: Repository<PlatformDue>,
    private readonly dataSource: DataSource,
    private readonly configService: BusinessConfigService,
    // support-cases.service imports this file too; whichever loads first, resolve the class lazily.
    @Inject(forwardRef(() => SupportCasesService))
    private readonly supportCasesService: SupportCasesService,
    private readonly auditLogService: AuditLogService,
    @Inject(PAYMENT_VERIFICATION_PORT)
    private readonly paymentVerificationPort: PaymentVerificationPort,
    private readonly config: ConfigService,
    private readonly httpService: HttpService,
    @Optional() @Inject(forwardRef(() => SettlementService)) private readonly settlementService?: SettlementService,
    @Optional() @Inject(forwardRef(() => WalletService)) private readonly walletService?: WalletService,
    @Optional() private readonly customerWalletService?: CustomerWalletService,
    @Optional() private readonly vouchersService?: VouchersService,
  ) {}

  async getInvoice(
    orderId: string,
    actor: FinanceActor,
  ): Promise<InvoiceResponseDto | null> {
    const order = await this.serviceOrderRepository.findOneBy({ id: orderId });
    if (!order) {
      throw new BusinessException(ErrorCodes.OWNERSHIP_DENIED, 'Invoice not found');
    }
    await this.assertOrderAccess(order, actor);

    const invoice = await this.invoiceRepository.findOne({
      where: { serviceOrderId: orderId },
      relations: ['items'],
    });
    if (!invoice) return null;
    const voucher = await this.committedVoucherDiscount(invoice.id);
    return toInvoiceResponse(invoice, voucher, await this.guaranteeShareOf(order, invoice, voucher));
  }

  /** What the booking guarantee paid of an invoice, or will pay while it is held. */
  private async guaranteeShareOf(order: ServiceOrder, invoice: Invoice, voucherDiscount: number): Promise<number> {
    if (invoice.kind === InvoiceKind.INSPECTION) return 0;
    const booking = await this.bookingRepository.findOneBy({ id: order.bookingId });
    const manager = this.dataSource.manager;
    const guarantee = booking && await guaranteeOf(manager, booking);
    if (!guarantee) return 0;
    if (guarantee.status !== 'HELD' || invoice.paymentStatus === PaymentStatus.PAID) return appliedTo(guarantee.allocations, invoice.id);
    if (!booking.visitGroupId) return Math.min(guarantee.amountVnd, Math.max(0, Number(invoice.grandTotal) - voucherDiscount));
    const due = await this.dueForVisit(manager, booking.visitGroupId, await loadVisitCharge(manager, booking.visitGroupId), false);
    return appliedTo(due.held?.allocations, invoice.id);
  }

  /** One aggregate over the voucher ledger. Frozen money rows are only read, never changed. */
  private async committedVoucherDiscount(invoiceId: string): Promise<number> {
    let rows: Array<{ total: string | number | null }> | undefined;
    try {
      rows = await this.dataSource.query(
        `SELECT COALESCE(SUM(amount_vnd), 0) AS total FROM voucher_funding_entries
          WHERE invoice_id = $1 AND kind = 'SUBSIDY_COMMITTED'`,
        [invoiceId],
      );
    } catch {
      // A database without the voucher ledger (voucher feature not installed) has no discount;
      // reading the bill must never fail because of it.
      return 0;
    }
    const total = Number(rows?.[0]?.total ?? 0);
    return Number.isSafeInteger(total) && total > 0 ? total : 0;
  }

  async initiateInvoicePayment(
    invoiceId: string,
    actor: FinanceActor,
    dto: InitiatePaymentDto,
  ): Promise<PaymentResponseDto> {
    if (actor.role !== Role.CUSTOMER) {
      throw new BusinessException(
        ErrorCodes.OWNERSHIP_DENIED,
        'Only the invoice customer can initiate payment',
      );
    }

    const mode = await this.getPaymentMode();
    const payment = await this.dataSource.transaction(async (manager) => {
      await lockGuaranteeCustomer(manager, { invoiceId });
      const invoiceRepository = manager.getRepository(Invoice);
      const paymentRepository = manager.getRepository(Payment);
      const invoice = await invoiceRepository.findOne({
        where: { id: invoiceId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!invoice) {
        throw new BusinessException(ErrorCodes.NOT_FOUND, 'Invoice not found');
      }

      const existing = await paymentRepository.findOne({
        where: { idempotencyKey: dto.idempotencyKey },
        lock: { mode: 'pessimistic_write' },
      });
      if (existing) {
        if (
          existing.invoiceId !== invoice.id ||
          existing.purpose !== PaymentPurpose.INVOICE ||
          existing.requestedByUserId !== actor.id
        ) {
          throw new BusinessException(
            ErrorCodes.PAYMENT_IDEMPOTENCY_CONFLICT,
            'Idempotency key is already bound to another payment',
          );
        }
        return existing;
      }

      if (invoice.paymentStatus === PaymentStatus.PAID) {
        throw new BusinessException(
          ErrorCodes.CONFLICT,
          'Invoice is already paid; no new payment attempt was created',
        );
      }

      const order = await manager.findOne(ServiceOrder, {
        where: { id: invoice.serviceOrderId },
      });
      if (!order) {
        throw new BusinessException(ErrorCodes.NOT_FOUND, 'Service order not found');
      }
      // Only a valid INSPECTION invoice is payable on a cancelled order; REPAIR stays refused.
      if (order.status === ServiceOrderStatus.CANCELLED && !(await isPayableInspectionInvoice(manager, invoice))) {
        throw new BusinessException(ErrorCodes.ORDER_INVALID_TRANSITION, 'Đơn đã huỷ, không thanh toán hoá đơn này được');
      }
      const booking = await manager.findOne(Booking, {
        where: { id: order.bookingId },
      });
      if (!booking || booking.customerId !== actor.id) {
        throw new BusinessException(ErrorCodes.OWNERSHIP_DENIED, 'Invoice not found');
      }
      this.refuseVisitInvoice(booking);

      if (this.requireWholeVnd(invoice.grandTotal, 'Invoice amount') <= 0) {
        throw new BusinessException(ErrorCodes.VALIDATION_FAILED, 'Hóa đơn 0 ₫ cần được xác nhận miễn phí.');
      }
      const due = await this.dueForInvoice(manager, booking, invoice);
      this.assertSomethingToPay(due);
      await this.assertNoActiveCashIntent(manager, 'SOLO', order.id);
      await this.assertNewCollectionAllowed(manager, order.id);

      const payment = paymentRepository.create({
        invoiceId: invoice.id,
        commissionDueId: null,
        purpose: PaymentPurpose.INVOICE,
        amount: due.dueVnd,
        currency: 'VND',
        mode,
        provider: null,
        status: PaymentAttemptStatus.PENDING,
        idempotencyKey: dto.idempotencyKey,
        requestedByUserId: actor.id,
        failureCode: null,
        requestedAt: new Date(),
        verifiedAt: null,
      });
      return paymentRepository.save(payment);
    });

    const effectiveMode = payment.mode;
    if (payment.status !== PaymentAttemptStatus.PENDING) {
      return toPaymentResponse(payment);
    }
    if (effectiveMode === PaymentMode.DEMO) {
      return toPaymentResponse(payment);
    }

    const verification = await this.verifyPayment({
      amount: Number(payment.amount),
      currency: 'VND',
      mode: effectiveMode,
      purpose: PaymentPurpose.INVOICE,
      invoiceId: payment.invoiceId,
    });
    const applied = await this.applyVerification(payment, verification, effectiveMode);
    if (applied.status === PaymentAttemptStatus.FAILED) {
      throw new BusinessException(
        applied.failureCode === ErrorCodes.PAYMENT_AMOUNT_MISMATCH
          ? ErrorCodes.PAYMENT_AMOUNT_MISMATCH
          : ErrorCodes.PAYMENT_PROVIDER_UNAVAILABLE,
        'Payment verification failed; the invoice was not marked paid',
      );
    }
    return toPaymentResponse(applied);
  }

  private async createVoucherVnpayUrl(
    scopeKind: VoucherFundingScopeKind, scopeOrInvoiceId: string, actor: FinanceActor,
    ipAddr: string, platform: 'web' | 'mobile', webOrigin: string | undefined,
    reservationId: string,
  ): Promise<{ paymentUrl: string }> {
    if ((await this.getPaymentMode()) !== PaymentMode.LIVE) {
      throw new BusinessException(ErrorCodes.PAYMENT_PROVIDER_UNAVAILABLE, 'Payment mode is not LIVE');
    }
    const tmnCode = this.config.get<string>('VNPAY_TMN_CODE');
    const hashSecret = this.config.get<string>('VNPAY_HASH_SECRET');
    const paymentUrl = this.config.get<string>('VNPAY_PAYMENT_URL');
    const returnUrl = this.config.get<string>('VNPAY_RETURN_URL');
    if (!tmnCode || !hashSecret || !paymentUrl || !returnUrl) {
      throw new BusinessException(ErrorCodes.PAYMENT_PROVIDER_UNAVAILABLE, 'VNPay is not configured');
    }
    const payment = await this.dataSource.transaction(async manager => {
      const invoiceReference = scopeKind === 'SOLO'
        ? await manager.findOneBy(Invoice, { id: scopeOrInvoiceId }) : null;
      if (scopeKind === 'SOLO' && !invoiceReference) {
        throw new BusinessException(ErrorCodes.NOT_FOUND, 'Invoice not found');
      }
      const scopeId = invoiceReference?.serviceOrderId ?? scopeOrInvoiceId;
      await lockGuaranteeCustomer(manager, scopeKind === 'SOLO' ? { serviceOrderId: scopeId } : { visitGroupId: scopeId });
      const quote = await this.quoteVoucherRail(manager, { reservationId,
        customerId: actor.id, scopeId, scopeKind, rail: 'VNPAY',
        invoiceId: invoiceReference?.id });
      let allocations: ReturnType<typeof allocateFundedVisitCharge>['allocations'] | undefined;
      if (scopeKind === 'SOLO') {
        const invoice = await manager.findOne(Invoice, {
          where: { id: scopeOrInvoiceId }, lock: { mode: 'pessimistic_write' },
        });
        const order = invoice && await manager.findOneBy(ServiceOrder, { id: invoice.serviceOrderId });
        const booking = order && await manager.findOneBy(Booking, { id: order.bookingId });
        if (!invoice || !order || !booking || booking.customerId !== actor.id || booking.visitGroupId ||
            invoice.serviceOrderId !== scopeId || invoice.paymentStatus === PaymentStatus.PAID ||
            Number(invoice.grandTotal) !== quote.total.originalGrossVnd ||
            order.status === ServiceOrderStatus.CANCELLED) {
          throw new BusinessException(ErrorCodes.CONFLICT, 'Hóa đơn đã thay đổi.');
        }
      } else {
        await this.visitAccess(manager, scopeId, actor, true);
        allocations = allocateFundedVisitCharge(await this.readyVisitCharge(manager, scopeId), quote).allocations;
      }
      await this.assertNoStoppedCollection(manager, scopeId, scopeKind);
      await this.assertNoActiveCashIntent(manager, scopeKind, scopeId);
      const now = new Date();
      const txnRef = randomUUID().replace(/-/g, '');
      const amount = quote.total.customerDueVnd;
      const saved = scopeKind === 'SOLO'
        ? await manager.save(Payment, manager.create(Payment, {
          invoiceId: scopeOrInvoiceId, commissionDueId: null, purpose: PaymentPurpose.INVOICE,
          amount, currency: 'VND', mode: PaymentMode.LIVE, provider: 'vnpay',
          status: PaymentAttemptStatus.PENDING, idempotencyKey: txnRef,
          requestedByUserId: actor.id, failureCode: null, requestedAt: now, verifiedAt: null,
          expiresAt: vnpayExpiry(now),
        }))
        : await manager.save(VisitGroupPayment, manager.create(VisitGroupPayment, {
          visitGroupId: scopeId, rail: 'vnpay', status: 'pending', amount, allocations,
          idempotencyKey: txnRef, requestedByUserId: actor.id, requestedAt: now,
          expiresAt: vnpayExpiry(now),
        }));
      await this.bindVoucherPaymentAfterRecord(manager, { reservationId, rail: 'VNPAY',
        sourceId: saved.id, customerId: actor.id, scopeId, scopeKind });
      return saved;
    });
    return { paymentUrl: buildPaymentUrl({ paymentUrl, tmnCode, hashSecret,
      amount: Number(payment.amount), txnRef: payment.idempotencyKey,
      orderInfo: `Thanh toan ${scopeKind === 'SOLO' ? 'hoa don' : 'luot sua'} ${scopeOrInvoiceId}${platform === 'mobile' ? ' mobile' : ''}`,
      returnUrl: platform === 'web' ? withWebOrigin(returnUrl, webOrigin) : returnUrl,
      ipAddr, createdAt: payment.requestedAt, expiresAt: payment.expiresAt }) };
  }

  async createVnpayPaymentUrl(
    invoiceId: string,
    actor: FinanceActor,
    ipAddr: string,
    platform: 'web' | 'mobile' = 'web',
    webOrigin?: string,
    voucherReservationId?: string,
  ): Promise<{ paymentUrl: string }> {
    if (actor.role !== Role.CUSTOMER) {
      throw new BusinessException(
        ErrorCodes.OWNERSHIP_DENIED,
        'Only the invoice customer can initiate payment',
      );
    }
    if (voucherReservationId !== undefined) return this.createVoucherVnpayUrl('SOLO', invoiceId, actor, ipAddr, platform, webOrigin, voucherReservationId);
    if ((await this.getPaymentMode()) !== PaymentMode.LIVE) {
      throw new BusinessException(
        ErrorCodes.PAYMENT_PROVIDER_UNAVAILABLE,
        'Payment mode is not LIVE',
      );
    }
    const tmnCode = this.config.get<string>('VNPAY_TMN_CODE');
    const hashSecret = this.config.get<string>('VNPAY_HASH_SECRET');
    const vnpayPaymentUrl = this.config.get<string>('VNPAY_PAYMENT_URL');
    const returnUrl = this.config.get<string>('VNPAY_RETURN_URL');
    if (!tmnCode || !hashSecret || !vnpayPaymentUrl || !returnUrl) {
      throw new BusinessException(
        ErrorCodes.PAYMENT_PROVIDER_UNAVAILABLE,
        'VNPay is not configured',
      );
    }

    const payment = await this.dataSource.transaction(async (manager) => {
      await lockGuaranteeCustomer(manager, { invoiceId });
      const invoiceRepository = manager.getRepository(Invoice);
      const paymentRepository = manager.getRepository(Payment);
      const invoice = await invoiceRepository.findOne({
        where: { id: invoiceId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!invoice) {
        throw new BusinessException(ErrorCodes.NOT_FOUND, 'Invoice not found');
      }
      if (invoice.paymentStatus === PaymentStatus.PAID) {
        throw new BusinessException(ErrorCodes.CONFLICT, 'Invoice is already paid');
      }
      const order = await manager.findOne(ServiceOrder, {
        where: { id: invoice.serviceOrderId },
      });
      if (!order) {
        throw new BusinessException(ErrorCodes.NOT_FOUND, 'Service order not found');
      }
      // Only a valid INSPECTION invoice is payable on a cancelled order; REPAIR stays refused.
      if (order.status === ServiceOrderStatus.CANCELLED && !(await isPayableInspectionInvoice(manager, invoice))) {
        throw new BusinessException(ErrorCodes.ORDER_INVALID_TRANSITION, 'Đơn đã huỷ, không thanh toán hoá đơn này được');
      }
      const booking = await manager.findOne(Booking, {
        where: { id: order.bookingId },
      });
      if (!booking || booking.customerId !== actor.id) {
        throw new BusinessException(ErrorCodes.OWNERSHIP_DENIED, 'Invoice not found');
      }
      this.refuseVisitInvoice(booking);

      const due = await this.dueForInvoice(manager, booking, invoice);
      this.assertSomethingToPay(due);
      if (due.dueVnd < 5000) {
        throw new BusinessException(ErrorCodes.VALIDATION_FAILED, 'VNPay chỉ áp dụng cho hóa đơn từ 5.000 ₫. Vui lòng chọn ví hoặc tiền mặt.');
      }
      await this.assertNoActiveCashIntent(manager, 'SOLO', order.id);
      await this.assertNewCollectionAllowed(manager, order.id);
      await this.closeAbandonedVnpayAttempts(manager, [invoice.id], actor);
      const open = await manager.find(Payment, { where: {
        invoiceId: invoice.id, purpose: PaymentPurpose.INVOICE, provider: 'vnpay', status: PaymentAttemptStatus.PENDING,
      }, order: { requestedAt: 'DESC' } });
      const live = open.find(row => reusableVnpayAttempt(row, actor.id, due.dueVnd));
      if (live) return live;
      if (open.some(row => vnpayLinkStillPayable(row.expiresAt))) {
        throw new BusinessException(ErrorCodes.CONFLICT, VNPAY_LINK_OPEN_MESSAGE);
      }
      const txnRef = randomUUID().replace(/-/g, '');
      const requestedAt = new Date();
      const created = paymentRepository.create({
        invoiceId: invoice.id,
        commissionDueId: null,
        purpose: PaymentPurpose.INVOICE,
        amount: due.dueVnd,
        currency: 'VND',
        mode: PaymentMode.LIVE,
        provider: 'vnpay',
        status: PaymentAttemptStatus.PENDING,
        idempotencyKey: txnRef,
        requestedByUserId: actor.id,
        failureCode: null,
        requestedAt,
        verifiedAt: null,
        expiresAt: vnpayExpiry(requestedAt),
      });
      return paymentRepository.save(created);
    });

    return {
      paymentUrl: buildPaymentUrl({
        paymentUrl: vnpayPaymentUrl,
        tmnCode,
        hashSecret,
        amount: Number(payment.amount),
        txnRef: payment.idempotencyKey,
        // The "mobile" marker survives the VNPay round trip so the return leg can deep-link back to the app.
        orderInfo: `Thanh toan hoa don ${payment.invoiceId}${platform === 'mobile' ? ' mobile' : ''}`,
        returnUrl: platform === 'web' ? withWebOrigin(returnUrl, webOrigin) : returnUrl,
        ipAddr,
        // The querydr reconciliation sends requestedAt as vnp_TransactionDate; VNPay only finds the
        // payment when it equals the vnp_CreateDate the payment was opened with. A fresh new Date()
        // here could fall in the next second, and then a payment whose IPN never arrived stayed
        // unpaid (and the technician uncredited) although the customer had paid (PO 18/10/2026).
        createdAt: payment.requestedAt,
        // VNPay stops taking payment after this (PO 01/11/2026); the attempt keeps the same value.
        expiresAt: payment.expiresAt,
      }),
    };
  }

  async createWalletTopUpVnpayUrl(
    technicianId: string,
    amount: number,
    ipAddr: string,
    idempotencyKey?: string,
    platform: 'web' | 'mobile' = 'web',
    owner: 'technician' | 'customer' = 'technician',
    webOrigin?: string,
  ): Promise<{ paymentId: string; paymentUrl: string }> {
    const wholeAmount = this.requireWholeVnd(amount, 'Top up amount');
    if (wholeAmount < 10000 || wholeAmount > 50000000) {
      throw new BusinessException(
        ErrorCodes.VALIDATION_FAILED,
        'Số tiền nạp ví phải từ 10.000 ₫ đến 50.000.000 ₫',
      );
    }

    const tmnCode = this.config.get<string>('VNPAY_TMN_CODE');
    const hashSecret = this.config.get<string>('VNPAY_HASH_SECRET');
    const vnpayPaymentUrl = this.config.get<string>('VNPAY_PAYMENT_URL');
    const returnUrl = this.config.get<string>('VNPAY_RETURN_URL');
    if (!tmnCode || !hashSecret || !vnpayPaymentUrl || !returnUrl) {
      throw new BusinessException(
        ErrorCodes.PAYMENT_PROVIDER_UNAVAILABLE,
        'VNPay is not configured',
      );
    }

    const txnRef = idempotencyKey?.trim() || randomUUID().replace(/-/g, '');
    const payment = await this.dataSource.transaction(async (manager) => {
      const paymentRepository = manager.getRepository(Payment);
      const existing = await paymentRepository.findOne({
        where: { idempotencyKey: txnRef },
        lock: { mode: 'pessimistic_write' },
      });
      if (existing) {
        if (
          existing.requestedByUserId !== technicianId ||
          existing.purpose !== PaymentPurpose.WALLET_TOP_UP
        ) {
          throw new BusinessException(
            ErrorCodes.PAYMENT_IDEMPOTENCY_CONFLICT,
            'Idempotency key is already bound to another payment',
          );
        }
        return existing;
      }

      const requestedAt = new Date();
      const created = paymentRepository.create({
        invoiceId: null,
        commissionDueId: null,
        purpose: PaymentPurpose.WALLET_TOP_UP,
        amount: wholeAmount,
        currency: 'VND',
        mode: PaymentMode.LIVE,
        provider: 'vnpay',
        status: PaymentAttemptStatus.PENDING,
        idempotencyKey: txnRef,
        requestedByUserId: technicianId,
        failureCode: null,
        requestedAt,
        verifiedAt: null,
        expiresAt: vnpayExpiry(requestedAt),
      });
      return paymentRepository.save(created);
    });

    const who = owner === 'customer' ? 'Nap vi khach FixHome' : 'Nap tien vi FixHome';
    const orderInfo =
      platform === 'mobile'
        ? `${who} mobile ${payment.idempotencyKey.substring(0, 16)}`
        : `${who} ${payment.idempotencyKey.substring(0, 16)}`;

    return {
      paymentId: payment.id,
      paymentUrl: buildPaymentUrl({
        paymentUrl: vnpayPaymentUrl,
        tmnCode,
        hashSecret,
        amount: Number(payment.amount),
        txnRef: payment.idempotencyKey,
        orderInfo,
        returnUrl: platform === 'web' ? withWebOrigin(returnUrl, webOrigin) : returnUrl,
        ipAddr: ipAddr || '127.0.0.1',
        // querydr finds a transaction by the create date it was opened with.
        createdAt: payment.requestedAt,
        expiresAt: payment.expiresAt,
      }),
    };
  }

  /** VNPay server-to-server notification — the sole source of truth for marking an invoice paid. */
  async handleVnpayIpn(
    query: Record<string, string>,
  ): Promise<{ RspCode: string; Message: string }> {
    const hashSecret = this.config.get<string>('VNPAY_HASH_SECRET');
    if (!hashSecret || !verifySignature(query, hashSecret)) {
      return { RspCode: '97', Message: 'Invalid signature' };
    }
    if (typeof query.vnp_TxnRef !== 'string' || !query.vnp_TxnRef.trim()) {
      return { RspCode: '01', Message: 'Order not found' };
    }
    // Both signed outcomes are required Numeric[2], even for voucher evidence.
    // Reject before dispatch: malformed proof must not fail/quarantine a pending attempt.
    // VNPay IPN RspCode 99 means no update (retry), unlike 00/02 which stop retrying.
    // https://sandbox.vnpayment.vn/apis/docs/thanh-toan-pay/pay.html
    if (![query.vnp_ResponseCode, query.vnp_TransactionStatus].every(value =>
      typeof value === 'string' && value.length === 2 && /^\d{2}$/.test(value))) {
      return { RspCode: '99', Message: 'Invalid outcome fields' };
    }
    const payment = await this.paymentRepository.findOne({
      where: { idempotencyKey: query.vnp_TxnRef, provider: 'vnpay' },
    });
    if (!payment) {
      // Not an invoice payment: perhaps one for a whole visit of several devices.
      return this.handleVisitVnpayIpn(query);
    }
    const fundedLink = await this.findOptionalVoucherPaymentLink({ paymentId: payment.id });
    if (fundedLink) return this.handleVoucherVnpayIpn(fundedLink.reservationId, query);
    if (payment.status === PaymentAttemptStatus.CANCELLED) {
      return this.holdLateVnpayPayment('payment', payment.id, query);
    }
    if (payment.status !== PaymentAttemptStatus.PENDING) {
      return { RspCode: '02', Message: 'Order already confirmed' };
    }
    const vnpAmount = Number(query.vnp_Amount) / 100;
    if (!Number.isSafeInteger(vnpAmount) || vnpAmount !== Number(payment.amount)) {
      return { RspCode: '04', Message: 'Invalid amount' };
    }

    if (query.vnp_ResponseCode === '00' && query.vnp_TransactionStatus === '00') {
      const applied = await this.applyVerification(
        payment,
        {
          outcome: 'verified',
          amount: vnpAmount,
          currency: 'VND',
          providerReference: query.vnp_TransactionNo || query.vnp_TxnRef,
        },
        PaymentMode.LIVE,
      );
      // Closed since it was read above (link expired, paid another way), or the bill is not this amount any more: the money goes to staff like any other late payment.
      if (applied?.status === PaymentAttemptStatus.CANCELLED) {
        await this.holdLateVnpayPayment('payment', payment.id, query);
      }
    } else {
      await this.dataSource.transaction(async (manager) => {
        const repository = manager.getRepository(Payment);
        const current = await repository.findOne({
          where: { id: payment.id },
          lock: { mode: 'pessimistic_write' },
        });
        if (current && current.status === PaymentAttemptStatus.PENDING) {
          current.status = PaymentAttemptStatus.FAILED;
          current.failureCode = `VNPAY_${query.vnp_ResponseCode ?? 'UNKNOWN'}`;
          await repository.save(current);
        }
      });
    }
    return { RspCode: '00', Message: 'Confirm Success' };
  }

  /** The customer's row of a voucher payment, before its reservation (see lockGuaranteeCustomer). */
  private async lockLinkCustomer(manager: EntityManager, reservationId: string): Promise<void> {
    const link = await manager.findOneBy(VoucherPaymentLink, { reservationId });
    if (link) await lockGuaranteeCustomer(manager, link.scopeKind === 'VISIT_GROUP' ? { visitGroupId: link.scopeId } : { serviceOrderId: link.scopeId });
  }

  /** Persist signed provider proof first so an invoice conflict cannot erase a paid callback. */
  private async handleVoucherVnpayIpn(reservationId: string, query: Record<string, string>): Promise<{ RspCode: string; Message: string }> {
    const merchantCode = this.config.get<string>('VNPAY_TMN_CODE');
    const hashSecret = this.config.get<string>('VNPAY_HASH_SECRET');
    if (!merchantCode || !hashSecret || !this.vouchersService) {
      return { RspCode: '99', Message: 'Funding unavailable' };
    }
    const outcome = await this.dataSource.transaction(async manager => {
      const decision = await recordSignedVoucherVnpayOutcome(manager, reservationId, query, merchantCode, hashSecret);
      if (decision.decision === 'RELEASE') {
        const link = await manager.findOneBy(VoucherPaymentLink, { reservationId });
        if (link?.paymentId) await manager.update(Payment,
          { id: link.paymentId, status: PaymentAttemptStatus.PENDING },
          { status: PaymentAttemptStatus.FAILED, failureCode: `VNPAY_${query.vnp_ResponseCode ?? 'UNKNOWN'}` });
        if (link?.visitGroupPaymentId) await manager.update(VisitGroupPayment,
          { id: link.visitGroupPaymentId, status: 'pending' },
          { status: 'failed', failureCode: `VNPAY_${query.vnp_ResponseCode ?? 'UNKNOWN'}` });
      }
      return decision;
    });
    if (outcome.decision === 'QUARANTINE' && query.vnp_ResponseCode === '00' && query.vnp_TransactionStatus === '00') {
      // FIN-03: a success for a link already closed as abandoned keeps the evidence and goes to staff with a case.
      const link = await this.dataSource.getRepository(VoucherPaymentLink).findOneBy({ reservationId });
      if (link?.paymentId) {
        const attempt = await this.dataSource.getRepository(Payment).findOneBy({ id: link.paymentId });
        if (attempt?.status === PaymentAttemptStatus.CANCELLED) return this.holdLateVnpayPayment('payment', attempt.id, query);
      } else if (link?.visitGroupPaymentId) {
        const attempt = await this.dataSource.getRepository(VisitGroupPayment).findOneBy({ id: link.visitGroupPaymentId });
        if (attempt?.status === 'cancelled') return this.holdLateVnpayPayment('visit_group_payment', attempt.id, query);
      }
    }
    if (outcome.decision !== 'SETTLE' || !outcome.providerPaidAt || !outcome.providerReference) {
      return { RspCode: '00', Message: 'Evidence retained' };
    }
    try {
      await this.dataSource.transaction(async manager => {
        await this.lockLinkCustomer(manager, reservationId);
        await lockVoucherFundingReservation(manager, reservationId);
        const link = await manager.findOne(VoucherPaymentLink, { where: { reservationId }, lock: { mode: 'pessimistic_write' } });
        if (!link || link.rail !== 'VNPAY' || link.providerTxnRef !== query.vnp_TxnRef ||
            linkCollected(link) !== Number(query.vnp_Amount) / 100) {
          throw new BusinessException(ErrorCodes.CONFLICT, 'Thanh toán ưu đãi không khớp.');
        }
        const paidAt = outcome.providerPaidAt!;
        const providerReference = outcome.providerReference!;
        if (link.scopeKind === 'SOLO' && link.paymentId) {
          const payment = await manager.findOne(Payment, { where: { id: link.paymentId }, lock: { mode: 'pessimistic_write' } });
          if (!payment || payment.status === PaymentAttemptStatus.VERIFIED) return;
          if (payment.status !== PaymentAttemptStatus.PENDING || !payment.invoiceId) {
            throw new BusinessException(ErrorCodes.CONFLICT, 'Payment attempt changed.');
          }
          const invoice = await manager.findOne(Invoice, { where: { id: payment.invoiceId }, lock: { mode: 'pessimistic_write' } });
          if (!invoice || invoice.paymentStatus === PaymentStatus.PAID ||
              Number(invoice.grandTotal) !== link.allocationSnapshot[0]?.originalGrossVnd) {
            throw new BusinessException(ErrorCodes.CONFLICT, 'Invoice changed after provider payment.');
          }
          payment.status = PaymentAttemptStatus.VERIFIED;
          payment.providerReference = providerReference;
          payment.verifiedAt = paidAt;
          await manager.save(Payment, payment);
          await applyGuarantee(manager, await heldByLink(manager, link));
          await this.markInvoicePaidOnline(manager, invoice, payment.requestedByUserId, paidAt);
          await commitVerifiedVoucherFunding(manager, payment.id);
          await this.vouchersService!.redeemSettled(payment.id, manager);
        } else if (link.scopeKind === 'VISIT_GROUP' && link.visitGroupPaymentId) {
          const payment = await manager.findOne(VisitGroupPayment, { where: { id: link.visitGroupPaymentId }, lock: { mode: 'pessimistic_write' } });
          if (!payment || payment.status === 'verified') return;
          if (payment.status !== 'pending' || payment.allocations.length !== link.allocationSnapshot.length) {
            throw new BusinessException(ErrorCodes.CONFLICT, 'Visit payment changed.');
          }
          const due = new Map(linkCollection(link).invoices.map(item => [item.invoiceId, item.customerDueVnd]));
          await applyGuarantee(manager, await heldByLink(manager, link));
          for (const allocation of payment.allocations) {
            const snapshot = link.allocationSnapshot.find(item => item.invoiceId === allocation.invoiceId);
            const invoice = await manager.findOne(Invoice, { where: { id: allocation.invoiceId }, lock: { mode: 'pessimistic_write' } });
            if (!snapshot || !invoice || invoice.paymentStatus === PaymentStatus.PAID ||
                invoice.serviceOrderId !== allocation.serviceOrderId ||
                Number(invoice.grandTotal) !== snapshot.originalGrossVnd ||
                Number(allocation.amount) !== due.get(allocation.invoiceId)) {
              throw new BusinessException(ErrorCodes.CONFLICT, 'Visit invoices changed after provider payment.');
            }
            await manager.save(Payment, manager.create(Payment, {
              invoiceId: invoice.id, commissionDueId: null, purpose: PaymentPurpose.INVOICE,
              amount: allocation.amount, currency: 'VND', mode: PaymentMode.LIVE,
              provider: 'vnpay', status: PaymentAttemptStatus.VERIFIED,
              idempotencyKey: `${payment.idempotencyKey}:${invoice.id}`,
              providerReference: `${providerReference}:${invoice.id}`.slice(0, 255),
              requestedByUserId: payment.requestedByUserId,
              failureCode: null, requestedAt: payment.requestedAt, verifiedAt: paidAt,
            }));
            await this.markInvoicePaidOnline(manager, invoice, payment.requestedByUserId, paidAt);
          }
          payment.status = 'verified';
          payment.verifiedAt = paidAt;
          payment.providerReference = providerReference;
          await manager.save(VisitGroupPayment, payment);
          await this.cancelOpenVisitPayments(manager, payment.visitGroupId, 'PAID_BY_VNPAY', payment.id);
          await commitVerifiedVoucherFunding(manager, payment.id);
          await this.vouchersService!.redeemSettled(payment.id, manager);
        } else {
          throw new BusinessException(ErrorCodes.CONFLICT, 'Voucher payment link changed.');
        }
      });
    } catch (error) {
      this.logger.error(`Voucher provider payment held for reconciliation: ${(error as Error).message}`);
      return { RspCode: '99', Message: 'Funding reconciliation required' };
    }
    return { RspCode: '00', Message: 'Confirm Success' };
  }

  /**
   * Browser return leg. Does not trust the redirect alone to mark anything paid — but
   * since IPN is an async webhook that a non-public backend (e.g. localhost in local
   * dev, or a slow network in prod) may never receive, this also makes one best-effort
   * server-to-server "querydr" call to VNPay to reconcile the payment immediately, using
   * the exact same `applyVerification` authority path as the IPN handler above.
   */
  async handleVnpayReturn(
    query: Record<string, string>,
  ): Promise<{
    ok: boolean;
    invoiceId: string | null;
    serviceOrderId: string | null;
    /** Set for a visit payment of several devices (PO 21/10/2026). */
    visitGroupId?: string;
    purpose?: PaymentPurpose;
    amount?: number;
    orderInfo?: string;
    payerRole?: string;
  }> {
    const hashSecret = this.config.get<string>('VNPAY_HASH_SECRET');
    if (!hashSecret || !verifySignature(query, hashSecret)) {
      return { ok: false, invoiceId: null, serviceOrderId: null };
    }
    const payment = await this.paymentRepository.findOne({
      where: { idempotencyKey: query.vnp_TxnRef, provider: 'vnpay' },
    });
    if (!payment) {
      return this.handleVisitVnpayReturn(query, hashSecret);
    }
    if (query.vnp_ResponseCode === '00' && payment.status === PaymentAttemptStatus.PENDING) {
      await this.reconcileVnpayPayment(payment, hashSecret).catch((error) => {
        this.logger.warn(`VNPay querydr reconciliation failed: ${(error as Error)?.message}`);
      });
    }
    const invoice = payment.invoiceId
      ? await this.invoiceRepository.findOneBy({ id: payment.invoiceId })
      : null;
    const payer = payment.requestedByUserId
      ? await this.dataSource.getRepository(User).findOne({ where: { id: payment.requestedByUserId }, select: { id: true, role: true } })
      : null;
    return {
      ok: query.vnp_ResponseCode === '00',
      invoiceId: payment.invoiceId ?? null,
      serviceOrderId: invoice?.serviceOrderId ?? null,
      purpose: payment.purpose,
      amount: Number(payment.amount),
      orderInfo: query.vnp_OrderInfo,
      payerRole: payer?.role,
    };
  }

  /** Best-effort synchronous reconciliation for the return leg; IPN remains authoritative for async delivery. */
  private async reconcileVnpayPayment(payment: Payment, hashSecret: string): Promise<void> {
    const tmnCode = this.config.get<string>('VNPAY_TMN_CODE');
    const queryDrUrl = this.config.get<string>('VNPAY_QUERYDR_URL');
    if (!tmnCode || !queryDrUrl) return;
    const orderInfo =
      payment.purpose === PaymentPurpose.WALLET_TOP_UP
        ? `Nap tien vi FixHome ${payment.idempotencyKey.substring(0, 16)}`
        : `Thanh toan hoa don ${payment.invoiceId ?? payment.idempotencyKey}`;
    const body = buildQueryDrRequest({
      tmnCode,
      hashSecret,
      txnRef: payment.idempotencyKey,
      orderInfo,
      transactionDate: payment.requestedAt,
      ipAddr: '127.0.0.1',
    });
    const response = await firstValueFrom(
      this.httpService.post(queryDrUrl, body).pipe(timeout(8000)),
    );
    const data = response.data as Record<string, string>;
    // BUG DETECTOR 60: an unsigned or forged answer, or one about another transaction, proves nothing.
    if (!verifyQueryDrResponse(data, { hashSecret, tmnCode, txnRef: payment.idempotencyKey })) {
      this.logger.warn(`VNPay querydr answer for payment ${payment.id} failed signature check; payment left as is`);
      return;
    }
    if (data.vnp_ResponseCode === '00' && data.vnp_TransactionStatus === '00') {
      const fundedLink = await this.findOptionalVoucherPaymentLink({ paymentId: payment.id });
      if (fundedLink) {
        // Querydr can close a funded payment only with the same signed PayDate proof as an IPN.
        await this.handleVnpayIpn(data);
        return;
      }
      const vnpAmount = Number(data.vnp_Amount) / 100;
      await this.applyVerification(
        payment,
        {
          outcome: 'verified',
          amount: vnpAmount,
          currency: 'VND',
          providerReference: data.vnp_TransactionNo || payment.idempotencyKey,
        },
        PaymentMode.LIVE,
      );
    }
  }

  private async declareVoucherCash(orderId: string, dto: CashSettlementDeclarationDto,
    actor: FinanceActor, reservationId: string): Promise<ReturnType<typeof toCashSettlementResponse>> {
    return this.dataSource.transaction(async manager => {
      const reference = await manager.findOneBy(ServiceOrder, { id: orderId });
      const booking = reference && await manager.findOneBy(Booking, { id: reference.bookingId });
      if (!reference || !booking || booking.visitGroupId) {
        throw new BusinessException(ErrorCodes.NOT_FOUND, 'Order not found');
      }
      const invoiceReference = await manager.findOneBy(Invoice, { serviceOrderId: orderId });
      if (!invoiceReference) throw new BusinessException(ErrorCodes.NOT_FOUND, 'Invoice not found');
      await lockGuaranteeCustomer(manager, { serviceOrderId: orderId });
      const quote = await this.quoteVoucherRail(manager, { reservationId,
        customerId: booking.customerId, scopeId: orderId, scopeKind: 'SOLO',
        rail: 'CASH', invoiceId: invoiceReference.id });
      const due = quote.total.customerDueVnd;
      if (this.requireWholeVnd(dto.declaredAmount, 'Declared amount') !== due) {
        throw new BusinessException(ErrorCodes.CASH_SETTLEMENT_MISMATCH, 'Số tiền mặt không khớp với số tiền khách cần trả.');
      }
      const order = await manager.findOne(ServiceOrder, { where: { id: orderId }, lock: { mode: 'pessimistic_write' } });
      const assignment = await manager.findOne(TechnicianAssignment, {
        where: { serviceOrderId: orderId, technicianId: actor.id, isActive: true },
      });
      const invoice = await manager.findOne(Invoice, { where: { id: invoiceReference.id }, lock: { mode: 'pessimistic_write' } });
      if (!order || !assignment || !invoice || invoice.serviceOrderId !== orderId ||
          Number(invoice.grandTotal) !== quote.total.originalGrossVnd ||
          invoice.paymentStatus === PaymentStatus.PAID ||
          ![ServiceOrderStatus.UNDER_REPAIR, ServiceOrderStatus.COMPLETED].includes(order.status)) {
        throw new BusinessException(ErrorCodes.CONFLICT, 'Hóa đơn đã thay đổi.');
      }
      await this.assertNoStoppedCollection(manager, orderId);
      await this.assertLegacyCashCompatibility(manager, 'SOLO', orderId);
      await this.assertNoLiveVnpayAttempt(manager, await this.orderInvoiceIds(manager, orderId), null, actor);
      const existing = await manager.findOne(CashSettlement, { where: { serviceOrderId: orderId }, lock: { mode: 'pessimistic_write' } });
      if (existing) {
        if (existing.status !== CashSettlementStatus.PENDING_CONFIRMATION ||
            existing.declaredByTechnicianId !== actor.id || Number(existing.declaredAmount) !== due) {
          throw new BusinessException(ErrorCodes.CONFLICT, 'Tiền mặt đã được khai báo.');
        }
        await this.bindVoucherPaymentAfterRecord(manager, { reservationId, rail: 'CASH', sourceId: existing.id,
          customerId: booking.customerId, scopeId: orderId, scopeKind: 'SOLO' });
        return toCashSettlementResponse(existing);
      }
      const settlement = await manager.save(CashSettlement, manager.create(CashSettlement, {
        serviceOrderId: orderId, declaredByTechnicianId: actor.id, declaredAmount: due,
        declaredAt: new Date(), status: CashSettlementStatus.PENDING_CONFIRMATION,
        technicianNotes: dto.technicianNotes ?? null, receiptEvidenceUrl: dto.receiptEvidenceUrl ?? null,
        confirmedByCustomerId: null, confirmedAmount: null, confirmedAt: null,
      }));
      await this.bindVoucherPaymentAfterRecord(manager, { reservationId, rail: 'CASH', sourceId: settlement.id,
        customerId: booking.customerId, scopeId: orderId, scopeKind: 'SOLO' });
      return toCashSettlementResponse(settlement);
    });
  }

  private async declareVoucherVisitCash(groupId: string, dto: CashSettlementDeclarationDto,
    actor: FinanceActor, reservationId: string) {
    return this.dataSource.transaction(async manager => {
      const group = await manager.findOneBy(VisitGroup, { id: groupId });
      if (!group) throw new BusinessException(ErrorCodes.NOT_FOUND, 'Visit not found');
      await lockGuaranteeCustomer(manager, { visitGroupId: groupId });
      const quote = await this.quoteVoucherRail(manager, { reservationId,
        customerId: group.customerId, scopeId: groupId, scopeKind: 'VISIT_GROUP', rail: 'CASH' });
      await this.visitAccess(manager, groupId, actor, true);
      const funded = allocateFundedVisitCharge(await this.readyVisitCharge(manager, groupId), quote);
      await this.assertNoStoppedCollection(manager, groupId, 'VISIT_GROUP');
      await this.assertLegacyCashCompatibility(manager, 'VISIT_GROUP', groupId);
      await this.assertNoLiveVnpayAttempt(manager, [], groupId, actor);
      if (this.requireWholeVnd(dto.declaredAmount, 'Declared amount') !== funded.customerDue) {
        throw new BusinessException(ErrorCodes.CASH_SETTLEMENT_MISMATCH, 'Số tiền mặt không khớp với số tiền khách cần trả.');
      }
      const existing = await manager.findOne(VisitGroupPayment, { where: {
        visitGroupId: groupId, rail: 'cash', status: 'pending_confirmation',
      }, lock: { mode: 'pessimistic_write' } });
      if (existing) {
        if (existing.requestedByUserId !== actor.id || Number(existing.amount) !== funded.customerDue ||
            !sameAllocations(existing.allocations, funded.allocations)) {
          throw new BusinessException(ErrorCodes.CONFLICT, 'Tiền mặt đã được khai báo.');
        }
        await this.bindVoucherPaymentAfterRecord(manager, { reservationId, rail: 'CASH', sourceId: existing.id,
          customerId: group.customerId, scopeId: groupId, scopeKind: 'VISIT_GROUP' });
        return { id: existing.id, status: existing.status, amount: Number(existing.amount) };
      }
      const payment = await manager.save(VisitGroupPayment, manager.create(VisitGroupPayment, {
        visitGroupId: groupId, rail: 'cash', status: 'pending_confirmation',
        amount: funded.customerDue, allocations: funded.allocations,
        idempotencyKey: `VOUCHER_CASH:${reservationId}`,
        requestedByUserId: actor.id, requestedAt: new Date(),
        providerReference: dto.technicianNotes?.slice(0, 255) ?? null,
      }));
      await this.bindVoucherPaymentAfterRecord(manager, { reservationId, rail: 'CASH', sourceId: payment.id,
        customerId: group.customerId, scopeId: groupId, scopeKind: 'VISIT_GROUP' });
      await manager.insert(Notification, { userId: group.customerId,
        title: 'Xác nhận tiền mặt cho lượt sửa',
        message: 'Kỹ thuật viên đã báo nhận tiền mặt cho cả lượt sửa. Vui lòng kiểm tra số tiền và xác nhận.',
        type: 'VISIT_CASH_DECLARED', referenceType: 'VISIT_GROUP', referenceId: groupId, isRead: false });
      return { id: payment.id, status: payment.status, amount: Number(payment.amount) };
    });
  }

  async declareCashSettlement(
    orderId: string,
    dto: CashSettlementDeclarationDto,
    actor: FinanceActor,
    voucherReservationId?: string,
  ): Promise<ReturnType<typeof toCashSettlementResponse>> {
    if (this.cashFirstEnabled() && !this.legacyCashCompatibilityEnabled()) {
      throw new BusinessException(ErrorCodes.CONFLICT, 'Vui lòng chờ khách chọn tiền mặt trước khi xác nhận đã nhận.');
    }
    if (actor.role !== Role.TECHNICIAN) {
      throw new BusinessException(
        ErrorCodes.OWNERSHIP_DENIED,
        'Only the assigned technician can declare cash received',
      );
    }
    if (voucherReservationId !== undefined) return this.declareVoucherCash(orderId, dto, actor, voucherReservationId);

    const result = await this.dataSource.transaction(async (manager) => {
      await lockGuaranteeCustomer(manager, { serviceOrderId: orderId });
      const orderRepository = manager.getRepository(ServiceOrder);
      const invoiceRepository = manager.getRepository(Invoice);
      const settlementRepository = manager.getRepository(CashSettlement);
      const order = await orderRepository.findOne({
        where: { id: orderId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!order) {
        throw new BusinessException(ErrorCodes.NOT_FOUND, 'Service order not found');
      }
      const assignment = await manager.findOne(TechnicianAssignment, {
        where: { serviceOrderId: orderId, technicianId: actor.id, isActive: true },
      });
      // A cancelled order's due inspection fee is collected by the technician who quoted it, never another one.
      const inspection = order.status === ServiceOrderStatus.CANCELLED
        ? await this.payableInspection(manager, orderId)
        : null;
      if (!assignment && inspection?.technicianId !== actor.id) {
        throw new BusinessException(ErrorCodes.OWNERSHIP_DENIED, 'Order not found');
      }
      const cashBooking = await manager.findOne(Booking, { where: { id: order.bookingId } });
      this.refuseVisitInvoice(cashBooking);
      // Serializes CASH-COLLECTED self-declaration with new jobs and withdrawal writes.
      if (
        !inspection &&
        ![ServiceOrderStatus.UNDER_REPAIR, ServiceOrderStatus.COMPLETED].includes(order.status)
      ) {
        throw new BusinessException(
          ErrorCodes.ORDER_INVALID_TRANSITION,
          'Order must be under repair or completed to declare cash payment',
        );
      }

      const invoice = await invoiceRepository.findOne({
        where: { serviceOrderId: orderId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!invoice) {
        throw new BusinessException(ErrorCodes.NOT_FOUND, 'Invoice not found');
      }
      if (invoice.paymentStatus === PaymentStatus.PAID) {
        throw new BusinessException(ErrorCodes.CONFLICT, 'Invoice is already paid');
      }
      await this.assertLegacyCashCompatibility(manager, 'SOLO', orderId);
      await this.assertNoLiveVnpayAttempt(manager, await this.orderInvoiceIds(manager, orderId), null, actor);

      if (this.requireWholeVnd(invoice.grandTotal, 'Invoice amount') <= 0) {
        throw new BusinessException(ErrorCodes.VALIDATION_FAILED, 'Hóa đơn 0 ₫ cần được khách hàng xác nhận miễn phí.');
      }
      const due = await this.dueForInvoice(manager, cashBooking, invoice);
      this.assertSomethingToPay(due);
      await this.assertNewCollectionAllowed(manager, order.id);

      let settlement = await settlementRepository.findOne({
        where: { serviceOrderId: orderId },
        lock: { mode: 'pessimistic_write' },
      });
      if (settlement?.status === CashSettlementStatus.CONFIRMED) {
        throw new BusinessException(ErrorCodes.CONFLICT, 'Cash settlement is already confirmed');
      }
      if (settlement?.status === CashSettlementStatus.DISPUTED) {
        throw new BusinessException(
          ErrorCodes.CONFLICT,
          'Disputed cash settlement must be resolved through Support Cases',
        );
      }

      settlement ??= settlementRepository.create({
        serviceOrderId: orderId,
        declaredByTechnicianId: actor.id,
      });
      settlement.declaredByTechnicianId = actor.id;
      settlement.declaredAmount = this.requireWholeVnd(
        dto.declaredAmount,
        'Declared amount',
      );
      settlement.declaredAt = new Date();
      settlement.technicianNotes = dto.technicianNotes ?? null;
      settlement.receiptEvidenceUrl = dto.receiptEvidenceUrl ?? null;
      settlement.confirmedByCustomerId = null;
      settlement.confirmedAmount = null;
      settlement.confirmedAt = null;
      settlement.disputeReason = null;
      settlement.disputedByCustomerId = null;
      settlement.disputedAt = null;

      const mismatch = settlement.declaredAmount !== due.dueVnd;
      if (mismatch) {
        const now = new Date();
        settlement.status = CashSettlementStatus.DISPUTED;
        settlement.disputeReason =
          'Technician declaration does not match the server invoice amount';
        settlement.disputedAt = now;
        const savedSettlement = await settlementRepository.save(settlement);
        const booking = await manager.findOne(Booking, {
          where: { id: order.bookingId },
        });
        await this.openCashMismatchCase(
          manager,
          order,
          invoice,
          savedSettlement,
          actor,
          booking?.customerId ?? null,
          null,
          due.dueVnd,
        );
        await this.auditLogService.logWithManager(manager, {
          actorUserId: actor.id,
          actorRole: actor.role,
          action: 'CASH_SETTLEMENT_DISPUTED',
          resourceType: 'cash_settlement',
          resourceId: savedSettlement.id,
          after: {
            status: savedSettlement.status,
            expectedAmount: due.dueVnd,
            declaredAmount: Number(savedSettlement.declaredAmount),
          },
        });
        return { settlement: savedSettlement, mismatch: true };
      }

      settlement.status = CashSettlementStatus.PENDING_CONFIRMATION;
      const savedSettlement = await settlementRepository.save(settlement);
      await this.auditLogService.logWithManager(manager, {
        actorUserId: actor.id,
        actorRole: actor.role,
        action: 'CASH_SETTLEMENT_DECLARED',
        resourceType: 'cash_settlement',
        resourceId: savedSettlement.id,
        after: {
          status: savedSettlement.status,
          amount: Number(savedSettlement.declaredAmount),
        },
      });
      return { settlement: savedSettlement, mismatch: false };
    });

    if (result.mismatch) {
      throw new BusinessException(
        ErrorCodes.CASH_SETTLEMENT_MISMATCH,
        'Declared cash amount does not match the server invoice; support review is required',
      );
    }
    return toCashSettlementResponse(result.settlement);
  }

  private async confirmVoucherCash(orderId: string, dto: CashSettlementConfirmationDto,
    actor: FinanceActor, reservationId: string): Promise<ReturnType<typeof toCashSettlementResponse>> {
    if (!this.walletService || !this.vouchersService) {
      throw new BusinessException(ErrorCodes.PAYMENT_PROVIDER_UNAVAILABLE, 'Thanh toán ưu đãi chưa sẵn sàng.');
    }
    return this.dataSource.transaction(async manager => {
      await lockGuaranteeCustomer(manager, { serviceOrderId: orderId });
      await lockVoucherFundingReservation(manager, reservationId);
      const link = await manager.findOneBy(VoucherPaymentLink, { reservationId });
      if (!link || link.rail !== 'CASH' || link.scopeKind !== 'SOLO' ||
          link.scopeId !== orderId || link.customerId !== actor.id || !link.cashSettlementId) {
        throw new BusinessException(ErrorCodes.OWNERSHIP_DENIED, 'Cash settlement not found');
      }
      const due = linkCollected(link);
      const order = await manager.findOne(ServiceOrder, { where: { id: orderId }, lock: { mode: 'pessimistic_write' } });
      const booking = order && await manager.findOneBy(Booking, { id: order.bookingId });
      const invoice = order && await manager.findOne(Invoice, { where: { serviceOrderId: orderId }, lock: { mode: 'pessimistic_write' } });
      const settlement = await manager.findOne(CashSettlement, { where: { id: link.cashSettlementId }, lock: { mode: 'pessimistic_write' } });
      if (!order || !booking || booking.customerId !== actor.id || booking.visitGroupId ||
          !invoice || !settlement || settlement.serviceOrderId !== orderId ||
          Number(invoice.grandTotal) !== link.originalGrossVnd ||
          Number(settlement.declaredAmount) !== due) {
        throw new BusinessException(ErrorCodes.CONFLICT, 'Cash settlement changed.');
      }
      if (settlement.status === CashSettlementStatus.CONFIRMED) return toCashSettlementResponse(settlement);
      if (settlement.status !== CashSettlementStatus.PENDING_CONFIRMATION ||
          invoice.paymentStatus === PaymentStatus.PAID) {
        throw new BusinessException(ErrorCodes.CONFLICT, 'Cash settlement is no longer pending.');
      }
      const agreed = dto.agreed === true &&
        (dto.confirmedAmount === undefined ||
          this.requireWholeVnd(dto.confirmedAmount, 'Confirmed amount') === due);
      if (!agreed) {
        settlement.status = CashSettlementStatus.DISPUTED;
        settlement.confirmedByCustomerId = null;
        settlement.confirmedAmount = dto.confirmedAmount === undefined ? null
          : this.requireWholeVnd(dto.confirmedAmount, 'Confirmed amount');
        settlement.confirmedAt = null;
        settlement.disputeReason = dto.disputeReason ?? 'Customer disputed voucher cash amount';
        settlement.disputedByCustomerId = actor.id;
        settlement.disputedAt = new Date();
        await manager.save(CashSettlement, settlement);
        await this.supportCasesService.openCase({
          caseType: SupportCaseType.CASH_MISMATCH,
          reason: 'Tiền mặt sau ưu đãi chưa khớp',
          description: [`Đơn ${orderId}: cần thu ${due} VND`,
            `thợ báo ${settlement.declaredAmount} VND`,
            dto.confirmedAmount === undefined ? null : `khách xác nhận ${dto.confirmedAmount} VND`,
            dto.disputeReason ?? null].filter(Boolean).join('; '),
          bookingId: order.bookingId,
          serviceOrderId: order.id,
          customerId: actor.id,
          technicianId: settlement.declaredByTechnicianId,
          createdByUserId: actor.id,
        }, manager);
        return toCashSettlementResponse(settlement);
      }
      const now = new Date();
      settlement.status = CashSettlementStatus.CONFIRMED;
      settlement.confirmedByCustomerId = actor.id;
      settlement.confirmedAmount = due;
      settlement.confirmedAt = now;
      settlement.disputeReason = null;
      await manager.save(CashSettlement, settlement);
      await applyGuarantee(manager, await heldByLink(manager, link), { cashTechnicians: new Map([[invoice.id, settlement.declaredByTechnicianId]]), actor });
      await this.applyConfirmedCash(manager, { order, invoice, settlement, actor, now,
        collectedAmount: due });
      await commitConfirmedCashVoucherFunding(manager, reservationId, this.walletService!);
      await this.vouchersService!.redeemSettled(settlement.id, manager);
      return toCashSettlementResponse(settlement);
    });
  }

  async confirmVoucherCashByReservation(orderId: string, dto: CashSettlementConfirmationDto,
    actor: FinanceActor, reservationId: string): Promise<ReturnType<typeof toCashSettlementResponse>> {
    if (actor.role !== Role.CUSTOMER) {
      throw new BusinessException(ErrorCodes.OWNERSHIP_DENIED, 'Only the customer can confirm cash payment');
    }
    if (this.cashFirstEnabled() && await this.dataSource.getRepository(CashPaymentIntent).exists({
      where: { scopeKind: 'SOLO', scopeId: orderId, status: In(['pending', 'received']) },
    })) {
      throw new BusinessException(ErrorCodes.CONFLICT, 'Yêu cầu tiền mặt mới không cần khách xác nhận lần nữa.');
    }
    return this.confirmVoucherCash(orderId, dto, actor, reservationId);
  }

  private async confirmVoucherVisitCash(groupId: string, dto: CashSettlementConfirmationDto,
    actor: FinanceActor, reservationId: string) {
    if (!this.walletService || !this.vouchersService) {
      throw new BusinessException(ErrorCodes.PAYMENT_PROVIDER_UNAVAILABLE, 'Thanh toán ưu đãi chưa sẵn sàng.');
    }
    return this.dataSource.transaction(async manager => {
      await lockGuaranteeCustomer(manager, { visitGroupId: groupId });
      await lockVoucherFundingReservation(manager, reservationId);
      const link = await manager.findOneBy(VoucherPaymentLink, { reservationId });
      if (!link || link.rail !== 'CASH' || link.scopeKind !== 'VISIT_GROUP' ||
          link.scopeId !== groupId || link.customerId !== actor.id || !link.visitGroupPaymentId) {
        throw new BusinessException(ErrorCodes.OWNERSHIP_DENIED, 'Visit cash settlement not found');
      }
      const due = linkCollected(link);
      await this.visitAccess(manager, groupId, actor, true);
      const payment = await manager.findOne(VisitGroupPayment, {
        where: { id: link.visitGroupPaymentId }, lock: { mode: 'pessimistic_write' },
      });
      if (!payment || payment.visitGroupId !== groupId || payment.rail !== 'cash' ||
          Number(payment.amount) !== due) {
        throw new BusinessException(ErrorCodes.CONFLICT, 'Visit cash settlement changed.');
      }
      if (payment.status === 'verified') return { id: payment.id, status: payment.status, amount: Number(payment.amount) };
      if (payment.status !== 'pending_confirmation') {
        throw new BusinessException(ErrorCodes.CONFLICT, 'Visit cash settlement is no longer pending.');
      }
      const funded = allocateFundedVisitCharge(await this.readyVisitCharge(manager, groupId), linkCollection(link));
      if (!sameAllocations(payment.allocations, funded.allocations) ||
          dto.agreed !== true ||
          (dto.confirmedAmount !== undefined &&
            this.requireWholeVnd(dto.confirmedAmount, 'Confirmed amount') !== due)) {
        payment.status = 'disputed';
        payment.failureCode = 'CUSTOMER_DISPUTED';
        await manager.save(VisitGroupPayment, payment);
        const first = payment.allocations[0];
        const order = first && await manager.findOneBy(ServiceOrder, { id: first.serviceOrderId });
        await this.supportCasesService.openCase({
          caseType: SupportCaseType.CASH_MISMATCH,
          reason: 'Tiền mặt của lượt sửa nhiều máy chưa khớp',
          description: [`Lượt ${groupId}: thợ báo ${due} VND`,
            dto.confirmedAmount === undefined ? null : `khách xác nhận ${dto.confirmedAmount} VND`,
            dto.disputeReason ?? null].filter(Boolean).join('; '),
          bookingId: order?.bookingId ?? null,
          serviceOrderId: order?.id ?? null,
          customerId: actor.id,
          technicianId: payment.requestedByUserId,
          createdByUserId: actor.id,
        }, manager);
        return { id: payment.id, status: payment.status, amount: Number(payment.amount) };
      }
      const now = new Date();
      await applyGuarantee(manager, await heldByLink(manager, link), {
        cashTechnicians: new Map(payment.allocations.map(item => [item.invoiceId, payment.requestedByUserId])), actor });
      for (const allocation of payment.allocations) {
        const order = await manager.findOneOrFail(ServiceOrder, { where: { id: allocation.serviceOrderId }, lock: { mode: 'pessimistic_write' } });
        const invoice = await manager.findOneOrFail(Invoice, { where: { id: allocation.invoiceId } });
        const settlement = await manager.save(CashSettlement, manager.create(CashSettlement, {
          serviceOrderId: order.id, declaredByTechnicianId: payment.requestedByUserId,
          declaredAmount: allocation.amount, declaredAt: payment.requestedAt,
          status: CashSettlementStatus.CONFIRMED, confirmedByCustomerId: actor.id,
          confirmedAmount: allocation.amount, confirmedAt: now,
          technicianNotes: `Thu chung lượt sửa ${groupId}`,
        }));
        await this.applyConfirmedCash(manager, { order, invoice, settlement, actor, now,
          collectedAmount: allocation.amount });
      }
      payment.status = 'verified';
      payment.verifiedAt = now;
      await manager.save(VisitGroupPayment, payment);
      await this.cancelOpenVisitPayments(manager, groupId, 'CASH_CONFIRMED', payment.id);
      await commitConfirmedCashVoucherFunding(manager, reservationId, this.walletService!);
      await this.vouchersService!.redeemSettled(payment.id, manager);
      return { id: payment.id, status: payment.status, amount: Number(payment.amount) };
    });
  }

  async confirmVoucherVisitCashByReservation(groupId: string, dto: CashSettlementConfirmationDto,
    actor: FinanceActor, reservationId: string) {
    if (actor.role !== Role.CUSTOMER) {
      throw new BusinessException(ErrorCodes.OWNERSHIP_DENIED, 'Only the customer can confirm cash payment');
    }
    if (this.cashFirstEnabled() && await this.dataSource.getRepository(CashPaymentIntent).exists({
      where: { scopeKind: 'VISIT_GROUP', scopeId: groupId, status: In(['pending', 'received']) },
    })) {
      throw new BusinessException(ErrorCodes.CONFLICT, 'Yêu cầu tiền mặt mới không cần khách xác nhận lần nữa.');
    }
    return this.confirmVoucherVisitCash(groupId, dto, actor, reservationId);
  }

  async confirmCashSettlement(
    orderId: string,
    dto: CashSettlementConfirmationDto,
    actor: FinanceActor,
  ): Promise<ReturnType<typeof toCashSettlementResponse>> {
    if (actor.role !== Role.CUSTOMER) {
      throw new BusinessException(
        ErrorCodes.OWNERSHIP_DENIED,
        'Only the invoice customer can confirm cash payment',
      );
    }

    if (this.cashFirstEnabled() && await this.dataSource.getRepository(CashPaymentIntent).exists({
      where: { scopeKind: 'SOLO', scopeId: orderId, status: In(['pending', 'received']) },
    })) {
      throw new BusinessException(ErrorCodes.CONFLICT, 'Yêu cầu tiền mặt mới không cần khách xác nhận lần nữa.');
    }

    const fundedCash = await this.dataSource.getRepository(CashSettlement).findOneBy({ serviceOrderId: orderId });
    if (fundedCash) {
      const link = await this.findOptionalVoucherPaymentLink({ cashSettlementId: fundedCash.id });
      if (link) return this.confirmVoucherCash(orderId, dto, actor, link.reservationId);
    }

    const result = await this.dataSource.transaction(async (manager) => {
      await lockGuaranteeCustomer(manager, { serviceOrderId: orderId });
      const orderRepository = manager.getRepository(ServiceOrder);
      const invoiceRepository = manager.getRepository(Invoice);
      const settlementRepository = manager.getRepository(CashSettlement);
      const order = await orderRepository.findOne({
        where: { id: orderId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!order) {
        throw new BusinessException(ErrorCodes.NOT_FOUND, 'Service order not found');
      }
      const booking = await manager.findOne(Booking, {
        where: { id: order.bookingId },
      });
      if (!booking || booking.customerId !== actor.id) {
        throw new BusinessException(ErrorCodes.OWNERSHIP_DENIED, 'Order not found');
      }
      this.refuseVisitInvoice(booking);
      const invoice = await invoiceRepository.findOne({
        where: { serviceOrderId: orderId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!invoice) {
        throw new BusinessException(ErrorCodes.NOT_FOUND, 'Invoice not found');
      }
      const settlement = await settlementRepository.findOne({
        where: { serviceOrderId: orderId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!settlement) {
        throw new BusinessException(
          ErrorCodes.NOT_FOUND,
          'No cash settlement declaration found for this order',
        );
      }
      if (settlement.status === CashSettlementStatus.CONFIRMED) {
        return { settlement, mismatch: false };
      }
      if (invoice.paymentStatus === PaymentStatus.PAID) {
        throw new BusinessException(ErrorCodes.CONFLICT, 'Invoice is already paid');
      }
      if (settlement.status === CashSettlementStatus.DISPUTED) {
        throw new BusinessException(
          ErrorCodes.CONFLICT,
          'Disputed cash settlement must be resolved through Support Cases',
        );
      }

      const due = await this.dueForInvoice(manager, booking, invoice);
      const invoiceAmount = due.dueVnd;
      await this.assertNotAwaitingHandoverUpdate(manager, order.id);
      await this.assertLegacyCollectionAllowed(manager, order.id);
      const declaredAmount = this.requireWholeVnd(
        settlement.declaredAmount,
        'Declared amount',
      );
      const confirmedAmount =
        dto.confirmedAmount === undefined
          ? null
          : this.requireWholeVnd(dto.confirmedAmount, 'Confirmed amount');
      const exactMatch =
        dto.agreed === true &&
        declaredAmount === invoiceAmount &&
        (confirmedAmount === null || confirmedAmount === invoiceAmount);

      if (!exactMatch) {
        const now = new Date();
        settlement.status = CashSettlementStatus.DISPUTED;
        settlement.confirmedByCustomerId = null;
        settlement.confirmedAmount = confirmedAmount;
        settlement.confirmedAt = null;
        settlement.disputeReason =
          dto.disputeReason ?? 'Customer disputed the cash settlement amount';
        settlement.disputedByCustomerId = actor.id;
        settlement.disputedAt = now;
        const savedSettlement = await settlementRepository.save(settlement);
        await this.openCashMismatchCase(
          manager,
          order,
          invoice,
          savedSettlement,
          actor,
          booking.customerId,
          dto.confirmedAmount ?? null,
          invoiceAmount,
        );
        await this.auditLogService.logWithManager(manager, {
          actorUserId: actor.id,
          actorRole: actor.role,
          action: 'CASH_SETTLEMENT_DISPUTED',
          resourceType: 'cash_settlement',
          resourceId: savedSettlement.id,
          after: {
            status: savedSettlement.status,
            expectedAmount: invoiceAmount,
            declaredAmount,
            confirmedAmount,
          },
        });
        return { settlement: savedSettlement, mismatch: true };
      }

      const now = new Date();
      settlement.status = CashSettlementStatus.CONFIRMED;
      settlement.confirmedByCustomerId = actor.id;
      settlement.confirmedAmount = invoiceAmount;
      settlement.confirmedAt = now;
      settlement.disputeReason = null;
      settlement.disputedByCustomerId = null;
      settlement.disputedAt = null;
      const savedSettlement = await settlementRepository.save(settlement);
      await applyGuarantee(manager, due.held, { cashTechnicians: new Map([[invoice.id, savedSettlement.declaredByTechnicianId]]), actor });
      await this.applyConfirmedCash(manager, { order, invoice, settlement: savedSettlement, actor, now, collectedAmount: invoiceAmount });
      await this.auditLogService.logWithManager(manager, {
        actorUserId: actor.id,
        actorRole: actor.role,
        action: 'CASH_SETTLEMENT_CONFIRMED',
        resourceType: 'cash_settlement',
        resourceId: savedSettlement.id,
        after: {
          status: savedSettlement.status,
          amount: invoiceAmount,
          invoicePaymentStatus: invoice.paymentStatus,
        },
      });
      return { settlement: savedSettlement, mismatch: false };
    });

    if (result.mismatch) {
      throw new BusinessException(
        ErrorCodes.CASH_SETTLEMENT_MISMATCH,
        'Cash amount was not confirmed; support review is required',
      );
    }
    return toCashSettlementResponse(result.settlement);
  }

  async getCashSettlement(
    orderId: string,
    actor: FinanceActor,
  ): Promise<ReturnType<typeof toCashSettlementResponse> | null> {
    const order = await this.serviceOrderRepository.findOneBy({ id: orderId });
    if (!order) {
      throw new BusinessException(ErrorCodes.OWNERSHIP_DENIED, 'Order not found');
    }
    await this.assertOrderAccess(order, actor);
    const settlement = await this.cashSettlementRepository.findOne({
      where: { serviceOrderId: orderId },
    });
    return settlement ? toCashSettlementResponse(settlement) : null;
  }

  async getCommissionDues(
    actor: FinanceActor,
  ): Promise<{ data: CommissionDueResponseDto[]; totalDue: number }> {
    if (actor.role !== Role.TECHNICIAN) {
      throw new BusinessException(ErrorCodes.OWNERSHIP_DENIED, 'Commission dues not found');
    }
    const dues = await this.commissionDueRepository.find({
      where: { technicianId: actor.id },
      relations: ['serviceOrder'],
      order: { createdAt: 'DESC' },
    });
    return {
      data: dues.map(toCommissionDueResponse),
      totalDue: dues
        .filter((due) => due.status === CommissionDueStatus.PENDING)
        .reduce((sum, due) => sum + Number(due.dueAmount), 0),
    };
  }

  async initiateCommissionDuePayment(
    dueId: string,
    actor: FinanceActor,
    dto: InitiatePaymentDto,
  ): Promise<PaymentResponseDto> {
    if (actor.role !== Role.TECHNICIAN) {
      throw new BusinessException(ErrorCodes.OWNERSHIP_DENIED, 'Commission due not found');
    }
    const mode = await this.getPaymentMode();
    const payment = await this.dataSource.transaction(async (manager) => {
      const dueRepository = manager.getRepository(CommissionDue);
      const paymentRepository = manager.getRepository(Payment);
      const due = await dueRepository.findOne({
        where: { id: dueId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!due || due.technicianId !== actor.id) {
        throw new BusinessException(ErrorCodes.NOT_FOUND, 'Commission due record not found');
      }
      const existing = await paymentRepository.findOne({
        where: { idempotencyKey: dto.idempotencyKey },
        lock: { mode: 'pessimistic_write' },
      });
      if (existing) {
        if (
          existing.commissionDueId !== due.id ||
          existing.purpose !== PaymentPurpose.COMMISSION_DUE ||
          existing.requestedByUserId !== actor.id
        ) {
          throw new BusinessException(
            ErrorCodes.PAYMENT_IDEMPOTENCY_CONFLICT,
            'Idempotency key is already bound to another payment',
          );
        }
        return existing;
      }
      if (due.status === CommissionDueStatus.PAID) {
        throw new BusinessException(
          ErrorCodes.CONFLICT,
          'Commission due is already paid; no new payment attempt was created',
        );
      }
      const payment = paymentRepository.create({
        invoiceId: null,
        commissionDueId: due.id,
        purpose: PaymentPurpose.COMMISSION_DUE,
        amount: this.requireWholeVnd(due.dueAmount, 'Commission due amount'),
        currency: 'VND',
        mode,
        provider: null,
        status: PaymentAttemptStatus.PENDING,
        idempotencyKey: dto.idempotencyKey,
        requestedByUserId: actor.id,
        failureCode: null,
        requestedAt: new Date(),
        verifiedAt: null,
      });
      return paymentRepository.save(payment);
    });

    const effectiveMode = payment.mode;
    if (payment.status !== PaymentAttemptStatus.PENDING) {
      return toPaymentResponse(payment);
    }
    if (effectiveMode === PaymentMode.DEMO) {
      return toPaymentResponse(payment);
    }
    const verification = await this.verifyPayment({
      amount: Number(payment.amount),
      currency: 'VND',
      mode: effectiveMode,
      purpose: PaymentPurpose.COMMISSION_DUE,
      commissionDueId: payment.commissionDueId,
    });
    const applied = await this.applyVerification(payment, verification, effectiveMode);
    if (applied.status === PaymentAttemptStatus.FAILED) {
      throw new BusinessException(
        applied.failureCode === ErrorCodes.PAYMENT_AMOUNT_MISMATCH
          ? ErrorCodes.PAYMENT_AMOUNT_MISMATCH
          : ErrorCodes.PAYMENT_PROVIDER_UNAVAILABLE,
        'Payment verification failed; the commission due was not marked paid',
      );
    }
    return toPaymentResponse(applied);
  }

  async listPlatformDues(
    query: PlatformDueQueryDto,
  ): Promise<{ data: PlatformDueResponseDto[]; total: number }> {
    // The order code comes from the same query (the console showed only "Xem đơn"). One order per due, so
    // offset/limit pages correctly without the extra DISTINCT query skip/take would add.
    const qb = this.platformDueRepository
      .createQueryBuilder('due')
      .leftJoinAndMapOne('due.serviceOrder', ServiceOrder, 'so', 'so.id = due.serviceOrderId')
      .select(['due', 'so.id', 'so.code'])
      .orderBy('due.createdAt', 'DESC')
      .offset(query.skip)
      .limit(query.limit);
    // By the day the due was raised, Vietnam time (PO 23/12/2026: the admin exports a period).
    const days = vnDayRange(query.from, query.to);
    if (!days) throw new BadRequestException('Khoảng ngày không hợp lệ.');
    const conditions: string[] = [];
    if (query.status) conditions.push('due.status = :status');
    if (days.from) conditions.push('due.createdAt >= :fromDay');
    if (days.toExclusive) conditions.push('due.createdAt < :toDay');
    if (conditions.length) {
      qb.where(conditions.join(' AND '), {
        ...(query.status ? { status: query.status } : {}),
        ...(days.from ? { fromDay: days.from } : {}),
        ...(days.toExclusive ? { toDay: days.toExclusive } : {}),
      });
    }
    const [dues, total] = await qb.getManyAndCount();
    // Bug 431: whose due it is and the parts fee inside it, read once for the page.
    const extra = new Map<string, { technician_id: string | null; technician_name: string | null; parts_fee: string | null }>();
    if (dues.length) {
      const rows: Array<{ invoice_id: string; technician_id: string | null; technician_name: string | null; parts_fee: string | null }> = await this.dataSource.query(
        `SELECT i.id AS invoice_id, i.parts_warranty_ops_fee AS parts_fee, tu.id AS technician_id, tu.full_name AS technician_name
           FROM invoices i
           LEFT JOIN technician_assignments ta ON ta.service_order_id = i.service_order_id AND ta.is_active = true
           LEFT JOIN users tu ON tu.id = ta.technician_id
          WHERE i.id = ANY($1::uuid[])`,
        [[...new Set(dues.map((d) => d.invoiceId))]],
      );
      for (const r of rows) extra.set(r.invoice_id, r);
    }
    return {
      data: dues.map((due) => {
        const more = extra.get(due.invoiceId);
        return {
          ...toPlatformDueResponse(due),
          orderCode: (due as PlatformDue & { serviceOrder?: Pick<ServiceOrder, 'code'> | null }).serviceOrder?.code ?? null,
          technicianId: more?.technician_id ?? null,
          technicianName: more?.technician_name ?? null,
          partsFeeSnapshot: Number(more?.parts_fee ?? 0),
        };
      }),
      total,
    };
  }

  /**
   * Read-only eligibility hook for Dev1 server-side integration.
   * Returns true when the technician carries any active unpaid platform debt:
   * a canonical PlatformDue in PENDING status on a service order where this
   * technician holds an ACTIVE assignment (isActive=true), or a legacy
   * CommissionDue in PENDING status. Bounded single-row/EXISTS queries only;
   * historic (isActive=false) assignments never attribute debt, no unbounded
   * In(list), no cache, no mutation, no ServiceOrder status change.
   */
  async hasActiveUnpaidPlatformDue(technicianId: string): Promise<boolean> {
    if (typeof technicianId !== 'string' || technicianId.trim().length === 0) {
      throw new BusinessException(
        ErrorCodes.VALIDATION_FAILED,
        'Technician id must be provided',
      );
    }

    const legacyPending = await this.commissionDueRepository.exists({
      where: { technicianId, status: CommissionDueStatus.PENDING },
    });
    if (legacyPending) {
      return true;
    }

    const pendingPlatformDue = await this.platformDueRepository
      .createQueryBuilder('due')
      .innerJoin(
        TechnicianAssignment,
        'activeAssignment',
        'activeAssignment.serviceOrderId = due.serviceOrderId ' +
          'AND activeAssignment.technicianId = :technicianId ' +
          'AND activeAssignment.isActive = :isActive',
        { technicianId, isActive: true },
      )
      .where('due.status = :pendingStatus', {
        pendingStatus: PlatformDueStatus.PENDING,
      })
      .select('due.id')
      .limit(1)
      .getOne();
    return pendingPlatformDue !== null;
  }

  /**
   * Read-only payment hook for Dev1 server-side integration.
   * Server authoritative: the single truth source is the canonical Invoice
   * paymentStatus. A CONFIRMED cash settlement always marks the invoice PAID
   * in the same transaction, so cash follows invoice semantics here instead
   * of a second truth source. Never trusts client success, never transitions
   * ServiceOrder.status. Unknown orders and missing invoices report false.
   */
  async isOrderPaymentSatisfied(serviceOrderId: string): Promise<boolean> {
    if (typeof serviceOrderId !== 'string' || serviceOrderId.trim().length === 0) {
      throw new BusinessException(
        ErrorCodes.VALIDATION_FAILED,
        'Service order id must be provided',
      );
    }

    const order = await this.serviceOrderRepository.findOne({
      where: { id: serviceOrderId },
      select: ['id'],
    });
    if (!order) {
      return false;
    }
    const invoice = await this.invoiceRepository.findOne({
      where: { serviceOrderId },
      select: ['paymentStatus'],
    });
    if (!invoice) {
      return false;
    }
    return invoice.paymentStatus === PaymentStatus.PAID;
  }

  private async assertOrderAccess(
    order: ServiceOrder,
    actor: FinanceActor,
    manager?: EntityManager,
  ): Promise<void> {
    if (actor.role === Role.ADMIN || actor.role === Role.SERVICE_MANAGER) return;
    const bookingRepository = manager?.getRepository(Booking) ?? this.bookingRepository;
    const assignmentRepository =
      manager?.getRepository(TechnicianAssignment) ?? this.assignmentRepository;
    const booking = await bookingRepository.findOneBy({ id: order.bookingId });
    if (actor.role === Role.CUSTOMER && booking?.customerId === actor.id) return;
    if (actor.role === Role.TECHNICIAN) {
      const assignment = await assignmentRepository.findOne({
        where: { serviceOrderId: order.id, technicianId: actor.id, isActive: true },
      });
      if (assignment) return;
      // The quoting technician still reads a cancelled order's inspection invoice to collect it.
      if (order.status === ServiceOrderStatus.CANCELLED &&
          (await this.payableInspection(manager ?? this.dataSource.manager, order.id))?.technicianId === actor.id) return;
    }
    throw new BusinessException(ErrorCodes.OWNERSHIP_DENIED, 'Order not found');
  }

  async getPaymentMode(): Promise<PaymentMode> {
    const raw = (await this.configService.getString('payment.mode', 'LIVE'))
      .trim()
      .toUpperCase();
    if (raw === PaymentMode.DEMO) return PaymentMode.DEMO;
    if (raw === PaymentMode.LIVE) return PaymentMode.LIVE;
    throw new BusinessException(
      ErrorCodes.PAYMENT_PROVIDER_UNAVAILABLE,
      'Payment mode is not configured',
    );
  }

  private async verifyPayment(
    input: Parameters<PaymentVerificationPort['verify']>[0],
  ) {
    try {
      return await this.paymentVerificationPort.verify(input);
    } catch {
      return { outcome: 'unavailable' as const, code: 'PAYMENT_PROVIDER_UNAVAILABLE' as const };
    }
  }

  private async applyVerification(
    payment: Payment,
    verification: Awaited<ReturnType<PaymentVerificationPort['verify']>>,
    mode: PaymentMode,
  ): Promise<Payment> {
    if (verification.outcome === 'unavailable') {
      if (mode === PaymentMode.DEMO) {
        return payment;
      }
      await this.dataSource.transaction(async (manager) => {
        const repository = manager.getRepository(Payment);
        const current = await repository.findOne({
          where: { id: payment.id },
          lock: { mode: 'pessimistic_write' },
        });
        if (current && current.status === PaymentAttemptStatus.PENDING) {
          current.status = PaymentAttemptStatus.FAILED;
          current.failureCode = ErrorCodes.PAYMENT_PROVIDER_UNAVAILABLE;
          await repository.save(current);
        }
      });
      throw new BusinessException(
        ErrorCodes.PAYMENT_PROVIDER_UNAVAILABLE,
        'Payment provider verification is unavailable; payment was not completed',
      );
    }

    if (
      verification.currency !== 'VND' ||
      !Number.isSafeInteger(verification.amount) ||
      verification.amount !== Number(payment.amount) ||
      typeof verification.providerReference !== 'string' ||
      verification.providerReference.trim().length === 0 ||
      verification.providerReference.length > 255
    ) {
      const failed = await this.dataSource.transaction(async (manager) => {
        const repository = manager.getRepository(Payment);
        const current = await repository.findOne({
          where: { id: payment.id },
          lock: { mode: 'pessimistic_write' },
        });
        if (!current) throw new BusinessException(ErrorCodes.NOT_FOUND, 'Payment not found');
        current.status = PaymentAttemptStatus.FAILED;
        current.failureCode = ErrorCodes.PAYMENT_AMOUNT_MISMATCH;
        return repository.save(current);
      });
      throw new BusinessException(
        ErrorCodes.PAYMENT_AMOUNT_MISMATCH,
        'Provider verification did not match the server invoice amount',
        { paymentId: failed.id },
      );
    }

    return this.dataSource.transaction(async (manager) => {
      if (payment.purpose === PaymentPurpose.INVOICE) await lockGuaranteeCustomer(manager, { invoiceId: payment.invoiceId });
      const paymentRepository = manager.getRepository(Payment);
      const current = await paymentRepository.findOne({
        where: { id: payment.id },
        lock: { mode: 'pessimistic_write' },
      });
      if (!current) throw new BusinessException(ErrorCodes.NOT_FOUND, 'Payment not found');
      if (current.status !== PaymentAttemptStatus.PENDING) return current;

      const now = new Date();
      if (current.purpose === PaymentPurpose.INVOICE && current.invoiceId) {
        const invoiceRepository = manager.getRepository(Invoice);
        const invoice = await invoiceRepository.findOne({
          where: { id: current.invoiceId },
          lock: { mode: 'pessimistic_write' },
        });
        if (!invoice) throw new BusinessException(ErrorCodes.NOT_FOUND, 'Invoice not found');
        if (invoice.paymentStatus === PaymentStatus.PAID) {
          current.status = PaymentAttemptStatus.CANCELLED;
          current.failureCode = 'INVOICE_ALREADY_PAID';
          return paymentRepository.save(current);
        }
        const order = await manager.findOne(ServiceOrder, { where: { id: invoice.serviceOrderId } });
        const due = await this.dueForInvoice(manager, order ? { id: order.bookingId } : null, invoice);
        if (due.dueVnd !== Number(current.amount)) {
          // The bill changed after the link was made (reissued at handover). VNPay already has the money, so the attempt is
          // closed, not failed: only a closed one is held for staff (holdLateVnpayPayment), like ALLOCATION_CHANGED of a visit.
          current.status = current.provider === 'vnpay' ? PaymentAttemptStatus.CANCELLED : PaymentAttemptStatus.FAILED;
          current.failureCode = ErrorCodes.PAYMENT_AMOUNT_MISMATCH;
          return paymentRepository.save(current);
        }
        await applyGuarantee(manager, due.held);
        await this.markInvoicePaidOnline(manager, invoice, current.requestedByUserId, now);
      } else if (current.purpose === PaymentPurpose.COMMISSION_DUE && current.commissionDueId) {
        const dueRepository = manager.getRepository(CommissionDue);
        const due = await dueRepository.findOne({
          where: { id: current.commissionDueId },
          lock: { mode: 'pessimistic_write' },
        });
        if (!due) throw new BusinessException(ErrorCodes.NOT_FOUND, 'Commission due record not found');
        if (due.status === CommissionDueStatus.PAID) {
          current.status = PaymentAttemptStatus.CANCELLED;
          current.failureCode = 'COMMISSION_DUE_ALREADY_PAID';
          return paymentRepository.save(current);
        }
        due.status = CommissionDueStatus.PAID;
        due.paidAt = now;
        due.paymentReference = current.id;
        await dueRepository.save(due);
      } else if (current.purpose === PaymentPurpose.WALLET_TOP_UP) {
        // Whose wallet: a customer's ledger or a technician's (PO 08/10/2026).
        const payer = await manager.findOne(User, { where: { id: current.requestedByUserId }, select: { id: true, role: true } });
        if (payer?.role === Role.CUSTOMER) {
          if (!this.customerWalletService) throw new BusinessException(ErrorCodes.PAYMENT_PROVIDER_UNAVAILABLE, 'Customer wallet is unavailable');
          await this.customerWalletService.apply(manager, {
            userId: current.requestedByUserId,
            type: 'top_up',
            amount: Number(current.amount),
            idempotencyKey: `TOP_UP:${current.idempotencyKey}`,
            referenceType: 'PAYMENT',
            referenceId: current.id,
            description: 'Nạp ví qua VNPay',
          });
        } else if (this.walletService) {
          await this.walletService.topUp(
            current.requestedByUserId,
            Number(current.amount),
            current.idempotencyKey,
            manager,
          );
        }
      }

      current.status = PaymentAttemptStatus.VERIFIED;
      current.providerReference = verification.providerReference.trim();
      current.verifiedAt = now;
      current.failureCode = null;
      const saved = await paymentRepository.save(current);
      await this.auditLogService.logWithManager(manager, {
        actorUserId: current.requestedByUserId,
        actorRole:
          current.purpose === PaymentPurpose.COMMISSION_DUE
            ? Role.TECHNICIAN
            : current.purpose === PaymentPurpose.WALLET_TOP_UP
              ? ((await manager.findOne(User, { where: { id: current.requestedByUserId }, select: { id: true, role: true } }))?.role ?? Role.TECHNICIAN)
              : Role.CUSTOMER,
        action: 'PAYMENT_VERIFIED',
        resourceType: 'payment',
        resourceId: current.id,
        after: { purpose: current.purpose, amount: Number(current.amount) },
      });
      return saved;
    });
  }

  /**
   * What follows an invoice being paid to FixHome (VNPay or the customer
   * wallet): invoice and order paid, the commission collected at once, the
   * order completed when the work is confirmed, and the technician's share
   * settled into their wallet. The caller holds the invoice row lock.
   */
  private async markInvoicePaidOnline(manager: EntityManager, invoice: Invoice, payerUserId: string, now: Date): Promise<void> {
    if (this.requireWholeVnd(invoice.grandTotal, 'Invoice amount') <= 0) {
      throw new BusinessException(ErrorCodes.VALIDATION_FAILED, 'Hóa đơn 0 ₫ cần được xác nhận miễn phí.');
    }
    await this.assertInspectionStillPayable(manager, invoice);
    const invoiceRepository = manager.getRepository(Invoice);
    const orderRepository = manager.getRepository(ServiceOrder);
    invoice.paymentStatus = PaymentStatus.PAID;
    invoice.paidAt = now;
    await invoiceRepository.save(invoice);
    await orderRepository.update(
      { id: invoice.serviceOrderId },
      { paymentStatus: PaymentStatus.PAID },
    );
    const order = await manager.findOne(ServiceOrder, {
      where: { id: invoice.serviceOrderId },
    });
    if (!order) return;
    await this.ensureFinancialDues(manager, invoice, order, null, now);
    // No customer acceptance step (PO 09/10/2026): paid after the technician reported completion is done.
    if (
      order.completionRequestedAt &&
      order.status === ServiceOrderStatus.UNDER_REPAIR &&
      !(await isCompletionHeld(manager, order.id)) &&
      // D01: paid stays paid; a safety pause only withholds the completion (the order row is locked by the update above).
      !(await isSafetyPaused(manager, order.id))
    ) {
      if (ServiceOrderStateMachine.canTransition(order.status, ServiceOrderStatus.COMPLETED)) {
        order.status = ServiceOrderStatus.COMPLETED;
        order.completedAt = now;
        await orderRepository.save(order);
        await manager.insert(OrderStatusHistory, {
          serviceOrderId: order.id,
          fromStatus: ServiceOrderStatus.UNDER_REPAIR,
          toStatus: ServiceOrderStatus.COMPLETED,
          actorUserId: payerUserId,
          actorRole: Role.CUSTOMER,
          reason: 'Work completed by the technician and payment verified',
        });
        await applyOrderCompletionEffects(manager, order, invoice.id, now);
      }
    }
    if (this.settlementService && (order.status === ServiceOrderStatus.COMPLETED || invoice.kind === InvoiceKind.INSPECTION)) {
      await this.settlementService.trySettleOrder(order.id, manager);
    }
  }

  /** Read-only reconciliation of a zero snapshot. Never repairs or replaces a persisted invoice. */
  private async assertNoChargeIntegrity(manager: EntityManager, invoice: Invoice, order: ServiceOrder, booking: Booking): Promise<void> {
    const fail = () => { throw new BusinessException(ErrorCodes.CONFLICT, 'Hóa đơn chưa khớp chi phí đã duyệt. Vui lòng liên hệ FixHome để kiểm tra.'); };
    for (const value of [invoice.grandTotal, invoice.laborTotal, invoice.partsTotal, invoice.fixHomePartsTotal,
      invoice.technicianPartsTotal, invoice.technicianPartWarrantyFeeTotal, invoice.shippingFee, invoice.commissionAmount, invoice.partsWarrantyOpsFee ?? 0]) {
      if (value == null || this.requireWholeVnd(value, 'Invoice snapshot') !== 0) fail();
    }
    const persistedItems = await manager.find(InvoiceItem, { where: { invoiceId: invoice.id } });
    for (const item of persistedItems) {
      if (!Number.isSafeInteger(item.quantity) || item.quantity < 1 || this.requireWholeVnd(item.unitPrice, 'Invoice item price') !== 0 ||
          this.requireWholeVnd(item.lineTotal, 'Invoice item total') !== 0 || this.requireWholeVnd(item.warrantyFee ?? 0, 'Invoice warranty') !== 0) fail();
    }
    const quotation = await manager.findOne(Quotation, { where: { serviceOrderId: order.id, status: QuotationStatus.APPROVED }, relations: ['items'] });
    if (booking.pricingModeSnapshot === ServicePricingMode.FIXED_PRICE) {
      if (booking.fixedUnitPriceSnapshot == null || this.requireWholeVnd(booking.fixedUnitPriceSnapshot, 'Fixed price') !== 0) fail();
    } else if (booking.pricingModeSnapshot !== ServicePricingMode.INSPECTION_REQUIRED || !quotation) fail();
    const costs = await manager.find(AdditionalCostRequest, { where: { serviceOrderId: order.id, status: AdditionalCostStatus.APPROVED }, relations: ['items'] });
    const lines = [
      ...(quotation?.items ?? []).map(item => ({ ...item, source: 'quotation' })),
      ...costs.flatMap(cost => cost.items.map(item => ({ ...item, source: cost.id }))),
    ];
    for (const line of lines) {
      if (!Object.values(CostItemType).includes(line.type) || !Number.isSafeInteger(line.quantity) || line.quantity < 1 ||
          (line.type === CostItemType.PARTS_EQUIPMENT && !Object.values(PartSource).includes(line.partSource!))) fail();
      const price = this.requireWholeVnd(line.unitPrice, 'Approved price');
      const total = price * line.quantity;
      if (!Number.isSafeInteger(total) || this.requireWholeVnd(line.lineTotal, 'Approved total') !== total) fail();
      if (price > 0 || this.requireWholeVnd(line.warrantyFee ?? 0, 'Approved warranty') > 0) fail();
    }
    if (quotation) {
      const labor = quotation.items.filter(i => i.type === CostItemType.LABOR).reduce((sum, i) => sum + i.quantity * Number(i.unitPrice), 0);
      const parts = quotation.items.filter(i => i.type === CostItemType.PARTS_EQUIPMENT).reduce((sum, i) => sum + i.quantity * Number(i.unitPrice), 0);
      if (Number(quotation.laborTotal) !== labor || Number(quotation.partsTotal) !== parts) fail();
    }
    for (const cost of costs) {
      const labor = cost.items.filter(i => i.type === CostItemType.LABOR).reduce((sum, i) => sum + i.quantity * Number(i.unitPrice), 0);
      const parts = cost.items.filter(i => i.type === CostItemType.PARTS_EQUIPMENT).reduce((sum, i) => sum + i.quantity * Number(i.unitPrice), 0);
      if (Number(cost.totalLaborDelta) !== labor || Number(cost.totalPartsDelta) !== parts) fail();
    }
    if (await manager.count(Quotation, { where: { serviceOrderId: order.id, status: QuotationStatus.SENT } }) ||
        await manager.count(AdditionalCostRequest, { where: { serviceOrderId: order.id, status: AdditionalCostStatus.PENDING_APPROVAL } })) fail();
  }

  /** The free close itself, shared by the customer's confirmation and the booking guarantee. The caller holds the order and invoice locks. */
  private async closeNoCharge(manager: EntityManager, invoice: Invoice, order: ServiceOrder, booking: Booking, actor: { id: string | null; role: string }): Promise<void> {
    await this.assertNoChargeIntegrity(manager, invoice, order, booking);
    const required = await this.configService.getInt('evidence.after.min_count', 1);
    if (await manager.count(RepairEvidence, { where: { serviceOrderId: order.id, type: EvidenceType.AFTER } }) < required) {
      throw new BusinessException(ErrorCodes.EVIDENCE_REQUIRED_AFTER, 'Cần ảnh sau sửa chữa trước khi hoàn tất đơn.');
    }
    await assertPartRecordsComplete(manager, order.id);
    const now = new Date();
    invoice.paymentStatus = PaymentStatus.PAID;
    invoice.paidAt = now;
    await manager.save(Invoice, invoice);
    order.paymentStatus = PaymentStatus.PAID;
    // D01: a safety pause keeps the free confirmation but withholds the completion, like a case hold.
    if (!await isCompletionHeld(manager, order.id) && !await isSafetyPaused(manager, order.id)) {
      if (!ServiceOrderStateMachine.canTransition(order.status, ServiceOrderStatus.COMPLETED)) throw new BusinessException(ErrorCodes.ORDER_INVALID_TRANSITION, 'Không thể hoàn tất đơn sửa chữa.');
      order.status = ServiceOrderStatus.COMPLETED;
      order.completedAt = now;
      await manager.insert(OrderStatusHistory, { serviceOrderId: order.id, fromStatus: ServiceOrderStatus.UNDER_REPAIR, toStatus: order.status,
        actorUserId: actor.id, actorRole: actor.role, reason: actor.id ? 'Customer confirmed NO_CHARGE invoice' : 'NO_CHARGE invoice closed with the booking guarantee' });
      await applyOrderCompletionEffects(manager, order, invoice.id, now);
    }
    await manager.save(ServiceOrder, order);
    await manager.update(Payment, { invoiceId: invoice.id, status: PaymentAttemptStatus.PENDING }, { status: PaymentAttemptStatus.CANCELLED, failureCode: 'NO_CHARGE_CONFIRMED' });
    await this.auditLogService.logWithManager(manager, { actorUserId: actor.id, actorRole: actor.role, action: 'INVOICE_NO_CHARGE_CONFIRMED',
      resourceType: 'invoice', resourceId: invoice.id, after: { serviceOrderId: order.id, amount: 0, method: 'NO_CHARGE', orderStatus: order.status } });
  }

  /**
   * Contract 09B section 9: when the guarantee leaves nothing to pay, the invoice closes by itself and nobody is asked to
   * pay 0đ. Called after the commands that can lead there (handover, a device ending, a voucher applied) and by the
   * sweep; orders without a held guarantee are left exactly as before. Refusals mean "not yet" and stay quiet.
   */
  async settleCoveredByGuarantee(scopeId: string): Promise<boolean> {
    try {
      const reader = this.dataSource.manager;
      let group = await reader.findOneBy(VisitGroup, { id: scopeId });
      const order = group ? null : await reader.findOneBy(ServiceOrder, { id: scopeId });
      const booking = order && await reader.findOneBy(Booking, { id: order.bookingId });
      // A device of a visit is paid with its visit.
      if (booking?.visitGroupId) group = await reader.findOneBy(VisitGroup, { id: booking.visitGroupId });
      if (!group && !booking) return false;
      const guarantee = await guaranteeOf(reader, group ? visitScope(group.id) : booking);
      if (guarantee?.status !== 'HELD') return false;
      const scope = group?.id ?? order!.id;
      const reservation = await reader.findOneBy(VoucherReservation, { scopeId: scope, state: ReservationState.RESERVED });
      if (reservation && +reservation.expiresAt > Date.now()) {
        const invoice = group ? null : await reader.findOneBy(Invoice, { serviceOrderId: scope });
        if (!group && !invoice) return false;
        await this.closeVoucherZeroDue(group ? 'VISIT_GROUP' : 'SOLO', group?.id ?? invoice!.id, { id: guarantee.customerId, role: Role.CUSTOMER }, reservation.id);
        return true;
      }
      return await this.dataSource.transaction(manager => group ? this.closeCoveredVisit(manager, group.id) : this.closeCoveredOrder(manager, scope));
    } catch (error) {
      if (!(error instanceof BusinessException)) this.logger.warn(`Invoice of ${scopeId} not closed with its guarantee: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  }

  private async closeCoveredOrder(manager: EntityManager, orderId: string): Promise<boolean> {
    await lockGuaranteeCustomer(manager, { serviceOrderId: orderId });
    const invoice = await manager.findOne(Invoice, { where: { serviceOrderId: orderId }, lock: { mode: 'pessimistic_write' } });
    if (!invoice || invoice.kind === InvoiceKind.INSPECTION || invoice.paymentStatus !== PaymentStatus.UNPAID) return false;
    const order = await manager.findOneOrFail(ServiceOrder, { where: { id: orderId }, lock: { mode: 'pessimistic_write' } });
    const booking = await manager.findOneByOrFail(Booking, { id: order.bookingId });
    if (order.status !== ServiceOrderStatus.UNDER_REPAIR || !order.completionRequestedAt) return false;
    const due = await this.dueForInvoice(manager, booking, invoice);
    if (!due.held || due.dueVnd > 0) return false;
    await this.assertNothingElsePaying(manager, 'SOLO', orderId, [invoice]);
    await this.closeCoveredInvoices(manager, due, [{ invoice, order, booking }]);
    return true;
  }

  private async closeCoveredVisit(manager: EntityManager, groupId: string): Promise<boolean> {
    await lockGuaranteeCustomer(manager, { visitGroupId: groupId });
    await manager.findOneOrFail(VisitGroup, { where: { id: groupId }, lock: { mode: 'pessimistic_write' } });
    const charge = await loadVisitCharge(manager, groupId, true);
    if (charge.waiting > 0 || charge.financialFollowupRequired || charge.inspectionToIssue) return false;
    const due = await this.dueForVisit(manager, groupId, charge);
    if (!due.held || due.dueVnd > 0) return false;
    const repaired = charge.devices.filter(device => device.state === 'succeeded' && !device.paid && device.invoiceId && device.serviceOrderId);
    if (!repaired.length) return false;
    const rows: Array<{ invoice: Invoice; order: ServiceOrder; booking: Booking }> = [];
    for (const device of repaired) {
      const order = await manager.findOneOrFail(ServiceOrder, { where: { id: device.serviceOrderId! }, lock: { mode: 'pessimistic_write' } });
      if (order.status !== ServiceOrderStatus.UNDER_REPAIR) return false;
      rows.push({ order, invoice: await manager.findOneByOrFail(Invoice, { id: device.invoiceId! }), booking: await manager.findOneByOrFail(Booking, { id: device.bookingId }) });
    }
    await this.assertNothingElsePaying(manager, 'VISIT_GROUP', groupId, rows.map(row => row.invoice));
    await this.closeCoveredInvoices(manager, due, rows);
    return true;
  }

  /** An attempt still open could collect money for an invoice about to close: leave it to that attempt. */
  private async assertNothingElsePaying(manager: EntityManager, scopeKind: CashIntentScope, scopeId: string, invoices: Invoice[]): Promise<void> {
    const actor: FinanceActor = { id: null as unknown as string, role: 'system' };
    await this.assertNoActiveCashIntent(manager, scopeKind, scopeId);
    await this.assertNewCollectionAllowed(manager, scopeId, scopeKind);
    await this.closeAbandonedVnpayAttempts(manager, invoices.map(invoice => invoice.id), actor);
    if (scopeKind === 'VISIT_GROUP') await this.closeAbandonedVisitVnpayAttempts(manager, scopeId, actor);
    const busy = await manager.exists(Payment, { where: { invoiceId: In(invoices.map(invoice => invoice.id)), status: PaymentAttemptStatus.PENDING } })
      || await manager.exists(CashSettlement, { where: { serviceOrderId: In(invoices.map(invoice => invoice.serviceOrderId)) } })
      || (scopeKind === 'VISIT_GROUP' && await manager.exists(VisitGroupPayment, { where: { visitGroupId: scopeId, status: In(['pending', 'pending_confirmation']) } }));
    if (busy) throw new BusinessException(ErrorCodes.CONFLICT, 'Đơn có thanh toán đang xử lý.');
  }

  private async closeCoveredInvoices(manager: EntityManager, due: Collectible, rows: Array<{ invoice: Invoice; order: ServiceOrder; booking: Booking }>): Promise<void> {
    const system = { id: null, role: 'system' };
    const now = new Date();
    await applyGuarantee(manager, due.held, { actor: system });
    for (const { invoice, order, booking } of rows) {
      if (Number(invoice.grandTotal) === 0) {
        await this.closeNoCharge(manager, invoice, order, booking, system);
        continue;
      }
      await this.markInvoicePaidOnline(manager, invoice, booking.customerId, now);
      await this.auditLogService.logWithManagerStrict(manager, { actorUserId: null, actorRole: 'system', action: 'INVOICE_COVERED_BY_GUARANTEE',
        resourceType: 'invoice', resourceId: invoice.id, after: { serviceOrderId: order.id, amount: Number(invoice.grandTotal), collected: 0, guaranteeId: due.held!.guarantee.id } });
    }
  }

  /** Customer-authorized zero confirmation: no provider success, Payment row or wallet/settlement entry. */
  async confirmNoChargeInvoice(invoiceId: string, actor: FinanceActor): Promise<NoChargeInvoiceResponseDto> {
    if (actor.role !== Role.CUSTOMER) throw new BusinessException(ErrorCodes.OWNERSHIP_DENIED, 'Chỉ khách hàng được xác nhận hóa đơn.');
    return this.dataSource.transaction(async manager => {
      const reference = await manager.findOne(Invoice, { where: { id: invoiceId } });
      if (!reference) throw new BusinessException(ErrorCodes.NOT_FOUND, 'Không tìm thấy hóa đơn.');
      let order = await manager.findOne(ServiceOrder, { where: { id: reference.serviceOrderId } });
      if (!order) throw new BusinessException(ErrorCodes.NOT_FOUND, 'Không tìm thấy đơn sửa chữa.');
      const booking = await manager.findOne(Booking, { where: { id: order.bookingId } });
      if (!booking || booking.customerId !== actor.id) throw new BusinessException(ErrorCodes.OWNERSHIP_DENIED, 'Bạn không có quyền xác nhận hóa đơn này.');
      // Positive payments use the existing finance lock paths. Reject them before
      // acquiring an Order lock; the locked zero snapshot is rechecked below.
      if (this.requireWholeVnd(reference.grandTotal, 'Invoice amount') !== 0) {
        throw new BusinessException(ErrorCodes.CONFLICT, 'Hóa đơn còn số tiền cần thanh toán.');
      }
      await lockGuaranteeCustomer(manager, { invoiceId });
      // Match parts/completion lock order, then serialize zero confirmation and replay.
      order = await manager.findOneOrFail(ServiceOrder, { where: { id: order.id }, lock: { mode: 'pessimistic_write' } });
      const invoice = await manager.findOneOrFail(Invoice, { where: { id: invoiceId, serviceOrderId: order.id }, lock: { mode: 'pessimistic_write' } });
      const response = (): NoChargeInvoiceResponseDto => ({ invoiceId, paymentStatus: 'paid', settlementMethod: 'NO_CHARGE' });
      if (invoice.paymentStatus === PaymentStatus.PAID) {
        const confirmed = await manager.findOne(AuditLog, { where: { resourceType: 'invoice', resourceId: invoice.id, action: 'INVOICE_NO_CHARGE_CONFIRMED', actorUserId: actor.id } });
        if (confirmed && Number(invoice.grandTotal) === 0) return response();
        throw new BusinessException(ErrorCodes.CONFLICT, 'Hóa đơn đã được thanh toán.');
      }
      if (invoice.paymentStatus !== PaymentStatus.UNPAID || order.status !== ServiceOrderStatus.UNDER_REPAIR || !order.completionRequestedAt) {
        throw new BusinessException(ErrorCodes.ORDER_INVALID_TRANSITION, 'Đơn sửa chữa chưa sẵn sàng để xác nhận miễn phí.');
      }
      await this.closeNoCharge(manager, invoice, order, booking, actor);
      // A 0đ invoice uses none of the guarantee: it goes back once every device has its result.
      await settleEndedGuarantee(manager, booking, actor);
      return response();
    });
  }

  /**
   * The customer pays the whole invoice from their wallet (PO 08/10/2026).
   * One transaction: the invoice lock, the wallet debit and the payment record
   * succeed together or not at all; the rest is the same as a VNPay payment.
   */
  /** F5: a fully funded invoice closes from the verified server snapshot with no fake provider attempt. */
  async closeVoucherZeroDue(scopeKind: VoucherFundingScopeKind, scopeOrInvoiceId: string,
    actor: FinanceActor, reservationId: string): Promise<{ paid: true; amount: 0; settlementId: string }> {
    if (actor.role !== Role.CUSTOMER) {
      throw new BusinessException(ErrorCodes.OWNERSHIP_DENIED, 'Only the customer can close this payment');
    }
    if (!this.vouchersService) {
      throw new BusinessException(ErrorCodes.PAYMENT_PROVIDER_UNAVAILABLE, 'Thanh toán ưu đãi chưa sẵn sàng.');
    }
    return this.dataSource.transaction(async manager => {
      const reference = scopeKind === 'SOLO'
        ? await manager.findOneBy(Invoice, { id: scopeOrInvoiceId }) : null;
      if (scopeKind === 'SOLO' && !reference) {
        throw new BusinessException(ErrorCodes.NOT_FOUND, 'Invoice not found');
      }
      const scopeId = reference?.serviceOrderId ?? scopeOrInvoiceId;
      await lockGuaranteeCustomer(manager, scopeKind === 'SOLO' ? { serviceOrderId: scopeId } : { visitGroupId: scopeId });
      const quote = await this.quoteVoucherRail(manager, { reservationId,
        customerId: actor.id, scopeId, scopeKind, rail: 'ZERO', invoiceId: reference?.id });
      if (scopeKind === 'SOLO') {
        const invoice = await manager.findOne(Invoice, { where: { id: reference!.id }, lock: { mode: 'pessimistic_write' } });
        const order = invoice && await manager.findOneBy(ServiceOrder, { id: invoice.serviceOrderId });
        const booking = order && await manager.findOneBy(Booking, { id: order.bookingId });
        if (!invoice || !order || !booking || booking.customerId !== actor.id || booking.visitGroupId ||
            invoice.paymentStatus === PaymentStatus.PAID ||
            Number(invoice.grandTotal) !== quote.total.originalGrossVnd ||
            order.status === ServiceOrderStatus.CANCELLED) {
          throw new BusinessException(ErrorCodes.CONFLICT, 'Hóa đơn đã thay đổi.');
        }
      } else {
        await this.visitAccess(manager, scopeId, actor, true);
        allocateFundedVisitCharge(await this.readyVisitCharge(manager, scopeId), quote);
      }
      await this.assertNoStoppedCollection(manager, scopeId, scopeKind);
      await this.assertNoActiveCashIntent(manager, scopeKind, scopeId);
      const link = await bindVoucherPaymentLink(manager, reservationId, 'ZERO');
      if (link.customerId !== actor.id || link.scopeId !== scopeId ||
          link.scopeKind !== scopeKind || linkCollected(link) !== 0) {
        throw new BusinessException(ErrorCodes.CONFLICT, 'Voucher closeout changed.');
      }
      const now = new Date((await manager.query('SELECT clock_timestamp() AS now'))[0]?.now);
      if (!Number.isFinite(+now) || +now < +link.createdAt) {
        throw new BusinessException(ErrorCodes.CONFLICT, 'Voucher closeout time is invalid.');
      }
      await applyGuarantee(manager, quote.held ?? null, { actor });
      for (const allocation of quote.invoices) {
        const invoice = await manager.findOneOrFail(Invoice, { where: { id: allocation.invoiceId } });
        if (Number(invoice.grandTotal) !== allocation.originalGrossVnd ||
            invoice.paymentStatus === PaymentStatus.PAID) {
          throw new BusinessException(ErrorCodes.CONFLICT, 'Hóa đơn đã thay đổi.');
        }
        await this.markInvoicePaidOnline(manager, invoice, actor.id, now);
      }
      await commitVerifiedVoucherFunding(manager, link.id);
      await this.vouchersService!.redeemSettled(link.id, manager);
      return { paid: true as const, amount: 0 as const, settlementId: link.id };
    });
  }

  private async payVoucherInvoiceWithWallet(invoiceId: string, actor: FinanceActor, reservationId: string): Promise<{ invoiceId: string; paid: true; amount: number; balance: number }> {
    if (!this.customerWalletService || !this.vouchersService) {
      throw new BusinessException(ErrorCodes.PAYMENT_PROVIDER_UNAVAILABLE, 'Thanh toán ưu đãi chưa sẵn sàng.');
    }
    return this.dataSource.transaction(async manager => {
      const reference = await manager.findOneBy(Invoice, { id: invoiceId });
      if (!reference) throw new BusinessException(ErrorCodes.NOT_FOUND, 'Invoice not found');
      await lockGuaranteeCustomer(manager, { invoiceId });
      const quote = await this.quoteVoucherRail(manager, { reservationId, customerId: actor.id,
        scopeId: reference.serviceOrderId, scopeKind: 'SOLO', rail: 'WALLET', invoiceId });
      const invoice = await manager.findOne(Invoice, { where: { id: invoiceId }, lock: { mode: 'pessimistic_write' } });
      if (!invoice || invoice.serviceOrderId !== reference.serviceOrderId ||
          invoice.paymentStatus === PaymentStatus.PAID || Number(invoice.grandTotal) !== quote.total.originalGrossVnd) {
        throw new BusinessException(ErrorCodes.CONFLICT, 'Hóa đơn đã thay đổi.');
      }
      const order = await manager.findOneBy(ServiceOrder, { id: invoice.serviceOrderId });
      const booking = order && await manager.findOneBy(Booking, { id: order.bookingId });
      if (!order || !booking || booking.customerId !== actor.id || booking.visitGroupId ||
          order.status === ServiceOrderStatus.CANCELLED) {
        throw new BusinessException(ErrorCodes.OWNERSHIP_DENIED, 'Invoice not found');
      }
      await this.assertNoStoppedCollection(manager, order.id);
      await this.assertNoActiveCashIntent(manager, 'SOLO', order.id);
      await this.assertNoLiveVnpayAttempt(manager, [invoiceId], null, actor);
      const amount = quote.total.customerDueVnd;
      const now = new Date();
      const debit = await this.customerWalletService!.apply(manager, { userId: actor.id,
        type: 'invoice_payment', amount, idempotencyKey: `VOUCHER_INVOICE:${reservationId}`,
        referenceType: 'INVOICE', referenceId: invoice.id,
        description: `Thanh toán đơn #${order.code}` });
      const payment = await manager.save(Payment, manager.create(Payment, {
        invoiceId, commissionDueId: null, purpose: PaymentPurpose.INVOICE, amount,
        currency: 'VND', mode: PaymentMode.LIVE, provider: 'wallet',
        status: PaymentAttemptStatus.VERIFIED, idempotencyKey: `VOUCHER_WALLET:${reservationId}`,
        providerReference: `WALLET_TX:${debit.id}`, requestedByUserId: actor.id,
        failureCode: null, requestedAt: now, verifiedAt: now,
      }));
      await this.bindVoucherPaymentAfterRecord(manager, { reservationId, rail: 'WALLET', sourceId: payment.id,
        customerId: actor.id, scopeId: order.id, scopeKind: 'SOLO' });
      await manager.update(Payment, { invoiceId, status: PaymentAttemptStatus.PENDING },
        { status: PaymentAttemptStatus.CANCELLED, failureCode: 'PAID_FROM_WALLET' });
      await applyGuarantee(manager, quote.held ?? null, { actor });
      await this.markInvoicePaidOnline(manager, invoice, actor.id, now);
      await commitVerifiedVoucherFunding(manager, payment.id);
      await this.vouchersService!.redeemSettled(payment.id, manager);
      return { invoiceId, paid: true as const, amount, balance: debit.balanceAfter };
    });
  }

  private async payVoucherVisitWithWallet(groupId: string, actor: FinanceActor, reservationId: string): Promise<{ visitGroupId: string; paid: true; amount: number; balance: number }> {
    if (!this.customerWalletService || !this.vouchersService) {
      throw new BusinessException(ErrorCodes.PAYMENT_PROVIDER_UNAVAILABLE, 'Thanh toán ưu đãi chưa sẵn sàng.');
    }
    return this.dataSource.transaction(async manager => {
      await lockGuaranteeCustomer(manager, { visitGroupId: groupId });
      const quote = await this.quoteVoucherRail(manager, { reservationId, customerId: actor.id,
        scopeId: groupId, scopeKind: 'VISIT_GROUP', rail: 'WALLET' });
      await this.visitAccess(manager, groupId, actor, true);
      const charge = await this.readyVisitCharge(manager, groupId);
      const funded = allocateFundedVisitCharge(charge, quote);
      await this.assertNoStoppedCollection(manager, groupId, 'VISIT_GROUP');
      await this.assertNoActiveCashIntent(manager, 'VISIT_GROUP', groupId);
      await this.assertNoLiveVnpayAttempt(manager, [], groupId, actor);
      const amount = funded.customerDue;
      const now = new Date();
      const debit = await this.customerWalletService!.apply(manager, { userId: actor.id,
        type: 'invoice_payment', amount, idempotencyKey: `VOUCHER_VISIT:${reservationId}`,
        referenceType: 'VISIT_GROUP', referenceId: groupId,
        description: `Thanh toán lượt sửa ${funded.allocations.length} thiết bị` });
      const payment = await manager.save(VisitGroupPayment, manager.create(VisitGroupPayment, {
        visitGroupId: groupId, rail: 'wallet', status: 'verified', amount,
        allocations: funded.allocations, idempotencyKey: `VOUCHER_WALLET:${reservationId}`,
        providerReference: `WALLET_TX:${debit.id}`, requestedByUserId: actor.id,
        requestedAt: now, verifiedAt: now,
      }));
      await this.bindVoucherPaymentAfterRecord(manager, { reservationId, rail: 'WALLET', sourceId: payment.id,
        customerId: actor.id, scopeId: groupId, scopeKind: 'VISIT_GROUP' });
      await this.cancelOpenVisitPayments(manager, groupId, 'PAID_FROM_WALLET', payment.id);
      await applyGuarantee(manager, quote.held ?? null, { actor });
      for (const allocation of funded.allocations) {
        const invoice = await manager.findOneOrFail(Invoice, { where: { id: allocation.invoiceId } });
        await manager.update(Payment, { invoiceId: invoice.id, status: PaymentAttemptStatus.PENDING },
          { status: PaymentAttemptStatus.CANCELLED, failureCode: 'PAID_FROM_WALLET' });
        await manager.save(Payment, manager.create(Payment, {
          invoiceId: invoice.id, commissionDueId: null, purpose: PaymentPurpose.INVOICE,
          amount: allocation.amount, currency: 'VND', mode: PaymentMode.LIVE,
          provider: 'wallet', status: PaymentAttemptStatus.VERIFIED,
          idempotencyKey: `VOUCHER_WALLET_VISIT:${reservationId}:${invoice.id}`,
          providerReference: `WALLET_TX:${debit.id}:${invoice.id}`,
          requestedByUserId: actor.id, failureCode: null, requestedAt: now, verifiedAt: now,
        }));
        await this.markInvoicePaidOnline(manager, invoice, actor.id, now);
      }
      await commitVerifiedVoucherFunding(manager, payment.id);
      await this.vouchersService!.redeemSettled(payment.id, manager);
      return { visitGroupId: groupId, paid: true as const, amount, balance: debit.balanceAfter };
    });
  }

  async payInvoiceWithWallet(invoiceId: string, actor: FinanceActor, voucherReservationId?: string): Promise<{ invoiceId: string; paid: true; amount: number; balance: number }> {
    if (actor.role !== Role.CUSTOMER) {
      throw new BusinessException(ErrorCodes.OWNERSHIP_DENIED, 'Only the invoice customer can pay it');
    }

    if (voucherReservationId !== undefined) return this.payVoucherInvoiceWithWallet(invoiceId, actor, voucherReservationId);
    if (!this.customerWalletService) {
      throw new BusinessException(ErrorCodes.PAYMENT_PROVIDER_UNAVAILABLE, 'Ví chưa sẵn sàng, vui lòng thử lại sau');
    }
    const wallet = this.customerWalletService;
    return this.dataSource.transaction(async (manager) => {
      await lockGuaranteeCustomer(manager, { invoiceId });
      const invoice = await manager.findOne(Invoice, { where: { id: invoiceId }, lock: { mode: 'pessimistic_write' } });
      if (!invoice) throw new BusinessException(ErrorCodes.NOT_FOUND, 'Invoice not found');
      const order = await manager.findOne(ServiceOrder, { where: { id: invoice.serviceOrderId } });
      if (!order) throw new BusinessException(ErrorCodes.NOT_FOUND, 'Service order not found');
      const booking = await manager.findOne(Booking, { where: { id: order.bookingId } });
      if (!booking || booking.customerId !== actor.id) {
        throw new BusinessException(ErrorCodes.OWNERSHIP_DENIED, 'Invoice not found');
      }
      this.refuseVisitInvoice(booking);
      if (invoice.paymentStatus === PaymentStatus.PAID) {
        throw new BusinessException(ErrorCodes.CONFLICT, 'Hoá đơn đã được thanh toán');
      }
      // Only a valid INSPECTION invoice is payable on a cancelled order; REPAIR stays refused.
      if (order.status === ServiceOrderStatus.CANCELLED && !(await isPayableInspectionInvoice(manager, invoice))) {
        throw new BusinessException(ErrorCodes.ORDER_INVALID_TRANSITION, 'Đơn đã huỷ, không thanh toán hoá đơn này được');
      }
      const due = await this.dueForInvoice(manager, booking, invoice);
      this.assertSomethingToPay(due);
      const amount = due.dueVnd;
      if (amount <= 0) throw new BusinessException(ErrorCodes.VALIDATION_FAILED, 'Hoá đơn không có số tiền cần thanh toán');
      await this.assertNoActiveCashIntent(manager, 'SOLO', order.id);
      await this.assertNewCollectionAllowed(manager, order.id);
      await this.assertNoLiveVnpayAttempt(manager, [invoice.id], null, actor);
      const now = new Date();
      const tx = await wallet.apply(manager, {
        userId: actor.id,
        type: 'invoice_payment',
        amount,
        idempotencyKey: `INVOICE:${invoice.id}`,
        referenceType: 'INVOICE',
        referenceId: invoice.id,
        description: `Thanh toán đơn #${order.code}`,
      });
      // A VNPay attempt still open for this invoice can no longer be applied.
      await manager.update(Payment, { invoiceId: invoice.id, status: PaymentAttemptStatus.PENDING }, { status: PaymentAttemptStatus.CANCELLED, failureCode: 'PAID_FROM_WALLET' });
      const payment = await manager.save(Payment, manager.create(Payment, {
        invoiceId: invoice.id,
        commissionDueId: null,
        purpose: PaymentPurpose.INVOICE,
        amount,
        currency: 'VND',
        mode: PaymentMode.LIVE,
        provider: 'wallet',
        status: PaymentAttemptStatus.VERIFIED,
        idempotencyKey: `WALLET_INVOICE:${invoice.id}`,
        providerReference: `WALLET_TX:${tx.id}`,
        requestedByUserId: actor.id,
        failureCode: null,
        requestedAt: now,
        verifiedAt: now,
      }));
      await applyGuarantee(manager, due.held, { actor });
      await this.markInvoicePaidOnline(manager, invoice, actor.id, now);
      await this.auditLogService.logWithManager(manager, {
        actorUserId: actor.id,
        actorRole: Role.CUSTOMER,
        action: 'PAYMENT_VERIFIED',
        resourceType: 'payment',
        resourceId: payment.id,
        after: { purpose: PaymentPurpose.INVOICE, provider: 'wallet', amount },
      });
      return { invoiceId: invoice.id, paid: true as const, amount, balance: tx.balanceAfter };
    });
  }

  /**
   * Everything that follows a cash settlement becoming CONFIRMED, whether the
   * customer confirmed it or a Service Manager resolved the dispute: invoice
   * paid, order completed when the work is confirmed, the cash payment record,
   * the dues and the wallet settlement. One path, so the two cannot drift.
   */
  async applyConfirmedCash(
    manager: EntityManager,
    params: { order: ServiceOrder; invoice: Invoice; settlement: CashSettlement; actor: FinanceActor; now: Date; collectedAmount?: number },
  ): Promise<void> {
    if (this.requireWholeVnd(params.invoice.grandTotal, 'Invoice amount') <= 0) {
      throw new BusinessException(ErrorCodes.VALIDATION_FAILED, 'Hóa đơn 0 ₫ cần được khách hàng xác nhận miễn phí.');
    }
    const { order, invoice, settlement: savedSettlement, actor, now } = params;
    await this.assertInspectionStillPayable(manager, invoice);
    const orderRepository = manager.getRepository(ServiceOrder);
    const invoiceRepository = manager.getRepository(Invoice);
      invoice.paymentStatus = PaymentStatus.PAID;
      invoice.paidAt = now;
      await invoiceRepository.save(invoice);
      await orderRepository.update(
        { id: order.id },
        { paymentStatus: PaymentStatus.PAID },
      );
      order.paymentStatus = PaymentStatus.PAID;

      // No customer acceptance step (PO 09/10/2026): paid after the technician reported completion is done.
      if (
        order.completionRequestedAt &&
        order.status === ServiceOrderStatus.UNDER_REPAIR &&
        !(await isCompletionHeld(manager, order.id)) &&
        // D01: the cash is recorded; a safety pause only withholds the completion (order row locked by the update above).
        !(await isSafetyPaused(manager, order.id))
      ) {
        if (!ServiceOrderStateMachine.canTransition(order.status, ServiceOrderStatus.COMPLETED)) {
          throw new BusinessException(ErrorCodes.ORDER_INVALID_TRANSITION, 'Illegal order transition');
        }
        order.status = ServiceOrderStatus.COMPLETED;
        order.completedAt = now;
        await orderRepository.save(order);
        await manager.insert(OrderStatusHistory, {
          serviceOrderId: order.id,
          fromStatus: ServiceOrderStatus.UNDER_REPAIR,
          toStatus: ServiceOrderStatus.COMPLETED,
          actorUserId: actor.id,
          actorRole: actor.role,
          reason: 'Work completed by the technician and payment verified',
        });
        await applyOrderCompletionEffects(manager, order, invoice.id, now);
      }

      await this.ensureCashPayment(manager, invoice, savedSettlement, actor.id, now, params.collectedAmount);
      await this.ensureFinancialDues(manager, invoice, order, savedSettlement, now);
      if (this.settlementService) {
        await this.settlementService.trySettleOrder(order.id, manager);
      }
  }

  /** The basis of a cancelled order's unpaid, valid INSPECTION invoice; null otherwise. */
  private async payableInspection(manager: EntityManager, orderId: string): Promise<InspectionFeeBasis | null> {
    const invoice = await manager.findOne(Invoice, { where: { serviceOrderId: orderId } });
    if (!invoice || invoice.kind !== InvoiceKind.INSPECTION || invoice.paymentStatus !== PaymentStatus.UNPAID) return null;
    return inspectionInvoiceBasis(manager, invoice);
  }

  /** Every money path re-checks an INSPECTION invoice right before marking it paid. REPAIR passes through. */
  private async assertInspectionStillPayable(manager: EntityManager, invoice: Invoice): Promise<void> {
    if (invoice.kind !== InvoiceKind.INSPECTION) return;
    if (!(await isPayableInspectionInvoice(manager, invoice))) {
      throw new BusinessException(ErrorCodes.CONFLICT, 'Hóa đơn phí kiểm tra không còn hợp lệ để thanh toán');
    }
  }

  private async ensureCashPayment(
    manager: EntityManager,
    invoice: Invoice,
    settlement: CashSettlement,
    actorUserId: string,
    now: Date,
    collectedAmount?: number,
  ): Promise<void> {
    const repository = manager.getRepository(Payment);
    const existing = await repository.findOne({
      where: { invoiceId: invoice.id, purpose: PaymentPurpose.INVOICE },
    });
    if (existing?.status === PaymentAttemptStatus.VERIFIED) return;
    if (existing && existing.status === PaymentAttemptStatus.PENDING) {
      existing.status = PaymentAttemptStatus.CANCELLED;
      existing.failureCode = 'CASH_SETTLEMENT_CONFIRMED';
      await repository.save(existing);
    }
    await repository.save(
      repository.create({
        invoiceId: invoice.id,
        commissionDueId: null,
        purpose: PaymentPurpose.INVOICE,
        amount: this.requireWholeVnd(collectedAmount ?? invoice.grandTotal, 'Collected amount'),
        currency: 'VND',
        mode: PaymentMode.DEMO,
        provider: null,
        status: PaymentAttemptStatus.VERIFIED,
        idempotencyKey: `cash-settlement:${settlement.id}`,
        providerReference: null,
        requestedByUserId: actorUserId,
        failureCode: null,
        requestedAt: settlement.declaredAt ?? now,
        verifiedAt: now,
      }),
    );
  }

  private async ensureFinancialDues(
    manager: EntityManager,
    invoice: Invoice,
    order: ServiceOrder,
    settlement: CashSettlement | null,
    now: Date,
  ): Promise<void> {
    const commissionDueRepository = manager.getRepository(CommissionDue);
    const platformDueRepository = manager.getRepository(PlatformDue);
    const laborTotal = this.requireWholeVnd(invoice.laborTotal, 'Labor total');
    // Retain collection amount limits alongside the safe-integer snapshot validation.
    this.requireWholeVnd(invoice.partsTotal, 'Parts total');
    const fixHomePartsTotal = this.requireWholeVnd(invoice.fixHomePartsTotal, 'FixHome parts total');
    this.requireWholeVnd(invoice.technicianPartsTotal, 'Technician parts total');
    this.requireWholeVnd(invoice.technicianPartWarrantyFeeTotal, 'Warranty fee total');
    this.requireWholeVnd(invoice.shippingFee ?? 0, 'Shipping fee');
    this.requireWholeVnd(invoice.grandTotal, 'Invoice amount');
    const commissionAmount = this.requireWholeVnd(
      invoice.commissionAmount,
      'Commission amount',
    );
    const financial = readInvoiceFinancialSnapshot(invoice, invoice.shippingShipments ?? undefined);
    // The rate frozen on the invoice is the snapshot (BRX-026). Comparing
    // with a constant broke every payment once an admin changed the rate.
    const commissionRate = Number(invoice.commissionRateSnapshot);
    if (!Number.isFinite(commissionRate) || commissionAmount !== Math.round(laborTotal * commissionRate)) {
      throw new BusinessException(
        ErrorCodes.CONFLICT,
        'Invoice commission snapshot is inconsistent',
      );
    }
    // #22: online, FixHome already holds the customer's money, so the
    // commission is collected at payment and nothing is owed afterwards.
    // PlatformDue exists only for cash (spec 8.18, BRX-030).
    const paidOnline = settlement === null;
    // An inspection fee is earned by the technician who quoted it; the order has no active assignment.
    let technicianId: string | undefined;
    if (invoice.kind === InvoiceKind.INSPECTION) {
      const basis = await inspectionInvoiceBasis(manager, invoice);
      if (!basis) throw new BusinessException(ErrorCodes.CONFLICT, 'Hóa đơn phí kiểm tra không còn hợp lệ');
      technicianId = basis.technicianId;
    } else {
      const assignment = await manager.findOne(TechnicianAssignment, {
        where: { serviceOrderId: order.id, isActive: true },
      });
      technicianId = assignment?.technicianId ?? settlement?.declaredByTechnicianId;
    }

    if (technicianId && commissionAmount > 0) {
      const existing = await commissionDueRepository.findOne({
        where: { serviceOrderId: order.id },
      });
      if (existing) {
        if (
          Number(existing.laborTotalSnapshot) !== laborTotal ||
          Number(existing.dueAmount) !== commissionAmount
        ) {
          throw new BusinessException(
            ErrorCodes.CONFLICT,
            'Historical commission snapshot cannot be changed',
          );
        }
      } else {
        const dueDate = new Date(now);
        dueDate.setDate(dueDate.getDate() + 7);
        await commissionDueRepository.save(
          commissionDueRepository.create({
            technicianId,
            serviceOrderId: order.id,
            cashSettlementId: settlement?.id ?? null,
            laborTotalSnapshot: laborTotal,
            commissionRateSnapshot: commissionRate,
            dueAmount: commissionAmount,
            status: paidOnline ? CommissionDueStatus.PAID : CommissionDueStatus.PENDING,
            paidAt: paidOnline ? now : null,
            ...(paidOnline ? { paymentReference: `ONLINE_INVOICE:${invoice.id}` } : {}),
            dueDate,
          }),
        );
      }
    }

    if (paidOnline) return;
    const existingPlatformDue = await platformDueRepository.findOne({
      where: { serviceOrderId: order.id },
    });
    const platformAmount = financial.platformDue;
    if (existingPlatformDue) {
      if (
        Number(existingPlatformDue.dueAmount) !== platformAmount ||
        Number(existingPlatformDue.fixHomePartsTotalSnapshot) !== fixHomePartsTotal
      ) {
        throw new BusinessException(
          ErrorCodes.CONFLICT,
          'Historical platform due snapshot cannot be changed',
        );
      }
      return;
    }
    await platformDueRepository.save(
      platformDueRepository.create({
        invoiceId: invoice.id,
        serviceOrderId: order.id,
        laborTotalSnapshot: laborTotal,
        fixHomePartsTotalSnapshot: fixHomePartsTotal,
        commissionRateSnapshot: commissionRate,
        commissionAmountSnapshot: commissionAmount,
        dueAmount: platformAmount,
        status: PlatformDueStatus.PENDING,
        settledAt: null,
      }),
    );
  }

  // ── One payment for a visit of several devices (PO 21/10/2026, G0-4 4B) ──

  /**
   * What the visit owes, for the customer or the technician holding it: each
   * device's state and amount, the total of the devices repaired, and whether
   * every device has its result yet (the visit is paid once, after that).
   */
  async visitCheckout(groupId: string, actor: FinanceActor) {
    await this.visitAccess(this.dataSource.manager, groupId, actor);
    const charge = await loadVisitCharge(this.dataSource.manager, groupId);
    const pendingCash = await this.dataSource.getRepository(VisitGroupPayment).findOne({
      where: { visitGroupId: groupId, rail: 'cash', status: 'pending_confirmation' },
      order: { createdAt: 'DESC' },
    });
    // The guarantee pays once, from the whole visit's total: held, it is what it will pay; settled, what it paid.
    const guarantee = await guaranteeOf(this.dataSource.manager, visitScope(groupId));
    const guaranteeAppliedVnd = guarantee?.status === 'HELD' ? Math.min(guarantee.amountVnd, charge.total) : guarantee?.appliedVnd ?? 0;
    return {
      visitGroupId: groupId,
      devices: charge.devices,
      total: charge.total,
      guaranteeAppliedVnd,
      amountDueVnd: guarantee?.status === 'HELD' ? charge.total - guaranteeAppliedVnd : charge.total,
      waiting: charge.waiting,
      ready: charge.ready,
      paid: charge.paid,
      inspectionFee: charge.inspectionFee ?? null,
      pendingCash: pendingCash ? { id: pendingCash.id, amount: Number(pendingCash.amount), declaredAt: pendingCash.requestedAt } : null,
    };
  }

  /** One wallet debit for the whole visit, split over the repaired devices' invoices. */
  async payVisitWithWallet(groupId: string, actor: FinanceActor, voucherReservationId?: string): Promise<{ visitGroupId: string; paid: true; amount: number; balance: number }> {
    if (actor.role !== Role.CUSTOMER) throw new BusinessException(ErrorCodes.OWNERSHIP_DENIED, 'Only the visit customer can pay it');
    if (voucherReservationId !== undefined) return this.payVoucherVisitWithWallet(groupId, actor, voucherReservationId);
    if (!this.customerWalletService) throw new BusinessException(ErrorCodes.PAYMENT_PROVIDER_UNAVAILABLE, 'Ví chưa sẵn sàng, vui lòng thử lại sau');
    const wallet = this.customerWalletService;
    return this.dataSource.transaction(async (manager) => {
      await lockGuaranteeCustomer(manager, { visitGroupId: groupId });
      await this.visitAccess(manager, groupId, actor, true);
      const due = await this.dueForVisit(manager, groupId, await this.readyVisitCharge(manager, groupId));
      this.assertSomethingToPay(due);
      await this.assertNoActiveCashIntent(manager, 'VISIT_GROUP', groupId);
      await this.assertNewCollectionAllowed(manager, groupId, 'VISIT_GROUP');
      await this.assertNoLiveVnpayAttempt(manager, [], groupId, actor);
      const now = new Date();
      const tx = await wallet.apply(manager, {
        userId: actor.id,
        type: 'invoice_payment',
        amount: due.dueVnd,
        idempotencyKey: `VISIT:${groupId}`,
        referenceType: 'VISIT_GROUP',
        referenceId: groupId,
        description: `Thanh toán lượt sửa ${due.allocations.length} thiết bị`,
      });
      await this.cancelOpenVisitPayments(manager, groupId, 'PAID_FROM_WALLET');
      await applyGuarantee(manager, due.held, { actor });
      for (const allocation of due.allocations) {
        const invoice = await manager.findOneOrFail(Invoice, { where: { id: allocation.invoiceId } });
        await manager.update(Payment, { invoiceId: invoice.id, status: PaymentAttemptStatus.PENDING }, { status: PaymentAttemptStatus.CANCELLED, failureCode: 'PAID_FROM_WALLET' });
        await manager.save(Payment, manager.create(Payment, {
          invoiceId: invoice.id, commissionDueId: null, purpose: PaymentPurpose.INVOICE, amount: allocation.amount, currency: 'VND',
          mode: PaymentMode.LIVE, provider: 'wallet', status: PaymentAttemptStatus.VERIFIED, idempotencyKey: `WALLET_VISIT:${invoice.id}`,
          providerReference: `WALLET_TX:${tx.id}:${invoice.id}`, requestedByUserId: actor.id, failureCode: null, requestedAt: now, verifiedAt: now,
        }));
        await this.markInvoicePaidOnline(manager, invoice, actor.id, now);
      }
      const payment = await manager.save(VisitGroupPayment, manager.create(VisitGroupPayment, {
        visitGroupId: groupId, rail: 'wallet', status: 'verified', amount: due.dueVnd, allocations: due.allocations,
        idempotencyKey: `WALLET:${groupId}`, providerReference: `WALLET_TX:${tx.id}`, requestedByUserId: actor.id, requestedAt: now, verifiedAt: now,
      }));
      await this.auditLogService.logWithManager(manager, { actorUserId: actor.id, actorRole: Role.CUSTOMER, action: 'VISIT_PAYMENT_VERIFIED', resourceType: 'visit_group_payment', resourceId: payment.id, after: { rail: 'wallet', amount: due.dueVnd, invoices: due.allocations.length } });
      return { visitGroupId: groupId, paid: true as const, amount: due.dueVnd, balance: tx.balanceAfter };
    });
  }

  /** One VNPay transaction for the whole visit; the IPN splits it over the invoices frozen here. */
  async createVisitVnpayUrl(groupId: string, actor: FinanceActor, ipAddr: string, platform: 'web' | 'mobile' = 'web', webOrigin?: string, voucherReservationId?: string): Promise<{ paymentUrl: string }> {
    if (actor.role !== Role.CUSTOMER) throw new BusinessException(ErrorCodes.OWNERSHIP_DENIED, 'Only the visit customer can pay it');
    if (voucherReservationId !== undefined) return this.createVoucherVnpayUrl('VISIT_GROUP', groupId, actor, ipAddr, platform, webOrigin, voucherReservationId);
    if ((await this.getPaymentMode()) !== PaymentMode.LIVE) throw new BusinessException(ErrorCodes.PAYMENT_PROVIDER_UNAVAILABLE, 'Payment mode is not LIVE');
    const tmnCode = this.config.get<string>('VNPAY_TMN_CODE');
    const hashSecret = this.config.get<string>('VNPAY_HASH_SECRET');
    const vnpayPaymentUrl = this.config.get<string>('VNPAY_PAYMENT_URL');
    const returnUrl = this.config.get<string>('VNPAY_RETURN_URL');
    if (!tmnCode || !hashSecret || !vnpayPaymentUrl || !returnUrl) throw new BusinessException(ErrorCodes.PAYMENT_PROVIDER_UNAVAILABLE, 'VNPay is not configured');
    const payment = await this.dataSource.transaction(async (manager) => {
      await lockGuaranteeCustomer(manager, { visitGroupId: groupId });
      await this.visitAccess(manager, groupId, actor, true);
      const due = await this.dueForVisit(manager, groupId, await this.readyVisitCharge(manager, groupId));
      this.assertSomethingToPay(due);
      await this.assertNoActiveCashIntent(manager, 'VISIT_GROUP', groupId);
      if (due.dueVnd < 5000) throw new BusinessException(ErrorCodes.VALIDATION_FAILED, 'VNPay chỉ áp dụng từ 5.000 ₫. Vui lòng chọn ví hoặc tiền mặt.');
      await this.assertNewCollectionAllowed(manager, groupId, 'VISIT_GROUP');
      await this.closeAbandonedVisitVnpayAttempts(manager, groupId, actor);
      const open = await manager.find(VisitGroupPayment, { where: { visitGroupId: groupId, rail: 'vnpay', status: 'pending' },
        order: { requestedAt: 'DESC' } });
      const live = open.find(row => reusableVnpayAttempt(row, actor.id, due.dueVnd) && sameAllocations(row.allocations, due.allocations));
      if (live) return live;
      if (open.some(row => vnpayLinkStillPayable(row.expiresAt))) {
        throw new BusinessException(ErrorCodes.CONFLICT, VNPAY_LINK_OPEN_MESSAGE);
      }
      const requestedAt = new Date();
      return manager.save(VisitGroupPayment, manager.create(VisitGroupPayment, {
        visitGroupId: groupId, rail: 'vnpay', status: 'pending', amount: due.dueVnd, allocations: due.allocations,
        idempotencyKey: randomUUID().replace(/-/g, ''), requestedByUserId: actor.id, requestedAt,
        expiresAt: vnpayExpiry(requestedAt),
      }));
    });
    return {
      paymentUrl: buildPaymentUrl({
        paymentUrl: vnpayPaymentUrl,
        tmnCode,
        hashSecret,
        amount: Number(payment.amount),
        txnRef: payment.idempotencyKey,
        orderInfo: `Thanh toan luot sua ${groupId}${platform === 'mobile' ? ' mobile' : ''}`,
        returnUrl: platform === 'web' ? withWebOrigin(returnUrl, webOrigin) : returnUrl,
        ipAddr,
        createdAt: payment.requestedAt,
        expiresAt: payment.expiresAt,
      }),
    };
  }

  /** The technician reports the cash of the whole visit, once; the customer then confirms it. */
  async declareVisitCash(groupId: string, dto: CashSettlementDeclarationDto, actor: FinanceActor, voucherReservationId?: string) {
    if (this.cashFirstEnabled() && !this.legacyCashCompatibilityEnabled()) {
      throw new BusinessException(ErrorCodes.CONFLICT, 'Vui lòng chờ khách chọn tiền mặt trước khi xác nhận đã nhận.');
    }
    if (actor.role !== Role.TECHNICIAN) throw new BusinessException(ErrorCodes.OWNERSHIP_DENIED, 'Only the assigned technician can declare cash received');
    if (voucherReservationId !== undefined) return this.declareVoucherVisitCash(groupId, dto, actor, voucherReservationId);
    return this.dataSource.transaction(async (manager) => {
      await lockGuaranteeCustomer(manager, { visitGroupId: groupId });
      const group = await this.visitAccess(manager, groupId, actor, true);
      const due = await this.dueForVisit(manager, groupId, await this.readyVisitCharge(manager, groupId));
      this.assertSomethingToPay(due);
      await this.assertLegacyCashCompatibility(manager, 'VISIT_GROUP', groupId);
      await this.assertNoLiveVnpayAttempt(manager, [], groupId, actor);
      await this.assertNewCollectionAllowed(manager, groupId, 'VISIT_GROUP');
      if (this.requireWholeVnd(dto.declaredAmount, 'Declared amount') !== due.dueVnd) {
        throw new BusinessException(ErrorCodes.CASH_SETTLEMENT_MISMATCH, `Tiền mặt của cả lượt là ${due.dueVnd.toLocaleString('vi-VN')}đ, vui lòng kiểm lại số tiền đã nhận.`);
      }
      const notes = dto.technicianNotes?.slice(0, 255) ?? null;
      const pending = await manager.findOne(VisitGroupPayment, {
        where: { visitGroupId: groupId, rail: 'cash', status: 'pending_confirmation' },
        order: { createdAt: 'DESC' },
      });
      // The group lock serializes retries. Reuse the same declaration rather than
      // replacing it and sending the customer another notification.
      if (pending && pending.requestedByUserId === actor.id && Number(pending.amount) === due.dueVnd
          && pending.providerReference === notes && sameAllocations(pending.allocations, due.allocations)) {
        return { id: pending.id, status: pending.status, amount: Number(pending.amount) };
      }
      await manager.update(VisitGroupPayment, { visitGroupId: groupId, rail: 'cash', status: 'pending_confirmation' }, { status: 'cancelled', failureCode: 'REDECLARED' });
      const payment = await manager.save(VisitGroupPayment, manager.create(VisitGroupPayment, {
        visitGroupId: groupId, rail: 'cash', status: 'pending_confirmation', amount: due.dueVnd, allocations: due.allocations,
        idempotencyKey: `CASH:${groupId}:${randomUUID()}`, requestedByUserId: actor.id, requestedAt: new Date(),
        providerReference: notes,
      }));
      await this.auditLogService.logWithManager(manager, { actorUserId: actor.id, actorRole: actor.role, action: 'VISIT_CASH_DECLARED', resourceType: 'visit_group_payment', resourceId: payment.id, after: { amount: due.dueVnd } });
      // The existing notification trigger publishes to this customer's socket
      // only after commit. Notification failure must roll back the declaration.
      await manager.insert(Notification, {
        userId: group.customerId,
        title: 'Xác nhận tiền mặt cho lượt sửa',
        message: 'Kỹ thuật viên đã báo nhận tiền mặt cho cả lượt sửa. Vui lòng kiểm tra số tiền và xác nhận.',
        type: 'VISIT_CASH_DECLARED',
        referenceType: 'VISIT_GROUP',
        referenceId: groupId,
        isRead: false,
      });
      return { id: payment.id, status: payment.status, amount: Number(payment.amount) };
    });
  }

  /**
   * The customer confirms the visit's cash, once: every repaired device's
   * invoice is paid by the same confirmed collection. Disagreeing opens a
   * cash mismatch case for the managers and pays nothing.
   */
  async confirmVisitCash(groupId: string, dto: CashSettlementConfirmationDto, actor: FinanceActor) {
    if (actor.role !== Role.CUSTOMER) throw new BusinessException(ErrorCodes.OWNERSHIP_DENIED, 'Only the visit customer can confirm cash payment');
    if (this.cashFirstEnabled() && await this.dataSource.getRepository(CashPaymentIntent).exists({
      where: { scopeKind: 'VISIT_GROUP', scopeId: groupId, status: In(['pending', 'received']) },
    })) {
      throw new BusinessException(ErrorCodes.CONFLICT, 'Yêu cầu tiền mặt mới không cần khách xác nhận lần nữa.');
    }
    const fundedPayment = await this.dataSource.getRepository(VisitGroupPayment).findOne({ where: {
      visitGroupId: groupId, rail: 'cash' }, order: { createdAt: 'DESC' } });
    if (fundedPayment) {
      const link = await this.findOptionalVoucherPaymentLink({ visitGroupPaymentId: fundedPayment.id });
      if (link) return this.confirmVoucherVisitCash(groupId, dto, actor, link.reservationId);
    }
    const result = await this.dataSource.transaction(async (manager) => {
      await lockGuaranteeCustomer(manager, { visitGroupId: groupId });
      await this.visitAccess(manager, groupId, actor, true);
      const payment = await manager.findOne(VisitGroupPayment, { where: { visitGroupId: groupId, rail: 'cash', status: 'pending_confirmation' }, order: { createdAt: 'DESC' }, lock: { mode: 'pessimistic_write' } });
      if (!payment) throw new BusinessException(ErrorCodes.NOT_FOUND, 'Thợ chưa báo nhận tiền mặt cho lượt này');
      const due = await this.dueForVisit(manager, groupId, await loadVisitCharge(manager, groupId, true));
      await this.assertLegacyCollectionAllowed(manager, groupId);
      const amount = Number(payment.amount);
      const agreed = dto.agreed === true && (dto.confirmedAmount === undefined || this.requireWholeVnd(dto.confirmedAmount, 'Confirmed amount') === amount);
      if (!agreed || !sameAllocations(payment.allocations, due.allocations)) {
        payment.status = 'disputed';
        payment.failureCode = agreed ? 'ALLOCATION_CHANGED' : 'CUSTOMER_DISPUTED';
        await manager.save(payment);
        const [first] = payment.allocations;
        const order = first ? await manager.findOneBy(ServiceOrder, { id: first.serviceOrderId }) : null;
        await this.supportCasesService.openCase({
          caseType: SupportCaseType.CASH_MISMATCH,
          reason: 'Tiền mặt của lượt sửa nhiều máy chưa khớp',
          description: [`Lượt ${groupId}: thợ báo ${amount} VND`, dto.confirmedAmount === undefined ? null : `khách xác nhận ${dto.confirmedAmount} VND`, dto.disputeReason ?? null].filter(Boolean).join('; '),
          bookingId: order?.bookingId ?? null,
          serviceOrderId: order?.id ?? null,
          customerId: actor.id,
          technicianId: payment.requestedByUserId,
          createdByUserId: actor.id,
        }, manager);
        await this.auditLogService.logWithManager(manager, { actorUserId: actor.id, actorRole: actor.role, action: 'VISIT_CASH_DISPUTED', resourceType: 'visit_group_payment', resourceId: payment.id, after: { amount, confirmedAmount: dto.confirmedAmount ?? null } });
        return { payment, mismatch: true };
      }
      const now = new Date();
      await applyGuarantee(manager, due.held, { cashTechnicians: new Map(payment.allocations.map(item => [item.invoiceId, payment.requestedByUserId])), actor });
      for (const allocation of payment.allocations) {
        const order = await manager.findOneOrFail(ServiceOrder, { where: { id: allocation.serviceOrderId }, lock: { mode: 'pessimistic_write' } });
        const invoice = await manager.findOneOrFail(Invoice, { where: { id: allocation.invoiceId } });
        const settlement = await manager.save(CashSettlement, manager.create(CashSettlement, {
          serviceOrderId: order.id, declaredByTechnicianId: payment.requestedByUserId, declaredAmount: allocation.amount, declaredAt: payment.requestedAt,
          status: CashSettlementStatus.CONFIRMED, confirmedByCustomerId: actor.id, confirmedAmount: allocation.amount, confirmedAt: now,
          technicianNotes: `Thu chung lượt sửa ${groupId}`,
        }));
        await this.applyConfirmedCash(manager, { order, invoice, settlement, actor, now, collectedAmount: Number(allocation.amount) });
      }
      await this.cancelOpenVisitPayments(manager, groupId, 'CASH_CONFIRMED');
      payment.status = 'verified';
      payment.verifiedAt = now;
      await manager.save(payment);
      await this.auditLogService.logWithManager(manager, { actorUserId: actor.id, actorRole: actor.role, action: 'VISIT_PAYMENT_VERIFIED', resourceType: 'visit_group_payment', resourceId: payment.id, after: { rail: 'cash', amount, invoices: payment.allocations.length } });
      return { payment, mismatch: false };
    });
    if (result.mismatch) throw new BusinessException(ErrorCodes.CASH_SETTLEMENT_MISMATCH, 'Cash amount was not confirmed; support review is required');
    return { id: result.payment.id, status: result.payment.status, amount: Number(result.payment.amount) };
  }

  /** VNPay IPN for a visit payment (the txnRef is not an invoice payment's). The signature is already verified. */
  private async handleVisitVnpayIpn(query: Record<string, string>): Promise<{ RspCode: string; Message: string }> {
    const payment = await this.dataSource.getRepository(VisitGroupPayment).findOneBy({ idempotencyKey: query.vnp_TxnRef, rail: 'vnpay' });
    if (!payment) return { RspCode: '01', Message: 'Order not found' };
    const fundedLink = await this.findOptionalVoucherPaymentLink({ visitGroupPaymentId: payment.id });
    if (fundedLink) return this.handleVoucherVnpayIpn(fundedLink.reservationId, query);
    if (payment.status === 'cancelled') {
      return this.holdLateVnpayPayment('visit_group_payment', payment.id, query);
    }
    if (payment.status !== 'pending') return { RspCode: '02', Message: 'Order already confirmed' };
    const vnpAmount = Number(query.vnp_Amount) / 100;
    if (!Number.isSafeInteger(vnpAmount) || vnpAmount !== Number(payment.amount)) return { RspCode: '04', Message: 'Invalid amount' };
    if (query.vnp_ResponseCode === '00' && query.vnp_TransactionStatus === '00') {
      // FIN-04: money arrived for a split that no longer matches: hold it with a case, never drop it.
      if (await this.applyVisitVnpay(payment.id, query.vnp_TransactionNo || query.vnp_TxnRef) === 'held') {
        return this.holdLateVnpayPayment('visit_group_payment', payment.id, query);
      }
    } else {
      await this.dataSource.getRepository(VisitGroupPayment).update({ id: payment.id, status: 'pending' }, { status: 'failed', failureCode: `VNPAY_${query.vnp_ResponseCode ?? 'UNKNOWN'}` });
    }
    return { RspCode: '00', Message: 'Confirm Success' };
  }

  /**
   * A verified VNPay visit payment pays every invoice it froze, in one
   * transaction. When the split no longer matches (an invoice was paid some
   * other way meanwhile) nothing is applied: the attempt is closed as cancelled
   * with ALLOCATION_CHANGED and 'held' is returned, as it is for an attempt
   * someone else closed before this lock, so the caller opens a support
   * case through holdLateVnpayPayment (FIN-04); never a double payment.
   */
  private async applyVisitVnpay(paymentId: string, providerReference: string): Promise<'applied' | 'held' | 'skipped'> {
    return this.dataSource.transaction(async (manager): Promise<'applied' | 'held' | 'skipped'> => {
      // The visit row first, as every visit payment takes it, then the attempt.
      const ref = await manager.findOneBy(VisitGroupPayment, { id: paymentId });
      if (!ref) return 'skipped';
      await lockGuaranteeCustomer(manager, { visitGroupId: ref.visitGroupId });
      await manager.findOne(VisitGroup, { where: { id: ref.visitGroupId }, lock: { mode: 'pessimistic_write' } });
      const payment = await manager.findOne(VisitGroupPayment, { where: { id: paymentId }, lock: { mode: 'pessimistic_write' } });
      // Closed since the caller read it (link expired, paid another way): the money still arrived.
      if (payment?.status === 'cancelled') return 'held';
      if (!payment || payment.status !== 'pending') return 'skipped';
      const due = await this.dueForVisit(manager, payment.visitGroupId, await loadVisitCharge(manager, payment.visitGroupId, true));
      if (!sameAllocations(payment.allocations, due.allocations)) {
        payment.status = 'cancelled';
        payment.failureCode = 'ALLOCATION_CHANGED';
        payment.providerReference = providerReference.slice(0, 255);
        await manager.save(payment);
        this.logger.warn(`VNPay visit payment ${payment.id} verified but its invoices changed; held for reconciliation`);
        return 'held';
      }
      const now = new Date();
      await applyGuarantee(manager, due.held);
      for (const allocation of payment.allocations) {
        const invoice = await manager.findOneOrFail(Invoice, { where: { id: allocation.invoiceId } });
        await manager.update(Payment, { invoiceId: invoice.id, status: PaymentAttemptStatus.PENDING }, { status: PaymentAttemptStatus.CANCELLED, failureCode: 'PAID_BY_VISIT' });
        await manager.save(Payment, manager.create(Payment, {
          invoiceId: invoice.id, commissionDueId: null, purpose: PaymentPurpose.INVOICE, amount: allocation.amount, currency: 'VND',
          mode: PaymentMode.LIVE, provider: 'vnpay', status: PaymentAttemptStatus.VERIFIED, idempotencyKey: `${payment.idempotencyKey}:${invoice.id}`,
          providerReference: `${providerReference}:${invoice.id}`.slice(0, 255), requestedByUserId: payment.requestedByUserId, failureCode: null, requestedAt: payment.requestedAt, verifiedAt: now,
        }));
        await this.markInvoicePaidOnline(manager, invoice, payment.requestedByUserId, now);
      }
      await this.cancelOpenVisitPayments(manager, payment.visitGroupId, 'PAID_BY_VNPAY', payment.id);
      payment.status = 'verified';
      payment.verifiedAt = now;
      payment.providerReference = providerReference.slice(0, 255);
      await manager.save(payment);
      await this.auditLogService.logWithManager(manager, { actorUserId: payment.requestedByUserId, actorRole: Role.CUSTOMER, action: 'VISIT_PAYMENT_VERIFIED', resourceType: 'visit_group_payment', resourceId: payment.id, after: { rail: 'vnpay', amount: Number(payment.amount), invoices: payment.allocations.length } });
      return 'applied';
    });
  }

  /** Browser return leg of a visit payment: one best-effort querydr, like an invoice's. */
  private async handleVisitVnpayReturn(query: Record<string, string>, hashSecret: string) {
    const payment = await this.dataSource.getRepository(VisitGroupPayment).findOneBy({ idempotencyKey: query.vnp_TxnRef, rail: 'vnpay' });
    if (!payment) return { ok: false, invoiceId: null, serviceOrderId: null };
    if (query.vnp_ResponseCode === '00' && payment.status === 'pending') {
      await this.reconcileVisitVnpay(payment, hashSecret).catch((error) => {
        this.logger.warn(`VNPay visit querydr reconciliation failed: ${(error as Error)?.message}`);
      });
    }
    return {
      ok: query.vnp_ResponseCode === '00',
      invoiceId: null,
      serviceOrderId: payment.allocations[0]?.serviceOrderId ?? null,
      visitGroupId: payment.visitGroupId,
      purpose: PaymentPurpose.INVOICE,
      amount: Number(payment.amount),
      orderInfo: query.vnp_OrderInfo,
      payerRole: Role.CUSTOMER,
    };
  }

  private async reconcileVisitVnpay(payment: VisitGroupPayment, hashSecret: string): Promise<void> {
    const tmnCode = this.config.get<string>('VNPAY_TMN_CODE');
    const queryDrUrl = this.config.get<string>('VNPAY_QUERYDR_URL');
    if (!tmnCode || !queryDrUrl) return;
    const body = buildQueryDrRequest({ tmnCode, hashSecret, txnRef: payment.idempotencyKey, orderInfo: `Thanh toan luot sua ${payment.visitGroupId}`, transactionDate: payment.requestedAt, ipAddr: '127.0.0.1' });
    const response = await firstValueFrom(this.httpService.post(queryDrUrl, body).pipe(timeout(8000)));
    const data = response.data as Record<string, string>;
    if (data?.vnp_ResponseCode === '00' && data?.vnp_TransactionStatus === '00' && Number(data.vnp_Amount) / 100 === Number(payment.amount)) {
      const fundedLink = await this.findOptionalVoucherPaymentLink({ visitGroupPaymentId: payment.id });
      if (fundedLink) {
        await this.handleVnpayIpn(data);
        return;
      }
      if (await this.applyVisitVnpay(payment.id, data.vnp_TransactionNo || payment.idempotencyKey) === 'held') {
        await this.holdLateVnpayPayment('visit_group_payment', payment.id, { ...data, vnp_TxnRef: payment.idempotencyKey });
      }
    }
  }

  /** The visit, readable by its customer and by the technician holding one of its orders; locked for a payment. */
  private async visitAccess(manager: EntityManager, groupId: string, actor: FinanceActor, lock = false): Promise<VisitGroup> {
    const group = await manager.findOne(VisitGroup, { where: { id: groupId }, ...(lock ? { lock: { mode: 'pessimistic_write' as const } } : {}) });
    if (group && actor.role === Role.CUSTOMER && group.customerId === actor.id) return group;
    if (group && actor.role === Role.TECHNICIAN) {
      const held = await manager.createQueryBuilder(TechnicianAssignment, 'a')
        .innerJoin(ServiceOrder, 'o', 'o.id = a.service_order_id')
        .innerJoin(Booking, 'b', 'b.id = o.booking_id')
        .where('a.technician_id = :technicianId AND a.is_active = true AND b.visit_group_id = :groupId', { technicianId: actor.id, groupId })
        .getCount();
      if (held) return group;
      // After a declined quote the order has no active assignment: the quoting technician keeps access to collect the fee.
      const fee = (await loadVisitCharge(manager, groupId)).inspectionFee;
      if (group && fee?.status === 'due' && (await inspectionFeeBasis(manager, fee.serviceOrderId))?.technicianId === actor.id) return group;
    }
    throw new BusinessException(ErrorCodes.OWNERSHIP_DENIED, 'Visit group not found');
  }

  /** The visit's charge, refused while a device is still being worked on or when nothing is owed. */
  private async readyVisitCharge(manager: EntityManager, groupId: string): Promise<VisitCharge> {
    let charge = await loadVisitCharge(manager, groupId, true);
    if (charge.inspectionToIssue) {
      // Issued at the first payment attempt, under the VisitGroup lock the caller holds; the unique scope index refuses a second.
      const basis = charge.inspectionToIssue;
      try {
        await issueInspectionInvoice(manager, basis, await this.configService.getInt('commission.rate_bps', 1000));
      } catch (error) {
        this.logger.warn(`Inspection invoice for visit ${groupId} was not issued: ${(error as Error)?.message}`);
        throw new BusinessException(ErrorCodes.CONFLICT, 'Chưa lập được hóa đơn phí kiểm tra. Vui lòng liên hệ FixHome.');
      }
      charge = await loadVisitCharge(manager, groupId, true);
    }
    if (charge.paid) throw new BusinessException(ErrorCodes.CONFLICT, 'Lượt sửa này đã thanh toán');
    if (charge.waiting > 0) throw new BusinessException(ErrorCodes.ORDER_INVALID_TRANSITION, 'Còn thiết bị đang sửa, thanh toán khi mọi thiết bị đã có kết quả.');
    if (!charge.ready) throw new BusinessException(ErrorCodes.ORDER_INVALID_TRANSITION, 'Lượt sửa này không có khoản nào cần thanh toán.');
    return charge;
  }

  /**
   * Bug 39 (PO 01/11/2026): a VNPay attempt whose URL expired more than VNPAY_EXPIRY_GRACE_MS ago
   * can no longer be paid, so it stops blocking another rail. Runs inside the caller's transaction:
   * the invoice rows and then each attempt row are locked, the attempt is re-read under its lock and
   * only then closed as CANCELLED with failure_code VNPAY_URL_EXPIRED. An attempt without a stored
   * expiry, or one funded by a voucher (its own provider ledger), is left open and keeps blocking.
   */
  private async closeAbandonedVnpayAttempts(manager: EntityManager, invoiceIds: string[], actor: FinanceActor,
    now = new Date()): Promise<void> {
    if (!invoiceIds.length) return;
    const candidates = await manager.find(Payment, { where: {
      invoiceId: In(invoiceIds), purpose: PaymentPurpose.INVOICE, provider: 'vnpay', status: PaymentAttemptStatus.PENDING,
    } });
    const abandoned = (candidates ?? []).filter(row => isAbandonedVnpayAttempt(row.expiresAt, now));
    if (!abandoned.length) return;
    for (const invoiceId of [...new Set(abandoned.map(row => row.invoiceId!))].sort()) {
      await manager.findOne(Invoice, { where: { id: invoiceId }, lock: { mode: 'pessimistic_write' } });
    }
    for (const candidate of abandoned) {
      if (await manager.findOne(VoucherPaymentLink, { where: { paymentId: candidate.id } })) continue;
      const current = await manager.findOne(Payment, { where: { id: candidate.id }, lock: { mode: 'pessimistic_write' } });
      if (!current || current.status !== PaymentAttemptStatus.PENDING || !isAbandonedVnpayAttempt(current.expiresAt, now)) continue;
      current.status = PaymentAttemptStatus.CANCELLED;
      current.failureCode = VNPAY_URL_EXPIRED;
      await manager.save(Payment, current);
      await this.auditLogService.logWithManager(manager, { actorUserId: actor.id, actorRole: actor.role,
        action: 'PAYMENT_URL_EXPIRED', resourceType: 'payment', resourceId: current.id,
        after: { status: current.status, failureCode: VNPAY_URL_EXPIRED, expiresAt: current.expiresAt,
          graceMinutes: VNPAY_EXPIRY_GRACE_MS / 60000 } });
    }
  }

  /** The visit form of closeAbandonedVnpayAttempts; the caller already holds the VisitGroup lock. */
  private async closeAbandonedVisitVnpayAttempts(manager: EntityManager, groupId: string, actor: FinanceActor,
    now = new Date()): Promise<void> {
    const candidates = await manager.find(VisitGroupPayment, { where: { visitGroupId: groupId, rail: 'vnpay', status: 'pending' } });
    for (const candidate of (candidates ?? []).filter(row => isAbandonedVnpayAttempt(row.expiresAt, now))) {
      if (await manager.findOne(VoucherPaymentLink, { where: { visitGroupPaymentId: candidate.id } })) continue;
      const current = await manager.findOne(VisitGroupPayment, { where: { id: candidate.id }, lock: { mode: 'pessimistic_write' } });
      if (!current || current.status !== 'pending' || !isAbandonedVnpayAttempt(current.expiresAt, now)) continue;
      current.status = 'cancelled';
      current.failureCode = VNPAY_URL_EXPIRED;
      await manager.save(VisitGroupPayment, current);
      await this.auditLogService.logWithManager(manager, { actorUserId: actor.id, actorRole: actor.role,
        action: 'PAYMENT_URL_EXPIRED', resourceType: 'visit_group_payment', resourceId: current.id,
        after: { status: current.status, failureCode: VNPAY_URL_EXPIRED, expiresAt: current.expiresAt,
          graceMinutes: VNPAY_EXPIRY_GRACE_MS / 60000 } });
    }
  }

  /**
   * A signed IPN for an attempt we closed as expired. A failure changes nothing. A success means
   * VNPay may hold the customer's money while no invoice was paid by it, so the attempt is flagged
   * VNPAY_PAID_AFTER_EXPIRY with the provider reference and a support case is opened for staff to
   * reconcile or refund; nothing is marked paid automatically. Replays find the flag and do nothing.
   * Answers 02 like any other attempt that is no longer pending.
   */
  private async holdLateVnpayPayment(kind: 'payment' | 'visit_group_payment', attemptId: string,
    query: Record<string, string>): Promise<{ RspCode: string; Message: string }> {
    const already = { RspCode: '02', Message: 'Order already confirmed' };
    if (query.vnp_ResponseCode !== '00' || query.vnp_TransactionStatus !== '00') return already;
    const vnpAmount = Number(query.vnp_Amount) / 100;
    const providerReference = (query.vnp_TransactionNo || query.vnp_TxnRef).slice(0, 255);
    return this.dataSource.transaction(async (manager) => {
      const current = kind === 'payment'
        ? await manager.findOne(Payment, { where: { id: attemptId }, lock: { mode: 'pessimistic_write' } })
        : await manager.findOne(VisitGroupPayment, { where: { id: attemptId }, lock: { mode: 'pessimistic_write' } });
      const closedAs = current?.failureCode ?? null;
      if (!current || String(current.status).toLowerCase() !== 'cancelled' || isHeldVnpayCode(closedAs)) return already;
      const heldCode = closedAs === VNPAY_URL_EXPIRED ? VNPAY_PAID_AFTER_EXPIRY : VNPAY_PAID_AFTER_CLOSE;
      if (!Number.isSafeInteger(vnpAmount) || vnpAmount !== Number(current.amount)) {
        return { RspCode: '04', Message: 'Invalid amount' };
      }
      let serviceOrderId: string | null = null;
      let invoicePaid: string | null = null;
      if (kind === 'visit_group_payment') {
        const visit = current as VisitGroupPayment;
        serviceOrderId = visit.allocations?.[0]?.serviceOrderId ?? null;
        await manager.update(VisitGroupPayment, { id: visit.id }, { failureCode: heldCode, providerReference });
      } else {
        const payment = current as Payment;
        const invoice = payment.invoiceId ? await manager.findOne(Invoice, { where: { id: payment.invoiceId } }) : null;
        serviceOrderId = invoice?.serviceOrderId ?? null;
        invoicePaid = invoice?.paymentStatus ?? null;
        await manager.update(Payment, { id: payment.id }, { failureCode: heldCode, providerReference });
      }
      const order = serviceOrderId ? await manager.findOne(ServiceOrder, { where: { id: serviceOrderId } }) : null;
      const booking = order ? await manager.findOne(Booking, { where: { id: order.bookingId } }) : null;
      const assignment = order ? await manager.findOne(TechnicianAssignment, { where: { serviceOrderId: order.id, isActive: true } }) : null;
      await this.supportCasesService.openCase({
        caseType: SupportCaseType.OTHER,
        reason: closedAs === VNPAY_URL_EXPIRED
          ? 'VNPay reported a successful payment for a payment link that had already expired and was closed'
          : 'VNPay reported a successful payment for a payment link that was closed because the order was paid or changed another way',
        description: [
          `VNPay transaction ${providerReference}, reference ${query.vnp_TxnRef}, amount ${vnpAmount} VND`,
          `attempt ${kind} ${current.id} closed as ${closedAs}`,
          invoicePaid ? `invoice payment status at callback: ${invoicePaid}` : null,
          'The invoice was not marked paid by this callback. Check the order and refund or apply the money.',
        ].filter(Boolean).join('. '),
        bookingId: booking?.id ?? null,
        serviceOrderId: order?.id ?? null,
        customerId: booking?.customerId ?? current.requestedByUserId ?? null,
        technicianId: assignment?.technicianId ?? null,
        createdByUserId: null,
      }, manager);
      await this.auditLogService.logWithManager(manager, { actorUserId: current.requestedByUserId, actorRole: Role.CUSTOMER,
        action: heldCode, resourceType: kind, resourceId: current.id,
        after: { amount: vnpAmount, providerReference, closedAs, serviceOrderId: order?.id ?? null } });
      this.logger.warn(`VNPay success for closed ${kind} ${current.id} (${closedAs}); held for staff reconciliation`);
      return already;
    });
  }

  private async cancelOpenVisitPayments(manager: EntityManager, groupId: string, code: string, exceptId?: string): Promise<void> {
    const query = manager.createQueryBuilder().update(VisitGroupPayment)
      .set({ status: 'cancelled', failureCode: code })
      .where('visit_group_id = :groupId AND status IN (:...open)', { groupId, open: ['pending', 'pending_confirmation'] });
    if (exceptId) query.andWhere('id != :exceptId', { exceptId });
    await query.execute();
  }

  /** A device of a visit is paid with the visit, never on its own invoice. */
  private refuseVisitInvoice(booking: { visitGroupId?: string | null } | null | undefined): void {
    if (booking?.visitGroupId) {
      throw new BusinessException(ErrorCodes.ORDER_INVALID_TRANSITION, 'Thiết bị này thuộc lượt sửa nhiều máy, thanh toán chung một lần cho cả lượt.', { visitGroupId: booking.visitGroupId });
    }
  }

  private async openCashMismatchCase(
    manager: EntityManager,
    order: ServiceOrder,
    invoice: Invoice,
    settlement: CashSettlement,
    actor: FinanceActor,
    customerId: string | null,
    customerAmount: number | null,
    expectedAmount: number,
  ): Promise<void> {
    await this.supportCasesService.openCase(
      {
        caseType: SupportCaseType.CASH_MISMATCH,
        reason: 'Cash settlement amount does not match the server invoice',
        description: [
          `Invoice ${invoice.id} expected ${expectedAmount} VND`,
          expectedAmount === Number(invoice.grandTotal) ? null : `${Number(invoice.grandTotal) - expectedAmount} VND paid by the booking guarantee`,
          `technician declared ${Number(settlement.declaredAmount)} VND`,
          customerAmount === null ? null : `customer confirmed ${customerAmount} VND`,
        ]
          .filter(Boolean)
          .join('; '),
        bookingId: order.bookingId,
        serviceOrderId: order.id,
        customerId,
        technicianId: settlement.declaredByTechnicianId,
        createdByUserId: actor.id,
        evidenceRefs: settlement.receiptEvidenceUrl
          ? [settlement.receiptEvidenceUrl]
          : null,
      },
      manager,
    );
  }

  /** What the customer still pays of a single order's invoice once the booking guarantee has paid its part. */
  private async dueForInvoice(manager: EntityManager, booking: { id: string; visitGroupId?: string | null } | null, invoice: Invoice, lock = true): Promise<Collectible> {
    return collectible(manager, booking, [{ invoiceId: invoice.id, serviceOrderId: invoice.serviceOrderId,
      amount: this.requireWholeVnd(invoice.grandTotal, 'Invoice amount') }], lock);
  }

  /** The same for a visit's one payment, over the split it charges now. */
  private async dueForVisit(manager: EntityManager, groupId: string, charge: VisitCharge, lock = true): Promise<Collectible> {
    return collectible(manager, visitScope(groupId), charge.allocations, lock);
  }

  private assertSomethingToPay(due: Collectible): void {
    if (due.held && due.dueVnd <= 0) throw new BusinessException(ErrorCodes.CONFLICT, GUARANTEE_COVERS_ALL);
  }

  private requireWholeVnd(value: unknown, field: string): number {
    const amount = Number(value);
    if (!Number.isSafeInteger(amount) || amount < 0 || amount > 999999999999) {
      throw new BusinessException(
        ErrorCodes.VALIDATION_FAILED,
        `${field} must be a whole VND amount`,
      );
    }
    return amount;
  }

  /** PostgreSQL unique receipt index, surfaced as a business conflict instead of a 500. */
  private isUniquePaymentReferenceViolation(error: unknown): boolean {
    const failure = error as {
      code?: string;
      constraint?: string;
      driverError?: { code?: string; constraint?: string };
    };
    const code = failure?.driverError?.code ?? failure?.code;
    const constraint = failure?.driverError?.constraint ?? failure?.constraint;
    return code === '23505' && constraint === 'uq_payments_provider_reference';
  }
}

/** Short label naming which job a cash notice is about (bug 448: technicians with several jobs could not tell). */
function cashIntentScopeLabel(scopeKind: CashIntentScope, orderCode: string | null): string {
  if (scopeKind === 'SOLO') return orderCode ? `Đơn ${orderCode}` : 'Đơn sửa chữa';
  return 'Lượt sửa nhiều thiết bị';
}
