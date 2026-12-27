import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  BookingStatus,
  CashSettlementStatus,
  PaymentStatus,
  ServiceOrderStatus,
  SupportCaseStatus,
  SupportCaseType,
} from '../../../shared/enums';
import type { GuaranteeView } from '../../booking-guarantee/booking-guarantee';
import type { CaseTarget } from '../case-target';
import type { QuoteDisputeDetail } from '../quote-dispute-decision';

export class SupportCaseBookingContextDto {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty({ enum: BookingStatus })
  status: BookingStatus;

  @ApiProperty({ format: 'uuid' })
  customerId: string;

  @ApiProperty({ format: 'uuid' })
  serviceId: string;
}

export class SupportCaseServiceOrderContextDto {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty()
  code: string;

  @ApiProperty({ enum: ServiceOrderStatus })
  status: ServiceOrderStatus;

  @ApiProperty({ enum: PaymentStatus })
  paymentStatus: PaymentStatus;

  @ApiProperty()
  laborTotal: number | null;

  @ApiProperty()
  partsTotal: number | null;

  @ApiProperty()
  grandTotal: number | null;
}

export class SupportCaseInvoiceContextDto {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty()
  laborTotal: number | null;

  @ApiProperty()
  partsTotal: number | null;

  @ApiProperty()
  grandTotal: number | null;

  @ApiProperty({ enum: PaymentStatus })
  paymentStatus: PaymentStatus;

  @ApiProperty({ format: 'date-time' })
  issuedAt: Date;

  @ApiPropertyOptional({ format: 'date-time', nullable: true })
  paidAt: Date | null;
}

export class SupportCaseCashSettlementContextDto {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty({ enum: CashSettlementStatus })
  status: CashSettlementStatus;

  @ApiProperty()
  declaredAmount: number | null;

  @ApiPropertyOptional({ nullable: true })
  confirmedAmount: number | null;

  @ApiProperty({ format: 'date-time' })
  declaredAt: Date;

  @ApiPropertyOptional({ format: 'date-time', nullable: true })
  confirmedAt: Date | null;

  @ApiPropertyOptional({ nullable: true })
  technicianNotes: string | null;

  @ApiPropertyOptional({ nullable: true })
  receiptEvidenceUrl: string | null;

  @ApiPropertyOptional({ nullable: true })
  disputeReason: string | null;

  @ApiPropertyOptional({ format: 'uuid', nullable: true })
  disputedByCustomerId: string | null;

  @ApiPropertyOptional({ format: 'date-time', nullable: true })
  disputedAt: Date | null;

  @ApiPropertyOptional({ format: 'uuid', nullable: true })
  resolvedByManagerId: string | null;

  @ApiPropertyOptional({ nullable: true })
  managerResolutionReason: string | null;

  @ApiPropertyOptional({ format: 'date-time', nullable: true })
  resolvedAt: Date | null;
}

export class SupportCaseSummaryDto {
  @ApiPropertyOptional({ description: 'Unread participant messages for the authenticated staff reader across both case channels.' })
  unreadMessageCount?: number;
  @ApiPropertyOptional({ format: 'uuid', nullable: true, description: 'C06: the closed case this follow-up continues; null otherwise.' })
  parentCaseId?: string | null;
  @ApiPropertyOptional({ enum: ['ORDER', 'GENERAL', 'HISTORICAL_APPEAL'], description: 'N01/L03: general case or historical appeal; ORDER for every order-flow case.' })
  scope?: 'ORDER' | 'GENERAL' | 'HISTORICAL_APPEAL';
  @ApiPropertyOptional({ nullable: true, description: 'N01: topic of a general case; null otherwise.' })
  category?: string | null;
  @ApiPropertyOptional({ nullable: true, description: 'SM-03: what a quote_dispute case is about, { type: INITIAL_QUOTATION | ADDITIONAL_COST, id }; null otherwise.' })
  target?: CaseTarget | null;

  @ApiPropertyOptional({ nullable: true, description: 'Shared logical visit incident; group queue rows by commandId' })
  groupIncident?: { groupId: string; commandId: string; incidentPath: string; childCaseIds: string[]; financialFollowupRequired: true } | null;
  @ApiProperty({ enum: ['NOT_RECORDED', 'DECISION_RECORDED', 'DOMAIN_ACTION_EXECUTED', 'EXECUTION_NOT_VERIFIED', 'ESCALATED_ADMIN'],
    description: 'A recorded decision does not execute a price, warranty, refund or sanction command; list entries conservatively leave specialized execution unverified' })
  resolutionExecutionKind: 'NOT_RECORDED' | 'DECISION_RECORDED' | 'DOMAIN_ACTION_EXECUTED' | 'EXECUTION_NOT_VERIFIED' | 'ESCALATED_ADMIN';

  @ApiProperty()
  needsManualAction: boolean;

  @ApiPropertyOptional({ enum: ['service_manager', 'admin'], nullable: true, description: 'Admin review is read-only and grants no resolution/finance rights' })
  nextActor: 'service_manager' | 'admin' | null;

  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty({ enum: SupportCaseType })
  caseType: SupportCaseType;

  @ApiPropertyOptional({ nullable: true, description: 'Code of the linked service order as staff and parties read it (not its id); null without an order' })
  serviceOrderCode?: string | null;

  @ApiProperty({ enum: SupportCaseStatus })
  status: SupportCaseStatus;

  @ApiPropertyOptional({ format: 'uuid', nullable: true })
  bookingId: string | null;

  @ApiPropertyOptional({ format: 'uuid', nullable: true })
  serviceOrderId: string | null;

  @ApiPropertyOptional({ format: 'uuid', nullable: true })
  customerId: string | null;

  @ApiPropertyOptional({ format: 'uuid', nullable: true })
  technicianId: string | null;

  @ApiPropertyOptional({ format: 'uuid', nullable: true })
  createdByUserId: string | null;

  @ApiPropertyOptional({ format: 'uuid', nullable: true })
  assignedManagerId: string | null;

  @ApiProperty({ maxLength: 2000 })
  reason: string;

  @ApiPropertyOptional({ maxLength: 5000, nullable: true })
  description: string | null;

  @ApiPropertyOptional({ maxLength: 128, nullable: true })
  resolutionCode: string | null;

  @ApiPropertyOptional({ maxLength: 2000, nullable: true })
  resolutionReason: string | null;

  @ApiPropertyOptional({ type: [String], nullable: true })
  evidenceRefs: string[] | null;

  @ApiPropertyOptional({ format: 'date-time', nullable: true })
  resolvedAt: Date | null;

  @ApiProperty()
  isUrgent: boolean;

  @ApiPropertyOptional({ format: 'date-time', nullable: true })
  respondBy: Date | null;

  @ApiProperty()
  holdCompletion: boolean;

  @ApiPropertyOptional({ enum: ['stop_or_replace'], nullable: true })
  requestIntent: 'stop_or_replace' | null;

  @ApiProperty()
  workflowVersion: number;

  @ApiPropertyOptional({ enum: ['customer_call', 'technician_call', 'manager_initiated', 'other'], nullable: true, description: 'Set only on cases a manager opened from an order' })
  contactSource?: 'customer_call' | 'technician_call' | 'manager_initiated' | 'other' | null;

  @ApiPropertyOptional({ nullable: true })
  reasonClass: string | null;

  @ApiPropertyOptional({ nullable: true })
  reasonCode: string | null;

  @ApiPropertyOptional({ nullable: true })
  responsibility: string | null;

  @ApiPropertyOptional({ format: 'uuid', nullable: true })
  responsibilityActorId: string | null;

  @ApiPropertyOptional({ nullable: true })
  responsibilityReason: string | null;

  @ApiPropertyOptional({ type: [String], nullable: true })
  responsibilityEvidenceRefs: string[] | null;

  @ApiPropertyOptional({ format: 'date-time', nullable: true })
  responsibilityDecidedAt: Date | null;

  @ApiPropertyOptional({ nullable: true })
  liableParty: string | null;

  @ApiPropertyOptional({ nullable: true })
  amount: number | null;

  @ApiPropertyOptional({ nullable: true, description: "Manager-approved original gross basis for funded voucher refund" })
  voucherGrossRefundVnd: number | null;

  @ApiProperty({ format: 'date-time' })
  createdAt: Date;

  @ApiProperty({ format: 'date-time' })
  updatedAt: Date;
}

/** What a technician reported about a late or released next order (PO 31/10/2026); read-only for the manager. Fields are null when a newer report on the same order replaced them. */
export class SupportCaseTechnicianDelayDto {
  @ApiProperty({ nullable: true }) reasonCode: string | null;
  @ApiProperty({ nullable: true }) delayMinutes: number | null;
  @ApiProperty({ nullable: true }) noticedAt: Date | null;
  @ApiProperty({ nullable: true, description: 'wait | switch | cancel once the customer answered' }) decision: string | null;
  @ApiProperty({ format: 'uuid', nullable: true, description: 'The job the technician is still on; its ADDITIONAL photos are the evidence.' }) currentOrderId: string | null;
  @ApiProperty({ nullable: true }) currentOrderCode: string | null;
}

/** SM-06: a member of staff by name. */
export class SupportCasePersonDto {
  @ApiProperty({ format: 'uuid' }) id: string;
  @ApiProperty({ nullable: true }) fullName: string | null;
}

/** SM-06: who the case is about. Name, status and masked contact are null when the reader lacks user:read_all. */
export class SupportCaseRequesterDto {
  @ApiProperty({ format: 'uuid' }) userId: string;
  @ApiProperty({ description: 'customer | technician' }) role: string;
  @ApiProperty({ nullable: true }) fullName: string | null;
  @ApiProperty({ nullable: true, description: 'Account status, e.g. active or locked' }) status: string | null;
  @ApiProperty({ nullable: true }) emailMasked: string | null;
  @ApiProperty({ nullable: true }) phoneMasked: string | null;
}

export class SupportCaseEscalationAnswerDto {
  @ApiProperty({ enum: ['SUPPORT_MANAGER_PLAN', 'REJECT_REQUEST', 'NEED_MORE_INFO'] }) conclusion: string;
  @ApiProperty() note: string;
  @ApiProperty() respondedAt: Date;
  @ApiProperty({ nullable: true }) adminName: string | null;
}

/** SM-06: the latest escalation to an admin. The service manager stays in charge of the case throughout. */
export class SupportCaseEscalationDto {
  @ApiProperty({ enum: ['WAITING_ADMIN', 'ANSWERED', 'CLOSED'], description: 'CLOSED: the case ended or moved on before an answer' }) state: 'WAITING_ADMIN' | 'ANSWERED' | 'CLOSED';
  @ApiProperty() escalatedAt: Date;
  @ApiProperty({ type: SupportCasePersonDto, nullable: true }) escalatedBy: SupportCasePersonDto | null;
  @ApiProperty({ nullable: true }) reason: string | null;
  @ApiProperty({ type: [String], description: 'Internal evidence ids given with the escalation; the evidence of the case itself is in evidenceRefs.' }) evidenceRefs: string[];
  @ApiProperty({ type: SupportCaseEscalationAnswerDto, nullable: true }) adminResponse: SupportCaseEscalationAnswerDto | null;
}

export class SupportCaseDetailDto extends SupportCaseSummaryDto {
  @ApiPropertyOptional({ type: SupportCaseBookingContextDto, nullable: true })
  booking: SupportCaseBookingContextDto | null;

  @ApiPropertyOptional({
    type: SupportCaseServiceOrderContextDto,
    nullable: true,
  })
  serviceOrder: SupportCaseServiceOrderContextDto | null;

  @ApiPropertyOptional({ type: SupportCaseTechnicianDelayDto, nullable: true })
  technicianDelay: SupportCaseTechnicianDelayDto | null;

  @ApiPropertyOptional({ type: SupportCaseInvoiceContextDto, nullable: true })
  invoice: SupportCaseInvoiceContextDto | null;

  @ApiPropertyOptional({
    type: SupportCaseCashSettlementContextDto,
    nullable: true,
  })
  cashSettlement: SupportCaseCashSettlementContextDto | null;

  @ApiPropertyOptional({ type: [String], description: 'C06: follow-up cases opened on this case, oldest first.' })
  followUpCaseIds?: string[];

  @ApiPropertyOptional({ nullable: true, description: 'Khoản đảm bảo của đơn hoặc lượt sửa; null khi không có.' })
  guarantee?: GuaranteeView | null;

  @ApiPropertyOptional({ nullable: true, description: 'Hồ sơ quote_dispute: báo giá, dòng bị báo cáo, lý do hai bên và các kết luận được phép.' })
  quoteDispute?: QuoteDisputeDetail | null;

  @ApiPropertyOptional({ nullable: true, description: 'Hủy sau khi kỹ thuật viên xuất phát: khoản đảm bảo chờ kết luận.' })
  guaranteeReview?: { guarantee: GuaranteeView | null; allowedDecisions: string[] } | null;

  @ApiPropertyOptional({ type: SupportCaseRequesterDto, nullable: true, description: 'SM-06, GET /support/cases/:id only: the customer or technician the case is about.' })
  requester?: SupportCaseRequesterDto | null;

  @ApiPropertyOptional({ type: SupportCasePersonDto, nullable: true, description: 'SM-06, GET /support/cases/:id only: the service manager in charge.' })
  assignedManager?: SupportCasePersonDto | null;

  @ApiPropertyOptional({ type: SupportCaseEscalationDto, nullable: true, description: 'SM-06, GET /support/cases/:id only: the latest escalation to an admin; null when never escalated.' })
  escalation?: SupportCaseEscalationDto | null;
}

export { SupportCaseDetailDto as SupportCaseResponseDto };
