import { Transform } from 'class-transformer';
import { IsBoolean, IsIn, IsOptional, IsString, IsUUID, MaxLength, MinLength } from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { SUPPORT_CASE_MAX_DESCRIPTION_LENGTH, SUPPORT_CASE_MAX_REASON_LENGTH } from '../support-case.constants';
import {
  MANAGER_OPENABLE_CASE_TYPES,
  SUPPORT_CASE_CONTACT_SOURCES,
  type ManagerOpenableCaseType,
  type SupportCaseContactSource,
} from '../manager-intake.constants';

const trimString = ({ value }: { value: unknown }): unknown => (typeof value === 'string' ? value.trim() : value);

/** Service manager: open or reuse a support case from one order (QD-01). */
export class OpenCaseFromOrderDto {
  @ApiProperty({ format: 'uuid', description: 'Generated once per form; send the same value again on retry' })
  @IsUUID('4')
  requestId: string;

  @ApiProperty({ format: 'uuid' })
  @IsUUID('4')
  serviceOrderId: string;

  @ApiProperty({ enum: MANAGER_OPENABLE_CASE_TYPES })
  @IsIn(MANAGER_OPENABLE_CASE_TYPES)
  caseType: ManagerOpenableCaseType;

  @ApiProperty({ enum: SUPPORT_CASE_CONTACT_SOURCES })
  @IsIn(SUPPORT_CASE_CONTACT_SOURCES)
  contactSource: SupportCaseContactSource;

  @ApiProperty({ minLength: 10, maxLength: SUPPORT_CASE_MAX_REASON_LENGTH })
  @IsString()
  @Transform(trimString)
  @MinLength(10)
  @MaxLength(SUPPORT_CASE_MAX_REASON_LENGTH)
  reason: string;

  @ApiPropertyOptional({ maxLength: SUPPORT_CASE_MAX_DESCRIPTION_LENGTH })
  @IsOptional()
  @IsString()
  @Transform(trimString)
  @MaxLength(SUPPORT_CASE_MAX_DESCRIPTION_LENGTH)
  description?: string;

  @ApiPropertyOptional({ default: false })
  @IsOptional()
  @IsBoolean()
  isUrgent?: boolean;
}
