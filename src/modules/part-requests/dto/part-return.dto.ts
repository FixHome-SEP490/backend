import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

export class PartReturnDto {
  @IsInt() @Min(1) @Max(100)
  quantity: number;

  @IsInt() @Min(0) @Max(Number.MAX_SAFE_INTEGER)
  expectedVersion: number;

  @IsString() @Length(8, 128) @Matches(/^[A-Za-z0-9._:-]+$/)
  idempotencyKey: string;
}

/** observedQty counts only undamaged, acceptable units; this command accepts none. */
export class PartReturnDiscrepancyDto {
  @IsInt() @Min(1) @Max(100)
  declaredQty: number;

  @IsInt() @Min(0) @Max(100)
  observedQty: number;

  @IsInt() @Min(0) @Max(Number.MAX_SAFE_INTEGER)
  expectedVersion: number;

  @IsString() @Length(8, 128) @Matches(/^[A-Za-z0-9._:-]+$/)
  idempotencyKey: string;

  @IsString() @Length(5, 300) @Matches(/\S/)
  reason: string;
}

export class SubmitPartReturnRequestDto {
  @IsUUID('all')
  partRequestId: string;

  @IsUUID('all')
  partRequestItemId: string;

  @IsInt() @Min(1) @Max(100)
  quantity: number;

  @IsOptional() @IsIn(['GOOD', 'SCRATCHED', 'DAMAGED'])
  condition?: 'GOOD' | 'SCRATCHED' | 'DAMAGED';

  @IsOptional() @IsString() @MaxLength(500)
  note?: string;

  @IsOptional() @IsArray() @ArrayMaxSize(10)
  @IsString({ each: true }) @IsNotEmpty({ each: true }) @MaxLength(1000, { each: true })
  evidenceUrls?: string[];

  @IsString() @Length(8, 128) @Matches(/^[A-Za-z0-9._:-]+$/)
  idempotencyKey: string;
}

export class ReviewPartReturnRequestDto {
  @IsInt() @Min(0) @Max(100)
  acceptedQty: number;

  @IsOptional() @IsIn(['GOOD', 'SCRATCHED', 'DAMAGED'])
  condition?: 'GOOD' | 'SCRATCHED' | 'DAMAGED';

  @IsOptional() @IsString() @MaxLength(500)
  rejectionReason?: string;

  @IsOptional() @IsString() @MaxLength(500)
  reviewNote?: string;

  @IsOptional() @IsArray() @ArrayMaxSize(10)
  @IsString({ each: true }) @IsNotEmpty({ each: true }) @MaxLength(1000, { each: true })
  evidenceUrls?: string[];
}

export class ListPartReturnRequestsQueryDto {
  @IsOptional() @IsIn(['PENDING', 'ACCEPTED', 'PARTIALLY_ACCEPTED', 'REJECTED', 'ALL'])
  status?: 'PENDING' | 'ACCEPTED' | 'PARTIALLY_ACCEPTED' | 'REJECTED' | 'ALL' = 'ALL';

  @IsOptional() @IsUUID('all')
  warehouseId?: string;

  @IsOptional() @IsUUID('all')
  orderId?: string;

  @IsOptional() @IsUUID('all')
  technicianId?: string;

  @IsOptional() @IsString() @MaxLength(120)
  search?: string;

  @IsOptional() @Type(() => Number) @IsInt() @Min(1)
  page?: number = 1;

  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100)
  pageSize?: number = 20;
}

export class CompensateCustodyDto {
  @IsInt() @Min(1) @Max(100)
  quantity: number;

  @IsInt() @Min(0) @Max(Number.MAX_SAFE_INTEGER)
  expectedVersion: number;

  @IsString() @Length(8, 128) @Matches(/^[A-Za-z0-9._:-]+$/)
  idempotencyKey: string;

  @IsIn(['COMPENSATED_EXTERNAL', 'WRITTEN_OFF'])
  resolutionType: 'COMPENSATED_EXTERNAL' | 'WRITTEN_OFF';

  @IsString() @Length(5, 500) @Matches(/\S/)
  reason: string;

  @IsOptional() @IsArray() @ArrayMaxSize(10)
  @IsString({ each: true }) @IsNotEmpty({ each: true }) @MaxLength(1000, { each: true })
  evidenceUrls?: string[];
}

export class ListPartReturnViolationsQueryDto {
  @IsOptional() @IsIn(['OPEN', 'RESOLVED', 'WAIVED', 'ALL'])
  status?: 'OPEN' | 'RESOLVED' | 'WAIVED' | 'ALL' = 'ALL';

  @IsOptional() @IsUUID('all')
  technicianId?: string;

  @IsOptional() @IsString() @MaxLength(120)
  search?: string;

  @IsOptional() @Type(() => Number) @IsInt() @Min(1)
  page?: number = 1;

  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100)
  pageSize?: number = 20;
}

export class ResolvePartReturnViolationDto {
  @IsIn(['COMPENSATED_EXTERNAL', 'WRITTEN_OFF', 'WAIVED'])
  resolutionType: 'COMPENSATED_EXTERNAL' | 'WRITTEN_OFF' | 'WAIVED';

  @IsString() @Length(5, 500) @Matches(/\S/)
  reason: string;

  @IsOptional() @IsArray() @ArrayMaxSize(10)
  @IsString({ each: true }) @IsNotEmpty({ each: true }) @MaxLength(1000, { each: true })
  evidenceUrls?: string[];

  @IsString() @Length(8, 128) @Matches(/^[A-Za-z0-9._:-]+$/)
  idempotencyKey: string;
}
