import { describe, expect, it, vi } from 'vitest';
import { ErrorCodes } from '../../shared/constants/error-codes';
import {
  CheckInResult,
  Role,
  WarrantyClaimStatus,
  WarrantyEvidenceType,
  WarrantyInspectionResult,
  WarrantyVisitStatus,
} from '../../shared/enums';
import { WarrantyVisitProofService } from './warranty-visit-proof.service';

const TECH = { id: 'tech-1', role: Role.TECHNICIAN };
const STRANGER_TECH = { id: 'tech-2', role: Role.TECHNICIAN };
const VALID_PNG = {
  buffer: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 1]),
  mimetype: 'image/png',
  size: 12,
};

function makeService(options: {
  claim?: Record<string, unknown> | null;
  visit?: Record<string, unknown> | null;
  booking?: Record<string, unknown> | null;
  evidenceCount?: number;
  enforced?: boolean;
  failDbSave?: boolean;
  latestFaceReview?: Record<string, unknown> | null;
  faceEnforced?: boolean;
  faceVerifyResult?: { note?: string; review?: { similarity: number | null; pending: boolean } };
} = {}) {
  const claim =
    'claim' in options
      ? options.claim
      : {
          id: 'claim-1',
          serviceOrderId: 'order-1',
          customerId: 'cust-1',
          technicianId: TECH.id,
          status: WarrantyClaimStatus.ACCEPTED,
        };
  const visit =
    'visit' in options
      ? options.visit
      : {
          id: 'visit-1',
          warrantyClaimId: 'claim-1',
          technicianId: TECH.id,
          status: WarrantyVisitStatus.SCHEDULED,
          scheduledAt: new Date(Date.now() + 30 * 60_000),
          proofRequired: true,
          enRouteAt: new Date(Date.now() - 10 * 60_000),
          arrivalVerifiedAt: null,
          faceClearedAt: null,
        };

  const checkInRepo = {
    find: vi.fn().mockResolvedValue([]),
    findOne: vi.fn().mockResolvedValue({ lat: 10.77, lng: 106.7 }),
    create: vi.fn((x) => x),
    save: vi.fn(async (x) => ({ id: 'ci-1', ...x })),
  };
  const evidenceRepo = {
    count: vi.fn().mockResolvedValue(options.evidenceCount ?? 0),
    find: vi.fn().mockResolvedValue([]),
    findOne: vi.fn().mockResolvedValue(null),
    create: vi.fn((x) => x),
    save: vi.fn(async (x) => {
      if (options.failDbSave) throw new Error('db failure');
      return { id: 'ev-1', ...x };
    }),
    delete: vi.fn().mockResolvedValue({ affected: 1 }),
  };
  const visitRepo = {
    find: vi.fn().mockResolvedValue(visit ? [visit] : []),
    findOneBy: vi.fn().mockResolvedValue(visit),
    update: vi.fn().mockResolvedValue({ affected: 1 }),
  };
  const claimRepo = {
    findOne: vi.fn().mockResolvedValue(claim),
    update: vi.fn().mockResolvedValue({ affected: 1 }),
  };
  const faceReviewRepo = {
    find: vi.fn().mockResolvedValue([]),
    create: vi.fn((x) => x),
    save: vi.fn(async (x) => ({ id: 'rev-1', ...x })),
  };

  const manager = {
    findOne: vi.fn(async (entity: { name: string }, opts?: { where?: Record<string, unknown> }) => {
      if (entity.name === 'WarrantyClaim') return claim;
      if (entity.name === 'CheckinFaceReview') return options.latestFaceReview ?? null;
      if (entity.name === 'WarrantyVisitEvidence') {
        if (opts?.where?.id === 'after-1') return { id: 'after-1', warrantyVisitId: 'visit-1', type: WarrantyEvidenceType.AFTER, mediaUrl: 'cloudinary://evidence/after' };
        return opts?.where?.id === 'face-1'
          ? { id: 'face-1', warrantyVisitId: 'visit-1', type: WarrantyEvidenceType.CHECKIN_FACE, mediaUrl: 'cloudinary://evidence/face' }
          : { id: 'ev-1', warrantyVisitId: 'visit-1', type: WarrantyEvidenceType.BEFORE, mediaUrl: 'cloudinary://evidence/before' };
      }
      return null;
    }),
    findOneBy: vi.fn(async (entity: { name: string }) => {
      if (entity.name === 'ServiceOrder') return { id: 'order-1', bookingId: 'booking-1', code: 'FH-001' };
      if (entity.name === 'Booking') {
        return 'booking' in options ? options.booking : { id: 'booking-1', latitudeSnapshot: 10.77, longitudeSnapshot: 106.7 };
      }
      return null;
    }),
    find: vi.fn(async (entity: { name: string }) => {
      if (entity.name === 'WarrantyVisit') return visit ? [visit] : [];
      return [];
    }),
    count: vi.fn().mockResolvedValue(options.evidenceCount ?? 0),
    delete: vi.fn().mockResolvedValue({ affected: 1 }),
    getRepository: vi.fn((entity: { name: string }) => {
      switch (entity.name) {
        case 'WarrantyVisitCheckIn':
          return checkInRepo;
        case 'WarrantyVisitEvidence':
          return evidenceRepo;
        case 'WarrantyVisit':
          return visitRepo;
        case 'WarrantyClaim':
          return claimRepo;
        case 'CheckinFaceReview':
          return faceReviewRepo;
        default:
          return {};
      }
    }),
  };

  const dataSource = {
    manager,
    getRepository: manager.getRepository,
    transaction: vi.fn(async (cb: (m: typeof manager) => unknown) => cb(manager)),
  };

  const evidenceStorage = {
    validate: vi.fn(),
    upload: vi.fn().mockResolvedValue('cloudinary://evidence/visit-1/tech-1/abc'),
    delete: vi.fn().mockResolvedValue(undefined),
    signedUrl: vi.fn(async (u: string) => `https://signed.example/${u}`),
  };
  const configService = {
    getInt: vi.fn(async (_key: string, fallback: number) => fallback),
  };
  const config = {
    get: vi.fn((key: string) => (key === 'WARRANTY_PROOF_ENFORCE' ? String(options.enforced ?? true) : undefined)),
  };
  const notifier = {
    toUser: vi.fn().mockResolvedValue(undefined),
    toManagers: vi.fn().mockResolvedValue(undefined),
  };
  const auditLogService = {
    logWithManager: vi.fn().mockResolvedValue(undefined),
  };
  const checkinFace = {
    enforced: options.faceEnforced ?? true,
    issueChallenge: vi.fn().mockReturnValue({ challenge: 'turn_left', token: 'tok-1', expiresAt: new Date().toISOString() }),
    verify: vi.fn().mockResolvedValue(options.faceVerifyResult ?? { note: 'Liveness đạt.', review: { similarity: 95, pending: false } }),
  };
  const checkinFaceReviews = {
    notifyReviewRequired: vi.fn().mockResolvedValue(undefined),
  };

  const service = new WarrantyVisitProofService(
    dataSource as any,
    visitRepo as any,
    claimRepo as any,
    checkInRepo as any,
    evidenceRepo as any,
    evidenceStorage as any,
    configService as any,
    config as any,
    notifier as any,
    auditLogService as any,
    checkinFace as any,
    checkinFaceReviews as any,
  );

  return {
    service,
    visit,
    claim,
    visitRepo,
    claimRepo,
    checkInRepo,
    evidenceRepo,
    faceReviewRepo,
    evidenceStorage,
    notifier,
    auditLogService,
    checkinFace,
    checkinFaceReviews,
  };
}

describe('WarrantyVisitProofService', () => {
  it('does not set arrivalVerifiedAt when outside geofence and alerts managers', async () => {
    const { service, visit, visitRepo, notifier } = makeService();
    const res = await service.recordArrival(visit as any, { id: 'claim-1', serviceOrderId: 'order-1', customerId: 'cust-1' } as any, {
      lat: 10.95,
      lng: 106.95,
      accuracyMeters: 20,
    });
    expect(res.result).toBe(CheckInResult.OUT_OF_GEOFENCE);
    expect(res.arrivalVerifiedAt).toBeNull();
    expect(visit.arrivalVerifiedAt).toBeNull();
    expect(visitRepo.update).not.toHaveBeenCalled();
    expect(notifier.toManagers).toHaveBeenCalledTimes(1);
  });

  it('sets arrivalVerifiedAt on VALID check-in, clears tracking, touches claim updated_at, and invokes tryClearCheckIn', async () => {
    const { service, visit, visitRepo, claimRepo, notifier } = makeService({
      visit: {
        id: 'visit-1',
        warrantyClaimId: 'claim-1',
        technicianId: TECH.id,
        status: WarrantyVisitStatus.SCHEDULED,
        proofRequired: true,
        enRouteAt: new Date(),
        arrivalVerifiedAt: null,
        faceClearedAt: new Date(),
      },
    });
    const res = await service.recordArrival(visit as any, { id: 'claim-1', serviceOrderId: 'order-1', customerId: 'cust-1' } as any, {
      lat: 10.77,
      lng: 106.7,
      accuracyMeters: 15,
    });
    expect(res.result).toBe(CheckInResult.VALID);
    expect(res.arrivalVerifiedAt).not.toBeNull();
    expect(claimRepo.update).toHaveBeenCalledWith({ id: 'claim-1' }, { updatedAt: expect.any(Date) });
    expect(visitRepo.update).toHaveBeenCalledWith(
      { id: 'visit-1', status: WarrantyVisitStatus.SCHEDULED },
      expect.objectContaining({ status: WarrantyVisitStatus.CHECKED_IN }),
    );
    expect(notifier.toUser).toHaveBeenCalledWith('cust-1', expect.any(String), expect.any(String), 'WARRANTY_TECH_ARRIVED', 'order-1', expect.anything());
  });

  it('rejects recordArrival when not en-route yet or when original order has no coordinates', async () => {
    const notEnRoute = makeService({
      visit: { id: 'visit-1', warrantyClaimId: 'claim-1', technicianId: TECH.id, status: WarrantyVisitStatus.SCHEDULED, enRouteAt: null },
    });
    await expect(
      notEnRoute.service.recordArrival(notEnRoute.visit as any, notEnRoute.claim as any, { lat: 10.77, lng: 106.7, accuracyMeters: 10 }),
    ).rejects.toMatchObject({ response: { code: ErrorCodes.CONFLICT } });

    const noCoords = makeService({ booking: { id: 'booking-1', latitudeSnapshot: null, longitudeSnapshot: null } });
    await expect(
      noCoords.service.recordArrival(noCoords.visit as any, noCoords.claim as any, { lat: 10.77, lng: 106.7, accuracyMeters: 10 }),
    ).rejects.toMatchObject({ response: { code: ErrorCodes.CHECKIN_OUT_OF_GEOFENCE } });
  });

  it('enforces depart window with departAvailableAt, is idempotent, and touches claim updated_at', async () => {
    const tooEarly = makeService({
      visit: {
        id: 'visit-1',
        warrantyClaimId: 'claim-1',
        technicianId: TECH.id,
        status: WarrantyVisitStatus.SCHEDULED,
        scheduledAt: new Date(Date.now() + 180 * 60_000),
        enRouteAt: null,
      },
    });
    await expect(tooEarly.service.depart('claim-1', TECH)).rejects.toMatchObject({
      response: { code: ErrorCodes.ORDER_INVALID_TRANSITION, details: { departAvailableAt: expect.any(String) } },
    });

    const ready = makeService({
      visit: {
        id: 'visit-1',
        warrantyClaimId: 'claim-1',
        technicianId: TECH.id,
        status: WarrantyVisitStatus.SCHEDULED,
        scheduledAt: new Date(Date.now() + 30 * 60_000),
        enRouteAt: null,
      },
    });
    const first = await ready.service.depart('claim-1', TECH);
    expect(first.enRouteAt).toBeTruthy();
    expect(ready.claimRepo.update).toHaveBeenCalled();

    const enRouteAt = new Date('2026-11-28T10:00:00.000Z');
    const already = makeService({
      visit: {
        id: 'visit-1',
        warrantyClaimId: 'claim-1',
        technicianId: TECH.id,
        status: WarrantyVisitStatus.SCHEDULED,
        scheduledAt: new Date(Date.now() + 30 * 60_000),
        enRouteAt,
      },
    });
    const second = await already.service.depart('claim-1', TECH);
    expect(second.enRouteAt).toBe(enRouteAt.toISOString());
    expect(already.visitRepo.update).not.toHaveBeenCalled();
  });

  it('updates live location only while en-route before arrival and never touches claim updated_at', async () => {
    const notStarted = makeService({
      visit: { id: 'visit-1', warrantyClaimId: 'claim-1', technicianId: TECH.id, status: WarrantyVisitStatus.SCHEDULED, enRouteAt: null, arrivalVerifiedAt: null },
    });
    await expect(notStarted.service.updateLocation('claim-1', { lat: 10.77, lng: 106.7 }, TECH)).rejects.toMatchObject({
      response: { code: ErrorCodes.ORDER_INVALID_TRANSITION },
    });

    const arrived = makeService({
      visit: { id: 'visit-1', warrantyClaimId: 'claim-1', technicianId: TECH.id, status: WarrantyVisitStatus.SCHEDULED, enRouteAt: new Date(), arrivalVerifiedAt: new Date() },
    });
    await expect(arrived.service.updateLocation('claim-1', { lat: 10.77, lng: 106.7 }, TECH)).rejects.toMatchObject({
      response: { code: ErrorCodes.ORDER_INVALID_TRANSITION },
    });

    const active = makeService();
    const res = await active.service.updateLocation('claim-1', { lat: 10.771, lng: 106.702 }, TECH);
    expect(res).toMatchObject({ lat: 10.771, lng: 106.702, updatedAt: expect.any(String) });
    expect(active.claimRepo.update).not.toHaveBeenCalled();

    expect(
      active.service.trackingOf(
        { enRouteAt: new Date(), arrivalVerifiedAt: new Date(), lastLat: 10.771, lastLng: 106.702, locationUpdatedAt: new Date() },
        { status: WarrantyClaimStatus.ACCEPTED },
      ),
    ).toBeNull();
  });

  it('handles face upload lifecycle: requires GPS first, auto-pass clears check-in, pending notifies managers, rejected allows retry', async () => {
    const noGps = makeService({
      visit: { id: 'visit-1', warrantyClaimId: 'claim-1', technicianId: TECH.id, status: WarrantyVisitStatus.SCHEDULED, enRouteAt: new Date(), arrivalVerifiedAt: null, faceClearedAt: null },
    });
    await expect(
      noGps.service.uploadFace('claim-1', TECH, { file: [VALID_PNG], challengeFile: [VALID_PNG] }, { challengeToken: 'tok-1' }),
    ).rejects.toMatchObject({ response: { code: ErrorCodes.CONFLICT } });

    const autoPass = makeService({
      visit: { id: 'visit-1', warrantyClaimId: 'claim-1', technicianId: TECH.id, status: WarrantyVisitStatus.SCHEDULED, enRouteAt: new Date(), arrivalVerifiedAt: new Date(), faceClearedAt: null },
      faceVerifyResult: { note: 'Liveness đạt.', review: { similarity: 95, pending: false } },
    });
    const autoRes = await autoPass.service.uploadFace('claim-1', TECH, { file: [VALID_PNG], challengeFile: [VALID_PNG] }, { challengeToken: 'tok-1' });
    expect(autoRes.reviewStatus).toBeNull();
    expect(autoPass.visitRepo.update).toHaveBeenCalledWith(
      { id: 'visit-1', status: WarrantyVisitStatus.SCHEDULED },
      expect.objectContaining({ status: WarrantyVisitStatus.CHECKED_IN }),
    );

    const pending = makeService({
      visit: { id: 'visit-1', warrantyClaimId: 'claim-1', technicianId: TECH.id, status: WarrantyVisitStatus.SCHEDULED, enRouteAt: new Date(), arrivalVerifiedAt: new Date(), faceClearedAt: null },
      faceVerifyResult: { note: 'CẦN KIỂM TRA', review: { similarity: 68, pending: true } },
    });
    const pendingRes = await pending.service.uploadFace('claim-1', TECH, { file: [VALID_PNG], challengeFile: [VALID_PNG] }, { challengeToken: 'tok-1' });
    expect(pendingRes.reviewStatus).toBe('pending');
    expect(pending.checkinFaceReviews.notifyReviewRequired).toHaveBeenCalledWith({ visitId: 'visit-1' }, TECH.id, 68);
    expect(pending.visitRepo.update).not.toHaveBeenCalledWith(
      { id: 'visit-1', status: WarrantyVisitStatus.SCHEDULED },
      expect.objectContaining({ status: WarrantyVisitStatus.CHECKED_IN }),
    );

    const rejectedRetry = makeService({
      visit: { id: 'visit-1', warrantyClaimId: 'claim-1', technicianId: TECH.id, status: WarrantyVisitStatus.SCHEDULED, enRouteAt: new Date(), arrivalVerifiedAt: new Date(), faceClearedAt: null },
      latestFaceReview: { id: 'rev-old', status: 'rejected' },
      faceVerifyResult: { note: 'Liveness đạt.', review: { similarity: 91, pending: false } },
    });
    await expect(
      rejectedRetry.service.uploadFace('claim-1', TECH, { file: [VALID_PNG], challengeFile: [VALID_PNG] }, { challengeToken: 'tok-1' }),
    ).resolves.toMatchObject({ reviewStatus: null });

    const singleEnforced = makeService({
      faceEnforced: true,
      visit: { id: 'visit-1', warrantyClaimId: 'claim-1', technicianId: TECH.id, status: WarrantyVisitStatus.SCHEDULED, enRouteAt: new Date(), arrivalVerifiedAt: new Date(), faceClearedAt: null },
    });
    await expect(
      singleEnforced.service.uploadFace('claim-1', TECH, { file: [VALID_PNG] }, {}),
    ).rejects.toMatchObject({ response: { code: ErrorCodes.VALIDATION_FAILED } });

    const singleNotEnforced = makeService({
      faceEnforced: false,
      visit: { id: 'visit-1', warrantyClaimId: 'claim-1', technicianId: TECH.id, status: WarrantyVisitStatus.SCHEDULED, enRouteAt: new Date(), arrivalVerifiedAt: new Date(), faceClearedAt: null },
    });
    await expect(
      singleNotEnforced.service.uploadFace('claim-1', TECH, { file: [VALID_PNG] }, {}),
    ).resolves.toMatchObject({ reviewStatus: null });
  });

  it('issues the liveness challenge whenever the face check says so, like the booking check-in', async () => {
    const visit = { id: 'visit-1', warrantyClaimId: 'claim-1', technicianId: TECH.id, status: WarrantyVisitStatus.SCHEDULED, enRouteAt: new Date(), arrivalVerifiedAt: new Date(), faceClearedAt: null };
    const { service, checkinFace } = makeService({ faceEnforced: false, visit });
    await expect(service.issueFaceChallenge('claim-1', TECH)).resolves.toMatchObject({ challenge: 'turn_left', token: 'tok-1' });
    expect(checkinFace.issueChallenge).toHaveBeenCalledWith('visit-1', TECH.id);
  });

  it('blocks stranger technicians with 404 (IDOR protection) across proof operations', async () => {
    const { service } = makeService();
    await expect(service.depart('claim-1', STRANGER_TECH)).rejects.toMatchObject({ response: { code: ErrorCodes.NOT_FOUND } });
    await expect(service.updateLocation('claim-1', { lat: 10.77, lng: 106.7 }, STRANGER_TECH)).rejects.toMatchObject({ response: { code: ErrorCodes.NOT_FOUND } });
    await expect(service.issueFaceChallenge('claim-1', STRANGER_TECH)).rejects.toMatchObject({ response: { code: ErrorCodes.NOT_FOUND } });
    await expect(service.uploadEvidence('claim-1', STRANGER_TECH, { type: WarrantyEvidenceType.BEFORE }, VALID_PNG)).rejects.toMatchObject({ response: { code: ErrorCodes.NOT_FOUND } });
    await expect(service.listEvidence('claim-1', STRANGER_TECH)).rejects.toMatchObject({ response: { code: ErrorCodes.NOT_FOUND } });
    await expect(service.deleteEvidence('claim-1', 'ev-1', STRANGER_TECH)).rejects.toMatchObject({ response: { code: ErrorCodes.NOT_FOUND } });
  });

  it('rejects BEFORE upload when visit is not CHECKED_IN', async () => {
    const { service, evidenceStorage } = makeService();
    await expect(
      service.uploadEvidence('claim-1', TECH, { type: WarrantyEvidenceType.BEFORE }, VALID_PNG),
    ).rejects.toMatchObject({ response: { code: ErrorCodes.ORDER_INVALID_TRANSITION } });
    expect(evidenceStorage.upload).not.toHaveBeenCalled();
  });

  it('rejects evidence upload when max count is reached', async () => {
    const { service } = makeService({
      evidenceCount: 20,
      visit: {
        id: 'visit-1',
        warrantyClaimId: 'claim-1',
        technicianId: TECH.id,
        status: WarrantyVisitStatus.CHECKED_IN,
      },
    });
    await expect(
      service.uploadEvidence('claim-1', TECH, { type: WarrantyEvidenceType.BEFORE }, VALID_PNG),
    ).rejects.toMatchObject({ response: { code: ErrorCodes.VALIDATION_FAILED } });
  });

  it('deletes uploaded Cloudinary object when DB save fails after upload', async () => {
    const { service, evidenceStorage } = makeService({
      failDbSave: true,
      visit: {
        id: 'visit-1',
        warrantyClaimId: 'claim-1',
        technicianId: TECH.id,
        status: WarrantyVisitStatus.CHECKED_IN,
      },
    });
    await expect(
      service.uploadEvidence('claim-1', TECH, { type: WarrantyEvidenceType.BEFORE }, VALID_PNG),
    ).rejects.toThrow('db failure');
    expect(evidenceStorage.delete).toHaveBeenCalledWith('cloudinary://evidence/visit-1/tech-1/abc');
  });

  it('lets an after photo go until the re-service is reported done, and no longer', async () => {
    const visit = { id: 'visit-1', warrantyClaimId: 'claim-1', technicianId: TECH.id, status: WarrantyVisitStatus.INSPECTED };
    const open = makeService({ claim: { id: 'claim-1', technicianId: TECH.id, status: WarrantyClaimStatus.IN_PROGRESS }, visit });
    await expect(open.service.deleteEvidence('claim-1', 'after-1', TECH)).resolves.toBeUndefined();
    expect(open.evidenceStorage.delete).toHaveBeenCalledWith('cloudinary://evidence/after');

    const done = makeService({ claim: { id: 'claim-1', technicianId: TECH.id, status: WarrantyClaimStatus.AWAITING_CUSTOMER }, visit: { ...visit, status: WarrantyVisitStatus.COMPLETED } });
    await expect(done.service.deleteEvidence('claim-1', 'after-1', TECH)).rejects.toMatchObject({ response: { code: ErrorCodes.ORDER_INVALID_TRANSITION } });
  });

  it('rejects deleting CHECKIN_FACE evidence', async () => {
    const { service } = makeService({
      visit: {
        id: 'visit-1',
        warrantyClaimId: 'claim-1',
        technicianId: TECH.id,
        status: WarrantyVisitStatus.CHECKED_IN,
      },
    });
    await expect(service.deleteEvidence('claim-1', 'face-1', TECH)).rejects.toMatchObject({
      response: { code: ErrorCodes.ORDER_INVALID_TRANSITION },
    });
  });

  it('checks assertReadyForProposal and assertReadyForCompletion against proofRequired and evidence counts', async () => {
    const { service: missingBefore } = makeService({ evidenceCount: 0 });
    await expect(
      missingBefore.assertReadyForProposal({ id: 'v1', proofRequired: true } as any, WarrantyInspectionResult.COVERED_WORKMANSHIP),
    ).rejects.toMatchObject({ response: { code: ErrorCodes.VALIDATION_FAILED } });

    await expect(
      missingBefore.assertReadyForProposal({ id: 'v1', proofRequired: false } as any, WarrantyInspectionResult.COVERED_WORKMANSHIP),
    ).resolves.toBeUndefined();

    await expect(
      missingBefore.assertReadyForCompletion({ id: 'v1', proofRequired: true } as any),
    ).rejects.toMatchObject({ response: { code: ErrorCodes.VALIDATION_FAILED } });

    const { service: enough } = makeService({ evidenceCount: 1 });
    await expect(enough.assertReadyForCompletion({ id: 'v1', proofRequired: true } as any)).resolves.toBeUndefined();
  });

  it('batches summaryOf queries without N+1 loops', async () => {
    const { service, visitRepo, checkInRepo, evidenceRepo, faceReviewRepo } = makeService();
    visitRepo.find.mockResolvedValue([
      { id: 'v1', proofRequired: true, scheduledAt: new Date(), enRouteAt: null, arrivalVerifiedAt: null, faceClearedAt: null, completeDistanceMeters: null },
      { id: 'v2', proofRequired: true, scheduledAt: new Date(), enRouteAt: new Date(), arrivalVerifiedAt: new Date(), faceClearedAt: new Date(), completeDistanceMeters: 12 },
    ]);
    checkInRepo.find.mockResolvedValue([
      { warrantyVisitId: 'v2', result: CheckInResult.VALID, distanceMeters: 15, checkedInAt: new Date() },
    ]);
    evidenceRepo.find.mockResolvedValue([
      { id: 'e1', warrantyVisitId: 'v2', type: WarrantyEvidenceType.BEFORE },
      { id: 'e2', warrantyVisitId: 'v2', type: WarrantyEvidenceType.AFTER },
    ]);

    const map = await service.summaryOf(['v1', 'v2']);
    expect(visitRepo.find).toHaveBeenCalledTimes(1);
    expect(checkInRepo.find).toHaveBeenCalledTimes(1);
    expect(evidenceRepo.find).toHaveBeenCalledTimes(1);
    expect(faceReviewRepo.find).toHaveBeenCalledTimes(1);
    expect(map.get('v2')).toMatchObject({
      arrivalResult: CheckInResult.VALID,
      distanceMeters: 15,
      faceStatus: 'approved',
      beforeCount: 1,
      afterCount: 1,
      completeDistanceMeters: 12,
    });
  });
});
