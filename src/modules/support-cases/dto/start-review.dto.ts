import { IsInt, IsOptional, Min } from 'class-validator';
import { ApiPropertyOptional } from '@nestjs/swagger';

/** V4 B3: taking a case. The body stays optional so old clients that post nothing keep working. */
export class StartReviewDto {
  @ApiPropertyOptional({
    minimum: 0,
    description: 'workflowVersion from the case last read (0 is valid). When sent, the case is taken only if it is unchanged; otherwise 409.',
  })
  @IsOptional()
  @IsInt()
  @Min(0)
  expectedVersion?: number;
}
