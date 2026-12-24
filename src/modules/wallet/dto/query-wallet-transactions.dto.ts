import { ApiPropertyOptional, OmitType } from '@nestjs/swagger';
import { MAX_PAGE } from '../../../shared/dto/page-size-query.dto';
import { Type } from 'class-transformer';
import { IsEnum, IsIn, IsInt, IsOptional, IsString, IsUUID, Max, MaxLength, Min } from 'class-validator';
import { WalletTransactionType } from '../../../shared/enums';
import { QueueDateField } from '../../../shared/dto/queue-filter.dto';
import { NoUnsafeText } from '../../../shared/validation/text.validators';
import { LEDGER_REFERENCE_FILTERS, type LedgerReferenceFilter } from '../wallet-ledger';

export class QueryWalletTransactionsDto {
  @ApiPropertyOptional({ description: 'Trang cần lấy', default: 1, minimum: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(MAX_PAGE)
  page?: number = 1;

  @ApiPropertyOptional({ description: 'Số lượng bản ghi mỗi trang', default: 20, minimum: 1, maximum: 100 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number = 20;

  @ApiPropertyOptional({
    description: 'Lọc theo loại giao dịch',
    enum: WalletTransactionType,
  })
  @IsOptional()
  @IsEnum(WalletTransactionType)
  type?: WalletTransactionType;

  /** L08 (F9): ISO instant, inclusive. The Web sends 00:00 Vietnam time. */
  @QueueDateField('from')
  dateFrom?: string;

  /** L08 (F9): ISO instant, exclusive. Must be after dateFrom. */
  @QueueDateField('to')
  dateTo?: string;

  @ApiPropertyOptional({ description: 'L08: chỉ các giao dịch thuộc đơn này (theo liên kết thật, không theo mô tả). Cần order:read_related và invoice:read_related.' })
  @IsOptional()
  @IsUUID()
  serviceOrderId?: string;

  @ApiPropertyOptional({ description: 'L08: mã đơn chính xác (không tìm một phần). Không gửi cùng serviceOrderId.' })
  @IsOptional()
  @IsString()
  @MaxLength(40)
  @NoUnsafeText()
  orderCode?: string;

  @ApiPropertyOptional({ description: 'L08: loại tham chiếu; NONE = giao dịch không có tham chiếu', enum: LEDGER_REFERENCE_FILTERS })
  @IsOptional()
  @IsIn(LEDGER_REFERENCE_FILTERS)
  referenceType?: LedgerReferenceFilter;

  @ApiPropertyOptional({ description: 'L08: mã tham chiếu chính xác, cần referenceType' })
  @IsOptional()
  @IsString()
  @MaxLength(128)
  @NoUnsafeText()
  referenceId?: string;
}

/** L08: the same filters without paging, for the period and subset totals. */
export class QueryWalletLedgerSummaryDto extends OmitType(QueryWalletTransactionsDto, ['page', 'limit'] as const) {}
