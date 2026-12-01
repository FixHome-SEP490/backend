import { Type } from 'class-transformer';
import { IsBoolean, IsInt, IsOptional, IsString, IsUUID, Length, Matches, Max, MaxLength, Min } from 'class-validator';

export class WarehouseCommandDto {
  @IsUUID() idempotencyKey: string;
}
export class WarehouseHandoverDto extends WarehouseCommandDto {
  @IsString() @Length(64, 64) @Matches(/^[a-f0-9]{64}$/) qrToken: string;
}

export class DeliveryFeeAdjustmentDto {
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(100_000_000)
  shippingFee: number;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}

export class DeliveryFeeConsentDto {
  @IsBoolean()
  accepted: boolean;

  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(100_000_000)
  expectedFee: number;
}

export class DeliveryDispatchDto {
  @IsUUID()
  idempotencyKey: string;

  @IsOptional()
  @IsString()
  @MaxLength(256)
  courierReference?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}
