import { Transform } from 'class-transformer';
import { IsNotEmpty, IsString, IsUUID, Length } from 'class-validator';

export class CreateProactiveInvitationDto {
  @IsUUID()
  technicianId!: string;

  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @IsNotEmpty()
  @Length(5, 500)
  reason!: string;

  @IsUUID()
  requestId!: string;
}
