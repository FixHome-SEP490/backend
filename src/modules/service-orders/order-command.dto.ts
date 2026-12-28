import { Transform } from 'class-transformer';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, IsDateString, IsEnum, IsInt, IsNotEmpty, IsNumber, IsObject, IsOptional, IsString, IsUrl, IsUUID, Matches, Max, MaxLength, Min, MinLength } from 'class-validator';
import { EvidenceType, ServiceOrderStatus } from '../../shared/enums';
import { Trim, Phone } from '../../shared/validation/input.transforms';
import { HasLetterOrDigit } from '../../shared/validation/text.validators';

export class TrackOrderDto {
  @ApiProperty({ example: 'FH-8821', description: 'Service order code.' })
  @Trim() @IsString() @IsNotEmpty() @MaxLength(50) orderCode: string;
  @ApiProperty({ example: '0901234567', description: 'Phone number registered on the booking.' })
  @Phone() @IsString() @IsNotEmpty() @MaxLength(20) phone: string;
}

export class CheckInDto {
  @ApiProperty({ example: 10.7769, minimum: -90, maximum: 90, description: 'Technician GPS latitude; compared with the saved repair address.' })
  @IsNumber() @Min(-90) @Max(90) lat: number;
  @ApiProperty({ example: 106.7009, minimum: -180, maximum: 180, description: 'Technician GPS longitude.' })
  @IsNumber() @Min(-180) @Max(180) lng: number;
  @ApiProperty({ example: 15, minimum: 0, maximum: 100000, description: 'Device-reported GPS accuracy (meters). Inspect result; this input does not guarantee a valid arrival.' })
  @IsNumber() @Min(0) @Max(100000) accuracyMeters: number;
  @ApiPropertyOptional({ type: 'object', additionalProperties: true, description: 'Optional non-secret device metadata.' })
  @IsOptional() @IsObject() deviceInfo?: Record<string, unknown>;
}
export class UpdateLocationDto {
  @IsNumber() @Min(-90) @Max(90) lat: number;
  @IsNumber() @Min(-180) @Max(180) lng: number;
  @IsOptional() @IsNumber() @Min(0) @Max(100000) accuracyMeters?: number;
}
export class EvidenceDto {
  @ApiProperty({ enum: EvidenceType, example: EvidenceType.BEFORE, description: 'before / after / additional; send as multipart field together with image file.' })
  @IsEnum(EvidenceType) type: EvidenceType;
  @ApiPropertyOptional({ maxLength: 2000, description: 'Optional note about this photo evidence.' })
  @IsOptional() @IsString() @MaxLength(2000) note?: string;
  @ApiPropertyOptional({ format: 'date-time', description: 'Optional ISO 8601 capture timestamp, not in the future.' })
  @IsOptional() @IsDateString() capturedAt?: string;
  @ApiPropertyOptional({ type: Boolean, default: false, description: 'BEFORE only: true defers the auto-start attempt for this upload. Upload batch photos sequentially; omit or send false on the final photo to keep automatic repair flow. Does not relax evidence timing or reserve the order state.' })
  @Transform(({ value }) => value === 'true' ? true : value === 'false' ? false : value)
  @IsOptional() @IsBoolean() deferAutoStart?: boolean;
  @ApiPropertyOptional({ format: 'uuid', description: 'Required for part_old / part_new / part_installed / part_receipt: the declared part this photo documents. Rejected for every other type.' })
  @IsOptional() @IsUUID() partDeclarationId?: string;
}
export class CompletionRequestDto {
  @ApiPropertyOptional({ maxLength: 2000, example: 'Đã hoàn tất công việc', description: 'Optional technician note. AFTER evidence and required approvals must exist; this does not mark the order paid.' })
  @IsOptional() @IsString() @MaxLength(2000) completionNote?: string;
}
export class HandoverUpdateRequestDto {
  @ApiProperty({ minLength: 10, maxLength: 1000, example: 'Thiếu tụ điện đã thay', description: 'What is missing or wrong in the declared parts; the technician updates them and hands over again.' })
  @Transform(({ value }) => typeof value === 'string' ? value.trim() : value)
  @IsString({ message: 'Vui lòng nhập nội dung cần thợ cập nhật.' }) @MinLength(10, { message: 'Nội dung cần ít nhất 10 ký tự.' }) @MaxLength(1000, { message: 'Nội dung tối đa 1000 ký tự.' })
  @HasLetterOrDigit({ message: 'Nội dung cần có chữ hoặc số, không chỉ emoji hay ký hiệu.' }) note: string;
}
export class CompletionConfirmationDto {
  @ApiPropertyOptional({ maxLength: 2000, example: 'Đã kiểm tra kết quả sửa chữa', description: 'Optional customer feedback about completed work.' })
  @IsOptional() @IsString() @MaxLength(2000) feedback?: string;
  @ApiPropertyOptional({ example: 5, minimum: 1, maximum: 5, description: 'Optional service rating; not proof of payment.' })
  @IsOptional() @IsInt() @Min(1) @Max(5) rating?: number;
  @ApiPropertyOptional({ format: 'uri', description: 'Optional HTTPS signature URL; no tokens or credentials.' })
  @IsOptional() @IsUrl({ protocols: ['https'], require_protocol: true }) signatureUrl?: string;
}
export class ReasonDto {
  @Transform(({ value }) => typeof value === 'string' ? value.trim() : value)
  @IsString() @IsNotEmpty() @MaxLength(2000) @HasLetterOrDigit({ message: 'Lý do cần có chữ hoặc số, không chỉ emoji hay ký hiệu.' }) reason: string;
}
/** Cancelling one order. A Service Manager may cancel at the customer's request (they called in). */
export class CancelOrderDto extends ReasonDto {
  @IsOptional() @IsBoolean() onBehalfOfCustomer?: boolean;
  @ApiPropertyOptional({ format: 'uuid', nullable: true, description: 'Staff only, required: `activeAssignmentId` of the order the user confirmed; null when it showed no technician. Leaving it out is refused, it is not the same as null.' })
  @IsOptional() @IsUUID() expectedAssignmentId?: string | null;
  @ApiPropertyOptional({ enum: ServiceOrderStatus, description: 'Staff only, required: the order status the user confirmed.' })
  @IsOptional() @IsEnum(ServiceOrderStatus) expectedStatus?: ServiceOrderStatus;
  @ApiPropertyOptional({ pattern: '^[0-9a-f]{64}$', description: 'L02: previewToken from GET cancel-preview. When sent, the cancel is refused with 409 CANCEL_PREVIEW_STALE (nothing written; call cancel-preview again) if what the preview showed has changed.' })
  @IsOptional() @IsString() @Matches(/^[0-9a-f]{64}$/) previewToken?: string;
}
/** Cancelling a whole visit (customer). L02: previewToken from GET visit-groups/:id/cancel-preview. */
export class VisitCancelDto extends ReasonDto {
  @ApiPropertyOptional({ pattern: '^[0-9a-f]{64}$', description: 'When sent, the cancel is refused with 409 CANCEL_PREVIEW_STALE (nothing written; call cancel-preview again) if what the preview showed has changed.' })
  @IsOptional() @IsString() @Matches(/^[0-9a-f]{64}$/) previewToken?: string;
}
export class CashDeclarationDto {
  @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) @Max(999999999999) declaredAmount: number;
  @IsOptional() @IsString() @MaxLength(2000) technicianNotes?: string;
  @IsOptional() @IsUrl({ protocols: ['https'], require_protocol: true }) receiptEvidenceUrl?: string;
}
export class CashConfirmationDto {
  @IsBoolean() agreed: boolean;
  @IsOptional() @IsString() @MaxLength(2000) disputeReason?: string;
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) @Max(999999999999) confirmedAmount?: number;
}
