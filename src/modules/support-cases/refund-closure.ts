import { ConflictException } from '@nestjs/common';
import { MoreThan, type EntityManager } from 'typeorm';
import { BusinessException } from '../../common/exceptions/business.exception';
import { ErrorCodes } from '../../shared/constants';
import { SupportCaseRefundProposal } from './entities/support-case-refund-proposal.entity';

/**
 * D3 (DECISIONS_R4 C1, C4). Caller holds the case lock, so a concurrent propose or approve waits for it.
 * - A pending refund proposal still in time blocks every generic close of the case (withdraw it, or let it be decided).
 *   One past its deadline no longer blocks; the next propose/approve/reject on the case marks it EXPIRED.
 */
export async function assertGenericRefundClosureAllowed(manager: EntityManager, caseId: string): Promise<void> {
  const live = await manager.count(SupportCaseRefundProposal, { where: { caseId, status: 'PENDING', expiresAt: MoreThan(new Date()) } });
  if (live) {
    throw new ConflictException('Hồ sơ đang có đề xuất hoàn tiền chờ duyệt. Rút đề xuất hoặc chờ người duyệt trước khi kết luận.');
  }
}

/**
 * PO 24/12/2026: the generic resolve never moves money, whatever the case and whether or not it ever had a proposal.
 * A wallet refund is proposed by the assigned manager and run when an admin approves it.
 */
export function assertNotGenericRefund(resolutionCode: string): void {
  if (resolutionCode === 'refund_to_wallet') {
    throw new BusinessException(ErrorCodes.REFUND_REQUIRES_APPROVAL,
      'Không hoàn tiền trực tiếp khi kết luận hồ sơ. Vui lòng tạo đề xuất hoàn tiền để Admin duyệt.');
  }
}
