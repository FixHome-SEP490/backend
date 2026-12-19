import 'reflect-metadata';
import { ForbiddenException, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import { ROLES_KEY } from '../../common/decorators/roles.decorator';
import { PERMISSION_KEY } from '../../common/decorators/require-permission.decorator';
import { RepairEvidence } from '../service-orders/entities/repair-evidence.entity';
import { Role } from '../../shared/enums';
import { SupportCase } from './entities/support-case.entity';
import { readCaseEvidencePhoto } from './case-evidence';
import { SupportCasesController } from './support-cases.controller';

const CASE_ID = 'aaaaaaaa-0000-4000-8000-000000000001';
const PHOTO_ID = 'bbbbbbbb-0000-4000-8000-000000000002';
const SM = { id: 'manager-1', role: Role.SERVICE_MANAGER };
const stopCase = (over: Partial<SupportCase> = {}) => ({
  id: CASE_ID, serviceOrderId: 'order-1', technicianId: 'tech-1', customerId: 'customer-1', createdByUserId: 'tech-1',
  evidenceRefs: [PHOTO_ID.toUpperCase()], ...over,
}) as SupportCase;
const photo = (over: Partial<RepairEvidence> = {}) => ({
  id: PHOTO_ID, serviceOrderId: 'order-1', uploaderId: 'tech-1', mimeType: 'image/jpeg',
  mediaUrl: 'cloudinary://evidence/fixhome/evidence/order-1/tech-1/abc', ...over,
}) as RepairEvidence;

function setup(item: SupportCase | null = stopCase(), evidence: RepairEvidence | null = photo(), granted = true) {
  const manager = { findOneBy: vi.fn(async (entity: unknown, where: Record<string, unknown>) => {
    if (entity === SupportCase) return item && item.id === where.id ? item : null;
    if (entity === RepairEvidence) return evidence && evidence.id === where.id && evidence.serviceOrderId === where.serviceOrderId ? evidence : null;
    return null;
  }) };
  const storage = { expiringPhotoUrl: vi.fn(async () => 'https://signed.example/photo') };
  const rbac = { hasPermission: vi.fn(async () => granted) };
  const read = (actor: { id: string; role: string } = SM, evidenceId = PHOTO_ID) =>
    readCaseEvidencePhoto(manager as any, storage, rbac, CASE_ID, evidenceId, actor);
  return { manager, storage, rbac, read };
}

describe('case evidence photo (A07)', () => {
  it('gives a manager a short-lived link to a photo the case lists, from the party who opened it, on its own order', async () => {
    const { read, storage, rbac } = setup();
    await expect(read()).resolves.toEqual({ caseId: CASE_ID, evidenceId: PHOTO_ID, mimeType: 'image/jpeg',
      url: 'https://signed.example/photo', expiresInSeconds: 300 });
    expect(storage.expiringPhotoUrl).toHaveBeenCalledWith(photo().mediaUrl, 'image/jpeg');
    expect(rbac.hasPermission).toHaveBeenCalledWith(Role.SERVICE_MANAGER, 'support:read_all', SM.id);
  });

  it('refuses parties and staff without the case read permission before reading anything', async () => {
    for (const role of [Role.CUSTOMER, Role.TECHNICIAN]) {
      const { read, manager } = setup();
      await expect(read({ id: 'x', role })).rejects.toBeInstanceOf(ForbiddenException);
      expect(manager.findOneBy).not.toHaveBeenCalled();
    }
    const { read, manager } = setup(stopCase(), photo(), false);
    await expect(read()).rejects.toBeInstanceOf(ForbiddenException);
    expect(manager.findOneBy).not.toHaveBeenCalled();
  });

  it('answers the same 404 and signs nothing for any photo outside this case', async () => {
    const refusals: Array<[SupportCase | null, RepairEvidence | null]> = [
      [null, photo()],                                                    // unknown case
      [stopCase({ evidenceRefs: [] }), photo()],                          // not listed on the case
      [stopCase({ evidenceRefs: null }), photo()],
      [stopCase(), photo({ serviceOrderId: 'order-2' })],                 // stored on another order
      [stopCase(), photo({ uploaderId: 'customer-1' })],                  // not from the party who opened the case
      [stopCase(), photo({ uploaderId: 'tech-9' })],                      // not a party of the case
      [stopCase(), photo({ mimeType: 'application/pdf' })],               // not a photo
      [stopCase({ serviceOrderId: null }), photo()],
      [stopCase(), null],
    ];
    for (const [item, evidence] of refusals) {
      const { read, storage } = setup(item, evidence);
      await expect(read()).rejects.toBeInstanceOf(NotFoundException);
      expect(storage.expiringPhotoUrl).not.toHaveBeenCalled();
    }
  });

  it('keeps a storage outage distinct from a missing photo so the screen can offer a retry', async () => {
    const empty = setup();
    empty.storage.expiringPhotoUrl.mockResolvedValueOnce('');
    await expect(empty.read()).rejects.toBeInstanceOf(NotFoundException);
    const down = setup();
    down.storage.expiringPhotoUrl.mockRejectedValueOnce(new ServiceUnavailableException('Evidence access is temporarily unavailable'));
    await expect(down.read()).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('is a manager/admin case read route that is never cached', () => {
    const handler = SupportCasesController.prototype.evidencePhoto;
    expect(Reflect.getMetadata(ROLES_KEY, handler) ?? Reflect.getMetadata(ROLES_KEY, SupportCasesController)).toEqual([Role.SERVICE_MANAGER, Role.ADMIN]);
    expect(Reflect.getMetadata(PERMISSION_KEY, handler) ?? Reflect.getMetadata(PERMISSION_KEY, SupportCasesController)).toEqual(['support:read_all']);
    expect(Reflect.getMetadata('__headers__', handler)).toEqual([{ name: 'Cache-Control', value: 'no-store' }]);
  });
});
