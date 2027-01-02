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
  PartSealStatus,
} from '../../../shared/enums';
import type { PartCheck, PartDeclarationView } from '../part-records';
import { WARRANTY_NEEDS_ACTION_REASONS, type WarrantyNeedsActionReason } from '../warranty-needs-action';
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
  @MinLength(WARRANTY_CLAIM_MIN_TEXT_LENGTH, { message: 'Cần nhập ít nhất 10 ký tự.' })
  @MaxLength(WARRANTY_CLAIM_MAX_TEXT_LENGTH, { message: 'Nội dung quá dài.' })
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
  @MinLength(WARRANTY_CLAIM_MIN_TEXT_LENGTH, { message: 'Cần nhập ít nhất 10 ký tự.' })
  @MaxLength(WARRANTY_CLAIM_MAX_TEXT_LENGTH, { message: 'Nội dung quá dài.' })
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

  @ApiPropertyOptional({ type: [String], nullable: true, description: 'Installed parts the technician named as faulty' })
  faultyPartIds: string[] | null;

  @ApiPropertyOptional({ type: () => WarrantyLineFindingDto, isArray: true, nullable: true, description: 'Reason and photos for each faulty labour line and part; null on older visits' })
  lineFindings?: WarrantyLineFindingDto[] | null;

  @ApiPropertyOptional({ type: () => WarrantyLineCompletionDto, isArray: true, nullable: true, description: 'What was redone for each faulty labour line, with photos; null on older visits' })
  lineCompletions?: WarrantyLineCompletionDto[] | null;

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

  @ApiPropertyOptional({ description: 'Customer-facing views only: how many times a manager handed the claim to another technician' })
  handoverCount?: number;

  @ApiPropertyOptional({ description: 'Customer-facing views only: the technician reported the item cannot be fixed and a manager decides next' })
  unfixableReview?: boolean;

  @ApiPropertyOptional({ format: 'date-time', nullable: true, description: 'Customer-facing views only: when a claim waiting for the customer answer closes by itself' })
  customerResponseDeadline?: Date | null;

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

  @ApiPropertyOptional({ description: 'A manager accepted the technician\'s reason: the customer must pick a new session (not counted as a reschedule)' })
  customerSlotRequired?: boolean;

  @ApiPropertyOptional({ description: 'The technician reported they cannot come and a manager has not judged it yet' })
  unavailableReview?: boolean;

  @ApiPropertyOptional({ nullable: true, description: 'Customer-facing single-claim view only: the order the claim is about' })
  order?: { id: string; code: string; serviceName: string } | null;

  @ApiPropertyOptional({ description: 'Parts installed on the original job (serial, photos, seal), the evidence the claim is judged against.' })
  originalPartRecords?: PartDeclarationView[];

  @ApiPropertyOptional({ description: 'Parts swapped during warranty visits: kept as history, marked replaced and linked to the part that replaced them.' })
  replacedPartRecords?: PartDeclarationView[];

  @ApiPropertyOptional({ nullable: true, description: 'Seal and serial the technician saw at the inspection. Customers read it once the claim is decided.' })
  partChecks?: PartCheck[] | null;

  @ApiPropertyOptional({ nullable: true, description: 'Staff only: a torn or missing seal, or a serial that no longer matches, suggests someone else worked on the part.' })
  partSuggestion?: { result: 'not_covered'; reasonCode: 'third_party_repair' } | null;
}

export class AcceptWarrantyClaimDto {
  @ApiPropertyOptional({ format: 'date-time', description: 'Only for claims made before customers chose the session; otherwise the session the customer chose is used' })
  @IsOptional()
  @IsDateString()
  scheduledAt?: string;
}

export const WARRANTY_UNAVAILABLE_REASONS = ['busy', 'sick', 'on_leave', 'other'] as const;

export class ReportWarrantyUnavailableDto {
  @ApiProperty({ enum: WARRANTY_UNAVAILABLE_REASONS })
  @IsIn(WARRANTY_UNAVAILABLE_REASONS)
  reason: (typeof WARRANTY_UNAVAILABLE_REASONS)[number];

  @ApiProperty({ description: 'What happened, at least 10 characters' })
  @IsString()
  @Transform(trim)
  @MinLength(WARRANTY_CLAIM_MIN_TEXT_LENGTH, { message: 'Cần nhập ít nhất 10 ký tự.' })
  @MaxLength(WARRANTY_CLAIM_MAX_TEXT_LENGTH, { message: 'Nội dung quá dài.' })
  note: string;

  @ApiProperty({ type: [String], description: 'One to three photos or documents backing the reason (medical note, leave request, the other job...)' })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(3)
  @IsString({ each: true })
  @MaxLength(WARRANTY_CLAIM_MAX_EVIDENCE_REF_LENGTH, { each: true })
  @Transform(trimEach)
  evidenceRefs: string[];
}

export class ReportWarrantyUnfixableDto {
  @ApiProperty({ description: 'Why the item cannot be fixed, at least 10 characters' })
  @IsString()
  @Transform(trim)
  @MinLength(WARRANTY_CLAIM_MIN_TEXT_LENGTH, { message: 'Cần nhập ít nhất 10 ký tự.' })
  @MaxLength(WARRANTY_CLAIM_MAX_TEXT_LENGTH, { message: 'Nội dung quá dài.' })
  note: string;

  @ApiProperty({ type: [String], description: 'One to three photos backing the report' })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(3)
  @IsString({ each: true })
  @MaxLength(WARRANTY_CLAIM_MAX_EVIDENCE_REF_LENGTH, { each: true })
  @Transform(trimEach)
  evidenceRefs: string[];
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

/** What the technician saw on one part installed on the original job. */
export class WarrantyPartCheckDto {
  @ApiProperty({ format: 'uuid' }) @IsCanonicalUuid() declarationId: string;
  @ApiProperty({ enum: PartSealStatus }) @IsEnum(PartSealStatus) sealStatus: PartSealStatus;
  @ApiPropertyOptional({ maxLength: 120, description: 'Serial printed on the part now; compared with the one recorded at installation.' })
  @Transform(trim) @IsOptional() @IsString() @MaxLength(120) observedSerial?: string;
  @ApiProperty({ maxLength: WARRANTY_CLAIM_MAX_EVIDENCE_REF_LENGTH, description: 'Photo of the seal and part as it is now.' })
  @Transform(trim) @IsString() @MinLength(1) @MaxLength(WARRANTY_CLAIM_MAX_EVIDENCE_REF_LENGTH) photoRef: string;
}

export class WarrantyLineFindingDto {
  @ApiProperty({ enum: ['labor', 'part'] })
  @IsIn(['labor', 'part'])
  kind: 'labor' | 'part';

  @ApiProperty({ format: 'uuid', description: 'The warranty coverage (labor) or the installed part record (part) this finding is about.' })
  @IsCanonicalUuid()
  id: string;

  @ApiProperty({ minLength: WARRANTY_CLAIM_MIN_TEXT_LENGTH, maxLength: WARRANTY_CLAIM_MAX_TEXT_LENGTH })
  @IsString()
  @Transform(trim)
  @MinLength(WARRANTY_CLAIM_MIN_TEXT_LENGTH, { message: 'Cần nhập ít nhất 10 ký tự.' })
  @MaxLength(WARRANTY_CLAIM_MAX_TEXT_LENGTH, { message: 'Nội dung quá dài.' })
  reason: string;

  @ApiPropertyOptional({ type: [String], maxItems: 3, description: 'Photos proving this line is faulty. A labour line: 0 to 3, optional (absent is stored as []). A part: 1 to 3, required. Whichever photos are sent must each be a real uploaded link.' })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(3, { message: 'Tối đa 3 ảnh cho mỗi hạng mục.' })
  @IsString({ each: true })
  @MaxLength(WARRANTY_CLAIM_MAX_EVIDENCE_REF_LENGTH, { each: true })
  @Transform(trimEach)
  evidenceRefs?: string[];
}

export class ProposeWarrantyInspectionDto {
  @ApiProperty({ enum: [WarrantyInspectionResult.COVERED_WORKMANSHIP, WarrantyInspectionResult.COVERED_PART, WarrantyInspectionResult.NOT_COVERED], description: 'Warranty covers labour. covered_part: the fault is in a part, not caused by the customer; the technician names the parts and replaces them at no charge to the customer. FixHome warrants labour only, not parts.' })
  @IsIn([WarrantyInspectionResult.COVERED_WORKMANSHIP, WarrantyInspectionResult.COVERED_PART, WarrantyInspectionResult.NOT_COVERED])
  result: WarrantyInspectionResult;

  @ApiPropertyOptional({ enum: WarrantyNotCoveredReason, description: 'Required when the result is not_covered' })
  @ValidateIf((o: ProposeWarrantyInspectionDto) => o.result === WarrantyInspectionResult.NOT_COVERED)
  @IsEnum(WarrantyNotCoveredReason)
  notCoveredReasonCode?: WarrantyNotCoveredReason;

  @ApiPropertyOptional({ minLength: WARRANTY_CLAIM_MIN_TEXT_LENGTH, maxLength: WARRANTY_CLAIM_MAX_TEXT_LENGTH, description: 'General finding. Optional when lineFindings carry a reason for every faulty line (then they are joined into it).' })
  @ValidateIf((o: ProposeWarrantyInspectionDto) => o.result === WarrantyInspectionResult.NOT_COVERED || !o.lineFindings?.length)
  @IsString()
  @Transform(trim)
  @MinLength(WARRANTY_CLAIM_MIN_TEXT_LENGTH, { message: 'Cần nhập ít nhất 10 ký tự.' })
  @MaxLength(WARRANTY_CLAIM_MAX_TEXT_LENGTH, { message: 'Nội dung quá dài.' })
  findings?: string;

  @ApiPropertyOptional({ type: [String], description: 'Photo links; whether they are required is decided by the service (not_covered without field proof).' })
  // Whether photos are required is decided by the service (field-proof visits use private photos instead of these links).
  @ValidateIf((o: ProposeWarrantyInspectionDto) => o.evidenceRefs !== undefined)
  @IsArray()
  @ArrayMinSize(0)
  @ArrayMaxSize(WARRANTY_CLAIM_MAX_EVIDENCE_REFS)
  @IsString({ each: true })
  @MaxLength(WARRANTY_CLAIM_MAX_EVIDENCE_REF_LENGTH, { each: true })
  @Transform(trimEach)
  evidenceRefs?: string[];

  @ApiPropertyOptional({ type: [String], description: 'The warranty lines (coverages of the order) the technician found faulty. Required for covered_workmanship.' })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(30)
  @IsCanonicalUuid({ each: true })
  coveredCoverageIds?: string[];

  @ApiPropertyOptional({ type: [String], description: 'Required for covered_part: the installed part records of the original job that are faulty.' })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @IsCanonicalUuid({ each: true })
  faultyPartIds?: string[];

  @ApiPropertyOptional({ type: () => WarrantyPartCheckDto, isArray: true, description: 'Required, one entry for every part installed on the original job, when the order has any.' })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @ValidateNested({ each: true })
  @Type(() => WarrantyPartCheckDto)
  partChecks?: WarrantyPartCheckDto[];

  @ApiPropertyOptional({ type: () => WarrantyLineFindingDto, isArray: true, description: 'Required for a covered conclusion: one entry (reason and 1-3 photos) for every labour line in coveredCoverageIds and every part in faultyPartIds.' })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => WarrantyLineFindingDto)
  lineFindings?: WarrantyLineFindingDto[];
}

export class WarrantyLineCompletionDto {
  @ApiProperty({ format: 'uuid', description: 'The warranty coverage (labour line) named faulty at the conclusion.' })
  @IsCanonicalUuid()
  id: string;

  @ApiProperty({ minLength: 5, maxLength: WARRANTY_CLAIM_MAX_TEXT_LENGTH })
  @IsString()
  @Transform(trim)
  @MinLength(5, { message: 'Cần nhập ít nhất 5 ký tự.' })
  @MaxLength(WARRANTY_CLAIM_MAX_TEXT_LENGTH, { message: 'Nội dung quá dài.' })
  notes: string;

  @ApiProperty({ type: [String], description: '1 to 3 photos after the line was redone.' })
  @IsArray()
  @ArrayMinSize(1, { message: 'Cần ít nhất một ảnh sau bảo hành cho mỗi hạng mục.' })
  @ArrayMaxSize(3, { message: 'Tối đa 3 ảnh cho mỗi hạng mục.' })
  @IsString({ each: true })
  @MaxLength(WARRANTY_CLAIM_MAX_EVIDENCE_REF_LENGTH, { each: true })
  @Transform(trimEach)
  evidenceRefs: string[];
}

export class CompleteWarrantyReServiceDto {
  @ApiPropertyOptional({ minLength: WARRANTY_CLAIM_MIN_TEXT_LENGTH, maxLength: WARRANTY_CLAIM_MAX_TEXT_LENGTH, description: 'General note. Optional when lineCompletions cover every faulty labour line (then they are joined into it).' })
  @ValidateIf((o: CompleteWarrantyReServiceDto) => !o.lineCompletions?.length)
  @IsString()
  @Transform(trim)
  @MinLength(WARRANTY_CLAIM_MIN_TEXT_LENGTH, { message: 'Cần nhập ít nhất 10 ký tự.' })
  @MaxLength(WARRANTY_CLAIM_MAX_TEXT_LENGTH, { message: 'Nội dung quá dài.' })
  notes?: string;

  @ApiPropertyOptional({ type: () => WarrantyLineCompletionDto, isArray: true, description: 'Required when the conclusion named faulty labour lines: one entry per line.' })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => WarrantyLineCompletionDto)
  lineCompletions?: WarrantyLineCompletionDto[];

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
  /** covered_part: the part records of the original job the technician found faulty. */
  faultyPartIds: string[] | null;

  @ApiPropertyOptional({ type: () => WarrantyLineFindingDto, isArray: true, nullable: true })
  lineFindings?: WarrantyLineFindingDto[] | null;

  @ApiPropertyOptional({ type: () => WarrantyLineCompletionDto, isArray: true, nullable: true })
  lineCompletions?: WarrantyLineCompletionDto[] | null;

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
    /** Always a string. '' when the reader may not call: an invitation not accepted yet, a closed claim, a claim handed to another technician. */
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

  @ApiPropertyOptional({ nullable: true, description: 'What the technician wrote when reporting they cannot come' })
  declineNote?: string | null;

  @ApiPropertyOptional({ nullable: true, description: 'When the technician reported the item cannot be fixed; the manager should hand the claim to another technician' })
  unfixableReportedAt?: string | null;

  @ApiPropertyOptional({ nullable: true })
  unfixableNote?: string | null;

  @ApiPropertyOptional({ type: [String], nullable: true })
  unfixableEvidenceRefs?: string[] | null;

  @ApiPropertyOptional({ type: [String], nullable: true, description: 'Photos or documents attached to that reason' })
  declineEvidenceRefs?: string[] | null;

  @ApiPropertyOptional({ description: 'Staff only: the technician holding the claim has a locked or inactive account, so a manager should hand it over' })
  technicianLocked?: boolean;

  @ApiPropertyOptional({ description: 'How many times the claim was handed to another technician' })
  handoverCount?: number;

  @ApiPropertyOptional({ enum: ['fixed', 'unfixed', 'rejected'], nullable: true })
  outcomeCode?: 'fixed' | 'unfixed' | 'rejected' | null;

  @ApiPropertyOptional({ nullable: true, description: 'Whole VND refunded to the customer wallet when the item could not be fixed' })
  refundAmount?: number | null;

  @ApiPropertyOptional({ description: 'Technician reads only: the claim was handed to another technician; read-only' })
  reassignedAway?: boolean;

  @ApiPropertyOptional({ nullable: true, description: 'Whole VND charged to the technician who did the order when the item could not be fixed (their net share of the refund)' })
  technicianDebit?: number | null;

  @ApiPropertyOptional({ nullable: true, description: 'Managers: what closing as "unfixed" would refund (open claims after a handover only)' })
  refundPreview?: { paid: number; refunded: number; maxRefund: number; technicianDebitIfAll: number } | null;

  @ApiPropertyOptional({ format: 'date-time', nullable: true, description: 'Since when the claim waits for the customer (answer or new session)' })
  awaitingSince?: Date | null;

  @ApiPropertyOptional({ format: 'date-time', nullable: true, description: 'The technician accepted but did not check in by the deadline' })
  noShowFlaggedAt?: Date | null;

  @ApiPropertyOptional({ description: 'A workmanship fault without parts, approved by the system instead of a manager' })
  autoApproved?: boolean;

  @ApiPropertyOptional({ description: 'Managers only (left out of technician reads): the claim waits for a service manager (the same rule as the needs_action view and the inbox badge)' })
  needsAction?: boolean;

  @ApiPropertyOptional({ enum: WARRANTY_NEEDS_ACTION_REASONS, nullable: true, description: 'Managers only: why it waits for a manager (first matching rule); null when it does not' })
  needsActionReason?: WarrantyNeedsActionReason | null;

  @ApiPropertyOptional({ type: String, format: 'date-time', nullable: true, description:
      'Managers only: when the wait for a manager began; null when it does not wait. For no_technician and technician_locked it is the claim\'s '
      + 'submission (the lock time is not stored): label it "since submission", not "since the step began". For inspected it is the '
      + 'latest inspection report. Only a claim from before these times were kept falls back to its last change.' })
  needsActionSince?: string | null;
}

const boolFromQuery = ({ value }: { value: unknown }): unknown =>
  value === 'true' || value === true ? true : value === 'false' || value === false ? false : value;

export const WARRANTY_QUEUE_VIEWS = ['all', 'needs_action', 'following', 'closed'] as const;
export type WarrantyQueueView = (typeof WARRANTY_QUEUE_VIEWS)[number];
/** How many claims each view holds in the same filter and search scope: all = needs_action + following + closed. */
export type WarrantyQueueCounts = Record<WarrantyQueueView, number>;

export class QueryWarrantyClaimsDto extends PaginationDto {
  @ApiPropertyOptional({ maxLength: 100, description: 'Literal search across the order code, claim ID, customer, service snapshot, and assigned technician' })
  @IsOptional()
  @IsString()
  @Transform(trim)
  @MaxLength(100)
  search?: string;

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

  @ApiPropertyOptional({ description: 'Old alias of view=needs_action, used only when view is not given' })
  @IsOptional()
  @Transform(boolFromQuery)
  @IsBoolean()
  needsAction?: boolean;

  @ApiPropertyOptional({
    enum: WARRANTY_QUEUE_VIEWS,
    default: 'all',
    description: 'all: newest first; needs_action: waits for a manager, longest wait first; following: open, waits for the technician or the customer, newest first; closed: resolved or rejected with nothing left to judge, most recently closed first',
  })
  @IsOptional()
  @IsIn(WARRANTY_QUEUE_VIEWS)
  view?: WarrantyQueueView;

  @ApiPropertyOptional({ enum: ['pending'], description: 'Only claims whose decline or missed response still waits for a manager, that of an earlier technician included' })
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

  @ApiPropertyOptional({ format: 'uuid', description:
      'The technician whose reason is judged (detail.declined.by.id). Send it: a claim that moved on can hold the reason of an earlier '
      + 'technician and of the current one. Without it the review shown on the claim is judged: the current technician\'s first, then the oldest' })
  @IsOptional()
  @IsCanonicalUuid()
  technicianId?: string;

  @ApiProperty()
  @IsString()
  @Transform(trim)
  @MinLength(WARRANTY_CLAIM_MIN_TEXT_LENGTH, { message: 'Cần nhập ít nhất 10 ký tự.' })
  @MaxLength(WARRANTY_CLAIM_MAX_TEXT_LENGTH, { message: 'Nội dung quá dài.' })
  note: string;
}

export class ApproveWarrantyProposalDto {
  @ApiPropertyOptional({ enum: [WarrantyInspectionResult.COVERED_WORKMANSHIP, WarrantyInspectionResult.COVERED_PART, WarrantyInspectionResult.NOT_COVERED], description: 'Overrides the technician proposal' })
  @IsOptional()
  @IsIn([WarrantyInspectionResult.COVERED_WORKMANSHIP, WarrantyInspectionResult.COVERED_PART, WarrantyInspectionResult.NOT_COVERED])
  result?: WarrantyInspectionResult;

  @ApiPropertyOptional({ enum: WarrantyNotCoveredReason, description: 'Final reason when not covered' })
  @IsOptional()
  @IsEnum(WarrantyNotCoveredReason)
  reasonCode?: WarrantyNotCoveredReason;

  @ApiPropertyOptional({ description: 'Explanation shown to the customer; required when not covered' })
  @IsOptional()
  @IsString()
  @Transform(trim)
  @MinLength(WARRANTY_CLAIM_MIN_TEXT_LENGTH, { message: 'Cần nhập ít nhất 10 ký tự.' })
  @MaxLength(WARRANTY_CLAIM_MAX_TEXT_LENGTH, { message: 'Nội dung quá dài.' })
  customerNote?: string;

  @ApiPropertyOptional({ description: 'Required when the manager changes the technician proposal' })
  @IsOptional()
  @IsString()
  @Transform(trim)
  @MinLength(WARRANTY_CLAIM_MIN_TEXT_LENGTH, { message: 'Cần nhập ít nhất 10 ký tự.' })
  @MaxLength(WARRANTY_CLAIM_MAX_TEXT_LENGTH, { message: 'Nội dung quá dài.' })
  overrideReason?: string;

  @ApiPropertyOptional({ type: [String], description: 'The warranty lines the claim covers; defaults to what the technician proposed' })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(30)
  @IsCanonicalUuid({ each: true })
  coveredCoverageIds?: string[];

}

export class RejectWarrantyClaimDto {
  @ApiProperty({ enum: WarrantyNotCoveredReason })
  @IsEnum(WarrantyNotCoveredReason)
  reasonCode: WarrantyNotCoveredReason;

  @ApiProperty({ description: 'Explanation shown to the customer' })
  @IsString()
  @Transform(trim)
  @MinLength(WARRANTY_CLAIM_MIN_TEXT_LENGTH, { message: 'Cần nhập ít nhất 10 ký tự.' })
  @MaxLength(WARRANTY_CLAIM_MAX_TEXT_LENGTH, { message: 'Nội dung quá dài.' })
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
  @MinLength(WARRANTY_CLAIM_MIN_TEXT_LENGTH, { message: 'Cần nhập ít nhất 10 ký tự.' })
  @MaxLength(WARRANTY_CLAIM_MAX_TEXT_LENGTH, { message: 'Nội dung quá dài.' })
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
  /** Orders with warranty in the window that got at least one claim (claimRate = claimedOrders / ordersWithWarranty). */
  claimedOrders: number;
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
