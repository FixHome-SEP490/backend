import { ApiProperty, ApiPropertyOptional, PartialType } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsDateString,
  IsEnum,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';
import { SKILL_LEVELS, SkillLevel } from '../../../shared/enums';
import { Trim } from '../../../shared/validation/input.transforms';
import { OfficeVisitStatus } from '../entities/office-visit.entity';
import { QueueDateField, QueueSearchField } from '../../../shared/dto/queue-filter.dto';

const HH_MM = /^([01]\d|2[0-3]):[0-5]\d$/;

export class CreateVisitOfficeDto {
  @ApiProperty({ example: 'Trụ sở Quận 1' })
  @IsString() @Trim() @IsNotEmpty() @MaxLength(120)
  name: string;

  @ApiProperty({ example: '12 Lê Lợi, Bến Nghé, Quận 1, TP.HCM' })
  @IsString() @Trim() @IsNotEmpty() @MaxLength(500)
  address: string;

  @ApiPropertyOptional() @IsOptional() @IsNumber() @Min(-90) @Max(90)
  latitude?: number | null;

  @ApiPropertyOptional() @IsOptional() @IsNumber() @Min(-180) @Max(180)
  longitude?: number | null;

  @ApiPropertyOptional() @IsOptional() @IsString() @Trim() @MaxLength(32)
  phone?: string | null;

  @ApiPropertyOptional() @IsOptional() @IsBoolean()
  isActive?: boolean;

  @ApiPropertyOptional({ example: [1, 2, 3, 4, 5], description: '1 = thứ hai … 7 = chủ nhật' })
  @IsOptional() @IsArray() @ArrayMinSize(1) @ArrayMaxSize(7) @IsInt({ each: true }) @Min(1, { each: true }) @Max(7, { each: true })
  visitDays?: number[];

  @ApiPropertyOptional({ example: '08:00' }) @IsOptional() @Matches(HH_MM, { message: 'openTime must be HH:mm' })
  openTime?: string;

  @ApiPropertyOptional({ example: '17:00' }) @IsOptional() @Matches(HH_MM, { message: 'closeTime must be HH:mm' })
  closeTime?: string;

  @ApiPropertyOptional({ example: '11:30', nullable: true }) @IsOptional() @Matches(HH_MM, { message: 'lunchStart must be HH:mm' })
  lunchStart?: string | null;

  @ApiPropertyOptional({ example: '13:30', nullable: true }) @IsOptional() @Matches(HH_MM, { message: 'lunchEnd must be HH:mm' })
  lunchEnd?: string | null;

  @ApiPropertyOptional({ example: 30 }) @IsOptional() @IsInt() @Min(10) @Max(240)
  slotMinutes?: number;

  @ApiPropertyOptional({ example: 2 }) @IsOptional() @IsInt() @Min(1) @Max(50)
  slotCapacity?: number;
}

export class UpdateVisitOfficeDto extends PartialType(CreateVisitOfficeDto) {}

export class BookOfficeVisitDto {
  @ApiProperty() @IsUUID('4')
  officeId: string;

  @ApiProperty({ example: '2026-11-10T07:00:00.000Z', description: 'Đầu lượt hẹn, lấy từ danh sách lượt còn trống' })
  @IsDateString()
  scheduledAt: string;
}

export class MarkOfficeVisitDto {
  @ApiPropertyOptional() @IsOptional() @IsString() @Trim() @MaxLength(1000)
  note?: string;
}

export class QueryOfficeVisitsDto {
  @ApiPropertyOptional({ enum: OfficeVisitStatus }) @IsOptional() @IsEnum(OfficeVisitStatus)
  status?: OfficeVisitStatus;

  @ApiPropertyOptional() @IsOptional() @IsUUID('4')
  officeId?: string;

  @ApiPropertyOptional({ example: '2026-11-10', description: 'Ngày hẹn theo giờ Việt Nam' })
  @IsOptional() @Matches(/^\d{4}-\d{2}-\d{2}$/)
  date?: string;
}

export class ReviewSkillDecisionDto {
  @ApiProperty() @IsUUID('4')
  skillId: string;

  @ApiProperty({ enum: SkillLevel, description: 'Cấp độ được xác nhận từ bằng cấp' }) @IsIn(SKILL_LEVELS)
  level: string;

  @ApiProperty({ description: 'false: chưa xác nhận kỹ năng này (không được nhận việc theo kỹ năng đó)' }) @IsBoolean()
  approved: boolean;

  @ApiPropertyOptional({ description: 'Lý do chưa xác nhận (bắt buộc khi approved = false), thợ đọc được' })
  @IsOptional() @IsString() @Trim() @MaxLength(500)
  reason?: string;

  @ApiPropertyOptional({ description: 'Phiên bản bằng chứng/kỹ năng đang được xem xét' })
  @IsOptional() @IsString() @MaxLength(100)
  expectedSkillReviewVersion?: string;
}

export class ApproveProfileDto {
  @ApiPropertyOptional({ description: 'Token lượt duyệt đang mở; legacy request cũ chỉ hợp lệ trong bucket chưa chọn mode' })
  @IsOptional() @IsString() @MaxLength(100)
  expectedReviewToken?: string;

  @ApiProperty({ type: [ReviewSkillDecisionDto] })
  @IsArray() @ArrayMinSize(1) @ValidateNested({ each: true }) @Type(() => ReviewSkillDecisionDto)
  skills: ReviewSkillDecisionDto[];
}

export class RejectProfileDto {
  @ApiProperty({ example: 'Bản công chứng bằng cấp không rõ, vui lòng bổ sung.' })
  @IsString() @Trim() @MaxLength(2000) @MinLength(5)
  reason: string;

  @ApiPropertyOptional({ description: 'Token lượt duyệt đang mở; legacy request cũ chỉ hợp lệ trong bucket chưa chọn mode' })
  @IsOptional() @IsString() @MaxLength(100)
  expectedReviewToken?: string;
}

export class ReopenProfileDto {
  @ApiPropertyOptional({ description: 'Token lượt duyệt đang mở; legacy request cũ chỉ hợp lệ trong bucket chưa chọn mode' })
  @IsOptional() @IsString() @MaxLength(100)
  expectedReviewToken?: string;
}

export class SetProfileReviewModeDto {
  @ApiProperty({ enum: ['online', 'in_person'] })
  @IsIn(['online', 'in_person'])
  mode: 'online' | 'in_person';

  @ApiPropertyOptional({ minLength: 5, maxLength: 500, description: 'Nội bộ; bắt buộc khi chọn in_person' })
  @IsOptional() @IsString() @Trim() @MinLength(5) @MaxLength(500)
  reason?: string;

  @ApiProperty()
  @IsString() @MinLength(1) @MaxLength(100)
  expectedReviewToken: string;
}

/** V6 WEB-02: the review queue filtered by the stage the cards use (same value as `stage` on each row). */
export const PROFILE_REVIEW_STAGES = ['identity_review', 'visit_required', 'visit_scheduled', 'visit_blocked', 'profile_review',
  'approved', 'identity_rejected', 'profile_rejected'] as const;
export class ProfileReviewListQueryDto {
  @ApiPropertyOptional({ enum: PROFILE_REVIEW_STAGES, description: 'Only rows of this stage, read past the first 200 candidates (max 200 rows)' })
  @IsOptional()
  @IsIn(PROFILE_REVIEW_STAGES)
  stage?: typeof PROFILE_REVIEW_STAGES[number];

  /** FINAL F09: with page or limit the answer is `{ data, meta: { total, page, limit } }`; without, the old array. */
  @ApiPropertyOptional({ minimum: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(1000000)
  page?: number;

  @ApiPropertyOptional({ minimum: 1, maximum: 200 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(200)
  limit?: number;

  @QueueSearchField()
  search?: string;

  /** Identity confirmed at or after (ISO instant). */
  @QueueDateField('from')
  dateFrom?: string;

  /** Identity confirmed before (ISO instant). */
  @QueueDateField('to')
  dateTo?: string;

  /**
   * FINAL F09: true = the row has an office visit (`visit` is not null: scheduled or attended, current review attempt);
   * false = it has none. Only with page or limit; not sent = no condition.
   */
  @ApiPropertyOptional({ type: Boolean, description: 'Only with page/limit. true: has an office visit (row.visit not null); false: none' })
  @IsOptional()
  @Transform(({ value }) => (value === 'true' ? true : value === 'false' ? false : value))
  @IsBoolean()
  hasVisit?: boolean;
}
