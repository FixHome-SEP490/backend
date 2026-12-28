import { Injectable } from '@nestjs/common';
import { EntityManager, In } from 'typeorm';
import { BusinessException } from '../../common/exceptions/business.exception';
import { ErrorCodes } from '../../shared/constants/error-codes';
import {
  CostItemType,
  PartDeclarationStatus,
  PaymentStatus,
  WalletTransactionType,
  WarrantyStatus,
} from '../../shared/enums';
import { Booking } from '../bookings/entities/booking.entity';
import { CustomerWalletService } from '../customer-wallet/customer-wallet.service';
import { ReputationService } from '../reputation/reputation.service';
import { BusinessConfigService } from '../system-config/business-config.service';
import { assertNoFundedVoucherRefund } from '../vouchers/voucher-refund-guard';
import { WalletTransaction } from '../wallet/entities';
import { WalletService } from '../wallet/wallet.service';
import { Invoice } from './entities/invoice.entity';
import { InvoiceItem } from './entities/invoice-item.entity';
import { ServiceOrder } from './entities/service-order.entity';
import { TechnicianAssignment } from './entities/technician-assignment.entity';
import { WarrantyClaim } from './entities/warranty-claim.entity';
import { OrderPartDeclaration } from './entities/order-part-declaration.entity';
import { WarrantyCoverage } from './entities/warranty-coverage.entity';

const REFERENCE = 'WARRANTY_CLAIM';

/**
 * What the technician received for the first `refunded` VND of an invoice, refunding labour first and then parts:
 * labour minus commission, parts minus the warranty-operations fee, never above their payout (PO 21/12/2026).
 */
export function technicianShareOfRefund(invoice: Pick<Invoice, 'laborTotal' | 'commissionRateSnapshot' | 'partsWarrantyOpsRateSnapshot' | 'grandTotal' | 'commissionAmount' | 'partsWarrantyOpsFee' | 'fixHomePartsTotal' | 'shippingFee'>, refunded: number): number {
  const labor = Number(invoice.laborTotal);
  const payout = Number(invoice.grandTotal) - Number(invoice.commissionAmount) - Number(invoice.partsWarrantyOpsFee ?? 0) - Number(invoice.fixHomePartsTotal) - Number(invoice.shippingFee ?? 0);
  const share = Math.round(Math.min(refunded, labor) * (1 - Number(invoice.commissionRateSnapshot)))
    + Math.round(Math.max(0, refunded - labor) * (1 - Number(invoice.partsWarrantyOpsRateSnapshot ?? 0)));
  return Math.max(0, Math.min(share, payout));
}
const invalid = (message: string) => new BusinessException(ErrorCodes.VALIDATION_FAILED, message);

/**
 * The money and reputation side of a warranty claim (PO 04/11/2026). Every method runs in the
 * caller's transaction and is idempotent by key, so a retry never charges or refunds twice.
 */
@Injectable()
export class WarrantyCostService {
  constructor(
    private readonly walletService: WalletService,
    private readonly customerWallet: CustomerWalletService,
    private readonly reputation: ReputationService,
    private readonly config: BusinessConfigService,
  ) {}

  /**
   * Neither technician could fix the item: refund the customer wallet (by default everything still unrefunded of what the
   * customer paid, parts included since they pay once), charge the original technician only what they received for that part
   * of the invoice (after commission and the warranty-operations fee, never more than their payout; the wallet may go
   * negative) and void the coverage when the whole invoice has been refunded. FixHome bears the rest. Returns the refund.
   */
  async settleUnfixed(manager: EntityManager, claim: WarrantyClaim, requestedAmount?: number, out?: { technicianDebit: number; includesParts: boolean }): Promise<number> {
    const order = await manager.findOneBy(ServiceOrder, { id: claim.serviceOrderId });
    const invoice = await manager.findOne(Invoice, { where: { serviceOrderId: claim.serviceOrderId }, lock: { mode: 'pessimistic_write' } });
    if (!order || !invoice || invoice.paymentStatus !== PaymentStatus.PAID) throw invalid('Đơn chưa thanh toán nên không có tiền để hoàn.');
    await assertNoFundedVoucherRefund(manager, invoice.id);

    const total = Number(invoice.grandTotal);
    const already = await this.customerWallet.refundedForOrder(manager, order.id);
    const amount = requestedAmount ?? total - already;
    if (!Number.isSafeInteger(amount) || amount <= 0) throw invalid('Nhập số tiền hoàn lớn hơn 0.');
    if (already + amount > total) {
      throw invalid(`Tổng tiền hoàn vượt số khách đã trả (${total.toLocaleString('vi-VN')} ₫, đã hoàn ${already.toLocaleString('vi-VN')} ₫).`);
    }
    const booking = await manager.findOneBy(Booking, { id: order.bookingId });
    if (!booking) throw invalid('Không tìm thấy khách của đơn.');

    await this.customerWallet.apply(manager, {
      userId: booking.customerId, type: 'refund', amount,
      idempotencyKey: `REFUND:WARRANTY_${claim.id}`, referenceType: 'SERVICE_ORDER', referenceId: order.id,
      description: `Hoàn tiền bảo hành không khắc phục được đơn #${order.code}`,
    });

    const original = await manager.findOne(TechnicianAssignment, { where: { serviceOrderId: order.id }, order: { assignedAt: 'DESC' } });
    const chargedTechnicianId = original?.technicianId ?? claim.technicianId;
    if (chargedTechnicianId) {
      // The refund covers labour first, then parts; the technician is charged only their net share of each.
      const charge = technicianShareOfRefund(invoice, already + amount) - technicianShareOfRefund(invoice, already);
      if (out) out.technicianDebit = Math.max(0, charge);
      if (charge > 0) {
        const wallet = await this.walletService.getOrCreateWallet(chargedTechnicianId, manager);
        await this.walletService.mutateBalance({
          walletId: wallet.id, type: WalletTransactionType.ADJUSTMENT, debit: true, amount: charge,
          referenceType: REFERENCE, referenceId: claim.id, idempotencyKey: `WARRANTY_CHARGE:${claim.id}:UNFIXED`,
          description: `Hoàn tiền khách do bảo hành không khắc phục được đơn #${order.code}`, allowNegative: true, manager,
        });
      }
    }
    if (out) out.includesParts = already + amount > Number(invoice.laborTotal);
    if (already + amount >= total) {
      await manager.update(WarrantyCoverage, { serviceOrderId: order.id }, { status: WarrantyStatus.VOIDED });
    }
    return amount;
  }

  /** Labour of the order, capped: what a replacement technician is worth to FixHome, and what is charged to the original one. */
  private async laborOf(manager: EntityManager, claim: WarrantyClaim, onlyFaulty: boolean): Promise<number> {
    const cap = await this.config.getInt('warranty.replacement_labor_cap', 500000);
    const invoice = await manager.findOne(Invoice, { where: { serviceOrderId: claim.serviceOrderId } });
    if (!invoice) return 0;
    let labor = Number(invoice.laborTotal);
    const lineIds = claim.coveredCoverageIds ?? [];
    if (onlyFaulty && lineIds.length) {
      const coverages = await manager.find(WarrantyCoverage, { where: { id: In(lineIds) } });
      const itemIds = coverages.map((c) => c.invoiceItemId).filter((id): id is string => !!id);
      const items = itemIds.length ? await manager.find(InvoiceItem, { where: { id: In(itemIds) } }) : [];
      const faulty = items.filter((i) => i.type === CostItemType.LABOR).reduce((sum, i) => sum + Number(i.lineTotal), 0);
      if (faulty > 0) labor = faulty;
    }
    return Math.min(cap, Math.max(0, labor));
  }

  /**
   * A manager hands the claim over: the original technician (the first handover only) is charged the advance at once, unless the
   * reason is already judged justified. The wallet may go negative; that blocks withdrawals and new jobs by itself.
   */
  async handover(
    manager: EntityManager,
    claim: WarrantyClaim,
    to: { id: string },
    managerId: string,
    options: { justified: boolean; reasonCode: string | null },
  ): Promise<number> {
    const sequence = (claim.handoverCount ?? 0) + 1;
    const charge = sequence === 1 && !options.justified && !!claim.technicianId;
    const advance = charge ? await this.laborOf(manager, claim, false) : 0;
    const order = await manager.findOneBy(ServiceOrder, { id: claim.serviceOrderId });
    if (charge && advance > 0) {
      const wallet = await this.walletService.getOrCreateWallet(claim.technicianId!, manager);
      await this.walletService.mutateBalance({
        walletId: wallet.id, type: WalletTransactionType.ADJUSTMENT, debit: true, amount: advance,
        referenceType: REFERENCE, referenceId: claim.id, idempotencyKey: `WARRANTY_HANDOVER:${claim.id}:${sequence}`,
        description: `Thu lại tiền công bảo hành giao cho kỹ thuật viên khác, đơn #${order?.code ?? ''}`, allowNegative: true, manager,
      });
    }
    await manager.query(
      `INSERT INTO warranty_handovers (warranty_claim_id, sequence, from_technician_id, to_technician_id, manager_id, reason_code, advance_amount, charged)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [claim.id, sequence, claim.technicianId, to.id, managerId, options.reasonCode, advance, charge && advance > 0],
    );
    await manager.update(WarrantyClaim, claim.id, { handoverCount: sequence });
    return advance;
  }

  /** The manager judged the technician's reason valid after the claim was handed over: give the charge back, once. */
  async refundHandover(manager: EntityManager, claimId: string, technicianId: string | null): Promise<void> {
    if (!technicianId) return;
    // For UPDATE ... RETURNING the Postgres driver answers [rows, rowCount], not the rows.
    const [rows] = await manager.query(
      `UPDATE warranty_handovers SET refunded_at = now()
        WHERE warranty_claim_id = $1 AND from_technician_id = $2 AND charged AND refunded_at IS NULL
        RETURNING sequence, advance_amount`,
      [claimId, technicianId],
    ) as [Array<{ sequence: number; advance_amount: string }>, number];
    for (const row of rows) {
      const wallet = await this.walletService.getOrCreateWallet(technicianId, manager);
      await this.walletService.mutateBalance({
        walletId: wallet.id, type: WalletTransactionType.ADJUSTMENT, amount: Number(row.advance_amount),
        referenceType: REFERENCE, referenceId: claimId, idempotencyKey: `WARRANTY_HANDOVER_REFUND:${claimId}:${row.sequence}`,
        description: 'Hoàn lại tiền công bảo hành vì lý do được xác nhận chính đáng', allowNegative: true, manager,
      });
    }
  }

  /**
   * The replacement technician is paid by FixHome: labour of the faulty lines (capped) when the work is reported done, a fixed
   * visit fee when the claim is concluded not covered. Only claims that were handed over; once per claim.
   */
  async payReplacement(manager: EntityManager, claim: WarrantyClaim, kind: 'work' | 'visit'): Promise<number> {
    if (!claim.technicianId || (claim.handoverCount ?? 0) < 1) return 0;
    const labour = kind === 'work' ? await this.laborOf(manager, claim, true) : await this.config.getInt('warranty.replacement_visit_fee', 100000);
    // The new technician also gets the price of the parts they bought and documented (PO 21/12/2026).
    // Only parts fitted since this technician received the claim: an earlier technician's replacement is not his to be paid for.
    const since = kind === 'work'
      ? ((await manager.query(`SELECT max(created_at) AS at FROM warranty_handovers WHERE warranty_claim_id = $1 AND to_technician_id = $2`, [claim.id, claim.technicianId])) as Array<{ at: Date | null }>)[0]?.at
      : null;
    const replacements = kind === 'work'
      ? (await manager.find(OrderPartDeclaration, { where: { warrantyClaimId: claim.id, status: PartDeclarationStatus.INSTALLED } }))
        .filter((d) => !since || !d.installedAt || d.installedAt.getTime() >= new Date(since).getTime())
      : [];
    const parts = replacements.reduce((sum, d) => sum + Number(d.referencePriceVnd), 0);
    const amount = labour + parts;
    if (amount <= 0) return 0;
    const order = await manager.findOneBy(ServiceOrder, { id: claim.serviceOrderId });
    const wallet = await this.walletService.getOrCreateWallet(claim.technicianId, manager);
    await this.walletService.mutateBalance({
      walletId: wallet.id, type: WalletTransactionType.ADJUSTMENT, amount,
      referenceType: REFERENCE, referenceId: claim.id, idempotencyKey: `${kind === 'work' ? 'WARRANTY_PAYOUT' : 'WARRANTY_VISIT'}:${claim.id}`,
      description: kind === 'work' ? `Tiền công${parts > 0 ? ' và linh kiện' : ''} bảo hành thay thế đơn #${order?.code ?? ''}` : `Phí đi lại bảo hành không thuộc bảo hành đơn #${order?.code ?? ''}`,
      allowNegative: true, manager,
    });
    await this.fundFromOriginalTechnician(manager, claim, order?.code ?? '', amount, replacements);
    return amount;
  }

  /**
   * What the new technician was paid comes first from the original technician (the labour advance taken at handover, plus
   * the old part's price up to the new part's); FixHome bears the rest and it is recorded on the handover (PO 21/12/2026).
   */
  private async fundFromOriginalTechnician(manager: EntityManager, claim: WarrantyClaim, orderCode: string, paid: number, replacements: OrderPartDeclaration[]): Promise<void> {
    const rows = await manager.query(
      `SELECT from_technician_id, advance_amount FROM warranty_handovers
        WHERE warranty_claim_id = $1 AND to_technician_id = $2 AND charged AND refunded_at IS NULL ORDER BY sequence DESC LIMIT 1`,
      [claim.id, claim.technicianId],
    ) as Array<{ from_technician_id: string | null; advance_amount: string }>;
    const handover = rows[0];
    let collected = handover ? Number(handover.advance_amount) : 0;
    const oldIds = replacements.map((d) => d.replacesId).filter((id): id is string => !!id);
    if (handover?.from_technician_id && oldIds.length) {
      const olds = await manager.find(OrderPartDeclaration, { where: { id: In(oldIds) } });
      const oldPrice = olds.reduce((sum, d) => sum + Number(d.referencePriceVnd), 0);
      const newPrice = replacements.reduce((sum, d) => sum + Number(d.referencePriceVnd), 0);
      const charge = Math.min(oldPrice, newPrice);
      if (charge > 0) {
        const wallet = await this.walletService.getOrCreateWallet(handover.from_technician_id, manager);
        await this.walletService.mutateBalance({
          walletId: wallet.id, type: WalletTransactionType.ADJUSTMENT, debit: true, amount: charge,
          referenceType: REFERENCE, referenceId: claim.id, idempotencyKey: `WARRANTY_PARTS_CHARGE:${claim.id}`,
          description: `Thu tiền linh kiện bảo hành giao cho kỹ thuật viên khác, đơn #${orderCode}`, allowNegative: true, manager,
        });
        collected += charge;
      }
    }
    await manager.query(
      `UPDATE warranty_handovers SET platform_covered_amount = $3
        WHERE warranty_claim_id = $1 AND to_technician_id = $2 AND sequence = (SELECT max(sequence) FROM warranty_handovers WHERE warranty_claim_id = $1 AND to_technician_id = $2)`,
      [claim.id, claim.technicianId, Math.max(0, paid - collected)],
    );
  }

  /** A manager confirmed the technician did not meet the warranty duty. One event per claim and cause. */
  async penalize(
    manager: EntityManager,
    claim: Pick<WarrantyClaim, 'id' | 'technicianId' | 'serviceOrderId' | 'declinedByTechnicianId'>,
    cause: 'decline' | 'no_show' | 'unfixed',
    actorId: string,
    reason: string,
  ): Promise<void> {
    // A decline or a no-show is judged against the technician recorded then; the claim may have moved on.
    const technicianId = cause === 'unfixed' ? claim.technicianId : claim.declinedByTechnicianId;
    if (!technicianId) return;
    await this.reputation.penalizeWarranty(manager, {
      claimId: claim.id, cause, technicianId, serviceOrderId: claim.serviceOrderId, actorId, reason,
    });
  }
}
