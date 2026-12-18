import { IsNull, type EntityManager } from 'typeorm';
import { BusinessException } from '../../common/exceptions/business.exception';
import { ErrorCodes } from '../../shared/constants';
import { SupportCaseSafetyPause } from './entities/support-case-safety-pause.entity';

/**
 * D01 (SM R2, docs/SM-R2-HOP-DONG-GIAI-DOAN-2.md §3): a safety pause is in force on this order. Read it under the order
 * lock, at every place an order becomes COMPLETED (service-orders finalizeIfSatisfied, finance online, cash and no-charge
 * paths, and the paid-order sweep). Deliberately separate from isCompletionHeld and from any finance helper: a pause
 * holds only the completion, never a payment, and nothing releases it but the case owner.
 */
export async function isSafetyPaused(manager: EntityManager, orderId: string): Promise<boolean> {
  return await manager.count(SupportCaseSafetyPause, { where: { serviceOrderId: orderId, releasedAt: IsNull() } }) > 0;
}

/** A case is never closed over a pause it holds: the owner releases it first (§3). */
export async function assertNoSafetyPauseOnCase(manager: EntityManager, caseId: string): Promise<void> {
  if (await manager.count(SupportCaseSafetyPause, { where: { caseId, releasedAt: IsNull() } }) > 0) {
    throw new BusinessException(ErrorCodes.SUPPORT_ACTION_UNAVAILABLE, 'Hồ sơ đang tạm dừng an toàn. Gỡ tạm dừng trước khi đóng hồ sơ.');
  }
}

export const SAFETY_PAUSE_SQL = `NOT EXISTS (SELECT 1 FROM support_case_safety_pauses sp
  WHERE sp.service_order_id = o.id AND sp.released_at IS NULL)`;
