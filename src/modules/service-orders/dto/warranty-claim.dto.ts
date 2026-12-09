import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsDateString,
  IsBoolean,
  IsEnum,
  IsIn,
  IsInt,
  IsLatitude,
  IsLongitude,
  IsNumber,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  Matches,
  MaxLength,
  Min,
  MinLength,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { PaginationDto } from '../../../shared/dto';
import {
  CheckInResult,
  WarrantyClaimStatus,
  WarrantyCustomerPrompt,
  WarrantyEvidenceType,
  WarrantyInspectionResult,
  WarrantyNotCoveredReason,
} from '../../../shared/enums';
import { IsCanonicalUuid } from '../../../shared/validation/uuid.validators';
import { HasLetterOrDigit, NoUnsafeText } from '../../../shared/validation/text.validators';

export const WARRANTY_CLAIM_MIN_TEXT_LENGTH = 10;
export const WARRANTY_CLAIM_MAX_TEXT_LENGTH = 2000;
export const WARRANTY_CLAIM_MAX_EVIDENCE_REFS = 10;
export const WARRANTY_CLAIM_MAX_EVIDENCE_REF_LENGTH = 512;

const trim = ({ value }: { value: unknown }): unknown =>
  typeof value === 'string' ? value.trim() : value;
const trimEach = ({ value }: { value: unknown }): unknown =>
  Array.isArray(value)
    ? value.map((v) => (typeof v === 'string' ? v.trim() : v))
    : value;

export class CreateWarrantyClaimDto {
  @ApiPropertyOptional({ format: 'uuid', deprecated: true, description: 'Ignored. A claim is for the whole order; the technician names the faulty lines at the inspection.' })
  @IsOptional()
  @IsUUID('4')
  warrantyCoverageId?: string;

  @ApiProperty({ minLength: WARRANTY_CLAIM_MIN_TEXT_LENGTH, maxLength: WARRANTY_CLAIM_MAX_TEXT_LENGTH })
  @IsString()
  @Transform(trim)
  @MinLength(WARRANTY_CLAIM_MIN_TEXT_LENGTH)
  @MaxLength(WARRANTY_CLAIM_MAX_TEXT_LENGTH)
  @NoUnsafeText({ message: 'Mô tả không được chứa ký tự điều khiển hay ký tự vô hình.' })
  @HasLetterOrDigit({ message: 'Mô tả cần có chữ hoặc số, không chỉ emoji hay ký hiệu.' })
  description: string;

  @ApiPropertyOptional({ type: [String], maxItems: WARRANTY_CLAIM_MAX_EVIDENCE_REFS })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(WARRANTY_CLAIM_MAX_EVIDENCE_REFS)
  @IsString({ each: true })
  @MaxLength(WARRANTY_CLAIM_MAX_EVIDENCE_REF_LENGTH, { each: true })
  @Transform(trimEach)
  evidenceRefs?: string[];

  @ApiProperty({ example: '2026-12-01', description: 'Day of the visit session the customer picked from the technician calendar (Vietnam time)' })
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'Ngày hẹn phải có dạng YYYY-MM-DD' })
  preferredDate: string;

  @ApiProperty({ enum: ['morning', 'afternoon', 'evening'] })
  @IsIn(['morning', 'afternoon', 'evening'])
  preferredSlot: 'morning' | 'afternoon' | 'evening';
}

/** The customer moves the warranty visit to another free session. */
export class RescheduleWarrantyClaimDto {
  @ApiProperty({ example: '2026-12-01' })
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'Ngày hẹn phải có dạng YYYY-MM-DD' })
  date: string;

  @ApiProperty({ enum: ['morning', 'afternoon', 'evening'] })
  @IsIn(['morning', 'afternoon', 'evening'])
  slot: 'morning' | 'afternoon' | 'evening';
}

export class RespondWarrantyClaimDto {
  @ApiProperty({ enum: ['agree', 'dispute'] })
  @IsIn(['agree', 'dispute'])
  decision: 'agree' | 'dispute';

  @ApiPropertyOptional({ description: 'Required when disputing the decision' })
  @ValidateIf((o: RespondWarrantyClaimDto) => o.decision === 'dispute' || o.note !== undefined)
  @IsString()
  @Transform(trim)
  @MinLength(WARRANTY_CLAIM_MIN_TEXT_LENGTH, { message: 'note must contain at least 10 characters' })
  @MaxLength(WARRANTY_CLAIM_MAX_TEXT_LENGTH)
  note?: string;
}

export class WarrantyClaimTechnicianDto {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty()
  fullName: string;
}

/** What the customer may read of the inspection once the manager has decided; no internal codes, part lines or quantities. */
export class WarrantyInspectionResultDto {
  @ApiProperty({ enum: WarrantyInspectionResult, description: 'The conclusion the service manager approved' })
  result: string;

  @ApiPropertyOptional({ nullable: true, description: 'Why the claim is not covered, when it is not' })
  reasonCode: string | null;

  @ApiPropertyOptional({ nullable: true })
  findings: string | null;

  @ApiPropertyOptional({ type: [String], nullable: true })
  evidenceRefs: string[] | null;

  @ApiPropertyOptional({ nullable: true, description: 'What the technician did to fix it' })
  reServiceNotes: string | null;

  @ApiPropertyOptional({ type: [String], nullable: true })
  reServiceEvidenceRefs: string[] | null;

  @ApiPropertyOptional({ format: 'date-time', nullable: true })
  checkedInAt: Date | null;

  @ApiPropertyOptional({ format: 'date-time', nullable: true })
  completedAt: Date | null;
}

export class WarrantyVisitProofDto {
  @ApiProperty()
  proofRequired: boolean;

  @ApiPropertyOptional({ format: 'date-time', nullable: true })
  enRouteAt: string | null;

  @ApiPropertyOptional({ format: 'date-time', nullable: true })
  departAvailableAt: string | null;

  @ApiPropertyOptional({ format: 'date-time', nullable: true })
  arrivalVerifiedAt: string | null;

  @ApiPropertyOptional({ enum: CheckInResult, nullable: true })
  arrivalResult: CheckInResult | null;

  @ApiPropertyOptional({ nullable: true })
  distanceMeters: number | null;

  @ApiProperty({ enum: ['none', 'pending', 'approved', 'rejected', 'retake'] })
  faceStatus: 'none' | 'pending' | 'approved' | 'rejected' | 'retake';

  @ApiPropertyOptional({ nullable: true, description: 'Match with the registered face, 0-100; null when not compared.' })
  faceSimilarity: number | null;

  @ApiPropertyOptional({ format: 'date-time', nullable: true })
  faceClearedAt: string | null;

  @ApiProperty()
  beforeCount: number;

  @ApiProperty()
  afterCount: number;

  @ApiPropertyOptional({ nullable: true })
  completeDistanceMeters: number | null;
}

export class WarrantyCustomerProofDto {
  @ApiPropertyOptional({ format: 'date-time', nullable: true })
  enRouteAt: string | null;

  @ApiPropertyOptional({ format: 'date-time', nullable: true })
  arrivedAt: string | null;

  @ApiPropertyOptional({ nullable: true, description: 'Distance rounded to nearest 10 m' })
  distanceMeters: number | null;

  @ApiProperty()
  faceVerified: boolean;

  @ApiProperty({ type: [String] })
  beforePhotos: string[];

  @ApiProperty({ type: [String] })
  afterPhotos: string[];
}

export class WarrantyClaimViewDto {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty({ format: 'uuid' })
  serviceOrderId: string;

  @ApiPropertyOptional({ format: 'uuid', nullable: true, deprecated: true, description: 'Only claims filed before claims became order-level carry a line.' })
  warrantyCoverageId: string | null;

  @ApiProperty({ type: [String], description: 'The warranty lines the technician found faulty; empty until the inspection.' })
  coveredCoverageIds: string[];

  @ApiProperty()
  status: string;

  @ApiProperty()
  description: string;

  @ApiPropertyOptional({ type: [String], nullable: true })
  evidenceRefs: string[] | null;

  @ApiProperty()
  submittedAfterExpiry: boolean;

  @ApiPropertyOptional({ enum: ['agreed', 'disputed'], nullable: true })
  customerResponse: 'agreed' | 'disputed' | null;

  @ApiPropertyOptional({ enum: WarrantyCustomerPrompt, nullable: true })
  awaitingPrompt: WarrantyCustomerPrompt | null;

  @ApiPropertyOptional({ nullable: true })
  resolutionNotes: string | null;

  @ApiProperty({ format: 'date-time' })
  submittedAt: Date;

  @ApiPropertyOptional({ format: 'date-time', nullable: true })
  resolvedAt: Date | null;

  @ApiPropertyOptional({ type: WarrantyClaimTechnicianDto, nullable: true })
  technician: WarrantyClaimTechnicianDto | null;

  @ApiPropertyOptional({ format: 'date-time', nullable: true, description: 'Customer-facing views only: when the technician comes to inspect' })
  inspectionScheduledAt?: Date | null;

  @ApiPropertyOptional({ type: WarrantyInspectionResultDto, nullable: true, description: 'Customer-facing views only: the approved inspection result, present once the manager has decided' })
  inspection?: WarrantyInspectionResultDto | null;

  @ApiPropertyOptional({ enum: ['fixed', 'unfixed', 'rejected'], nullable: true })
  outcomeCode?: 'fixed' | 'unfixed' | 'rejected' | null;

  @ApiPropertyOptional({ nullable: true, description: 'Whole VND refunded to the customer wallet when the item could not be fixed' })
  refundAmount?: number | null;

  @ApiPropertyOptional({ type: WarrantyCustomerProofDto, nullable: true })
  proof?: WarrantyCustomerProofDto | null;

  @ApiPropertyOptional({ nullable: true, description: 'Visit day the customer chose (YYYY-MM-DD); null on claims made before customers picked the session' })
  preferredDate?: string | null;

  @ApiPropertyOptional({ enum: ['morning', 'afternoon', 'evening'], nullable: true })
  preferredSlot?: 'morning' | 'afternoon' | 'evening' | null;

  @ApiPropertyOptional({ format: 'date-time', nullable: true, description: 'Customer-facing views only: when the technician checked in (also for visits without field proof)' })
  visitCheckedInAt?: Date | null;

  @ApiPropertyOptional({ description: 'How many times the customer moved the visit' })
  rescheduleCount?: number;

  @ApiPropertyOptional({ description: 'Customer-facing views only: the customer may still move the visit' })
  canReschedule?: boolean;

  @ApiPropertyOptional({ nullable: true, description: 'Customer-facing single-claim view only: the order the claim is about' })
  order?: { id: string; code: string; serviceName: string } | null;
}

export class AcceptWarrantyClaimDto {
  @ApiPropertyOptional({ format: 'date-time', description: 'Only for claims made before customers chose the session; otherwise the session the customer chose is used' })
  @IsOptional()
  @IsDateString()
  scheduledAt?: string;
}

export class CheckInWarrantyVisitDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsLatitude()
  lat?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsLongitude()
  lng?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(100000)
  accuracyMeters?: number;

  @ApiPropertyOptional({ description: 'Which device checked in ("web", "ios", "android")' })
  @IsOptional()
  @IsString()
  @MaxLength(160)
  deviceInfo?: string;
}

export class UpdateWarrantyLocationDto {
  @ApiProperty()
  @IsLatitude()
  lat: number;

  @ApiProperty()
  @IsLongitude()
  lng: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(100000)
  accuracyMeters?: number;
}

export class WarrantyEvidenceDto {
  @ApiProperty({ enum: [WarrantyEvidenceType.BEFORE, WarrantyEvidenceType.AFTER] })
  @IsIn([WarrantyEvidenceType.BEFORE, WarrantyEvidenceType.AFTER])
  type: WarrantyEvidenceType.BEFORE | WarrantyEvidenceType.AFTER;

  @ApiPropertyOptional({ maxLength: 2000 })
  @IsOptional()
  @IsString()
  @Transform(trim)
  @MaxLength(2000)
  note?: string;

  @ApiPropertyOptional({ format: 'date-time' })
  @IsOptional()
  @IsDateString()
  capturedAt?: string;
}

export class ProposeWarrantyInspectionDto {
  @ApiProperty({ enum: WarrantyInspectionResult })
  @IsEnum(WarrantyInspectionResult)
  result: WarrantyInspectionResult;

  @ApiPropertyOptional({ enum: WarrantyNotCoveredReason, description: 'Required when the result is not_covered' })
  @ValidateIf((o: ProposeWarrantyInspectionDto) => o.result === WarrantyInspectionResult.NOT_COVERED)
  @IsEnum(WarrantyNotCoveredReason)
  notCoveredReasonCode?: WarrantyNotCoveredReason;

  @ApiProperty({ minLength: WARRANTY_CLAIM_MIN_TEXT_LENGTH, maxLength: WARRANTY_CLAIM_MAX_TEXT_LENGTH })
  @IsString()
  @Transform(trim)
  @MinLength(WARRANTY_CLAIM_MIN_TEXT_LENGTH)
  @MaxLength(WARRANTY_CLAIM_MAX_TEXT_LENGTH)
  findings: string;

  @ApiPropertyOptional({ type: [String], description: 'At least one item is required for not_covered and covered_part (FixHome pays the part)' })
  // Whether photos are required is decided by the service (field-proof visits use private photos instead of these links).
  @ValidateIf((o: ProposeWarrantyInspectionDto) => o.evidenceRefs !== undefined)
  @IsArray()
  @ArrayMinSize(0)
  @ArrayMaxSize(WARRANTY_CLAIM_MAX_EVIDENCE_REFS)
  @IsString({ each: true })
  @MaxLength(WARRANTY_CLAIM_MAX_EVIDENCE_REF_LENGTH, { each: true })
  @Transform(trimEach)
  evidenceRefs?: string[];

  @ApiPropertyOptional({ type: [String], description: 'The warranty lines (coverages of the order) the technician found faulty. Required for covered_workmanship and covered_part unless faultyInvoiceItemIds names the parts.' })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(30)
  @IsCanonicalUuid({ each: true })
  coveredCoverageIds?: string[];

  @ApiPropertyOptional({ type: [String], description: 'covered_part: the part lines of the original invoice that are faulty. Derived from coveredCoverageIds when omitted.' })
  @ValidateIf((o: ProposeWarrantyInspectionDto) => o.result === WarrantyInspectionResult.COVERED_PART && !o.coveredCoverageIds?.length)
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(20)
  @IsCanonicalUuid({ each: true })
  faultyInvoiceItemIds?: string[];

  @ApiPropertyOptional({ type: 'object', additionalProperties: { type: 'integer' }, description: 'How many of each faulty line are faulty (line id → count, 1..quantity bought); omitted = the whole line' })
  @IsOptional()
  @IsObject()
  faultyQuantities?: Record<string, number>;
}

export class CompleteWarrantyReServiceDto {
  @ApiProperty({ minLength: WARRANTY_CLAIM_MIN_TEXT_LENGTH, maxLength: WARRANTY_CLAIM_MAX_TEXT_LENGTH })
  @IsString()
  @Transform(trim)
  @MinLength(WARRANTY_CLAIM_MIN_TEXT_LENGTH)
  @MaxLength(WARRANTY_CLAIM_MAX_TEXT_LENGTH)
  notes: string;

  @ApiPropertyOptional({ type: [String] })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(WARRANTY_CLAIM_MAX_EVIDENCE_REFS)
  @IsString({ each: true })
  @MaxLength(WARRANTY_CLAIM_MAX_EVIDENCE_REF_LENGTH, { each: true })
  @Transform(trimEach)
  evidenceRefs?: string[];

  @ApiPropertyOptional()
  @IsOptional()
  @IsLatitude()
  lat?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsLongitude()
  lng?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(100000)
  accuracyMeters?: number;
}

export class WarrantyVisitViewDto {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty()
  status: string;

  @ApiPropertyOptional({ format: 'date-time', nullable: true })
  scheduledAt: Date | null;

  @ApiPropertyOptional({ format: 'date-time', nullable: true })
  checkedInAt: Date | null;

  @ApiPropertyOptional({ enum: WarrantyInspectionResult, nullable: true })
  proposedResult: WarrantyInspectionResult | null;

  @ApiPropertyOptional({ nullable: true })
  notCoveredReasonCode: string | null;

  @ApiPropertyOptional({ nullable: true })
  findings: string | null;

  @ApiPropertyOptional({ type: [String], nullable: true })
  evidenceRefs: string[] | null;

  @ApiPropertyOptional({ type: [String], nullable: true, description: 'Invoice lines of the original job the technician says are faulty' })
  faultyInvoiceItemIds: string[] | null;

  @ApiPropertyOptional({ type: 'object', additionalProperties: { type: 'integer' }, nullable: true })
  faultyQuantities: Record<string, number> | null;

  @ApiPropertyOptional({ nullable: true })
  reServiceNotes: string | null;

  @ApiPropertyOptional({ type: [String], nullable: true })
  reServiceEvidenceRefs: string[] | null;

  @ApiPropertyOptional({ format: 'date-time', nullable: true })
  completedAt: Date | null;

  @ApiPropertyOptional({ type: WarrantyVisitProofDto, nullable: true })
  proof?: WarrantyVisitProofDto | null;
}

export class StaffWarrantyClaimDto extends WarrantyClaimViewDto {
  @ApiProperty()
  order: {
    id: string;
    code: string;
    bookingId: string;
    serviceName: string;
    addressSummary: string;
    customerName: string;
    customerPhone: string;
    /** Part lines of the original invoice: the technician names the faulty ones when proposing a part fault. */
    partLines: { id: string; name: string; quantity: number; partSource: string | null }[];
    /** Every warranty line of the order: the technician ticks the faulty ones when proposing, a manager can change them. */
    warrantyLines: {
      id: string; kind: 'labor' | 'part'; name: string; invoiceItemId: string | null; quantity: number; warrantyDays: number;
      expiresAt: Date; status: string; eligible: boolean;
    }[];
  };

  @ApiPropertyOptional({ nullable: true })
  coverage: { id: string; itemDescription: string; expiresAt: Date } | null;
  /** The lines the technician found faulty (empty until the inspection). */
  coveredCoverages: { id: string; itemDescription: string; expiresAt: Date }[];

  @ApiPropertyOptional({ type: WarrantyVisitViewDto, nullable: true })
  visit: WarrantyVisitViewDto | null;

  @ApiPropertyOptional({ enum: ['pending', 'valid', 'invalid'], nullable: true, description: 'A decline or missed response the manager still has to judge, or the verdict' })
  declineReview?: 'pending' | 'valid' | 'invalid' | null;

  @ApiPropertyOptional({ nullable: true })
  declineReasonCode?: string | null;

  @ApiPropertyOptional({ enum: ['fixed', 'unfixed', 'rejected'], nullable: true })
  outcomeCode?: 'fixed' | 'unfixed' | 'rejected' | null;

  @ApiPropertyOptional({ nullable: true, description: 'Whole VND refunded to the customer wallet when the item could not be fixed' })
  refundAmount?: number | null;

  @ApiPropertyOptional({ format: 'date-time', nullable: true, description: 'The technician accepted but did not check in by the deadline' })
  noShowFlaggedAt?: Date | null;

  @ApiPropertyOptional({ description: 'A workmanship fault without parts, approved by the system instead of a manager' })
  autoApproved?: boolean;

  @ApiPropertyOptional({ nullable: true, description: 'The free warranty part and the return of the faulty one' })
  partRequest?: {
    id: string;
    status: string;
    faultyReturnDueAt: Date | null;
    faultyReturnedAt: Date | null;
    faultyReturnChargedAt: Date | null;
    faultyInspectionResult: string | null;
    chargeTechnician: boolean;
    /** The replacement parts and whether the technician has recorded them as used or returned. */
    items: { id: string; name: string; quantity: number; usageStatus: string; faultyStatus: string | null; faultyReceivedQty: number }[];
  } | null;
}

const boolFromQuery = ({ value }: { value: unknown }): unknown =>
  value === 'true' || value === true ? true : value === 'false' || value === false ? false : value;

export class QueryWarrantyClaimsDto extends PaginationDto {
  @ApiPropertyOptional({ enum: WarrantyClaimStatus })
  @IsOptional()
  @IsEnum(WarrantyClaimStatus)
  status?: WarrantyClaimStatus;

  @ApiPropertyOptional({ description: 'Only claims that currently have no technician' })
  @IsOptional()
  @Transform(boolFromQuery)
  @IsBoolean()
  unassigned?: boolean;

  @ApiPropertyOptional({ format: 'uuid' })
  @IsOptional()
  @IsCanonicalUuid()
  technicianId?: string;

  @ApiPropertyOptional({ enum: ['pending'], description: 'Only claims whose decline or missed response still waits for a manager' })
  @IsOptional()
  @IsIn(['pending'])
  declineReview?: 'pending';
}

export class AssignWarrantyClaimDto {
  @ApiProperty({ format: 'uuid' })
  @IsCanonicalUuid()
  technicianId: string;
}

export class ReviewWarrantyDeclineDto {
  @ApiProperty({ description: 'true: the decline was justified; false: it was not, and the technician loses reputation points' })
  @IsBoolean()
  valid: boolean;

  @ApiProperty()
  @IsString()
  @Transform(trim)
  @MinLength(WARRANTY_CLAIM_MIN_TEXT_LENGTH)
  @MaxLength(WARRANTY_CLAIM_MAX_TEXT_LENGTH)
  note: string;
}

export class ReplacementPartDto {
  @ApiProperty({ format: 'uuid' })
  @IsCanonicalUuid()
  partCatalogId: string;

  @ApiProperty({ minimum: 1, maximum: 100 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  quantity: number;
}

export class ApproveWarrantyProposalDto {
  @ApiPropertyOptional({ enum: WarrantyInspectionResult, description: 'Overrides the technician proposal' })
  @IsOptional()
  @IsEnum(WarrantyInspectionResult)
  result?: WarrantyInspectionResult;

  @ApiPropertyOptional({ enum: WarrantyNotCoveredReason, description: 'Final reason when not covered' })
  @IsOptional()
  @IsEnum(WarrantyNotCoveredReason)
  reasonCode?: WarrantyNotCoveredReason;

  @ApiPropertyOptional({ description: 'Explanation shown to the customer; required when not covered' })
  @IsOptional()
  @IsString()
  @Transform(trim)
  @MinLength(WARRANTY_CLAIM_MIN_TEXT_LENGTH)
  @MaxLength(WARRANTY_CLAIM_MAX_TEXT_LENGTH)
  customerNote?: string;

  @ApiPropertyOptional({ description: 'Required when the manager changes the technician proposal' })
  @IsOptional()
  @IsString()
  @Transform(trim)
  @MinLength(WARRANTY_CLAIM_MIN_TEXT_LENGTH)
  @MaxLength(WARRANTY_CLAIM_MAX_TEXT_LENGTH)
  overrideReason?: string;

  @ApiPropertyOptional({ type: [String], description: 'The warranty lines the claim covers; defaults to what the technician proposed' })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(30)
  @IsCanonicalUuid({ each: true })
  coveredCoverageIds?: string[];

  @ApiPropertyOptional({ type: () => [ReplacementPartDto], description: 'FixHome parts to hand over for the re-service. Defaults to the covered part line when the fault is the part' })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(10)
  @ValidateNested({ each: true })
  @Type(() => ReplacementPartDto)
  replacementParts?: ReplacementPartDto[];
}

export class RejectWarrantyClaimDto {
  @ApiProperty({ enum: WarrantyNotCoveredReason })
  @IsEnum(WarrantyNotCoveredReason)
  reasonCode: WarrantyNotCoveredReason;

  @ApiProperty({ description: 'Explanation shown to the customer' })
  @IsString()
  @Transform(trim)
  @MinLength(WARRANTY_CLAIM_MIN_TEXT_LENGTH)
  @MaxLength(WARRANTY_CLAIM_MAX_TEXT_LENGTH)
  customerNote: string;
}

export class CloseWarrantyClaimDto {
  @ApiProperty({ enum: ['resolved', 'rejected', 'unfixed'], description: 'unfixed: the technician could not fix it in time; refund the customer wallet and charge the original technician' })
  @IsIn(['resolved', 'rejected', 'unfixed'])
  outcome: 'resolved' | 'rejected' | 'unfixed';

  @ApiPropertyOptional({ description: 'Whole VND refunded to the customer wallet for unfixed; defaults to the covered invoice line' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  refundAmount?: number;

  @ApiPropertyOptional({ description: 'Required unless the customer already agreed' })
  @IsOptional()
  @IsString()
  @Transform(trim)
  @MinLength(WARRANTY_CLAIM_MIN_TEXT_LENGTH)
  @MaxLength(WARRANTY_CLAIM_MAX_TEXT_LENGTH)
  note?: string;
}

export class QueryWarrantyStatsDto {
  @ApiPropertyOptional({ default: 90, minimum: 7, maximum: 365 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(7)
  @Max(365)
  windowDays?: number;
}

export class TechnicianWarrantyStatDto {
  technicianId: string;
  fullName: string;
  ordersWithWarranty: number;
  claims: number;
  claimRate: number | null;
  covered: number;
  notCovered: number;
  notCoveredRate: number | null;
  overridden: number;
  overriddenRate: number | null;
  disputed: number;
  disputedRate: number | null;
  declines: number;
  declineRate: number | null;
  lowSample: boolean;
}
