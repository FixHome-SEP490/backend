import { ConflictException } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import { assertCheckinFaceCleared, recordCheckinFaceOutcome } from './checkin-face-clearance';
import { CheckinFaceReviewService } from './checkin-face-review.service';
import { CheckinFaceReview } from './entities/checkin-face-review.entity';

import { WarrantyClaim } from './entities/warranty-claim.entity';
import { RepairEvidence } from './entities/repair-evidence.entity';
import { WarrantyVisitEvidence } from './entities/warranty-visit-evidence.entity';
import { WarrantyVisit } from './entities/warranty-visit.entity';

const ORDER = 'order-1';
const TECH = 'tech-1';

const managerWith = (row: Partial<CheckinFaceReview> | null) => ({ findOne: vi.fn().mockResolvedValue(row) }) as any;

describe('assertCheckinFaceCleared', () => {
  it('lets an order with no review through (older orders, or the rule off)', async () => {
    await expect(assertCheckinFaceCleared(managerWith(null), ORDER, TECH)).resolves.toBeUndefined();
  });

  it('lets an approved face through', async () => {
    await expect(assertCheckinFaceCleared(managerWith({ status: 'approved' }), ORDER, TECH)).resolves.toBeUndefined();
  });

  it('stops a face that waits for a manager, and one that was rejected', async () => {
    await expect(assertCheckinFaceCleared(managerWith({ status: 'pending' }), ORDER, TECH)).rejects.toThrow(/chờ quản lý/);
    await expect(assertCheckinFaceCleared(managerWith({ status: 'rejected' }), ORDER, TECH)).rejects.toThrow(/chụp lại/);
  });
});

describe('recordCheckinFaceOutcome', () => {
  it('writes one row per order of the visit under a single group id', async () => {
    const save = vi.fn();
    const manager = { create: (_: unknown, v: object) => v, save } as any;
    await recordCheckinFaceOutcome(manager, TECH, { similarity: 72, pending: true }, [
      { orderId: 'a', evidenceId: 'ea' }, { orderId: 'b', evidenceId: 'eb' },
    ]);
    const rows = save.mock.calls[0][1];
    expect(rows).toHaveLength(2);
    expect(rows[0].groupId).toBe(rows[1].groupId);
    expect(rows.map((r: CheckinFaceReview) => [r.serviceOrderId, r.status])).toEqual([['a', 'pending'], ['b', 'pending']]);
  });
});

describe('CheckinFaceReviewService.review', () => {
  function make(
    row: Partial<CheckinFaceReview> | null,
    warrantyProof?: { tryClearCheckIn: ReturnType<typeof vi.fn> },
    photos: { checkin?: boolean; registered?: boolean; group?: Partial<CheckinFaceReview>[] } = {},
  ) {
    const update = vi.fn();
    const evidenceWhere: unknown[] = [];
    const registeredQuery = { innerJoin: vi.fn().mockReturnThis(), where: vi.fn().mockReturnThis(), andWhere: vi.fn().mockReturnThis(), orderBy: vi.fn().mockReturnThis(),
      getOne: vi.fn(async () => (photos.registered === false ? null : { id: 'doc', storageObjectPath: 'kyc/face' })) };
    const manager = {
      findOne: vi.fn().mockResolvedValue(row),
      find: vi.fn(async () => photos.group ?? (row ? [row] : [])),
      update,
      getRepository: vi.fn(() => ({ createQueryBuilder: () => registeredQuery })),
      findOneBy: vi.fn(async (entity: unknown, where: unknown) => {
        if (entity === WarrantyVisit) return { id: 'visit-1', warrantyClaimId: 'claim-1' };
        if (entity === WarrantyClaim) return { id: 'claim-1', serviceOrderId: ORDER };
        if (entity === RepairEvidence || entity === WarrantyVisitEvidence) { evidenceWhere.push(where); return photos.checkin === false ? null : { id: 'e', mediaUrl: 'x' }; }
        return null;
      }),
    } as any;
    const dataSource = { transaction: (fn: (m: unknown) => unknown) => fn(manager), manager } as any;
    const notifications = { createNotification: vi.fn() } as any;
    const service = new CheckinFaceReviewService({} as any, {} as any, dataSource, notifications, {} as any, {} as any, {} as any, warrantyProof as any);
    return { service, update, notifications, evidenceWhere, registeredQuery };
  }

  it('asks for a reason when rejecting', async () => {
    const { service, update } = make({ id: 'r', status: 'pending' });
    await expect(service.review('r', 'sm', { approve: false, note: ' ab ' })).rejects.toThrow(/lý do/);
    expect(update).not.toHaveBeenCalled();
  });

  it('approves every pending row of the visit and tells the technician', async () => {
    const { service, update, notifications } = make({ id: 'r', status: 'pending', groupId: 'g', serviceOrderId: ORDER, technicianId: TECH, evidenceId: 'e' });
    await service.review('r', 'sm', { approve: true });
    expect(update).toHaveBeenCalledWith(CheckinFaceReview, { groupId: 'g', status: 'pending' }, expect.objectContaining({ status: 'approved', reviewedBy: 'sm' }));
    expect(notifications.createNotification).toHaveBeenCalledWith(expect.objectContaining({ userId: TECH, type: 'CHECKIN_FACE_APPROVED' }));
  });

  it('rejects with the reason and does not decide twice', async () => {
    const { service, notifications } = make({ id: 'r', status: 'pending', groupId: 'g', serviceOrderId: ORDER, technicianId: TECH });
    await service.review('r', 'sm', { approve: false, note: 'Không phải kỹ thuật viên' });
    expect(notifications.createNotification).toHaveBeenCalledWith(expect.objectContaining({ type: 'CHECKIN_FACE_REJECTED', message: expect.stringContaining('Không phải kỹ thuật viên') }));
    await expect(make({ id: 'r', status: 'approved' }).service.review('r', 'sm', { approve: true })).rejects.toBeInstanceOf(ConflictException);
  });

  it('clears warranty visit face and tries check-in completion on approve, and notifies using WARRANTY_CLAIM', async () => {
    const warrantyProof = { tryClearCheckIn: vi.fn().mockResolvedValue(true) };
    const { service, update, notifications } = make(
      { id: 'r-w', status: 'pending', groupId: 'g-w', serviceOrderId: null, warrantyVisitId: 'visit-1', technicianId: TECH, evidenceId: 'e' },
      warrantyProof,
    );
    await service.review('r-w', 'sm', { approve: true });
    expect(update).toHaveBeenCalledWith(WarrantyVisit, { id: 'visit-1' }, expect.objectContaining({ faceClearedAt: expect.any(Date) }));
    expect(warrantyProof.tryClearCheckIn).toHaveBeenCalledWith('visit-1');
    expect(notifications.createNotification).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'CHECKIN_FACE_APPROVED', referenceType: 'WARRANTY_CLAIM', referenceId: 'claim-1' }),
    );
  });

  describe('FINAL F03: approval needs both photos of the same record', () => {
    const pending = { id: 'r', status: 'pending' as const, groupId: 'g', serviceOrderId: ORDER, technicianId: TECH, evidenceId: 'e', createdAt: new Date('2026-12-20T02:00:00Z') };

    it('checks the check-in photo against the same order, technician and kind, and the registered face no newer than the row', async () => {
      const { service, evidenceWhere, registeredQuery } = make(pending);
      await service.review('r', 'sm', { approve: true });
      expect(evidenceWhere[0]).toEqual({ id: 'e', serviceOrderId: ORDER, uploaderId: TECH, type: 'checkin_face' });
      expect(registeredQuery.andWhere).toHaveBeenCalledWith('d.created_at <= :at', { at: pending.createdAt });
    });

    it.each([
      ['an older row with no evidence reference', { ...pending, evidenceId: null }, {}],
      ['a check-in photo that is gone', pending, { checkin: false }],
      ['no registered face', pending, { registered: false }],
      ['one order of the visit without its photo', pending, { group: [pending, { ...pending, id: 'r2', serviceOrderId: 'order-2', evidenceId: null }] }],
    ])('refuses to approve %s, changing nothing', async (_label, row, photos) => {
      const { service, update, notifications } = make(row, undefined, photos);
      await expect(service.review('r', 'sm', { approve: true })).rejects.toMatchObject({ response: { code: 'CHECKIN_FACE_EVIDENCE_INCOMPLETE' }, status: 409 });
      expect(update).not.toHaveBeenCalled();
      expect(notifications.createNotification).not.toHaveBeenCalled();
    });

    it('still lets the manager reject (ask for a retake) when a photo is missing', async () => {
      const { service, update } = make({ ...pending, evidenceId: null }, undefined, { checkin: false, registered: false });
      await service.review('r', 'sm', { approve: false, note: 'Thiếu ảnh, chụp lại giúp' });
      expect(update).toHaveBeenCalledWith(CheckinFaceReview, { groupId: 'g', status: 'pending' }, expect.objectContaining({ status: 'rejected' }));
    });
  });
});
