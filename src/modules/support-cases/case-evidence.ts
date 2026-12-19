import { ForbiddenException, NotFoundException } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import type { RbacService } from '../rbac/rbac.service';
import { RepairEvidence } from '../service-orders/entities/repair-evidence.entity';
import { STAFF_PHOTO_TTL_SECONDS, type OrderEvidenceStorage } from '../media/order-evidence-storage.service';
import { Role } from '../../shared/enums';
import { SupportCase } from './entities/support-case.entity';

export type CaseEvidencePhoto = { caseId: string; evidenceId: string; mimeType: string; url: string; expiresInSeconds: number };

const PHOTO_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const NOT_AVAILABLE = 'Ảnh không thuộc hồ sơ này hoặc không còn xem được.';

/**
 * A07: one private photo of one case, as a short-lived link. Only for staff who may read cases, only a photo the case
 * itself lists, stored on the case's own order and uploaded by the party who opened the case. Every refusal past the
 * permission check is the same 404, so photo ids of other cases or orders cannot be probed. The link is returned to
 * the caller only: never logged, stored or sent in a notification.
 */
export async function readCaseEvidencePhoto(
  manager: EntityManager, storage: Pick<OrderEvidenceStorage, 'expiringPhotoUrl'>, rbac: Pick<RbacService, 'hasPermission'>,
  caseId: string, evidenceId: string, actor: { id: string; role: string },
): Promise<CaseEvidencePhoto> {
  const staff = actor?.role === Role.SERVICE_MANAGER || actor?.role === Role.ADMIN;
  if (!staff || !actor.id || !await rbac.hasPermission(actor.role, 'support:read_all', actor.id)) {
    throw new ForbiddenException('Support case read required');
  }
  const item = await manager.findOneBy(SupportCase, { id: caseId });
  const wanted = evidenceId.toLowerCase();
  const listed = Array.isArray(item?.evidenceRefs) && item.evidenceRefs.some(ref => typeof ref === 'string' && ref.toLowerCase() === wanted);
  if (!item?.serviceOrderId || !item.createdByUserId || !listed) throw new NotFoundException(NOT_AVAILABLE);
  const photo = await manager.findOneBy(RepairEvidence, { id: wanted, serviceOrderId: item.serviceOrderId });
  const party = photo && (photo.uploaderId === item.technicianId || photo.uploaderId === item.customerId);
  if (!photo || !party || photo.uploaderId !== item.createdByUserId || !PHOTO_TYPES.has(photo.mimeType ?? '')) {
    throw new NotFoundException(NOT_AVAILABLE);
  }
  const url = await storage.expiringPhotoUrl(photo.mediaUrl, photo.mimeType);
  if (!url) throw new NotFoundException(NOT_AVAILABLE);
  return { caseId: item.id, evidenceId: photo.id, mimeType: photo.mimeType!, url, expiresInSeconds: STAFF_PHOTO_TTL_SECONDS };
}
