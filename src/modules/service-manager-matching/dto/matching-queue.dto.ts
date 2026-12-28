import { OmitType } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { IsBoolean, IsIn, IsInt, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';

/** `high_risk`: units of a customer labelled high risk whose invitations were refused or expired often enough (CUSTOMER_RISK_RULES). */
export const MATCHING_BUCKETS = ['waiting', 'active_matching', 'exhausted', 'closed_other', 'overdue', 'high_risk', 'all'] as const;
export type MatchingBucket = (typeof MATCHING_BUCKETS)[number];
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

/** L07(c) F5: the queue filters without bucket, sort or paging; the counts cover every bucket at once. */
export class MatchingQueueCountsQueryDto extends OmitType(MatchingQueueQueryDto, ['bucket', 'sort', 'page', 'pageSize'] as const) {}
