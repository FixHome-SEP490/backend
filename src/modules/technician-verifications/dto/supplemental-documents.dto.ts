import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsOptional, IsString, IsUUID, MaxLength } from 'class-validator';
import { PaginationDto } from '../../../shared/dto';

export const STAFF_SUPPLEMENT_CATEGORIES = [
  'identity_support',
  'certificate',
  'experience',
  'meeting_record',
  'other',
] as const;
export type StaffSupplementCategory = (typeof STAFF_SUPPLEMENT_CATEGORIES)[number];

export class CreateSupplementalDocumentDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID('4')
  requestId: string;

  @ApiProperty({ enum: STAFF_SUPPLEMENT_CATEGORIES })
  @IsIn(STAFF_SUPPLEMENT_CATEGORIES)
  category: StaffSupplementCategory;

  @ApiPropertyOptional({ maxLength: 1000 })
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  internalNote?: string;
}

export class QueryStaffSupplementalDocumentsDto extends PaginationDto {}

export class QuerySupplementalDocumentsDto extends PaginationDto {
  @ApiPropertyOptional({ format: 'uuid' })
  @IsOptional()
  @IsUUID('4')
  verificationId?: string;
}

export class StaffSupplementalDocumentDto {
  @ApiProperty({ format: 'uuid' }) id: string;
  @ApiProperty({ format: 'uuid' }) verificationId: string;
  @ApiProperty({ enum: ['SM_SUPPLEMENT'] }) source: 'SM_SUPPLEMENT';
  @ApiProperty({ enum: STAFF_SUPPLEMENT_CATEGORIES }) category: StaffSupplementCategory;
  @ApiProperty() fileName: string;
  @ApiProperty({ minimum: 1 }) fileSize: number;
  @ApiProperty({ enum: ['image/jpeg', 'image/png', 'application/pdf'] }) mimeType: string;
  @ApiProperty({ type: String, format: 'date-time' }) createdAt: Date;
  @ApiProperty() uploaderDisplayName: string;
  @ApiPropertyOptional({ maxLength: 1000 }) internalNote?: string;
}

export class OwnerSupplementalDocumentDto {
  @ApiProperty({ format: 'uuid' }) id: string;
  @ApiProperty({ format: 'uuid' }) verificationId: string;
  @ApiProperty({ enum: ['SM_SUPPLEMENT'] }) source: 'SM_SUPPLEMENT';
  @ApiProperty({ enum: STAFF_SUPPLEMENT_CATEGORIES }) category: StaffSupplementCategory;
  @ApiProperty() fileName: string;
  @ApiProperty({ minimum: 1 }) fileSize: number;
  @ApiProperty({ enum: ['image/jpeg', 'image/png', 'application/pdf'] }) mimeType: string;
  @ApiProperty({ type: String, format: 'date-time' }) createdAt: Date;
}
