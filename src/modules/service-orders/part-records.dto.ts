// src/modules/service-orders/part-records.dto.ts
import { Transform } from 'class-transformer';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, IsEnum, IsInt, IsNotEmpty, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';
import { OldPartDisposition } from '../../shared/enums';

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

export class PatchPartDeclarationDto {
  @ApiPropertyOptional({ maxLength: 120, nullable: true }) @Transform(trim) @IsOptional() @IsString() @MaxLength(120) serial?: string | null;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() noSerial?: boolean;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() noOldPart?: boolean;
  @ApiPropertyOptional({ maxLength: 500, nullable: true }) @Transform(trim) @IsOptional() @IsString() @MaxLength(500) noOldPartReason?: string | null;
  @ApiPropertyOptional({ enum: OldPartDisposition, nullable: true }) @IsOptional() @IsEnum(OldPartDisposition) oldPartDisposition?: OldPartDisposition | null;
  @ApiPropertyOptional({ minimum: 0, maximum: 999999999, nullable: true }) @IsOptional() @IsInt() @Min(0) @Max(999999999) receiptAmountVnd?: number | null;
}

export class NotUsedPartDto {
  @ApiProperty({ maxLength: 500 }) @Transform(trim) @IsString() @IsNotEmpty() @MaxLength(500) reason: string;
}

export class CustomerPaidPartsDto {
  @ApiProperty({ minimum: 0, maximum: 999999999, description: 'VND the customer paid the technician directly for parts.' })
  @IsInt() @Min(0) @Max(999999999) amountVnd: number;
}
