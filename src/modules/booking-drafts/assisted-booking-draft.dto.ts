import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsDefined, IsIn, IsInt, IsObject, IsOptional, IsString, IsUUID, Length, Matches, Max, MaxLength, Min, ValidateNested } from 'class-validator';
import { GuaranteeConsentDto } from '../booking-guarantee/guarantee-policy';
import { InspectionFeeConsentDto } from '../bookings/booking.dto';
import { ASSISTED_DRAFT_STATUSES, type AssistedDraftStatus } from './entities/assisted-booking-draft.entity';

const FINGERPRINT = /^[0-9a-f]{64}$/;

export class AssistedDraftCaseQueryDto {
  @ApiProperty({ format: 'uuid' }) @IsUUID() caseId: string;
}

export class PreviewAssistedDraftDto {
  @ApiProperty({ format: 'uuid' }) @IsUUID() caseId: string;
  @ApiProperty({ description: '`{kind: "booking"|"visit_group", data}` as the customer would submit it; mode "scheduled" with date and slot, or "urgent" with neither.' })
  @IsDefined() @IsObject() request: Record<string, unknown>;
}

export class ProposeAssistedDraftDto extends PreviewAssistedDraftDto {
  @ApiProperty({ format: 'uuid', description: 'UUID v4; resending the same command returns the same receipt.' }) @IsUUID('4') commandId: string;
  @ApiPropertyOptional({ maxLength: 500, description: 'Short note the customer reads. No phone numbers, links or personal data.' })
  @IsOptional() @IsString() @MaxLength(500) contextNote?: string;
  @ApiProperty({ description: 'quote.fingerprint from the preview the service manager saw.' }) @Matches(FINGERPRINT) expectedQuoteFingerprint: string;
}

export class ReviseAssistedDraftDto {
  @ApiProperty({ format: 'uuid' }) @IsUUID('4') commandId: string;
  @ApiProperty() @IsInt() @Min(1) @Max(2147483646) expectedVersion: number;
  @ApiProperty() @IsDefined() @IsObject() request: Record<string, unknown>;
  @ApiPropertyOptional({ maxLength: 500 }) @IsOptional() @IsString() @MaxLength(500) contextNote?: string;
  @ApiProperty() @Matches(FINGERPRINT) expectedQuoteFingerprint: string;
}

export class WithdrawAssistedDraftDto {
  @ApiProperty({ format: 'uuid' }) @IsUUID('4') commandId: string;
}

export class AcceptAssistedDraftDto {
  @ApiProperty({ format: 'uuid', description: 'UUID v4; resending it returns the same booking.' }) @IsUUID('4') operationKey: string;
  @ApiProperty() @IsInt() @Min(1) @Max(2147483646) expectedVersion: number;
  @ApiProperty({ description: 'currentQuote.fingerprint the customer is accepting.' }) @Matches(FINGERPRINT) quoteFingerprint: string;
  @ApiPropertyOptional({ type: () => GuaranteeConsentDto, description: 'Không bắt buộc; chỉ khách tự chọn, nhân viên soạn bản nháp không gửi được.' })
  @IsOptional() @ValidateNested() @Type(() => GuaranteeConsentDto) guaranteeConsent?: GuaranteeConsentDto;
  @ApiPropertyOptional({ type: () => InspectionFeeConsentDto, description: 'Như khi khách tự đặt: bắt buộc khi phí kiểm tra đang bật, có thiết bị cần kiểm tra báo giá và không chọn khoản đảm bảo (422 INSPECTION_FEE_CONSENT_REQUIRED; sai phiên bản: 409 INSPECTION_FEE_POLICY_CHANGED). Chỉ gửi ở đây, không gửi trong request.' })
  @IsOptional() @ValidateNested() @Type(() => InspectionFeeConsentDto) inspectionFeeConsent?: InspectionFeeConsentDto;
  @ApiPropertyOptional({ description: 'Nội dung khách đã chỉnh, cùng dạng draft.request; bỏ trống là nhận nguyên bản nháp. Không đổi được loại bản nháp và dịch vụ. Khách được kèm photoUploadIds do chính mình tải lên.' })
  @IsOptional() @IsObject() request?: Record<string, unknown>;
}

export class PreviewMyAssistedDraftDto {
  @ApiProperty({ description: 'Nội dung khách đang chỉnh, cùng dạng draft.request.' }) @IsDefined() @IsObject() request: Record<string, unknown>;
}

export class DeclineAssistedDraftDto {
  @ApiProperty({ format: 'uuid' }) @IsUUID('4') operationKey: string;
  @ApiProperty() @IsInt() @Min(1) @Max(2147483646) expectedVersion: number;
  @ApiPropertyOptional({ maxLength: 500 }) @IsOptional() @IsString() @Length(1, 500) note?: string;
}

export class QueryMyAssistedDraftsDto {
  @ApiPropertyOptional({ format: 'uuid', description: 'Only drafts of this support case (one of the customer\'s own cases).' }) @IsOptional() @IsUUID() caseId?: string;
  @ApiPropertyOptional({ enum: ASSISTED_DRAFT_STATUSES }) @IsOptional() @IsIn(ASSISTED_DRAFT_STATUSES) status?: AssistedDraftStatus;
  @ApiPropertyOptional({ default: 1 }) @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(1000) page?: number;
  @ApiPropertyOptional({ default: 20, maximum: 50 }) @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(50) limit?: number;
}
