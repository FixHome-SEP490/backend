import { Transform, Type } from 'class-transformer';
import { IsBoolean, IsIn, IsInt, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';

export const MATCHING_BUCKETS = ['waiting', 'active_matching', 'exhausted', 'closed_other', 'overdue', 'all'] as const;
export const MATCHING_SORTS = ['attention', 'appointment_asc', 'created_desc'] as const;

export class MatchingQueueQueryDto {
  @IsOptional() @IsIn(MATCHING_BUCKETS) bucket?: (typeof MATCHING_BUCKETS)[number] = 'waiting';
  @IsOptional() @IsIn(['submitted', 'matching', 'matched', 'cancelled', 'closed']) status?: string;
  @IsOptional() @IsIn(['scheduled', 'urgent']) bookingMode?: string;
  @IsOptional() @IsIn(['booking', 'visit_group']) unitType?: string;
  @IsOptional() @Transform(({ value }) => value === true || value === 'true' ? true : value === false || value === 'false' ? false : value) @IsBoolean() overdue?: boolean;
  @IsOptional() @Transform(({ value }) => typeof value === 'string' ? value.trim() : value) @IsString() @MaxLength(100) search?: string;
  @IsOptional() @IsIn(MATCHING_SORTS) sort?: (typeof MATCHING_SORTS)[number] = 'attention';
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(1_000_000) page = 1;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) pageSize = 20;
}
