import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsString, IsUUID, MaxLength, MinLength, ValidateIf } from 'class-validator';
import { Trim } from '../../../shared/validation/input.transforms';
import { IsPersonName, NoUnsafeText } from '../../../shared/validation/text.validators';

const REQUEST_ID = 'Mã yêu cầu không hợp lệ. Vui lòng tải lại trang.';
const NAME_LENGTH = 'Họ tên phải từ 2 đến 200 ký tự.';
const REASON_LENGTH = 'Lý do phải từ 10 đến 300 ký tự.';

/** FH-12: a retry with the same requestId never sends a second code. */
export class AccountHelpPasswordResetDto {
  @ApiProperty({ format: 'uuid' }) @IsUUID(undefined, { message: REQUEST_ID }) requestId: string;
}

/** FH-12: only what is listed here can be sent; email, phone, role and password are refused by the global whitelist. */
export class AccountHelpProfileDto {
  @ApiProperty({ format: 'uuid' }) @IsUUID(undefined, { message: REQUEST_ID }) requestId: string;

  @ApiPropertyOptional({ minLength: 2, maxLength: 200 })
  @ValidateIf((_dto, value) => value !== undefined)
  @Trim()
  @IsString({ message: NAME_LENGTH }) @MinLength(2, { message: NAME_LENGTH }) @MaxLength(200, { message: NAME_LENGTH })
  @IsPersonName({ message: 'Họ tên chỉ gồm chữ cái, khoảng trắng, dấu chấm, dấu gạch nối và dấu nháy.' })
  fullName?: string;

  @ApiProperty({ minLength: 10, maxLength: 300, description: 'Internal: kept in the case history and the audit log.' })
  @Trim()
  @IsString({ message: REASON_LENGTH }) @MinLength(10, { message: REASON_LENGTH }) @MaxLength(300, { message: REASON_LENGTH })
  @NoUnsafeText({ message: 'Lý do có ký tự không được phép.' })
  reason: string;
}
