import { PickType, ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { HasLetterOrDigit } from '../../shared/validation/text.validators';
import { IsIn, IsInt, IsOptional, IsString, IsUUID, Length, Max, MaxLength, Min, ValidateIf } from 'class-validator';
import { EXIT_REASON_CODES, OBLIGATION_KINDS, type ExitReasonCode, type ObligationKind } from './cooperation.types';

export class ExitPreviewDto {
  @ApiProperty({ enum: EXIT_REASON_CODES }) @IsIn(EXIT_REASON_CODES) reasonCode: ExitReasonCode;
  @ApiPropertyOptional({ maxLength: 500, description: 'Required (5–500) when reasonCode is OTHER' })
  @ValidateIf((o: ExitPreviewDto) => o.reasonCode === 'OTHER' || o.reasonText != null)
  @IsString() @Length(5, 500) @HasLetterOrDigit({ message: 'Lý do cần có chữ hoặc số, không chỉ emoji hay ký hiệu.' }) reasonText?: string;
}

export class ExitConfirmDto {
  @ApiProperty({ format: 'uuid' }) @IsUUID() previewId: string;
  @ApiProperty({ description: 'The policy version shown at step 1' }) @IsString() @MaxLength(32) acceptedPolicyVersion: string;
  @ApiProperty({ format: 'uuid', description: 'One per user action; resending it returns the same receipt' }) @IsUUID('4') requestId: string;
}

export class ReturnRequestDto {
  @ApiProperty({ minLength: 10, maxLength: 2000 }) @IsString() @Length(10, 2000) reason: string;
  @ApiProperty({ format: 'uuid' }) @IsUUID('4') requestId: string;
  @ApiPropertyOptional({ format: 'uuid', nullable: true, description: 'L06: the exit the app shows (currentReceipt.episodeId). Another current exit, or the exit ended meanwhile: 409 COOPERATION_VERSION_CHANGED. Omitted or null: not checked (older apps).' })
  @IsOptional() @IsUUID() episodeId?: string | null;
  @ApiPropertyOptional({ format: 'uuid', nullable: true, description: 'L06: returnRequest.id the app shows. Send it with expectedVersion: every new request starts at version 0, so the id tells which request the version belongs to. Another latest request: 409 COOPERATION_VERSION_CHANGED. Omit (or null) when the app showed no request.' })
  @IsOptional() @IsUUID() returnRequestId?: string | null;
  @ApiPropertyOptional({ minimum: 0, nullable: true, description: 'L06: returnRequest.version the app shows (answering NEEDS_INFO, or asking again after REJECTED). Changed meanwhile, or no request any more: 409 COOPERATION_VERSION_CHANGED, nothing written. Omit (or null) when the app showed no request.' })
  @IsOptional() @IsInt() @Min(0) expectedVersion?: number | null;
}

/** SM-07: the technician's own obligations, one page. */
export class ObligationListQueryDto {
  @ApiPropertyOptional({ enum: OBLIGATION_KINDS, description: 'Omitted: jobs, then claims, then warranties' }) @IsOptional() @IsIn(OBLIGATION_KINDS) kind?: ObligationKind;
  @ApiPropertyOptional({ minimum: 1, maximum: 10000 }) @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(10000) page?: number;
  @ApiPropertyOptional({ minimum: 1, maximum: 50, default: 10 }) @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(50) limit?: number;
}

export const RETURN_DECISIONS = ['APPROVE', 'REJECT', 'NEEDS_INFO'] as const;
export type ReturnDecision = typeof RETURN_DECISIONS[number];

export class ReturnDecisionDto {
  @ApiProperty({ enum: RETURN_DECISIONS }) @IsIn(RETURN_DECISIONS) decision: ReturnDecision;
  @ApiPropertyOptional({ maxLength: 1000, description: 'Shown to the technician; required (5–1000) for REJECT and NEEDS_INFO' })
  @ValidateIf((o: ReturnDecisionDto) => o.decision !== 'APPROVE' || o.publicNote != null)
  @IsString() @Length(5, 1000) publicNote?: string;
  @ApiPropertyOptional({ maxLength: 2000, description: 'Managers only' }) @IsOptional() @IsString() @MaxLength(2000) internalNote?: string;
  @ApiProperty({ minimum: 0 }) @IsInt() @Min(0) expectedVersion: number;
  @ApiProperty({ format: 'uuid' }) @IsUUID('4') commandId: string;
}

export const COOPERATION_LIST_STATES = ['EXITED', 'RETURNED'] as const;
export const RETURN_STATUSES = ['NONE', 'REQUESTED', 'NEEDS_INFO', 'APPROVED', 'REJECTED'] as const;

export class CooperationListQueryDto {
  @ApiPropertyOptional({ enum: COOPERATION_LIST_STATES }) @IsOptional() @IsIn(COOPERATION_LIST_STATES) state?: typeof COOPERATION_LIST_STATES[number];
  @ApiPropertyOptional({ enum: RETURN_STATUSES }) @IsOptional() @IsIn(RETURN_STATUSES) returnStatus?: typeof RETURN_STATUSES[number];
  @ApiPropertyOptional({ maxLength: 100, description: 'Technician name; an admin may also search by phone or email' }) @IsOptional() @IsString() @MaxLength(100) search?: string;
  @ApiPropertyOptional({ minimum: 1 }) @IsOptional() @Type(() => Number) @IsInt() @Min(1) page?: number;
  @ApiPropertyOptional({ minimum: 1, maximum: 100 }) @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) limit?: number;
}

/** FH-10: the list's filters without paging. */
export class CooperationCountsQueryDto extends PickType(CooperationListQueryDto, ['state', 'returnStatus', 'search'] as const) {}
