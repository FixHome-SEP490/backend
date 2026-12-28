import { applyDecorators } from '@nestjs/common';
import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsISO8601, IsOptional, IsString, MaxLength } from 'class-validator';
import { NoUnsafeText } from '../validation/text.validators';

/**
 * FINAL F09: fields the review queues share. `dateFrom`/`dateTo` are ISO instants (Web sends 00:00 Vietnam time); the
 * lower bound is inclusive (>=), the upper exclusive (<). Nothing sent: the list is as before.
 */
export const QueueSearchField = () => applyDecorators(
  ApiPropertyOptional({ description: 'Tên (không phân biệt dấu), email hoặc số điện thoại' }),
  IsOptional(), IsString(), MaxLength(100), NoUnsafeText(),
);

export const QueueDateField = (bound: 'from' | 'to') => applyDecorators(
  ApiPropertyOptional({ description: bound === 'from' ? 'ISO 8601 instant, inclusive lower bound (>=)' : 'ISO 8601 instant, exclusive upper bound (<)' }),
  IsOptional(), IsISO8601({ strict: true }),
);
