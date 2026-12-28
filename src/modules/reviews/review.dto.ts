import { IsInt, IsOptional, IsString, IsUUID, Max, MaxLength, Min } from 'class-validator';
import { HasLetterOrDigitIfFilled } from '../../shared/validation/text.validators';
export class CreateReviewDto {
  @IsInt({ message: 'Số sao phải là số nguyên từ 1 đến 5.' }) @Min(1, { message: 'Số sao phải từ 1 đến 5.' }) @Max(5, { message: 'Số sao phải từ 1 đến 5.' }) rating: number;
  @IsOptional() @IsString() @MaxLength(2000, { message: 'Nhận xét tối đa 2000 ký tự.' }) @HasLetterOrDigitIfFilled({ message: 'Nhận xét cần có chữ hoặc số, không chỉ emoji hay ký hiệu.' }) comment?: string;
}
export class CreateOrderReviewDto extends CreateReviewDto {
  @IsUUID() serviceOrderId: string;
}
