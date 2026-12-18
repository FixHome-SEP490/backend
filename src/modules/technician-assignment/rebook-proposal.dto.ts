import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsInt, IsOptional, IsString, IsUUID, Length, MaxLength, Min } from 'class-validator';
import { REBOOK_CLOSE_OUTCOMES, type RebookCloseOutcome } from './rebook-proposal.service';

/** Every SM R2 phase 2 command: one id per intended click, and the version the caller last read. */
export class RebookCommandDto {
  @ApiProperty({ format: 'uuid' }) @IsUUID('4') commandId: string;
  @ApiProperty({ minimum: 0, description: 'SM: case workflowVersion. Customer: proposal version.' }) @IsInt() @Min(0) expectedVersion: number;
}

export class ProposeRebookDto extends RebookCommandDto {
  @ApiProperty({ minLength: 10, maxLength: 500, description: 'Shown to the customer as it is.' })
  @IsString() @Length(10, 500) publicReason: string;
}

export class DeclineRebookDto extends RebookCommandDto {
  @ApiPropertyOptional({ maxLength: 500, nullable: true }) @IsOptional() @IsString() @MaxLength(500) note?: string | null;
}

export class CloseRebookDto extends RebookCommandDto {
  @ApiProperty({ enum: REBOOK_CLOSE_OUTCOMES }) @IsIn(REBOOK_CLOSE_OUTCOMES) outcome: RebookCloseOutcome;
  @ApiProperty({ minLength: 10, maxLength: 500 }) @IsString() @Length(10, 500) publicNote: string;
}
