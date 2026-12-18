import { ApiProperty } from '@nestjs/swagger';
import { IsInt, IsString, IsUUID, Length, Min } from 'class-validator';

/** D01 (SM R2): pause or release; the reason is internal to staff. */
export class SafetyPauseDto {
  @ApiProperty({ format: 'uuid' }) @IsUUID('4') commandId: string;
  @ApiProperty({ minimum: 0, description: 'The case workflowVersion read from the workbench' }) @IsInt() @Min(0) expectedVersion: number;
  @ApiProperty({ minLength: 10, maxLength: 500 }) @IsString() @Length(10, 500) reason: string;
}
