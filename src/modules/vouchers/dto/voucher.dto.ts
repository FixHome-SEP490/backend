import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsDateString,
  IsEnum,
  IsInt,
  IsOptional,
  IsIn,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { PageLimitQueryDto } from '../../../shared/dto/page-size-query.dto';
import { VoucherDiscount, VoucherKind } from '../voucher.types';

/** Most customers one grant request may carry. */
export const MAX_GRANT_BATCH = 50;

export class VoucherCampaignTermsDto {
  @ApiProperty() @Matches(/^[A-Z0-9_-]{3,40}$/) code: string;
  /** Tên hiện cho khách: chữ, số và dấu thường gặp; không emoji hay thẻ HTML (QA 22/11/2026). */
  @ApiProperty() @IsString() @MinLength(1) @MaxLength(120)
  @Matches(/^[\p{L}\p{M}\p{N}][\p{L}\p{M}\p{N} ,./'’()#&:;%!+_-]*$/u, { message: 'Tên chiến dịch chỉ gồm chữ, số và dấu thường gặp, không emoji hay thẻ HTML.' })
  name: string;
  @ApiProperty({ enum: VoucherKind }) @IsEnum(VoucherKind) kind: VoucherKind;
  @ApiPropertyOptional({ default: false, description: 'Tự cấp bù cho sự cố sửa chữa đã xác minh; chỉ PERSONAL' })
  @ValidateIf((_, value) => value !== undefined)
  @IsBoolean()
  autoCompensation?: boolean;
  @ApiProperty({ enum: VoucherDiscount })
  @IsEnum(VoucherDiscount)
  discount: VoucherDiscount;
  @ApiProperty() @IsInt() @Min(1) @Max(2147483647) value: number;
  @ApiPropertyOptional({ nullable: true })
  @ValidateIf((_, v) => v !== undefined && v !== null)
  @IsInt()
  @Min(1)
  @Max(2147483647)
  capVnd?: number | null;
  @ApiProperty() @IsInt() @Min(0) @Max(2147483647) minimumVnd: number;
  @ApiProperty({ type: [String] })
  @IsArray()
  @ArrayMaxSize(100)
  @ArrayUnique()
  @IsUUID('4', { each: true })
  categoryIds: string[];
  @ApiProperty({ type: [String] })
  @IsArray()
  @ArrayMaxSize(100)
  @ArrayUnique()
  @IsUUID('4', { each: true })
  serviceIds: string[];
  @ApiProperty() @IsDateString({ strict: true }) startsAt: string;
  @ApiProperty() @IsDateString({ strict: true }) endsAt: string;
  @ApiProperty({ example: 100 })
  @IsInt()
  @Min(1)
  @Max(2147483647)
  quota: number;
  @ApiPropertyOptional({ minimum: 1, maximum: 100, default: 1, description: 'Số lần mỗi khách được dùng mã chung này (1 = một lần)' })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(100)
  perCustomerLimit?: number;
}
export class VoucherCampaignStatusDto {
  @ApiProperty() @IsBoolean() active: boolean;
}
export class CreateVoucherCampaignDto extends VoucherCampaignTermsDto {
  @ApiPropertyOptional({ description: 'UUID v4 ổn định khi gửi lại yêu cầu tạo' })
  @ValidateIf((_, value) => value !== undefined)
  @IsUUID('4') commandId?: string;
}
export class VoucherCampaignCommandDto {
  @ApiProperty() @IsInt() @Min(1) @Max(2147483646) version: number;
  @ApiProperty() @IsUUID('4') commandId: string;
}
// Full replacement of draft conditions; omitted fields are not silently retained.
export class UpdateVoucherCampaignDto extends VoucherCampaignTermsDto {
  @ApiProperty() @IsInt() @Min(1) @Max(2147483646) version: number;
  @ApiProperty() @IsUUID('4') commandId: string;
}
export class VoucherCampaignLifecycleDto extends VoucherCampaignCommandDto {
  @ApiProperty({ enum: ['PUBLISHED', 'PAUSED', 'ARCHIVED'] })
  @IsIn(['PUBLISHED', 'PAUSED', 'ARCHIVED'])
  status: 'PUBLISHED' | 'PAUSED' | 'ARCHIVED';
}
export class ClaimVoucherDto {
  @ApiProperty() @Matches(/^[A-Z0-9_-]{3,40}$/) code: string;
}
export class ApplyVoucherDto {
  @ApiProperty() @IsUUID('4') claimId: string;
  @ApiProperty() @IsUUID('4') scopeId: string;
  @ApiProperty() @IsUUID('4') attemptId: string;
}
export class GrantPersonalVoucherDto {
  // v0 is reserved for existing demo customers; newly generated IDs are v4.
  @ApiProperty() @Matches(/^(?:[0-9a-f]{8}-[0-9a-f]{4}-0[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/i) customerId: string;
  /** Stable idempotency identity supplied by the administrator's client. */
  @ApiProperty() @IsUUID('4') grantId: string;
}
/** Admin grants one PERSONAL campaign to several chosen customers at once (PO 08/12/2026). */
export class GrantPersonalVoucherBatchDto {
  @ApiProperty({ type: [GrantPersonalVoucherDto], minItems: 1, maxItems: MAX_GRANT_BATCH })
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(MAX_GRANT_BATCH)
  @ValidateNested({ each: true }) @Type(() => GrantPersonalVoucherDto)
  grants: GrantPersonalVoucherDto[];
}
/** Vouchers an Admin granted by hand; revoked ones are gone from the list. */
export class ListVoucherGrantsQueryDto extends PageLimitQueryDto {
  @ApiPropertyOptional({ description: 'Tên, email hoặc số điện thoại của khách' })
  @IsOptional() @IsString() @MaxLength(200) search?: string;
  @ApiPropertyOptional() @IsOptional() @IsUUID('4') campaignId?: string;
  @ApiPropertyOptional({ enum: ['UNUSED', 'USED'] }) @IsOptional() @IsIn(['UNUSED', 'USED']) status?: 'UNUSED' | 'USED';
}
