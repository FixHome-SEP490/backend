import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsISO8601, IsOptional, IsString, IsUUID, MaxLength } from 'class-validator';
import { CONTACT_OUTCOMES, CONTACT_PARTIES, type ContactOutcome, type ContactParty } from '../entities/support-case-contact-attempt.entity';

/** C05 (SM R2): one call the case owner made. No expectedVersion: the command only adds a row. */
export class RecordContactAttemptDto {
  @ApiProperty({ format: 'uuid' }) @IsUUID('4') commandId: string;
  @ApiProperty({ enum: CONTACT_PARTIES, description: 'technician only when the case has a technicianId' })
  @IsIn(CONTACT_PARTIES) party: ContactParty;
  @ApiProperty({ enum: CONTACT_OUTCOMES }) @IsIn(CONTACT_OUTCOMES) outcome: ContactOutcome;
  @ApiPropertyOptional({ format: 'date-time', nullable: true,
    description: 'Required exactly when outcome is CALLBACK_REQUESTED: in the future, at most 14 days ahead.' })
  @IsOptional() @IsISO8601({ strict: true }) callbackAt?: string | null;
  @ApiPropertyOptional({ maxLength: 500, nullable: true, description: 'Internal, staff only.' })
  @IsOptional() @IsString() @MaxLength(500) note?: string | null;
}
