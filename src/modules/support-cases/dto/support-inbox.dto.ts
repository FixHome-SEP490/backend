import { Transform, Type } from 'class-transformer';
import { IsBoolean, IsEnum, IsIn, IsInt, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';
import { ApiPropertyOptional } from '@nestjs/swagger';
import { SupportCaseStatus } from '../../../shared/enums';

export const SUPPORT_INBOX_MAX_LIMIT = 50;
export const SUPPORT_INBOX_MAX_Q = 100;
export const SUPPORT_INBOX_ASSIGNEES = ['ALL', 'MINE', 'UNASSIGNED'] as const;
export const SUPPORT_INBOX_CHANNELS = ['CUSTOMER', 'TECHNICIAN'] as const;
export type SupportInboxAssignee = (typeof SUPPORT_INBOX_ASSIGNEES)[number];
export type SupportInboxChannel = (typeof SUPPORT_INBOX_CHANNELS)[number];

const upper = ({ value }: { value: unknown }): unknown => (typeof value === 'string' ? value.trim().toUpperCase() : value);
const flag = ({ value }: { value: unknown }): unknown => {
  if (value === 'true' || value === '1') return true;
  if (value === 'false' || value === '0') return false;
  return value;
};

/** V4 B1: one row per (case, channel) thread that has at least one message. A wrong value is a 400, never dropped. */
export class SupportInboxQueryDto {
  @ApiPropertyOptional({ default: 1, minimum: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(1_000_000)
  page: number = 1;

  @ApiPropertyOptional({ default: 20, minimum: 1, maximum: SUPPORT_INBOX_MAX_LIMIT })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(SUPPORT_INBOX_MAX_LIMIT)
  limit: number = 20;

  @ApiPropertyOptional({ default: false, description: 'Only threads with messages from the other side not yet read by you' })
  @IsOptional()
  @Transform(flag)
  @IsBoolean()
  unreadOnly: boolean = false;

  @ApiPropertyOptional({ enum: SUPPORT_INBOX_ASSIGNEES, default: 'ALL' })
  @IsOptional()
  @Transform(upper)
  @IsIn(SUPPORT_INBOX_ASSIGNEES)
  assignee: SupportInboxAssignee = 'ALL';

  @ApiPropertyOptional({ enum: SUPPORT_INBOX_CHANNELS, description: 'customer or technician thread (case-insensitive)' })
  @IsOptional()
  @Transform(upper)
  @IsIn(SUPPORT_INBOX_CHANNELS)
  channel?: SupportInboxChannel;

  @ApiPropertyOptional({ enum: SupportCaseStatus })
  @IsOptional()
  @IsEnum(SupportCaseStatus)
  status?: SupportCaseStatus;

  @ApiPropertyOptional({
    maxLength: SUPPORT_INBOX_MAX_Q,
    description: 'Name of the customer or technician (when you may read people), exact order code (when you may read orders), '
      + '8-character case code or full case id. Not a phone search.',
  })
  @IsOptional()
  @IsString()
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value))
  @MaxLength(SUPPORT_INBOX_MAX_Q)
  q?: string;
}
