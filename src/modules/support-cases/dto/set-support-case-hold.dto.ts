import { IsBoolean, IsDefined, IsInt, Min } from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';

export class SetSupportCaseHoldDto {
  @ApiProperty({ description: 'true stops the order from completing automatically while the case is open' })
  @IsBoolean()
  hold: boolean;

  @ApiProperty({ minimum: 0, description: 'workflowVersion from the support case last read by the client' })
  @IsDefined()
  @IsInt()
  @Min(0)
  expectedVersion: number;
}
