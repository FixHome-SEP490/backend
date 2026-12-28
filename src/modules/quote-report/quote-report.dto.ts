import { ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { IsBoolean, IsIn, IsInt, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';
import { QUOTE_REPORT_WINDOWS, type QuoteReportWindow } from './quote-report-rules';

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

export class QuoteRefusalReportQueryDto {
  @ApiPropertyOptional({ enum: QUOTE_REPORT_WINDOWS, default: 30 })
  @IsOptional() @Type(() => Number) @IsIn([...QUOTE_REPORT_WINDOWS]) days: QuoteReportWindow = 30;

  @ApiPropertyOptional({ default: 1 })
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(1_000_000) page = 1;

  @ApiPropertyOptional({ default: 20, maximum: 100 })
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) limit = 20;

  @ApiPropertyOptional({ description: 'Only technicians over both thresholds' })
  @IsOptional()
  @Transform(({ value }) => value === true || value === 'true' ? true : value === false || value === 'false' ? false : value)
  @IsBoolean() flaggedOnly?: boolean;

  @ApiPropertyOptional({ description: 'Technicians serving this province (technician_service_areas.province_code)' })
  @IsOptional() @Transform(trim) @IsString() @MaxLength(50) provinceCode?: string;

  @ApiPropertyOptional({ description: 'Technician name, accents ignored' })
  @IsOptional() @Transform(trim) @IsString() @MaxLength(100) search?: string;
}
