import { IsEnum, IsOptional, IsString, IsUUID, Length, MaxLength } from 'class-validator';
import { HasLetterOrDigit } from '../../../shared/validation/text.validators';
import { Transform } from 'class-transformer';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { PaginationDto } from '../../../shared/dto';
import { SupportCaseStatus, SupportCaseType } from '../../../shared/enums';
import { SUPPORT_CASE_MAX_DESCRIPTION_LENGTH, SUPPORT_CASE_MAX_REASON_LENGTH } from '../support-case.constants';
import type { CaseTarget } from '../case-target';
import { CASE_NEXT_STEPS, CASE_WAITING_ON, type CaseNextStep, type CaseWaitingOn } from '../mine-progress';

/** SM R2 B01: what the customer sees of a rebook proposal. Never the manager's notes, never the decline note. */
export class MyRebookProposalDto {
  @ApiProperty({ format: 'uuid' }) id: string;
  @ApiProperty({ enum: ['PENDING', 'ACCEPTED', 'DECLINED'] }) status: 'PENDING' | 'ACCEPTED' | 'DECLINED';
  @ApiProperty({ description: 'Send as expectedVersion with accept/decline.' }) version: number;
  @ApiProperty() publicReason: string;
  @ApiProperty({ format: 'date-time' }) proposedAt: Date;
  @ApiProperty({ format: 'date-time', nullable: true }) decidedAt: Date | null;
  @ApiProperty({ description: 'Same conditions as the accept command (safety pause, hold, technician still on the order); the command re-checks.' })
  canAccept: boolean;
  @ApiProperty({ description: 'Independent of canAccept: a pending proposal can always be declined while the case is open.' })
  canDecline: boolean;
  @ApiPropertyOptional({ nullable: true, description: 'Public reason when the proposal is pending but cannot be accepted right now; the old order is unchanged.' })
  acceptUnavailableReason?: string | null;
}

export class QueryMySupportCasesDto extends PaginationDto {
  @ApiPropertyOptional({ enum: SupportCaseStatus })
  @IsOptional()
  @IsEnum(SupportCaseStatus)
  status?: SupportCaseStatus;

  @ApiPropertyOptional({ format: 'uuid' })
  @IsOptional()
  @IsUUID('4')
  serviceOrderId?: string;

  /** V3: the reader's cases of one booking (a booking without an order yet included); still only the reader's own cases. */
  @ApiPropertyOptional({ format: 'uuid' })
  @IsOptional()
  @IsUUID()
  bookingId?: string;
}

/** Actor-safe view: no manager or creator identifiers. */
export class MySupportCaseDto {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty({ enum: SupportCaseType })
  caseType: SupportCaseType;

  @ApiProperty({ nullable: true, description: 'quote_dispute only: { type: INITIAL_QUOTATION | ADDITIONAL_COST, id }, as in the manager inbox; null on every other case.' })
  target: CaseTarget | null;

  @ApiProperty({ enum: SupportCaseStatus })
  status: SupportCaseStatus;

  @ApiPropertyOptional({ enum: ['stop_or_replace'], nullable: true })
  requestIntent: 'stop_or_replace' | null;

  @ApiPropertyOptional({ nullable: true })
  resolutionCode?: string | null;

  @ApiProperty()
  holdCompletion: boolean;

  @ApiPropertyOptional({ nullable: true })
  responsibility: string | null;

  @ApiPropertyOptional({ format: 'uuid', nullable: true })
  bookingId: string | null;

  @ApiPropertyOptional({ format: 'uuid', nullable: true })
  serviceOrderId: string | null;

  @ApiProperty()
  reason: string;

  @ApiPropertyOptional({ nullable: true })
  description: string | null;

  @ApiPropertyOptional({ nullable: true })
  resolutionReason: string | null;

  @ApiPropertyOptional({ type: [String], nullable: true })
  evidenceRefs: string[] | null;

  @ApiProperty()
  isUrgent: boolean;

  @ApiPropertyOptional({ format: 'date-time', nullable: true })
  respondBy: Date | null;

  @ApiPropertyOptional({ format: 'date-time', nullable: true })
  resolvedAt: Date | null;

  @ApiProperty({ format: 'date-time' })
  createdAt: Date;

  @ApiProperty({ format: 'date-time' })
  updatedAt: Date;

  @ApiProperty({ enum: CASE_WAITING_ON, description: 'fixhome while open (an admin review included); customer when the customer has to answer a proposal or book again; technician while the confirmed rebook waits for a technician; none once closed (and for the replaced technician once the customer agreed). New values may be added: treat an unknown value as unknown.' })
  waitingOn: CaseWaitingOn;

  @ApiProperty({ enum: CASE_NEXT_STEPS, description: 'CONFIRM_PROPOSAL: answer rebookProposal. CONFIRM_REBOOK opens GET /bookings/:id/interruption-draft for the closed booking. WAIT_FOR_TECHNICIAN: the new booking waits for a technician. VIEW_NEW_ORDER: open rebookServiceOrderId.' })
  nextStep: CaseNextStep;

  @ApiPropertyOptional({ format: 'uuid', nullable: true,
    description: 'B02, customer only: set exactly when nextStep is CONFIRM_REBOOK, after the server built the interruption draft for this closed booking. Open GET /bookings/{rebookBookingId}/interruption-draft; never the ordinary rebook. Null otherwise.' })
  rebookBookingId?: string | null;

  @ApiPropertyOptional({ type: () => MyRebookProposalDto, nullable: true,
    description: 'SM R2 B01, customer only: the proposal still in force on this case (null for a technician, and when there is none).' })
  rebookProposal?: MyRebookProposalDto | null;

  @ApiPropertyOptional({ format: 'uuid', nullable: true,
    description: 'SM R2 B03, customer only: the new order, set exactly when nextStep is VIEW_NEW_ORDER. Null otherwise.' })
  rebookServiceOrderId?: string | null;

  @ApiPropertyOptional({ format: 'uuid', nullable: true, description: 'C06: the closed case this follow-up continues; null otherwise.' })
  parentCaseId?: string | null;

  @ApiProperty({ description: 'C06: the reader may open a follow-up of this case now (POST /support/cases/mine/:id/follow-up). Computed by the same rule as the command; no flag, no button.' })
  canFollowUp: boolean;

  @ApiProperty({ enum: ['ORDER', 'GENERAL', 'HISTORICAL_APPEAL'], description: 'N01/L03: tell general cases and appeals apart by this, not by caseType.' })
  scope: 'ORDER' | 'GENERAL' | 'HISTORICAL_APPEAL';

  @ApiPropertyOptional({ nullable: true, description: 'N01: topic of a general case; null otherwise.' })
  category: string | null;
}

const trimString = ({ value }: { value: unknown }): unknown => (typeof value === 'string' ? value.trim() : value);

/** C06: the follow-up command. caseType must be one the reader's role may open at the order's current status. */
export class FollowUpSupportCaseDto {
  @ApiProperty({ format: 'uuid' }) @IsUUID('4') commandId: string;
  @ApiProperty({ enum: SupportCaseType }) @IsEnum(SupportCaseType) caseType: SupportCaseType;
  @ApiProperty({ minLength: 10, maxLength: SUPPORT_CASE_MAX_REASON_LENGTH })
  @IsString() @Transform(trimString) @Length(10, SUPPORT_CASE_MAX_REASON_LENGTH) @HasLetterOrDigit({ message: 'Nội dung cần có chữ hoặc số, không chỉ emoji hay ký hiệu.' }) reason: string;
  @ApiPropertyOptional({ maxLength: SUPPORT_CASE_MAX_DESCRIPTION_LENGTH, nullable: true })
  @IsOptional() @IsString() @Transform(trimString) @MaxLength(SUPPORT_CASE_MAX_DESCRIPTION_LENGTH) description?: string | null;
}
