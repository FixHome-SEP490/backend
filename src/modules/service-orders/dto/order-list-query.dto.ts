import { ArrayMaxSize, IsArray, IsBoolean, IsEnum, IsIn, IsOptional, IsString, MaxLength, ValidateBy, buildMessage } from 'class-validator';
import { Transform } from 'class-transformer';
import { CsvToArray } from '../../../shared/utils/list-search';
import { ApiProperty, ApiPropertyOptional, OmitType } from '@nestjs/swagger';
import { PHONE_LOOKUP_MATCHES, type PhoneLookupMatch } from '../order-phone-lookup';
import { PageSizeQueryDto } from '../../../shared/dto/page-size-query.dto';
import { CancelActor, ServiceOrderStatus } from '../../../shared/enums';
import { REPAIR_STAGES, type RepairStage } from '../../../shared/utils/customer-activity-stage';
import { IsCanonicalUuid } from '../../../shared/validation/uuid.validators';

export const ORDER_BOARD_DATE_FIELDS = ['createdAt', 'scheduledAt'] as const;
export type OrderBoardDateField = (typeof ORDER_BOARD_DATE_FIELDS)[number];

const ICT_CALENDAR_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Strict Gregorian calendar check for YYYY-MM-DD ICT date inputs (rejects e.g. 2026-02-29, 0000-01-01). */
export function isValidIctCalendarDate(value: unknown): value is string {
  if (typeof value !== 'string' || !ICT_CALENDAR_DATE_RE.test(value)) return false;
  const [year, month, day] = value.split('-').map(Number);
  if (year < 1) return false;
  const probe = new Date(0);
  probe.setUTCHours(0, 0, 0, 0);
  probe.setUTCFullYear(year, month - 1, day);
  return probe.getUTCFullYear() === year && probe.getUTCMonth() === month - 1 && probe.getUTCDate() === day;
}

function IsIctCalendarDate(): PropertyDecorator {
  return ValidateBy({
    name: 'isIctCalendarDate',
    validator: {
      validate: (value) => isValidIctCalendarDate(value),
      defaultMessage: buildMessage((prefix) => `${prefix}$property must be a valid YYYY-MM-DD ICT calendar date`),
    },
  });
}

function IsNotBeforeDateFrom(): PropertyDecorator {
  return ValidateBy({
    name: 'isNotBeforeDateFrom',
    validator: {
      validate: (value, args) => {
        const from = (args?.object as { dateFrom?: unknown } | undefined)?.dateFrom;
        if (!isValidIctCalendarDate(from) || !isValidIctCalendarDate(value)) return true;
        return from <= value;
      },
      defaultMessage: buildMessage((prefix) => `${prefix}dateTo must not be before dateFrom`),
    },
  });
}

export class OrderListQueryDto extends PageSizeQueryDto {
  @ApiPropertyOptional({ enum: ServiceOrderStatus })
  @IsOptional()
  @IsEnum(ServiceOrderStatus)
  status?: ServiceOrderStatus;

  @ApiPropertyOptional({ description: 'Several states at once, comma separated (e.g. accepted,en_route)' })
  @IsOptional()
  @CsvToArray()
  @IsArray()
  @ArrayMaxSize(10)
  @IsEnum(ServiceOrderStatus, { each: true })
  statuses?: ServiceOrderStatus[];

  @ApiPropertyOptional({ enum: REPAIR_STAGES, description: 'Customer list only: in_progress (a technician holds the order), completed, cancelled' })
  @IsOptional()
  @IsIn(REPAIR_STAGES)
  stage?: RepairStage;

  @ApiPropertyOptional({ description: 'Order code, service, customer or technician name contains (accents ignored)' })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  search?: string;
}

/** Customer and technician personal list opt-in; the staff board keeps the legacy result set. */
export class MyOrderListQueryDto extends OrderListQueryDto {
  @ApiPropertyOptional({ description: 'Exclude service orders that belong to a multi-device visit', default: false })
  @IsOptional()
  @Transform(({ value }) => (value === 'true' ? true : value === 'false' ? false : value))
  @IsBoolean()
  excludeVisitGroups?: boolean;
}

export class OrderBoardQueryDto extends OrderListQueryDto {
  @ApiPropertyOptional({ format: 'uuid', description: 'Filter by booked service ID (canonical UUID)' })
  @IsOptional()
  @IsCanonicalUuid()
  serviceId?: string;

  @ApiPropertyOptional({
    enum: ORDER_BOARD_DATE_FIELDS,
    default: 'createdAt',
    description: 'Timestamp field used by dateFrom/dateTo. Filtering scheduledAt excludes orders without a scheduledAt value.',
  })
  @IsOptional()
  @IsIn(ORDER_BOARD_DATE_FIELDS)
  dateField: OrderBoardDateField = 'createdAt';

  @ApiPropertyOptional({ example: '2026-12-10', description: 'Inclusive start calendar day in Asia/Ho_Chi_Minh (YYYY-MM-DD)' })
  @IsOptional()
  @IsIctCalendarDate()
  dateFrom?: string;

  @ApiPropertyOptional({ example: '2026-12-12', description: 'Inclusive end calendar day in Asia/Ho_Chi_Minh (YYYY-MM-DD)' })
  @IsOptional()
  @IsIctCalendarDate()
  @IsNotBeforeDateFrom()
  dateTo?: string;
}

/** Only /service-orders/my accepts this opt-in; repair-history keeps its terminal contract. */
export class MyOrdersQueryDto extends MyOrderListQueryDto {
  @ApiPropertyOptional({ enum: ['withdrawn'], description: 'Technician only: own inactive assignments, including visit-group children. PII-free summaries; cannot combine with status, stage or excludeVisitGroups=true. Search matches order code only.' })
  @IsOptional()
  @IsIn(['withdrawn'])
  history?: 'withdrawn';
}

/** L02: the cancellations page's mini-card filters; meta.counts always covers the whole list. */
export class CancellationListQueryDto extends PageSizeQueryDto {
  @ApiPropertyOptional({ enum: CancelActor, description: 'Only cancellations by this actor.' })
  @IsOptional()
  @IsEnum(CancelActor)
  actor?: CancelActor;

  @ApiPropertyOptional({ description: 'Only cancellations not reviewed yet that are eligible for a Priority Boost (boostEligible).', default: false })
  @IsOptional()
  @Transform(({ value }) => (value === 'true' ? true : value === 'false' ? false : value))
  @IsBoolean()
  boostPending?: boolean;
}

export class StrikeListQueryDto extends PageSizeQueryDto {
  @ApiPropertyOptional({ format: 'uuid' })
  @IsOptional()
  @IsCanonicalUuid()
  userId?: string;
}

/**
 * V4 B2: exact phone lookup on the staff board (POST body, so the number never sits in a URL or access log).
 * Same filters and paging as the board; text search stays on GET /service-orders/board.
 */
export class OrderPhoneLookupDto extends OmitType(OrderBoardQueryDto, ['search', 'stage'] as const) {
  @ApiProperty({ description: 'One whole Vietnamese phone number: 0…, +84… or 84…, spaces, dots, dashes and brackets allowed' })
  @IsString()
  @MaxLength(32)
  phone!: string;

  @ApiPropertyOptional({ enum: PHONE_LOOKUP_MATCHES, default: 'BOTH' })
  @IsOptional()
  @IsIn(PHONE_LOOKUP_MATCHES)
  match: PhoneLookupMatch = 'BOTH';
}
