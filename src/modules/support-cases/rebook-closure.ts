import { ConflictException } from '@nestjs/common';
import { In, type EntityManager } from 'typeorm';
import { SupportCaseRebookProposal } from './entities/support-case-rebook-proposal.entity';

/** Caller holds the case lock, shared with proposal decisions and new-order linking. */
export async function assertGenericRebookClosureAllowed(manager: EntityManager, caseId: string): Promise<void> {
  const live = await manager.count(SupportCaseRebookProposal, {
    where: { caseId, status: In(['PENDING', 'ACCEPTED']) },
  });
  if (live) throw new ConflictException('Hồ sơ đang theo dõi phương án đặt lại. Rút phương án đang chờ hoặc dùng kết luận đặt lại khi đã có đơn mới.');
}

/** An accepted proposal without a new order stays open; no timeout is inferred. */
export function rebookClosureOutcome(status: string | undefined, newOrderId: string | null | undefined): 'REBOOKED' | 'NOT_REBOOKED' | null {
  if (status === 'ACCEPTED' && newOrderId) return 'REBOOKED';
  if (status === 'DECLINED' && !newOrderId) return 'NOT_REBOOKED';
  return null;
}
