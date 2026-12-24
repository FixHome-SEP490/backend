import { ConflictException } from '@nestjs/common';
import { MoreThan, type EntityManager } from 'typeorm';
import { SupportCaseRefundProposal } from './entities/support-case-refund-proposal.entity';

/**
 * D3 (DECISIONS_R4 C1, C4). Caller holds the case lock, so a concurrent propose or approve waits for it.
 * - A pending refund proposal still in time blocks every generic close of the case (withdraw it, or let it be decided).
 *   One past its deadline no longer blocks; the next propose/approve/reject on the case marks it EXPIRED.
 * - A case that ever had a proposal (any status) is never refunded by the generic resolve.
 */
export async function assertGenericRefundClosureAllowed(manager: EntityManager, caseId: string, resolutionCode: string): Promise<void> {
  const live = await manager.count(SupportCaseRefundProposal, { where: { caseId, status: 'PENDING', expiresAt: MoreThan(new Date()) } });
  if (live) {
    throw new ConflictException('Hồ sơ đang có đề xuất hoàn tiền chờ duyệt. Rút đề xuất hoặc chờ người duyệt trước khi kết luận.');
  }
  if (resolutionCode === 'refund_to_wallet' && await manager.count(SupportCaseRefundProposal, { where: { caseId } })) {
    throw new ConflictException('Hồ sơ đã có đề xuất hoàn tiền. Hoàn tiền cho hồ sơ này chỉ qua đề xuất và duyệt.');
  }
}
