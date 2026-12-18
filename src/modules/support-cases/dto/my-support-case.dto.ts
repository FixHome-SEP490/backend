import { IsEnum, IsOptional, IsUUID } from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { PaginationDto } from '../../../shared/dto';
import { SupportCaseStatus, SupportCaseType } from '../../../shared/enums';
import { CASE_NEXT_STEPS, CASE_WAITING_ON, type CaseNextStep, type CaseWaitingOn } from '../mine-progress';

/** SM R2 B01: what the customer sees of a rebook proposal. Never the manager's notes, never the decline note. */
export class MyRebookProposalDto {
  @ApiProperty({ format: 'uuid' }) id: string;
  @ApiProperty({ enum: ['PENDING', 'ACCEPTED', 'DECLINED'] }) status: 'PENDING' | 'ACCEPTED' | 'DECLINED';
  @ApiProperty({ description: 'Send as expectedVersion with accept/decline.' }) version: number;
  @ApiProperty() publicReason: string;
  @ApiProperty({ format: 'date-time' }) proposedAt: Date;
  @ApiProperty({ format: 'date-time', nullable: true }) decidedAt: Date | null;
  @ApiProperty() canAccept: boolean;
  @ApiProperty() canDecline: boolean;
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
}

/** Actor-safe view: no manager or creator identifiers. */
export class MySupportCaseDto {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty({ enum: SupportCaseType })
  caseType: SupportCaseType;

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
}
