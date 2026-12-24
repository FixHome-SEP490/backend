import { ApiProperty } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { IsIn, IsInt, IsString, IsUUID, Length } from 'class-validator';
import { CUSTOMER_RISK_OVERRIDE_DAYS } from './customer-risk-rules';

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

export class SetCustomerRiskOverrideDto {
  @ApiProperty({ enum: CUSTOMER_RISK_OVERRIDE_DAYS, example: 7 })
  @Type(() => Number) @IsInt() @IsIn([...CUSTOMER_RISK_OVERRIDE_DAYS]) days: 7 | 14 | 30;

  @ApiProperty({ minLength: 10, maxLength: 500 })
  @Transform(trim) @IsString() @Length(10, 500) reason: string;

  @ApiProperty({ format: 'uuid', description: 'Idempotency key: the same requestId replays the first answer.' })
  @IsUUID() requestId: string;
}

export class RevokeCustomerRiskOverrideDto {
  @ApiProperty({ minLength: 10, maxLength: 500 })
  @Transform(trim) @IsString() @Length(10, 500) reason: string;

  @ApiProperty({ format: 'uuid' })
  @IsUUID() requestId: string;
}
