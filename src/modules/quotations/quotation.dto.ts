import { Transform, Type } from 'class-transformer';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { HasLetterOrDigit } from '../../shared/validation/text.validators';
import { ArrayMaxSize, IsArray, IsBoolean, IsEnum, IsIn, IsInt, IsNotEmpty, IsOptional, IsString, IsUUID, Matches, Max, MaxLength, Min, ValidateIf, ValidateNested } from 'class-validator';
import { CostItemType, PartDeclarationSource, PartSource, PartWarrantyOption } from '../../shared/enums';

export class CreateCostItemDto {
  @ApiProperty({ enum: CostItemType, example: CostItemType.LABOR, description: 'labor = tiền công; parts_equipment = linh kiện hoặc thiết bị.' })
  @IsEnum(CostItemType) type: CostItemType;
  @Transform(({ value }) => typeof value === 'string' ? value.trim() : value)
  @ApiPropertyOptional({ example: 'Kiểm tra và sửa máy', maxLength: 2000, description: 'Bắt buộc với dòng tự ghi; dòng chọn từ danh mục (có serviceId) lấy tên từ danh mục.' })
  @ValidateIf(o => !o.serviceId)
  @IsString({ message: 'Vui lòng nhập mô tả dòng chi phí.' }) @IsNotEmpty({ message: 'Vui lòng nhập mô tả dòng chi phí.' }) @MaxLength(2000, { message: 'Mô tả tối đa 2000 ký tự.' }) @HasLetterOrDigit({ message: 'Mô tả cần có chữ hoặc số, không chỉ emoji hay ký hiệu.' }) description: string;
  @ApiProperty({ example: 1, minimum: 1, maximum: 1000 })
  @IsInt({ message: 'Số lượng phải là số nguyên.' }) @Min(1, { message: 'Số lượng ít nhất là 1.' }) @Max(1000, { message: 'Số lượng tối đa 1000.' }) quantity: number;
  @ApiPropertyOptional({ example: 120000, minimum: 0, maximum: 999999999, description: 'Giá một đơn vị, VND. Bắt buộc với dòng tự ghi; dòng chọn từ danh mục bị bỏ qua, máy chủ tự lấy giá.' })
  @ValidateIf(o => !o.serviceId)
  @IsInt({ message: 'Đơn giá phải là số nguyên (đồng).' }) @Min(0, { message: 'Đơn giá không được âm.' }) @Max(999999999, { message: 'Đơn giá tối đa 999.999.999đ.' }) unitPrice: number;
  @ApiPropertyOptional({ format: 'uuid', description: 'Chi phí phát sinh: dịch vụ chọn từ danh mục (GET /service-orders/:id/extra-labor-options). Có serviceId thì giá do máy chủ quyết định.' })
  @IsOptional() @IsUUID() serviceId?: string | null;
  @ApiPropertyOptional({ example: 'AC-02-01', description: 'Mã mức giá của dịch vụ chọn từ danh mục, nếu dịch vụ có nhiều mức.' })
  @IsOptional() @IsString() @Matches(/^[A-Z]{2}-\d{2}-\d{2}$/) variantCode?: string | null;
  @ApiPropertyOptional({ minimum: 0, maximum: 3650, description: 'Thời hạn bảo hành ngày, nếu áp dụng.' })
  @IsOptional() @IsInt() @Min(0) @Max(3650) warrantyDays?: number;
  @ApiPropertyOptional({ enum: PartSource, description: 'Nguồn linh kiện khi type=parts_equipment; theo quy tắc hiện có của Backend.' })
  @IsOptional() @IsEnum(PartSource) partSource?: PartSource | null;
  @ApiPropertyOptional({ format: 'uuid', description: 'ID linh kiện trong catalog nếu chọn linh kiện FixHome.' })
  @IsOptional() @IsUUID() partCatalogId?: string | null;
  @ApiPropertyOptional({ maxLength: 255, description: 'Tên linh kiện tại thời điểm lập báo giá.' })
  @IsOptional() @IsString() @MaxLength(255) partNameSnapshot?: string | null;
  @ApiPropertyOptional({ maxLength: 100, description: 'Mã SKU linh kiện.' })
  @IsOptional() @IsString() @MaxLength(100) partSku?: string | null;
  @ApiPropertyOptional({ maxLength: 255, description: 'Chính sách bảo hành linh kiện.' })
  @IsOptional() @IsString() @MaxLength(255) warrantyPolicy?: string | null;

  @ApiPropertyOptional({ enum: PartWarrantyOption, description: 'Lựa chọn bảo hành linh kiện nếu áp dụng.' })
  @IsOptional() @IsEnum(PartWarrantyOption) partWarrantyOption?: PartWarrantyOption | null;
  @ApiPropertyOptional({ minimum: 0, maximum: 999999999, description: 'Phí bảo hành linh kiện, VND, nếu có.' })
  @IsOptional() @IsInt() @Min(0) @Max(999999999) warrantyFee?: number | null;
  @ApiPropertyOptional({ minimum: 1, maximum: 3650, description: 'Số ngày bảo hành có phí, nếu có.' })
  @IsOptional() @IsInt() @Min(1) @Max(3650) warrantyTermDays?: number | null;
}
/** A part the technician declares next to the labor lines: billed with the labour once installed (customer_supplied: price 0, not billed), and kept as warranty evidence. */
export class PartDeclarationInputDto {
  @Transform(({ value }) => typeof value === 'string' ? value.trim() : value)
  @ApiProperty({ example: 'Tụ điện máy lạnh 35µF', maxLength: 200 })
  @IsString() @IsNotEmpty() @MaxLength(200) name: string;
  @Transform(({ value }) => typeof value === 'string' ? value.trim() : value)
  @ApiPropertyOptional({ example: 'Panasonic CBB65', maxLength: 200 })
  @IsOptional() @IsString() @MaxLength(200) brandModel?: string;
  @ApiProperty({ minimum: 1, maximum: 100 }) @IsInt() @Min(1) @Max(100) quantity: number;
  @ApiProperty({ enum: PartDeclarationSource, description: 'technician_bought: kỹ thuật viên mua hộ; customer_supplied: khách có sẵn.' })
  @IsEnum(PartDeclarationSource) source: PartDeclarationSource;
  @ApiPropertyOptional({ minimum: 0, maximum: 999999999, description: 'Tổng giá của dòng, VND. Bắt buộc với technician_bought; bỏ qua (lưu 0) với customer_supplied. Khách trả cùng hóa đơn FixHome sau khi linh kiện được lắp.' })
  @ValidateIf(o => o.source !== PartDeclarationSource.CUSTOMER_SUPPLIED)
  @IsInt() @Min(0) @Max(999999999) referencePriceVnd?: number;
  @ApiPropertyOptional({ minimum: 0, maximum: 3650, description: 'Số ngày kỹ thuật viên bảo hành linh kiện (0 nếu không bảo hành). Bắt buộc với technician_bought. Chỉ là cam kết của thợ để đối chiếu khi tranh chấp, FixHome không bảo hành linh kiện.' })
  @ValidateIf(o => o.source !== PartDeclarationSource.CUSTOMER_SUPPLIED)
  @IsInt({ message: 'Hãy ghi số ngày bảo hành linh kiện (0 nếu không bảo hành).' })
  @Min(0, { message: 'Số ngày bảo hành linh kiện không được âm.' })
  @Max(3650, { message: 'Số ngày bảo hành linh kiện tối đa 3650.' })
  warrantyDays?: number;
  @Transform(({ value }) => typeof value === 'string' ? value.trim() : value)
  @ApiPropertyOptional({ maxLength: 1000 })
  @IsOptional() @IsString() @MaxLength(1000) note?: string;
}
export class CreateQuotationDto {
  @ApiProperty({ type: () => CreateCostItemDto, isArray: true, maxItems: 100, description: 'Các dòng tiền công/linh kiện (tối thiểu 1; chỉ phát sinh có khai linh kiện mới được để trống). Khách duyệt báo giá qua endpoint decision riêng.' })
  @IsArray() @ArrayMaxSize(100) @ValidateNested({ each: true }) @Type(() => CreateCostItemDto) items: CreateCostItemDto[];
  @ApiPropertyOptional({ maxLength: 5000, description: 'Ghi chú của thợ về báo giá.' })
  @IsOptional() @IsString() @MaxLength(5000) note?: string;
  @ApiPropertyOptional({ type: () => PartDeclarationInputDto, isArray: true, maxItems: 20, description: 'Linh kiện sẽ thay kèm giá; khách duyệt báo giá là duyệt luôn danh sách này, giá linh kiện cộng vào hóa đơn.' })
  @IsOptional() @IsArray() @ArrayMaxSize(20) @ValidateNested({ each: true }) @Type(() => PartDeclarationInputDto) partDeclarations?: PartDeclarationInputDto[];
}
export class CreateAdditionalCostDto extends CreateQuotationDto {
  @Transform(({ value }) => typeof value === 'string' ? value.trim() : value)
  @ApiProperty({ maxLength: 2000, description: 'Lý do cần chi phí phát sinh.' })
  @IsString({ message: 'Vui lòng nhập lý do.' }) @IsNotEmpty({ message: 'Vui lòng nhập lý do.' }) @MaxLength(2000, { message: 'Lý do tối đa 2000 ký tự.' }) @HasLetterOrDigit({ message: 'Lý do cần có chữ hoặc số, không chỉ emoji hay ký hiệu.' }) reason: string;
  @ApiPropertyOptional({ type: [String], maxItems: 10, description: 'Các tham chiếu bằng chứng kèm chi phí phát sinh, nếu có.' })
  @IsOptional() @IsArray() @ArrayMaxSize(10) @IsString({ each: true }) evidenceUrls?: string[];
}
export class FinancialDecisionDto {
  @ApiProperty({ enum: ['APPROVE', 'REJECT'], example: 'APPROVE', description: 'Khách duyệt hoặc từ chối báo giá/chi phí phát sinh.' })
  @IsIn(['APPROVE', 'REJECT']) action: 'APPROVE' | 'REJECT';
  @ApiPropertyOptional({ description: 'Chỉ dùng khi từ chối báo giá của đơn đã đồng ý phí kiểm tra: khách xác nhận đã biết phí kiểm tra. Bỏ qua với chi phí phát sinh.' })
  @IsOptional() @IsBoolean() inspectionFeeAcknowledged?: boolean;
  @ApiPropertyOptional({ maxLength: 300, description: 'Lý do từ chối báo giá, không bắt buộc. Bỏ qua khi duyệt.' })
  @Transform(({ value }) => typeof value === 'string' ? value.trim() : value)
  @IsOptional() @IsString() @MaxLength(300) reason?: string;
}
