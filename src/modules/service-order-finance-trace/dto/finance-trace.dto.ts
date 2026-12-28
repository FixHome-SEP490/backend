import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import type { GuaranteeStatus } from '../../booking-guarantee/entities/booking-guarantee.entity';
import type { CostItemType, PartSource, PartWarrantyOption, PaymentAttemptStatus, PaymentPurpose, PaymentStatus, ServiceOrderStatus, CashSettlementStatus, WalletTransactionType, CommissionDueStatus, PlatformDueStatus, SupportCaseStatus, SupportCaseType } from '../../../shared/enums';

export type FinanceTraceScope = 'SOLO' | 'VISIT_GROUP';
export type NullableVnd = number | null;
export type NullableIsoDate = string | null;

export interface FinanceTraceInvoiceItemDto {
  id: string;
  type: CostItemType | null;
  quantity: number | null;
  unitPrice: NullableVnd;
  lineTotal: NullableVnd;
  partSource: PartSource | null;
  partWarrantyOption: PartWarrantyOption | null;
  warrantyFee: NullableVnd;
  warrantyDaysSnapshot: number | null;
}

export interface FinanceTraceInvoiceDto {
  id: string;
  issuedAt: NullableIsoDate;
  paidAt: NullableIsoDate;
  paymentStatus: PaymentStatus | null;
  laborTotal: NullableVnd;
  partsTotal: NullableVnd;
  fixHomePartsTotal: NullableVnd;
  technicianPartsTotal: NullableVnd;
  technicianPartWarrantyFeeTotal: NullableVnd;
  /** Withheld from the technician's payout, never part of grandTotal (PO 21/12/2026). */
  partsWarrantyOpsFee: NullableVnd;
  partsWarrantyOpsRateSnapshot: number | null;
  shippingFee: NullableVnd;
  shippingPolicyVersion: 'LEGACY_100_0' | 'W3_70_30_V1' | null;
  customerShippingShare: NullableVnd;
  technicianShippingShare: NullableVnd;
  grandTotal: NullableVnd;
  commissionBase: 'LABOR' | 'LABOR_AND_FIXHOME_PARTS' | null;
  commissionRateSnapshot: number | null;
  commissionAmount: NullableVnd;
  voucherDiscount: null;
  amountDue: null;
  items: FinanceTraceInvoiceItemDto[];
}

export interface FinanceTracePaymentAttemptDto {
  id: string;
  source: 'solo_payment' | 'invoice_payment';
  purpose: PaymentPurpose | null;
  amount: NullableVnd;
  currency: 'VND' | null;
  mode: 'DEMO' | 'LIVE' | null;
  provider: 'vnpay' | 'wallet' | 'cash' | 'demo' | 'payos' | 'momo' | null;
  status: PaymentAttemptStatus | null;
  failureCode: string | null;
  requestedAt: NullableIsoDate;
  verifiedAt: NullableIsoDate;
  expiresAt: NullableIsoDate;
}

export interface FinanceTraceCashSettlementDto {
  id: string;
  status: CashSettlementStatus | null;
  declaredAmount: NullableVnd;
  declaredAt: NullableIsoDate;
  confirmedAmount: NullableVnd;
  confirmedAt: NullableIsoDate;
  resolvedAt: NullableIsoDate;
}

export interface FinanceTraceCashIntentDto {
  id: string;
  scopeKind: FinanceTraceScope;
  status: 'pending' | 'cancelled' | 'received' | null;
  grossVnd: NullableVnd;
  customerDueVnd: NullableVnd;
  receivedAmountVnd?: NullableVnd;
  groupReceivedAmountVnd?: NullableVnd;
  receivedAt: NullableIsoDate;
  cashSettlementId: string | null;
  visitGroupPaymentId: string | null;
}

export interface FinanceTraceAllocationDto {
  invoiceId?: string;
  serviceOrderId?: string;
  amount?: NullableVnd;
  originalGrossVnd?: NullableVnd;
  eligibleBaseVnd?: NullableVnd;
  subsidyVnd?: NullableVnd;
  customerDueVnd?: NullableVnd;
}

export interface FinanceTraceVisitPaymentDto {
  id: string;
  rail: 'vnpay' | 'wallet' | 'cash' | null;
  status: 'pending' | 'pending_confirmation' | 'verified' | 'failed' | 'cancelled' | 'disputed' | null;
  amount: NullableVnd;
  selectedAllocation: FinanceTraceAllocationDto;
  requestedAt: NullableIsoDate;
  verifiedAt: NullableIsoDate;
  failureCode: string | null;
}

export interface FinanceTraceCommissionDueDto {
  id: string;
  laborTotalSnapshot: NullableVnd;
  commissionRateSnapshot: number | null;
  dueAmount: NullableVnd;
  status: CommissionDueStatus | PlatformDueStatus | null;
  paidAt: NullableIsoDate;
  dueDate: NullableIsoDate;
}

export interface FinanceTracePlatformDueDto {
  id: string;
  invoiceId: string | null;
  laborTotalSnapshot: NullableVnd;
  fixHomePartsTotalSnapshot: NullableVnd;
  commissionRateSnapshot: number | null;
  commissionAmountSnapshot: NullableVnd;
  dueAmount: NullableVnd;
  status: PlatformDueStatus | CommissionDueStatus | null;
  settledAt: NullableIsoDate;
}

export interface FinanceTraceWalletTransactionDto {
  /** L08: the wallet the row was written to; a trace that spans a reassignment holds rows of several wallets. */
  walletId: string | null;
  id: string;
  type: WalletTransactionType | null;
  amount: NullableVnd;
  source: 'service_order' | 'voucher_funding';
  /** From the balance before and after: the amount itself is always positive. */
  direction: 'credit' | 'debit' | null;
  referenceType?: 'SERVICE_ORDER' | 'VOUCHER_FUNDING';
  referenceId?: string;
  createdAt: NullableIsoDate;
}

export interface FinanceTraceRefundWalletDto {
  id: string;
  amount: NullableVnd;
  /** Set when the refund came from a warranty claim that could not be fixed. */
  warrantyClaimId: string | null;
  createdAt: NullableIsoDate;
}

export type FinanceTraceWarrantyMoneyKind = 'handover_advance' | 'handover_refund' | 'replacement_payout' | 'replacement_visit' | 'unfixed_charge' | 'parts_charge';

export interface FinanceTraceWarrantyDto {
  claims: Array<{
    id: string;
    status: string | null;
    handoverCount: number | null;
    refundAmount: NullableVnd;
    handovers: Array<{ sequence: number | null; advanceAmount: NullableVnd; charged: boolean; refundedAt: NullableIsoDate; /** What FixHome bore of the replacement technician's pay. */ platformCoveredAmount: NullableVnd }>;
    walletTransactions: Array<{ id: string; walletId: string | null; kind: FinanceTraceWarrantyMoneyKind | null; direction: 'credit' | 'debit' | null; amount: NullableVnd; createdAt: NullableIsoDate }>;
  }>;
}

/** A declared part and whether its price is in the invoice total. */
export interface FinanceTracePartDto {
  id: string;
  name: string;
  status: string | null;
  referencePriceVnd: NullableVnd;
  billed: boolean;
  warrantyClaimId: string | null;
  /** Days the technician promises for the part (evidence only; FixHome warrants labour). */
  warrantyDays: number | null;
}

export interface FinanceTraceSupportRefundDto {
  id: string;
  caseType: SupportCaseType | null;
  status: SupportCaseStatus | null;
  resolutionCode: 'refund_to_wallet' | 'refund_recorded' | null;
  amount: NullableVnd;
  voucherGrossRefundVnd: NullableVnd;
  liableParty: 'customer' | 'technician' | 'platform' | 'shared' | null;
  resolvedAt: NullableIsoDate;
}

export interface FinanceTraceVoucherLinkDto {
  id: string;
  scopeKind: FinanceTraceScope;
  rail: 'WALLET' | 'VNPAY' | 'CASH' | 'ZERO' | null;
  originalGrossVnd?: NullableVnd;
  eligibleBaseVnd?: NullableVnd;
  subsidyVnd?: NullableVnd;
  customerDueVnd?: NullableVnd;
  invoiceId?: string;
  serviceOrderId?: string;
}

export interface FinanceTraceVoucherEntryDto {
  id: string;
  invoiceId: string;
  kind: string | null;
  amountVnd: NullableVnd;
  createdAt: NullableIsoDate;
}

/** A wallet entry the guarantee really caused. APPLY exists on the technician's side only: a cash order, where the guarantee paid part of what they would have collected. */
export interface FinanceTraceGuaranteeEntryDto {
  id: string;
  side: 'CUSTOMER' | 'TECHNICIAN';
  kind: 'HOLD' | 'RELEASE' | 'APPLY' | 'COMPENSATION';
  amountVnd: NullableVnd;
  createdAt: NullableIsoDate;
}

/** The customer's booking guarantee as stored; independent of the invoice, which a cancelled order does not have. */
export interface FinanceTraceGuaranteeDto {
  id: string;
  /** VISIT_GROUP: one guarantee for the whole visit. Every order of the visit shows the same amounts; never add them up. */
  scope: 'BOOKING' | 'VISIT_GROUP';
  status: GuaranteeStatus | null;
  amountVnd: NullableVnd;
  heldAt: NullableIsoDate;
  settledAt: NullableIsoDate;
  releasedVnd: NullableVnd;
  appliedVnd: NullableVnd;
  /** The part of appliedVnd that paid this order's invoice. */
  appliedToOrderVnd: NullableVnd;
  retainedVnd: NullableVnd;
  technicianShareVnd: NullableVnd;
  platformShareVnd: NullableVnd;
  technicianShareBps: number | null;
  reasonText: string | null;
  /** Null without support:read_all. */
  supportCaseId: string | null;
  ledger: FinanceTraceGuaranteeEntryDto[];
}

export class FinanceTraceDto {
  @ApiProperty() orderId: string;
  @ApiProperty() orderCode: string;
  @ApiProperty({ nullable: true }) orderStatus: ServiceOrderStatus | null;
  @ApiProperty({ nullable: true }) paymentStatus: PaymentStatus | null;
  @ApiProperty({ enum: ['SOLO', 'VISIT_GROUP'] }) scope: FinanceTraceScope;
  @ApiProperty({ nullable: true }) visitGroupId: string | null;
  @ApiProperty({ nullable: true }) invoice: FinanceTraceInvoiceDto | null;
  @ApiProperty() paymentAttempts: FinanceTracePaymentAttemptDto[];
  @ApiProperty({ nullable: true }) cashSettlement: FinanceTraceCashSettlementDto | null;
  @ApiProperty() cashIntents: FinanceTraceCashIntentDto[];
  @ApiProperty({ nullable: true }) visitGroupPayment: { visitGroupId: string | null; payments: FinanceTraceVisitPaymentDto[] } | null;
  @ApiProperty() dues: { commissionDues: FinanceTraceCommissionDueDto[]; platformDues: FinanceTracePlatformDueDto[] };
  @ApiProperty() technicianWalletTransactions: FinanceTraceWalletTransactionDto[];
  @ApiProperty() refunds: { totalRefundedVnd: null; customerWalletTransactions: FinanceTraceRefundWalletDto[]; supportCasesAvailable: boolean; supportCases: FinanceTraceSupportRefundDto[] };
  @ApiProperty() warranty: FinanceTraceWarrantyDto;
  @ApiProperty() parts: FinanceTracePartDto[];
  @ApiProperty() voucherFunding: { available: boolean; link: FinanceTraceVoucherLinkDto | null; entries: FinanceTraceVoucherEntryDto[] };
  @ApiPropertyOptional({ nullable: true, description: 'null: đơn không có khoản đảm bảo. Vắng mặt (guaranteeAvailable=false): chưa đọc được, không được hiểu là không có.' })
  guarantee?: FinanceTraceGuaranteeDto | null;
  @ApiProperty() dataAvailability: { voucherLedgerAvailable: boolean; guaranteeAvailable: boolean };
}
