import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, In, Repository } from 'typeorm';
import { BusinessException } from '../../common/exceptions/business.exception';
import { ErrorCodes } from '../../shared/constants';
import { CostItemType, PartSource, PartWarrantyOption, PaymentAttemptStatus, PaymentPurpose, PaymentStatus, ServiceOrderStatus, CashSettlementStatus, Role } from '../../shared/enums';
import { effectivePermissions } from '../rbac/rbac.service';
import { Booking } from '../bookings/entities/booking.entity';
import { ServiceOrder } from '../service-orders/entities/service-order.entity';
import { Invoice } from '../service-orders/entities/invoice.entity';
import { InvoiceItem } from '../service-orders/entities/invoice-item.entity';
import { CashSettlement } from '../service-orders/entities/cash-settlement.entity';
import { CommissionDue } from '../service-orders/entities/commission-due.entity';
import { Payment } from '../finance/entities/payment.entity';
import { CashPaymentIntent } from '../finance/entities/cash-payment-intent.entity';
import { PlatformDue } from '../finance/entities/platform-due.entity';
import { VisitGroupPayment } from '../visit-groups/entities/visit-group-payment.entity';
import { WalletTransaction } from '../wallet/entities/wallet-transaction.entity';
import { CustomerWalletTransaction } from '../customer-wallet/entities/customer-wallet-transaction.entity';
import { SupportCase } from '../support-cases/entities/support-case.entity';
import { VoucherPaymentLink, VoucherFundingEntry } from '../vouchers/entities/voucher-funding.entity';
import { OrderPartDeclaration } from '../service-orders/entities/order-part-declaration.entity';
import { FinanceTraceDto, FinanceTraceGuaranteeDto, FinanceTracePartDto, FinanceTraceScope, FinanceTraceVoucherEntryDto, FinanceTraceVoucherLinkDto, FinanceTraceWarrantyDto, FinanceTraceWarrantyMoneyKind } from './dto/finance-trace.dto';
import { readFinanceTraceGuarantee } from './finance-trace-guarantee';
import { AccountStatus, CommissionDueStatus, PlatformDueStatus, SupportCaseStatus, SupportCaseType, WalletTransactionType } from '../../shared/enums';

const MAX_ROWS = 100;
const safeVnd = (value: unknown): number | null => {
  if (value === null || value === undefined || value === '') return null;
  const number = typeof value === 'number' ? value : Number(value);
  return Number.isSafeInteger(number) && number >= 0 ? number : null;
};
const dateValue = (value: unknown): string | null => {
  if (!(value instanceof Date) && typeof value !== 'string') return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
};
const allowed = <T extends string>(value: unknown, values: readonly T[]): T | null =>
  typeof value === 'string' && values.includes(value as T) ? value as T : null;
const ORDER_STATUSES = Object.values(ServiceOrderStatus);
const PAYMENT_STATUSES = Object.values(PaymentStatus);
const ATTEMPT_STATUSES = Object.values(PaymentAttemptStatus);
const SETTLEMENT_STATUSES = Object.values(CashSettlementStatus);
const DUE_STATUSES = [...Object.values(CommissionDueStatus), ...Object.values(PlatformDueStatus)];
const VOUCHER_KINDS = ['PROVIDER_PENDING', 'PROVIDER_PAID', 'PROVIDER_FAILED', 'QUARANTINED', 'SUBSIDY_COMMITTED', 'CASH_TECH_CREDIT', 'CUSTOMER_REFUND', 'SUBSIDY_REVERSAL', 'QUOTA_RESTORED'] as const;
const SUPPORT_TYPES = Object.values(SupportCaseType);
const SUPPORT_STATUSES = Object.values(SupportCaseStatus);
const SAFE_PROVIDERS = ['vnpay', 'wallet', 'cash', 'demo', 'payos', 'momo'] as const;
const SAFE_MODES = ['DEMO', 'LIVE'] as const;
const SAFE_RAILS = ['vnpay', 'wallet', 'cash'] as const;
const ALLOCATION_FIELDS = ['invoiceId', 'serviceOrderId', 'amount', 'customerDueVnd', 'originalGrossVnd', 'eligibleBaseVnd', 'subsidyVnd'] as const;

@Injectable()
export class FinanceTraceService {
  private readonly logger = new Logger(FinanceTraceService.name);

  constructor(
    @InjectRepository(ServiceOrder) private readonly orders: Repository<ServiceOrder>,
    @InjectRepository(Booking) private readonly bookings: Repository<Booking>,
    @InjectRepository(Invoice) private readonly invoices: Repository<Invoice>,
    @InjectRepository(InvoiceItem) private readonly invoiceItems: Repository<InvoiceItem>,
    @InjectRepository(Payment) private readonly payments: Repository<Payment>,
    @InjectRepository(CashSettlement) private readonly cashSettlements: Repository<CashSettlement>,
    @InjectRepository(CashPaymentIntent) private readonly cashIntents: Repository<CashPaymentIntent>,
    @InjectRepository(VisitGroupPayment) private readonly groupPayments: Repository<VisitGroupPayment>,
    @InjectRepository(CommissionDue) private readonly commissionDues: Repository<CommissionDue>,
    @InjectRepository(PlatformDue) private readonly platformDues: Repository<PlatformDue>,
    @InjectRepository(WalletTransaction) private readonly walletTransactions: Repository<WalletTransaction>,
    @InjectRepository(CustomerWalletTransaction) private readonly customerTransactions: Repository<CustomerWalletTransaction>,
    @InjectRepository(SupportCase) private readonly supportCases: Repository<SupportCase>,
    @InjectRepository(VoucherPaymentLink) private readonly voucherLinks: Repository<VoucherPaymentLink>,
    @InjectRepository(VoucherFundingEntry) private readonly voucherEntries: Repository<VoucherFundingEntry>,
    private readonly dataSource: DataSource,
  ) {}

  async get(orderId: string, actor: { id: string; role: string }): Promise<FinanceTraceDto> {
    const initial = await this.checkActor(actor.id, actor.role);
    const order = await this.orders.findOne({ where: { id: orderId }, select: ['id', 'bookingId', 'code', 'status', 'paymentStatus'] });
    if (!order) throw new BusinessException(ErrorCodes.NOT_FOUND, 'Không tìm thấy đơn hàng.');
    const booking = await this.bookings.findOne({ where: { id: order.bookingId }, select: ['id', 'visitGroupId'] });
    const visitGroupId = booking?.visitGroupId ?? null;
    const scope: FinanceTraceScope = visitGroupId ? 'VISIT_GROUP' : 'SOLO';
    const invoice = await this.invoices.findOne({
      where: { serviceOrderId: order.id },
      select: ['id', 'serviceOrderId', 'laborTotal', 'partsTotal', 'fixHomePartsTotal', 'technicianPartsTotal', 'technicianPartWarrantyFeeTotal', 'partsWarrantyOpsFee', 'partsWarrantyOpsRateSnapshot', 'shippingFee', 'shippingPolicyVersion', 'customerShippingShare', 'technicianShippingShare', 'grandTotal', 'commissionBase', 'commissionRateSnapshot', 'commissionAmount', 'paymentStatus', 'issuedAt', 'paidAt'],
    });
    const items = invoice ? await this.invoiceItems.find({
      where: { invoiceId: invoice.id }, take: MAX_ROWS, order: { id: 'ASC' },
      select: ['id', 'type', 'quantity', 'unitPrice', 'lineTotal', 'partSource', 'partWarrantyOption', 'warrantyFee', 'warrantyDaysSnapshot'],
    }) : [];

    const paymentRows = invoice ? await this.payments.find({
      where: { invoiceId: invoice.id, purpose: PaymentPurpose.INVOICE }, take: MAX_ROWS,
      order: { requestedAt: 'ASC', id: 'ASC' },
      select: ['id', 'purpose', 'amount', 'currency', 'mode', 'provider', 'status', 'failureCode', 'requestedAt', 'verifiedAt', 'expiresAt'],
    }) : [];
    const settlement = await this.cashSettlements.findOne({
      where: { serviceOrderId: order.id },
      select: ['id', 'status', 'declaredAmount', 'declaredAt', 'confirmedAmount', 'confirmedAt', 'disputeReason', 'managerResolutionReason', 'resolvedAt'],
    });
    const intentRows = invoice
      ? await this.cashIntents.createQueryBuilder('ci')
        .where('ci.scopeKind = :scopeKind AND ci.scopeId = :scopeId', scope === 'VISIT_GROUP'
          ? { scopeKind: 'VISIT_GROUP', scopeId: visitGroupId }
          : { scopeKind: 'SOLO', scopeId: order.id })
        .andWhere('ci.allocations @> CAST(:allocation AS jsonb)', { allocation: JSON.stringify([{ serviceOrderId: order.id, invoiceId: invoice.id }]) })
        .select(['ci.id', 'ci.scopeKind', 'ci.scopeId', 'ci.status', 'ci.grossVnd', 'ci.customerDueVnd', 'ci.receivedAmountVnd', 'ci.receivedAt', 'ci.cashSettlementId', 'ci.visitGroupPaymentId', 'ci.allocations'])
        .orderBy('ci.createdAt', 'ASC').addOrderBy('ci.id', 'ASC').take(20).getMany()
      : [];
    const filteredIntents = intentRows.filter(row => this.findAllocation(row.allocations, order.id, invoice?.id));
    const groupRows = scope === 'VISIT_GROUP' && visitGroupId
      ? await this.groupPayments.createQueryBuilder('gp').where('gp.visitGroupId = :visitGroupId', { visitGroupId }).andWhere('gp.allocations @> CAST(:allocation AS jsonb)', { allocation: JSON.stringify([{ serviceOrderId: order.id, invoiceId: invoice?.id ?? '' }]) }).select(['gp.id', 'gp.visitGroupId', 'gp.rail', 'gp.status', 'gp.amount', 'gp.allocations', 'gp.requestedAt', 'gp.verifiedAt', 'gp.failureCode']).orderBy('gp.requestedAt', 'ASC').addOrderBy('gp.id', 'ASC').take(20).getMany()
      : [];
    const selectedGroupPayments = groupRows.flatMap(row => {
      const allocation = this.findAllocation(row.allocations, order.id, invoice?.id);
      return allocation ? [{ id: row.id, rail: allowed(row.rail, SAFE_RAILS), status: allowed(row.status, ['pending', 'pending_confirmation', 'verified', 'failed', 'cancelled', 'disputed']), amount: safeVnd(row.amount), selectedAllocation: this.sanitizeAllocation(allocation), requestedAt: dateValue(row.requestedAt), verifiedAt: dateValue(row.verifiedAt), failureCode: this.failureCode(row.failureCode) }] : [];
    });

    const [commissionRows, platformRows, walletRows, customerRefundRows] = await Promise.all([
      this.commissionDues.find({ where: { serviceOrderId: order.id }, take: MAX_ROWS, order: { id: 'ASC' }, select: ['id', 'laborTotalSnapshot', 'commissionRateSnapshot', 'dueAmount', 'status', 'paidAt', 'dueDate'] }),
      invoice ? this.platformDues.find({ where: { serviceOrderId: order.id, invoiceId: invoice.id }, take: MAX_ROWS, order: { id: 'ASC' }, select: ['id', 'invoiceId', 'laborTotalSnapshot', 'fixHomePartsTotalSnapshot', 'commissionRateSnapshot', 'commissionAmountSnapshot', 'dueAmount', 'status', 'settledAt'] }) : Promise.resolve([]),
      this.walletTransactions.find({ where: { referenceType: 'SERVICE_ORDER', referenceId: order.id }, take: MAX_ROWS, order: { createdAt: 'ASC', id: 'ASC' }, select: ['id', 'walletId', 'type', 'amount', 'balanceBefore', 'balanceAfter', 'referenceType', 'referenceId', 'createdAt'] }),
      this.customerTransactions.find({ where: { type: 'refund', referenceType: 'SERVICE_ORDER', referenceId: order.id }, take: MAX_ROWS, order: { createdAt: 'ASC', id: 'ASC' }, select: ['id', 'amount', 'idempotencyKey', 'createdAt'] }),
    ]);
    const allowSupport = initial.permissions.has('support:read_all');
    const supportRows = allowSupport ? await this.supportCases.find({
      where: { serviceOrderId: order.id }, take: MAX_ROWS, order: { createdAt: 'ASC', id: 'ASC' },
      select: ['id', 'caseType', 'status', 'resolutionCode', 'amount', 'voucherGrossRefundVnd', 'liableParty', 'resolvedAt'],
    }) : [];
    const voucherRead = await this.readVoucher(scope, order.id, visitGroupId, invoice?.id ?? null);
    const voucherWalletRows = voucherRead.walletTransactionIds.length
      ? await this.walletTransactions.find({ where: { id: In(voucherRead.walletTransactionIds) }, take: MAX_ROWS, order: { createdAt: 'ASC', id: 'ASC' }, select: ['id', 'walletId', 'type', 'amount', 'balanceBefore', 'balanceAfter', 'referenceType', 'referenceId', 'createdAt'] })
      : [];
    const [warranty, parts, guarantee] = await Promise.all([this.readWarranty(order.id), this.readParts(order.id),
      this.readGuarantee({ bookingId: order.bookingId, visitGroupId, orderId: order.id }, allowSupport)]);

    const final = await this.checkActor(actor.id, actor.role);
    if (initial.role !== final.role || (allowSupport && !final.permissions.has('support:read_all'))) this.forbidden();
    return {
      orderId: order.id, orderCode: order.code, orderStatus: allowed(order.status, ORDER_STATUSES),
      paymentStatus: allowed(order.paymentStatus, PAYMENT_STATUSES), scope, visitGroupId,
      invoice: invoice ? {
        id: invoice.id, issuedAt: dateValue(invoice.issuedAt), paidAt: dateValue(invoice.paidAt),
        paymentStatus: allowed(invoice.paymentStatus, PAYMENT_STATUSES), laborTotal: safeVnd(invoice.laborTotal),
        partsTotal: safeVnd(invoice.partsTotal), fixHomePartsTotal: safeVnd(invoice.fixHomePartsTotal),
        technicianPartsTotal: safeVnd(invoice.technicianPartsTotal), technicianPartWarrantyFeeTotal: safeVnd(invoice.technicianPartWarrantyFeeTotal),
        partsWarrantyOpsFee: safeVnd(invoice.partsWarrantyOpsFee), partsWarrantyOpsRateSnapshot: this.safeRate(invoice.partsWarrantyOpsRateSnapshot),
        shippingFee: safeVnd(invoice.shippingFee), shippingPolicyVersion: allowed(invoice.shippingPolicyVersion, ['LEGACY_100_0', 'W3_70_30_V1']),
        customerShippingShare: safeVnd(invoice.customerShippingShare), technicianShippingShare: safeVnd(invoice.technicianShippingShare),
        grandTotal: safeVnd(invoice.grandTotal), commissionBase: allowed(invoice.commissionBase, ['LABOR', 'LABOR_AND_FIXHOME_PARTS']),
        commissionRateSnapshot: this.safeRate(invoice.commissionRateSnapshot), commissionAmount: safeVnd(invoice.commissionAmount),
        voucherDiscount: null, amountDue: null,
        items: items.map(item => ({ id: item.id, type: allowed(item.type, Object.values(CostItemType)), quantity: this.safeCount(item.quantity), unitPrice: safeVnd(item.unitPrice), lineTotal: safeVnd(item.lineTotal), partSource: allowed(item.partSource, Object.values(PartSource)), partWarrantyOption: allowed(item.partWarrantyOption, Object.values(PartWarrantyOption)), warrantyFee: safeVnd(item.warrantyFee), warrantyDaysSnapshot: this.safeCount(item.warrantyDaysSnapshot) })),
      } : null,
      paymentAttempts: paymentRows.map(row => ({ id: row.id, source: scope === 'SOLO' ? 'solo_payment' : 'invoice_payment', purpose: allowed(row.purpose, Object.values(PaymentPurpose)), amount: row.currency === 'VND' ? safeVnd(row.amount) : null, currency: row.currency === 'VND' ? 'VND' : null, mode: allowed(row.mode, SAFE_MODES), provider: allowed(row.provider, SAFE_PROVIDERS), status: allowed(row.status, ATTEMPT_STATUSES), failureCode: this.failureCode(row.failureCode), requestedAt: dateValue(row.requestedAt), verifiedAt: dateValue(row.verifiedAt), expiresAt: dateValue(row.expiresAt) })),
      cashSettlement: settlement ? { id: settlement.id, status: allowed(settlement.status, SETTLEMENT_STATUSES), declaredAmount: safeVnd(settlement.declaredAmount), declaredAt: dateValue(settlement.declaredAt), confirmedAmount: safeVnd(settlement.confirmedAmount), confirmedAt: dateValue(settlement.confirmedAt), resolvedAt: dateValue(settlement.resolvedAt) } : null,
      cashIntents: filteredIntents.map(row => ({ id: row.id, scopeKind: scope, status: allowed(row.status, ['pending', 'cancelled', 'received']), grossVnd: scope === 'SOLO' ? safeVnd(row.grossVnd) : this.allocationValue(row.allocations, order.id, invoice?.id, 'originalGrossVnd'), customerDueVnd: scope === 'SOLO' ? safeVnd(row.customerDueVnd) : this.allocationValue(row.allocations, order.id, invoice?.id, 'customerDueVnd'), ...(scope === 'SOLO' ? { receivedAmountVnd: safeVnd(row.receivedAmountVnd) } : { groupReceivedAmountVnd: safeVnd(row.receivedAmountVnd) }), receivedAt: dateValue(row.receivedAt), cashSettlementId: row.cashSettlementId ?? null, visitGroupPaymentId: row.visitGroupPaymentId ?? null })),
      visitGroupPayment: scope === 'VISIT_GROUP' ? { visitGroupId, payments: selectedGroupPayments } : null,
      dues: {
        commissionDues: commissionRows.map(row => ({ id: row.id, laborTotalSnapshot: safeVnd(row.laborTotalSnapshot), commissionRateSnapshot: this.safeRate(row.commissionRateSnapshot), dueAmount: safeVnd(row.dueAmount), status: allowed(row.status, DUE_STATUSES), paidAt: dateValue(row.paidAt), dueDate: dateValue(row.dueDate) })),
        platformDues: platformRows.map(row => ({ id: row.id, invoiceId: row.invoiceId === invoice?.id ? row.invoiceId : null, laborTotalSnapshot: safeVnd(row.laborTotalSnapshot), fixHomePartsTotalSnapshot: safeVnd(row.fixHomePartsTotalSnapshot), commissionRateSnapshot: this.safeRate(row.commissionRateSnapshot), commissionAmountSnapshot: safeVnd(row.commissionAmountSnapshot), dueAmount: safeVnd(row.dueAmount), status: allowed(row.status, DUE_STATUSES), settledAt: dateValue(row.settledAt) })),
      },
      technicianWalletTransactions: [...new Map([...walletRows.filter(row => row.referenceType === 'SERVICE_ORDER' && row.referenceId === order.id), ...voucherWalletRows.filter(row => row.referenceType === 'VOUCHER_FUNDING')].filter(row => (Object.values(WalletTransactionType) as string[]).includes(String(row.type)) && ['ONLINE_EARNING', 'PLATFORM_FEE', 'ADJUSTMENT'].includes(String(row.type))).map(row => [row.id, row])).values()].map(row => ({ id: row.id, walletId: row.walletId ?? null, type: allowed(row.type, ['ONLINE_EARNING', 'PLATFORM_FEE', 'ADJUSTMENT']), amount: safeVnd(row.amount), direction: this.direction(row), source: row.referenceType === 'VOUCHER_FUNDING' ? 'voucher_funding' as const : 'service_order' as const, ...(row.referenceType === 'SERVICE_ORDER' ? { referenceType: 'SERVICE_ORDER' as const, referenceId: order.id } : { referenceType: 'VOUCHER_FUNDING' as const }), createdAt: dateValue(row.createdAt) })),
      refunds: { totalRefundedVnd: null, customerWalletTransactions: customerRefundRows.map(row => ({ id: row.id, amount: safeVnd(row.amount), warrantyClaimId: this.warrantyClaimOf(row.idempotencyKey), createdAt: dateValue(row.createdAt) })), supportCasesAvailable: allowSupport, supportCases: supportRows.filter(row => ['refund_to_wallet', 'refund_recorded'].includes(String(row.resolutionCode))).map(row => ({ id: row.id, caseType: allowed(row.caseType, SUPPORT_TYPES), status: allowed(row.status, SUPPORT_STATUSES), resolutionCode: allowed(row.resolutionCode, ['refund_to_wallet', 'refund_recorded']), amount: safeVnd(row.amount), voucherGrossRefundVnd: safeVnd(row.voucherGrossRefundVnd), liableParty: allowed(row.liableParty, ['customer', 'technician', 'platform', 'shared']), resolvedAt: dateValue(row.resolvedAt) })) },
      warranty, parts,
      voucherFunding: voucherRead.funding,
      ...guarantee,
      dataAvailability: { voucherLedgerAvailable: voucherRead.funding.available, guaranteeAvailable: 'guarantee' in guarantee },
    } as FinanceTraceDto;
  }

  private direction(row: { balanceBefore?: unknown; balanceAfter?: unknown }): 'credit' | 'debit' | null {
    const before = Number(row.balanceBefore); const after = Number(row.balanceAfter);
    if (!Number.isFinite(before) || !Number.isFinite(after) || before === after) return null;
    return after > before ? 'credit' : 'debit';
  }

  /** The refund of a warranty that could not be fixed is keyed by its claim (REFUND:WARRANTY_{claimId}). */
  private warrantyClaimOf(key: unknown): string | null {
    const match = typeof key === 'string' ? /^REFUND:WARRANTY_([0-9a-f-]{36})$/.exec(key) : null;
    return match ? match[1] : null;
  }

  /** Warranty claims of the order with the handover advances and the wallet movements they caused (PO 21/12/2026). */
  private async readWarranty(orderId: string): Promise<FinanceTraceWarrantyDto> {
    const claims = await this.walletTransactions.manager.query(
      'SELECT id, status::text AS status, handover_count AS "handoverCount", refund_amount AS "refundAmount" FROM warranty_claims WHERE service_order_id = $1 ORDER BY created_at, id LIMIT $2',
      [orderId, MAX_ROWS],
    ) as Array<{ id: string; status: string; handoverCount: number; refundAmount: string | null }>;
    if (!claims.length) return { claims: [] };
    const ids = claims.map(claim => claim.id);
    const [handovers, transactions] = await Promise.all([
      this.walletTransactions.manager.query(
        'SELECT warranty_claim_id AS "claimId", sequence, advance_amount AS "advanceAmount", charged, refunded_at AS "refundedAt", platform_covered_amount AS "platformCoveredAmount" FROM warranty_handovers WHERE warranty_claim_id = ANY($1::uuid[]) ORDER BY warranty_claim_id, sequence LIMIT $2',
        [ids, MAX_ROWS],
      ) as Promise<Array<{ claimId: string; sequence: number; advanceAmount: string; charged: boolean; refundedAt: Date | null; platformCoveredAmount: string }>>,
      this.walletTransactions.manager.query(
        `SELECT id, wallet_id AS "walletId", reference_id AS "claimId", amount, balance_before AS "balanceBefore", balance_after AS "balanceAfter", idempotency_key AS key, created_at AS "createdAt" FROM wallet_transactions WHERE reference_type = 'WARRANTY_CLAIM' AND reference_id = ANY($1::text[]) ORDER BY created_at, id LIMIT $2`,
        [ids, MAX_ROWS],
      ) as Promise<Array<{ id: string; walletId: string | null; claimId: string; amount: string; balanceBefore: string; balanceAfter: string; key: string; createdAt: Date }>>,
    ]);
    return {
      claims: claims.map(claim => ({
        id: claim.id, status: typeof claim.status === 'string' ? claim.status : null, handoverCount: this.safeCount(claim.handoverCount),
        refundAmount: safeVnd(claim.refundAmount),
        handovers: handovers.filter(row => row.claimId === claim.id).map(row => ({ sequence: this.safeCount(row.sequence), advanceAmount: safeVnd(row.advanceAmount), charged: row.charged === true, refundedAt: dateValue(row.refundedAt), platformCoveredAmount: safeVnd(row.platformCoveredAmount) })),
        walletTransactions: transactions.filter(row => row.claimId === claim.id).map(row => ({ id: row.id, walletId: row.walletId ?? null, kind: this.warrantyKind(row.key), direction: this.direction(row), amount: safeVnd(row.amount), createdAt: dateValue(row.createdAt) })),
      })),
    };
  }

  private warrantyKind(key: string): FinanceTraceWarrantyMoneyKind | null {
    const kinds: Array<[string, FinanceTraceWarrantyMoneyKind]> = [
      ['WARRANTY_HANDOVER_REFUND:', 'handover_refund'], ['WARRANTY_HANDOVER:', 'handover_advance'], ['WARRANTY_PAYOUT:', 'replacement_payout'],
      ['WARRANTY_VISIT:', 'replacement_visit'], ['WARRANTY_CHARGE:', 'unfixed_charge'], ['WARRANTY_PARTS_CHARGE:', 'parts_charge'],
    ];
    return kinds.find(([prefix]) => typeof key === 'string' && key.startsWith(prefix))?.[1] ?? null;
  }

  /** The parts declared on the order: those with `billed` are in the invoice total, a warranty replacement never is. */
  private async readParts(orderId: string): Promise<FinanceTracePartDto[]> {
    const rows = await this.walletTransactions.manager.getRepository(OrderPartDeclaration).find({
      where: { serviceOrderId: orderId }, take: MAX_ROWS, order: { createdAt: 'ASC', id: 'ASC' },
      select: ['id', 'name', 'status', 'referencePriceVnd', 'billed', 'warrantyClaimId', 'warrantyDays'],
    });
    return rows.map(row => ({ id: row.id, name: row.name, status: typeof row.status === 'string' ? row.status : null, referencePriceVnd: safeVnd(row.referencePriceVnd), billed: row.billed === true, warrantyClaimId: row.warrantyClaimId ?? null, warrantyDays: row.warrantyDays ?? null }));
  }

  /** Without the key when it could not be read, so a failure never looks like "no guarantee"; the rest of the trace still answers. */
  private async readGuarantee(scope: Parameters<typeof readFinanceTraceGuarantee>[1], canReadSupport: boolean): Promise<{ guarantee?: FinanceTraceGuaranteeDto | null }> {
    try {
      return { guarantee: await readFinanceTraceGuarantee(this.walletTransactions.manager, scope, canReadSupport) };
    } catch (error) {
      this.logger.warn(`Guarantee of order ${scope.orderId} could not be read: ${(error as Error).message}`);
      return {};
    }
  }

  private async readVoucher(scope: FinanceTraceScope, orderId: string, groupId: string | null, invoiceId: string | null): Promise<{ funding: { available: boolean; link: FinanceTraceVoucherLinkDto | null; entries: FinanceTraceVoucherEntryDto[] }; walletTransactionIds: string[] }> {
    try {
      if (!invoiceId) return { funding: { available: false, link: null, entries: [] }, walletTransactionIds: [] };
      const links = await this.voucherLinks.createQueryBuilder('vpl').where('vpl.scopeKind = :scopeKind AND vpl.scopeId = :scopeId', { scopeKind: scope, scopeId: scope === 'SOLO' ? orderId : groupId ?? '' }).andWhere('vpl.allocationSnapshot @> CAST(:allocation AS jsonb)', { allocation: JSON.stringify([{ serviceOrderId: orderId, invoiceId }]) }).select(['vpl.id', 'vpl.scopeKind', 'vpl.rail', 'vpl.originalGrossVnd', 'vpl.eligibleBaseVnd', 'vpl.subsidyVnd', 'vpl.customerDueVnd', 'vpl.allocationSnapshot']).orderBy('vpl.createdAt', 'ASC').addOrderBy('vpl.id', 'ASC').take(2).getMany();
      if (!links.length) return { funding: { available: true, link: null, entries: [] }, walletTransactionIds: [] };
      if (links.length !== 1) return { funding: { available: false, link: null, entries: [] }, walletTransactionIds: [] };
      const link = links[0];
      const allocation = this.findAllocation(link.allocationSnapshot, orderId, invoiceId);
      if (!allocation) return { funding: { available: false, link: null, entries: [] }, walletTransactionIds: [] };
      const entries = await this.voucherEntries.find({ where: { linkId: link.id, invoiceId }, take: MAX_ROWS, order: { createdAt: 'ASC', id: 'ASC' }, select: ['id', 'invoiceId', 'kind', 'amountVnd', 'walletTransactionId', 'createdAt'] });
      const selected: FinanceTraceVoucherLinkDto = scope === 'SOLO' ? {
        id: link.id, scopeKind: scope, rail: allowed(link.rail, ['WALLET', 'VNPAY', 'CASH', 'ZERO']),
        originalGrossVnd: safeVnd(link.originalGrossVnd), eligibleBaseVnd: safeVnd(link.eligibleBaseVnd), subsidyVnd: safeVnd(link.subsidyVnd), customerDueVnd: safeVnd(link.customerDueVnd),
      } : { id: link.id, scopeKind: scope, rail: allowed(link.rail, ['WALLET', 'VNPAY', 'CASH', 'ZERO']), ...this.sanitizeAllocation(allocation) };
      return { funding: { available: true, link: selected, entries: entries.map(entry => ({ id: entry.id, invoiceId, kind: allowed(entry.kind, VOUCHER_KINDS), amountVnd: safeVnd(entry.amountVnd), createdAt: dateValue(entry.createdAt) })) }, walletTransactionIds: entries.flatMap(entry => entry.walletTransactionId ? [entry.walletTransactionId] : []) };
    } catch {
      return { funding: { available: false, link: null, entries: [] }, walletTransactionIds: [] };
    }
  }

  private async checkActor(userId: string, tokenRole: string): Promise<{ role: string; permissions: Set<string> }> {
    let rows: Array<Record<string, unknown>>;
    try {
      rows = await this.dataSource.query(
        `SELECT u.role::text AS role, u.is_active AS "isActive", u.status::text AS status,
                COALESCE(array_agg(DISTINCT p.code::text) FILTER (WHERE p.code IS NOT NULL), ARRAY[]::text[]) AS permissions,
                us.permission_overrides AS "permissionOverrides"
           FROM users u
           LEFT JOIN roles r ON r.code = u.role::text
           LEFT JOIN role_permissions rp ON rp.role_id = r.id
           LEFT JOIN permissions p ON p.id = rp.permission_id AND p.code = ANY($2::text[])
           LEFT JOIN user_scopes us ON us.user_id = u.id
          WHERE u.id = $1::uuid AND u.role::text = ANY($3::text[])
          GROUP BY u.id, u.role, u.is_active, u.status, us.permission_overrides`,
        [userId, ['order:read_related', 'invoice:read_related', 'support:read_all'], [Role.SERVICE_MANAGER, Role.ADMIN]],
      );
    } catch {
      throw new ServiceUnavailableException('Unable to verify finance trace authorization');
    }
    const row = rows[0];
    if (!row || row.isActive !== true || row.status !== AccountStatus.ACTIVE || String(row.role) !== tokenRole) this.forbidden();
    let overrides = row.permissionOverrides as Record<string, boolean> | null;
    if (typeof overrides === 'string') { try { overrides = JSON.parse(overrides) as Record<string, boolean>; } catch { overrides = null; } }
    const permissions = effectivePermissions(String(row.role), new Set(Array.isArray(row.permissions) ? row.permissions.map(String) : []), overrides);
    if (!permissions.has('order:read_related') || !permissions.has('invoice:read_related')) this.forbidden();
    return { role: String(row.role), permissions };
  }

  private findAllocation(value: unknown, orderId: string, invoiceId?: string | null): Record<string, unknown> | null {
    if (!Array.isArray(value) || !invoiceId) return null;
    const matches = value.filter(item => item && typeof item === 'object' && (item as Record<string, unknown>).serviceOrderId === orderId && (item as Record<string, unknown>).invoiceId === invoiceId);
    if (matches.length !== 1) return null;
    return matches[0] as Record<string, unknown>;
  }
  private sanitizeAllocation(row: Record<string, unknown>): Record<string, unknown> {
    return Object.fromEntries(ALLOCATION_FIELDS.filter(key => key in row).map(key => [key, key === 'invoiceId' || key === 'serviceOrderId' ? row[key] : safeVnd(row[key])]));
  }
  private allocationAmount(value: unknown, orderId: string, invoiceId?: string | null): number | null { const row = this.findAllocation(value, orderId, invoiceId); return row ? safeVnd(row.amount) : null; }
  private allocationValue(value: unknown, orderId: string, invoiceId: string | null | undefined, key: string): number | null { const row = this.findAllocation(value, orderId, invoiceId); return row ? safeVnd(row[key]) : null; }
  private safeRate(value: unknown): number | null { if (value == null || value === '') return null; const number = Number(value); return Number.isFinite(number) && number >= 0 && number <= 1 ? number : null; }
  private safeCount(value: unknown): number | null { const number = Number(value); return Number.isSafeInteger(number) && number >= 0 ? number : null; }
  private failureCode(value: unknown): string | null { return typeof value === 'string' && /^[A-Z0-9_-]{1,64}$/.test(value) ? value : null; }
  private forbidden(): never { throw new BusinessException(ErrorCodes.RBAC_FORBIDDEN, 'You do not have permission to read this finance trace.'); }
}
