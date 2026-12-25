import { ApiProperty } from '@nestjs/swagger';

export class WalletSummaryResponseDto {
  @ApiProperty({ description: 'ID của ví', example: 'd3b07384-d113-49d9-bb43-a62145b206a4' })
  id: string;

  @ApiProperty({ description: 'ID của Kỹ thuật viên', example: 'a1b07384-d113-49d9-bb43-a62145b206a1' })
  technicianId: string;

  @ApiProperty({ description: 'Số dư thực tế hiện tại (VND)', example: 850000 })
  balance: number;

  @ApiProperty({ description: 'Số tiền đang chờ duyệt rút (VND)', example: 0 })
  pendingWithdrawal: number;

  @ApiProperty({
    description:
      'Số tiền đã duyệt và đang chuyển về ngân hàng (VND). Đã trừ khỏi balance, nên không trừ lần nữa khi tính số dư khả dụng.',
    example: 0,
  })
  processingWithdrawal: number;

  @ApiProperty({ description: 'Số tiền rút tối thiểu mỗi lần (VND)', example: 10000 })
  minimumWithdrawal: number;

  @ApiProperty({ description: 'Hạn mức số dư tối thiểu yêu cầu (VND)', example: 200000 })
  minimumBalance: number;

  @ApiProperty({ description: 'Số dư khả dụng = balance - pendingWithdrawal (VND)', example: 850000 })
  availableBalance: number;

  @ApiProperty({ description: 'Khoản bảo đảm đang giữ khi dừng hợp tác (V3 C03). Chỉ giảm số tiền rút được; không tính vào mức tối thiểu nhận việc (D03). 0 khi chưa áp dụng.', example: 0 })
  securityReserveHeld: number;

  @ApiProperty({ description: 'FH-13: khoản bảo đảm thật đang giữ và số còn rút được; null khi không giữ gì. Không đổi số dư.', nullable: true, example: { heldVnd: 100000, withdrawableVnd: 550000 } })
  securityHold: { heldVnd: number; withdrawableVnd: number } | null;

  @ApiProperty({ description: 'Số tiền có thể rút = MAX(availableBalance - minimumBalance - securityReserveHeld, 0) (VND)', example: 650000 })
  withdrawableBalance: number;

  @ApiProperty({ description: 'Đủ điều kiện nhận việc mới (balance >= minimumBalance)', example: true })
  eligibleForJobs: boolean;
}
