import type { EntityManager } from 'typeorm';
import { AssistedBookingDraft } from './entities/assisted-booking-draft.entity';

/**
 * D2: closing a case ends its pending drafts under the case lock the caller holds, so a customer can never accept a
 * draft whose case is already decided. Statuses other than PENDING are kept as they are.
 */
export async function invalidateAssistedDraftsForCase(manager: EntityManager, caseId: string, reason = 'CASE_CLOSED'): Promise<void> {
  if (!await manager.count(AssistedBookingDraft, { where: { caseId, status: 'PENDING' } })) return;
  const now = new Date();
  await manager.update(AssistedBookingDraft, { caseId, status: 'PENDING' },
    { status: 'INVALIDATED', invalidatedReason: reason, decidedAt: now, updatedAt: now, version: () => 'version + 1' });
}
