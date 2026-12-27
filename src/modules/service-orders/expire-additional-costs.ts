import { EntityManager, In, LessThanOrEqual, Not } from 'typeorm';
import { QuoteDispute } from '../booking-guarantee/entities/quote-dispute.entity';
import { AdditionalCostRequest } from './entities/additional-cost-request.entity';
import { AdditionalCostStatus } from '../../shared/enums';

/**
 * Caller holds the order lock, also used by approval. Expiration never approves work. A cost a manager is looking at
 * (SM-03) does not run out meanwhile: reporting and concluding take the same order lock, so the list read here holds.
 */
export async function expireAdditionalCosts(manager: EntityManager, orderId: string): Promise<void> {
  const open = await manager.find(QuoteDispute, { where: { serviceOrderId: orderId, targetType: 'ADDITIONAL_COST', status: 'OPEN' } });
  const underReview = open.flatMap(dispute => (dispute.additionalCostRequestId ? [dispute.additionalCostRequestId] : []));
  await manager.update(AdditionalCostRequest, {
    ...(underReview.length ? { id: Not(In(underReview)) } : {}),
    serviceOrderId: orderId,
    status: AdditionalCostStatus.PENDING_APPROVAL,
    expiresAt: LessThanOrEqual(new Date()),
  }, { status: AdditionalCostStatus.EXPIRED });
}
