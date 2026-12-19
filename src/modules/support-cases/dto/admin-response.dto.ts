import { ApiProperty } from '@nestjs/swagger';
import { IsIn, IsInt, IsString, IsUUID, Length, Min } from 'class-validator';
import { ADMIN_RESPONSE_CONCLUSIONS, type AdminResponseConclusion } from '../entities/support-case-admin-response.entity';

/** D02 (SM R2): the admin's answer to an escalated case. The note is internal to staff. */
export class AdminResponseDto {
  @ApiProperty({ format: 'uuid' }) @IsUUID('4') commandId: string;
  @ApiProperty({ minimum: 0, description: 'The case workflowVersion the admin read' }) @IsInt() @Min(0) expectedVersion: number;
  @ApiProperty({ enum: ADMIN_RESPONSE_CONCLUSIONS }) @IsIn(ADMIN_RESPONSE_CONCLUSIONS) conclusion: AdminResponseConclusion;
  @ApiProperty({ minLength: 10, maxLength: 2000 }) @IsString() @Length(10, 2000) note: string;
}
