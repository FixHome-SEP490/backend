import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { ArrayMaxSize, ArrayUnique, IsArray, IsIn, IsOptional, IsString, IsUUID, Matches, MaxLength } from 'class-validator';
import { PaginationDto } from '../../../shared/dto';
import { SUPPORT_CASE_MAX_EVIDENCE_REF_LENGTH, SUPPORT_CASE_MAX_REASON_LENGTH } from '../support-case.constants';
import { SUPPORT_GENERAL_CATEGORIES, type SupportCaseScopeView, type SupportGeneralCategory } from '../support-case-scope';
import { HasLetterOrDigit, TextLength } from '../../../shared/validation/text.validators';

const trimString = ({ value }: { value: unknown }): unknown => (typeof value === 'string' ? value.trim() : value);

/** N01: a customer or technician asks FixHome for help with no order (account, profile, app, wallet, booking). */
export class CreateGeneralSupportCaseDto {
  @ApiProperty({ format: 'uuid', description: 'Idempotency key: the same request returns the same case.' })
  @IsUUID('4') requestId: string;

  @ApiProperty({ enum: SUPPORT_GENERAL_CATEGORIES })
  @IsIn(SUPPORT_GENERAL_CATEGORIES, { message: 'Vui lòng chọn chủ đề cần hỗ trợ.' }) category: SupportGeneralCategory;

  @ApiProperty({ minLength: 10, maxLength: SUPPORT_CASE_MAX_REASON_LENGTH, description: 'Becomes the first chat message too. Length counts characters (code points) after trimming; an emoji counts as one.' })
  @IsString({ message: 'Vui lòng nhập nội dung cần hỗ trợ.' }) @Transform(trimString)
  @TextLength(10, SUPPORT_CASE_MAX_REASON_LENGTH, { message: `Nội dung cần từ 10 đến ${SUPPORT_CASE_MAX_REASON_LENGTH} ký tự.` })
  @HasLetterOrDigit({ message: 'Nội dung cần có chữ hoặc số, không chỉ emoji hay ký hiệu.' }) message: string;
}

export const HISTORICAL_APPEAL_MAX_PHOTOS = 3;
/**
 * A photo returned by `POST /media/upload` (public Cloudinary storage, folder fixhome/media). That upload keeps no owner, so
 * the shape of the link is all that can be checked; a link to any other site is refused, since a manager opens it.
 */
export const UPLOADED_PHOTO = /^https:\/\/res\.cloudinary\.com\/[\w-]+\/image\/upload\/(?:v\d+\/)?fixhome\/media\/[\w.-]+$/;

/** L03: a technician who no longer holds a cancelled order asks the service manager to review its cancellation. */
export class CreateHistoricalAppealDto {
  @ApiProperty({ format: 'uuid', description: 'Idempotency key: the same request returns the same case.' })
  @IsUUID('4') requestId: string;

  @ApiProperty({ format: 'uuid' })
  @IsUUID() serviceOrderId: string;

  @ApiProperty({ minLength: 10, maxLength: SUPPORT_CASE_MAX_REASON_LENGTH, description: 'Becomes the first chat message too.' })
  @IsString({ message: 'Vui lòng nhập lý do khiếu nại.' }) @Transform(trimString)
  @TextLength(10, SUPPORT_CASE_MAX_REASON_LENGTH, { message: `Lý do cần từ 10 đến ${SUPPORT_CASE_MAX_REASON_LENGTH} ký tự.` })
  @HasLetterOrDigit({ message: 'Lý do cần có chữ hoặc số, không chỉ emoji hay ký hiệu.' }) reason: string;

  @ApiPropertyOptional({ type: [String], maxItems: HISTORICAL_APPEAL_MAX_PHOTOS, description: 'Optional photos from POST /media/upload, seen by service managers only. Leave out when there is none.' })
  @IsOptional() @IsArray() @ArrayMaxSize(HISTORICAL_APPEAL_MAX_PHOTOS, { message: `Tối đa ${HISTORICAL_APPEAL_MAX_PHOTOS} ảnh cho một khiếu nại.` })
  @ArrayUnique({ message: 'Ảnh khiếu nại bị trùng.' })
  @IsString({ each: true }) @MaxLength(SUPPORT_CASE_MAX_EVIDENCE_REF_LENGTH, { each: true })
  @Matches(UPLOADED_PHOTO, { each: true, message: 'Ảnh khiếu nại chưa hợp lệ, hãy tải ảnh lên trước khi gửi.' })
  evidenceRefs?: string[] | null;
}

export const SUPPORT_SCOPE_FILTERS = ['ORDER', 'GENERAL', 'HISTORICAL_APPEAL'] as const satisfies readonly SupportCaseScopeView[];

/** E6: the reader's own threads, newest activity first. */
export class QueryMySupportThreadsDto extends PaginationDto {
  @ApiPropertyOptional({ enum: SUPPORT_SCOPE_FILTERS })
  @IsOptional() @IsIn(SUPPORT_SCOPE_FILTERS) scope?: SupportCaseScopeView;
}
