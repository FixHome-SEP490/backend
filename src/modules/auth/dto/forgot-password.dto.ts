// src/modules/auth/dto/forgot-password.dto.ts
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsEmail, IsOptional, IsString, MaxLength } from 'class-validator';
import { Trim } from '../../../shared/validation/input.transforms';
import { NoUnsafeText } from '../../../shared/validation/text.validators';

export class ForgotPasswordDto {
  @ApiProperty({
    example: 'customer@fixhome.vn',
    description: 'Email address of account to reset password',
  })
  @IsEmail({}, { message: 'email must be a valid email address' })
  @Trim()
  @MaxLength(254)
  @NoUnsafeText()
  email: string;

  @ApiPropertyOptional({ description: 'Mã Cloudflare Turnstile, chỉ web gửi (header X-Client: web)' })
  @IsOptional()
  @IsString()
  @MaxLength(4096)
  captchaToken?: string;
}
