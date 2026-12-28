import { Transform } from 'class-transformer';
import { IsBoolean, IsEnum, IsIn, IsOptional, IsUUID, MaxLength } from 'class-validator';
import { ApiPropertyOptional } from '@nestjs/swagger';
import { PaginationDto } from '../../../shared/dto';
import { SupportCaseStatus, SupportCaseType } from '../../../shared/enums';
import { SUPPORT_CASE_MAX_SEARCH_LENGTH } from '../support-case.constants';
import { SUPPORT_GENERAL_CATEGORIES, type SupportCaseScopeView, type SupportGeneralCategory } from '../support-case-scope';
import { SUPPORT_SCOPE_FILTERS } from './scoped-support-case.dto';
import { IsCanonicalUuid } from '../../../shared/validation/uuid.validators';

const trimString = ({ value }: { value: unknown }): unknown =>
  typeof value === 'string' ? value.trim() : value;

const queryFlag = ({ value }: { value: unknown }): unknown => {
  if (value === 'true' || value === '1') return true;
  if (value === 'false' || value === '0') return false;
  return value;
};

export const SUPPORT_CASE_STATUS_GROUPS = ['closed'] as const;
export type SupportCaseStatusGroup = (typeof SUPPORT_CASE_STATUS_GROUPS)[number];

export class QuerySupportCasesDto extends PaginationDto {
  @ApiPropertyOptional({ enum: SupportCaseType })
  @IsOptional()
  @IsEnum(SupportCaseType)
  caseType?: SupportCaseType;

  @ApiPropertyOptional({ description: 'Include only technician replacement cases or customer stop/replace requests' })
  @IsOptional()
  @Transform(queryFlag)
  @IsBoolean()
  stopOrReplace?: boolean;

  @ApiPropertyOptional({ description: 'Only cases with no assigned manager' })
  @IsOptional()
  @Transform(queryFlag)
  @IsBoolean()
  unassigned?: boolean;

  @ApiPropertyOptional({ description: 'Only open or in-review cases past their response deadline' })
  @IsOptional()
  @Transform(queryFlag)
  @IsBoolean()
  overdue?: boolean;

  @ApiPropertyOptional({
    description: 'V4b: only the cases that are the signed-in service manager\'s work now (the work-summary counter, same rule). Service manager with support:resolve only; "false" or absent keeps the full list.',
  })
  @IsOptional()
  @Transform(queryFlag)
  @IsBoolean()
  actionable?: boolean;

  @ApiPropertyOptional({ enum: SupportCaseStatus })
  @IsOptional()
  @IsEnum(SupportCaseStatus)
  status?: SupportCaseStatus;

  @ApiPropertyOptional({ enum: SUPPORT_CASE_STATUS_GROUPS, description: 'closed = resolved + rejected (the "Đã đóng" card). Not together with status: 400.' })
  @IsOptional()
  @IsIn(SUPPORT_CASE_STATUS_GROUPS)
  statusGroup?: SupportCaseStatusGroup;

  @ApiPropertyOptional({ enum: SUPPORT_SCOPE_FILTERS, description: 'ORDER = every order-flow case, GENERAL = help with no order, HISTORICAL_APPEAL = appeal of a cancelled order; same values as the scope of each row' })
  @IsOptional()
  @IsIn(SUPPORT_SCOPE_FILTERS)
  scope?: SupportCaseScopeView;

  @ApiPropertyOptional({ enum: SUPPORT_GENERAL_CATEGORIES, description: 'Topic of a general case; only GENERAL cases carry one' })
  @IsOptional()
  @IsIn(SUPPORT_GENERAL_CATEGORIES)
  category?: SupportGeneralCategory;

  @ApiPropertyOptional({ format: 'uuid', nullable: true })
  @IsOptional()
  @IsUUID('4')
  bookingId?: string;

  @ApiPropertyOptional({ format: 'uuid', nullable: true })
  @IsOptional()
  @IsUUID('4')
  serviceOrderId?: string;

  @ApiPropertyOptional({ format: 'uuid', nullable: true })
  @IsOptional()
  @IsCanonicalUuid()
  assignedManagerId?: string;

  @ApiPropertyOptional({ enum: ['newest', 'priority'], default: 'newest' })
  @IsOptional()
  @IsIn(['newest', 'priority'])
  sort?: 'newest' | 'priority';

  @ApiPropertyOptional({
    maxLength: 64,
    description: 'Exact lookup across all pages: the full case id (or full service order id), the 8-character case code (#ABCD1234, the "#" is optional) or the exact service order code (case-insensitive). Combines with the other filters.',
  })
  @IsOptional()
  @Transform(trimString)
  @MaxLength(64)
  code?: string;

  @ApiPropertyOptional({ maxLength: SUPPORT_CASE_MAX_SEARCH_LENGTH })
  @IsOptional()
  @Transform(trimString)
  @MaxLength(SUPPORT_CASE_MAX_SEARCH_LENGTH)
  search?: string;
}
