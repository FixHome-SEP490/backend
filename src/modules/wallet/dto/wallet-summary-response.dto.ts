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

  @ApiProperty({ description: 'Luôn 0: PO 26/12/2026 đã bỏ khoản bảo đảm khi dừng hợp tác. Giữ trường để app cũ không vỡ.', example: 0 })
  securityReserveHeld: number;

  @ApiProperty({ description: 'FH-13: khoản bảo đảm thật đang giữ và số còn rút được; null khi không giữ gì. Không đổi số dư.', nullable: true, example: { heldVnd: 100000, withdrawableVnd: 550000 } })
  securityHold: { heldVnd: number; withdrawableVnd: number } | null;

  @ApiProperty({ description: 'Số tiền có thể rút = MAX(availableBalance - minimumBalance - securityReserveHeld, 0) (VND)', example: 650000 })
  withdrawableBalance: number;

  @ApiProperty({ description: 'Đủ điều kiện nhận việc mới (balance >= minimumBalance)', example: true })
  eligibleForJobs: boolean;

  @ApiProperty({ description: 'SM-07: trạng thái hợp tác, tách khỏi mức ký quỹ. EXITED: đã dừng hợp tác, không nhắc nạp tiền để nhận việc.', enum: ['ACTIVE', 'EXITED'], example: 'ACTIVE' })
  cooperationState: 'ACTIVE' | 'EXITED';

  @ApiProperty({ description: 'Đã dừng hợp tác và các việc cũ đã xong: không giữ lại mức tối thiểu nữa.', example: false })
  minimumReleased: boolean;

  @ApiProperty({ description: 'Phần số dư khả dụng đang giữ lại (VND) = MAX(availableBalance, 0) - withdrawableBalance', example: 200000 })
  retainedBalance: number;

  @ApiProperty({ description: 'Lúc hệ thống xác nhận không còn việc cũ sau khi dừng hợp tác; null khi chưa xác nhận.', nullable: true, example: null })
  obligationsClearedAt: string | null;
}
