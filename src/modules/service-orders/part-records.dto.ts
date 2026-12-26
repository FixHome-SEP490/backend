// src/modules/service-orders/part-records.dto.ts
import { Transform } from 'class-transformer';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, IsDateString, IsEnum, IsInt, IsNotEmpty, IsOptional, IsString, IsUUID, Max, MaxLength, Min } from 'class-validator';
import { EvidenceType, OldPartDisposition, PartDeclarationSource } from '../../shared/enums';
import { HasLetterOrDigitIfFilled, NoUnsafeText } from '../../shared/validation/text.validators';

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

export class PatchPartDeclarationDto {
  @ApiPropertyOptional({ maxLength: 120, nullable: true }) @Transform(trim) @IsOptional() @IsString() @MaxLength(120, { message: 'Số serial tối đa 120 ký tự.' }) @NoUnsafeText({ message: 'Số serial không được chứa ký tự điều khiển hay ký tự vô hình.' }) @HasLetterOrDigitIfFilled({ message: 'Số serial cần có chữ hoặc số, không chỉ emoji hay ký hiệu.' }) serial?: string | null;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() noSerial?: boolean;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() noOldPart?: boolean;
  @ApiPropertyOptional({ maxLength: 500, nullable: true }) @Transform(trim) @IsOptional() @IsString() @MaxLength(500, { message: 'Lý do tối đa 500 ký tự.' }) @HasLetterOrDigitIfFilled({ message: 'Lý do cần có chữ hoặc số, không chỉ emoji hay ký hiệu.' }) noOldPartReason?: string | null;
  @ApiPropertyOptional({ enum: OldPartDisposition, nullable: true }) @IsOptional() @IsEnum(OldPartDisposition) oldPartDisposition?: OldPartDisposition | null;
  @ApiPropertyOptional({ minimum: 0, maximum: 999999999, nullable: true }) @IsOptional() @IsInt() @Min(0) @Max(999999999) receiptAmountVnd?: number | null;
}

export class NotUsedPartDto {
  @ApiProperty({ maxLength: 500 }) @Transform(trim) @IsString() @IsNotEmpty({ message: 'Vui lòng nhập lý do.' }) @MaxLength(500, { message: 'Lý do tối đa 500 ký tự.' }) @HasLetterOrDigitIfFilled({ message: 'Lý do cần có chữ hoặc số, không chỉ emoji hay ký hiệu.' }) reason: string;
}

export class CustomerPaidPartsDto {
  @ApiProperty({ minimum: 0, maximum: 999999999, description: 'Legacy: before 21/12/2026 the customer paid parts to the technician directly. No longer used for new orders.' })
  @IsInt() @Min(0) @Max(999999999) amountVnd: number;
}

/** Starts the record of the part that replaces an installed one during a warranty visit. */
export class CreatePartReplacementDto {
  @ApiProperty({ description: 'The installed part record being replaced' }) @IsUUID() replacesId: string;
  @ApiPropertyOptional({ maxLength: 200 }) @Transform(trim) @IsOptional() @IsString() @IsNotEmpty() @MaxLength(200) name?: string;
  @ApiPropertyOptional({ maxLength: 200, nullable: true }) @Transform(trim) @IsOptional() @IsString() @MaxLength(200) brandModel?: string | null;
  @ApiPropertyOptional({ minimum: 1, maximum: 100 }) @IsOptional() @IsInt() @Min(1) @Max(100) quantity?: number;
  @ApiPropertyOptional({ enum: PartDeclarationSource }) @IsOptional() @IsEnum(PartDeclarationSource) source?: PartDeclarationSource;
  @ApiPropertyOptional({ minimum: 0, maximum: 999999999 }) @IsOptional() @IsInt() @Min(0) @Max(999999999) referencePriceVnd?: number;
  @ApiPropertyOptional({ minimum: 0, maximum: 3650, description: 'Số ngày thợ bảo hành linh kiện thay thế (0 nếu không). Bắt buộc với linh kiện không phải của khách.' })
  @IsOptional() @IsInt() @Min(0) @Max(3650) warrantyDays?: number;
}

export class PartReplacementPhotoDto {
  @ApiProperty({ enum: [EvidenceType.PART_OLD, EvidenceType.PART_NEW, EvidenceType.PART_INSTALLED] })
  @IsEnum(EvidenceType) type: EvidenceType;
  @ApiPropertyOptional({ format: 'date-time' }) @IsOptional() @IsDateString() capturedAt?: string;
}
