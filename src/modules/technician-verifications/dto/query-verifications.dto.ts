// src/modules/technician-verifications/dto/query-verifications.dto.ts
import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsEnum, IsOptional } from 'class-validator';
import { PaginationDto } from '../../../shared/dto';
import { QueueDateField, QueueSearchField } from '../../../shared/dto/queue-filter.dto';
import { VerificationStatus } from '../../../shared/enums';

export class QueryVerificationsDto extends PaginationDto {
  @ApiPropertyOptional({
    enum: VerificationStatus,
    description: 'Filter by verification status (PENDING, VERIFIED, REJECTED)',
  })
  @IsOptional()
  @IsEnum(VerificationStatus)
  status?: VerificationStatus;

  @QueueSearchField()
  search?: string;

  @QueueDateField('from')
  dateFrom?: string;

  @QueueDateField('to')
  dateTo?: string;
}
