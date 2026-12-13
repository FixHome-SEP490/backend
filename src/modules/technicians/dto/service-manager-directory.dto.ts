import { Transform, Type } from 'class-transformer';
import { IsEnum, IsIn, IsInt, IsOptional, IsString, Matches, Max, MaxLength, Min } from 'class-validator';
import { AccountStatus, VerificationStatus } from '../../../shared/enums';

export type TechnicianDirectorySort = 'name_asc' | 'rating_desc' | 'orders_desc' | 'created_desc';
export type CustomerDirectorySort = 'created_desc' | 'name_asc';
export type DirectoryAvailability = 'receiving' | 'paused' | 'off_hours' | 'time_off' | 'no_schedule';
export type DirectoryIdentityStatus = 'verified' | 'pending' | 'rejected' | 'none';

function trimQuery(value: unknown): unknown {
  return typeof value === 'string' ? value.trim() : value;
}

export class TechnicianDirectoryQueryDto {
  @IsOptional()
  @Transform(({ value }) => trimQuery(value))
  @IsString()
  @MaxLength(100)
  search?: string;

  @IsOptional()
  @IsEnum(VerificationStatus)
  verificationStatus?: VerificationStatus;

  @IsOptional()
  @IsIn(['receiving', 'paused', 'off_hours', 'time_off', 'no_schedule'])
  availability?: DirectoryAvailability;

  @IsOptional()
  @Transform(({ value }) => trimQuery(value))
  @IsString()
  @MaxLength(100)
  serviceCode?: string;

  @IsOptional()
  @Transform(({ value }) => trimQuery(value))
  @IsString()
  @MaxLength(50)
  provinceCode?: string;

  @IsOptional()
  @IsIn(['name_asc', 'rating_desc', 'orders_desc', 'created_desc'])
  sort: TechnicianDirectorySort = 'name_asc';

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(1_000_000)
  page = 1;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  pageSize = 20;
}

export class CustomerDirectoryQueryDto {
  @IsOptional()
  @Transform(({ value }) => trimQuery(value))
  @IsString()
  @MaxLength(100)
  search?: string;

  @IsOptional()
  @IsEnum(AccountStatus)
  status?: AccountStatus;

  @IsOptional()
  @IsIn(['verified', 'pending', 'rejected', 'none'])
  identityStatus?: DirectoryIdentityStatus;

  @IsOptional()
  @IsIn(['created_desc', 'name_asc'])
  sort: CustomerDirectorySort = 'created_desc';

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(1_000_000)
  page = 1;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  pageSize = 20;
}

export class TechnicianScheduleQueryDto {
  @IsOptional()
  @Transform(({ value }) => trimQuery(value))
  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  fromDate?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(14)
  days = 7;
}
