import { ApiProperty } from '@nestjs/swagger';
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
  id: string;
  type: WalletTransactionType | null;
  amount: NullableVnd;
  source: 'service_order' | 'voucher_funding';
  referenceType?: 'SERVICE_ORDER' | 'VOUCHER_FUNDING';
  referenceId?: string;
  createdAt: NullableIsoDate;
}

export interface FinanceTraceRefundWalletDto {
  id: string;
  amount: NullableVnd;
  createdAt: NullableIsoDate;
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
  @ApiProperty() voucherFunding: { available: boolean; link: FinanceTraceVoucherLinkDto | null; entries: FinanceTraceVoucherEntryDto[] };
  @ApiProperty() dataAvailability: { voucherLedgerAvailable: boolean };
}
