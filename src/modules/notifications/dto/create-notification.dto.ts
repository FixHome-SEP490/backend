// src/modules/notifications/dto/create-notification.dto.ts
import { IsIn, IsNotEmpty, IsOptional, IsString, MaxLength } from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsCanonicalUuid } from '../../../shared/validation/uuid.validators';

export class CreateNotificationDto {
  @ApiProperty({ description: 'Target user ID' })
  @IsCanonicalUuid()
  userId: string;

  @ApiProperty({ description: 'Notification title' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  title: string;

  @ApiProperty({ description: 'Notification detailed message' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(2000)
  message: string;

  // ADM-03: a message from staff is always an ADMIN_MESSAGE. It can no longer pose as a system
  // notification (a payment, an order link), so neither another type nor a reference is accepted.
  @ApiPropertyOptional({ description: 'Always ADMIN_MESSAGE', enum: ['ADMIN_MESSAGE'] })
  @IsOptional()
  @IsIn(['ADMIN_MESSAGE'])
  type?: 'ADMIN_MESSAGE';
}
