import { forwardRef, Inject, Injectable, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { randomUUID } from 'crypto';
import { DataSource, In, IsNull, Repository } from 'typeorm';
import { BusinessException } from '../../common/exceptions/business.exception';
import { ErrorCodes } from '../../shared/constants/error-codes';
import {
  CheckInResult,
  Role,
  WarrantyClaimStatus,
  WarrantyEvidenceType,
  WarrantyInspectionResult,
  WarrantyVisitStatus,
} from '../../shared/enums';
import { haversineKm } from '../../shared/utils/geo';
import { AuditLogService } from '../audit-log/audit-log.service';
import { Booking } from '../bookings/entities/booking.entity';
import { EvidenceFile, OrderEvidenceStorage, evidenceStampText } from '../media/order-evidence-storage.service';
import { BusinessConfigService } from '../system-config/business-config.service';
import { CheckinFaceReviewService } from './checkin-face-review.service';
import { CheckinFaceService, type FaceChallenge } from './checkin-face.service';
import { CheckinFaceReview } from './entities/checkin-face-review.entity';
import { ServiceOrder } from './entities/service-order.entity';
import { WarrantyClaim } from './entities/warranty-claim.entity';
import { WarrantyVisitCheckIn } from './entities/warranty-visit-check-in.entity';
import { WarrantyVisitEvidence } from './entities/warranty-visit-evidence.entity';
import { WarrantyVisit } from './entities/warranty-visit.entity';
import type { OrderActor } from './order-access';
import { evaluateArrival } from './warranty-arrival';
import { WarrantyNotifier } from './warranty-notifier.service';

const conflict = (message: string) => new BusinessException(ErrorCodes.CONFLICT, message);
const invalid = (message: string) => new BusinessException(ErrorCodes.VALIDATION_FAILED, message);
const notFound = () => new BusinessException(ErrorCodes.NOT_FOUND, 'Không tìm thấy yêu cầu bảo hành.');

export type WarrantyFaceStatus = 'none' | 'pending' | 'approved' | 'rejected' | 'retake';

export interface WarrantyVisitProofSummary {
  proofRequired: boolean;
  enRouteAt: string | null;
  departAvailableAt: string | null;
  arrivalVerifiedAt: string | null;
  arrivalResult: CheckInResult | null;
  distanceMeters: number | null;
  faceStatus: WarrantyFaceStatus;
  /** How well the check-in face matches the registered one (0-100); null when it was not compared (the single-photo upload). */
  faceSimilarity: number | null;
  faceClearedAt: string | null;
  beforeCount: number;
  afterCount: number;
  completeDistanceMeters: number | null;
}

/** The match of the newest review that carries one (a retake request does not). */
function faceSimilarityOf(reviews: CheckinFaceReview[], visitId: string): number | null {
  const review = reviews.find((r) => r.warrantyVisitId === visitId && r.similarity != null);
  return review ? Number(review.similarity) : null;
}

export interface WarrantyEvidenceItemView {
  id: string;
  type: WarrantyEvidenceType;
  url: string;
  capturedAt: string | null;
  note: string | null;
}

/** Shared ownership check for technician warranty operations: 404 for strangers, 409 for wrong state. */
export async function findOwnWarrantyClaim(
  claimRepo: Repository<WarrantyClaim>,
  claimId: string,
  technicianId: string,
  expected?: WarrantyClaimStatus,
): Promise<WarrantyClaim> {
  const claim = await claimRepo.findOne({ where: { id: claimId } });
  if (!claim || claim.technicianId !== technicianId) throw notFound();
  if (expected && claim.status !== expected) {
    throw conflict('Yêu cầu bảo hành không ở bước phù hợp để thực hiện thao tác này.');
  }
  return claim;
}

/** Shared lookup for the latest visit of a technician on a warranty claim in one of the allowed statuses. */
export async function findLatestWarrantyVisit(
  visitRepo: Repository<WarrantyVisit>,
  claimId: string,
  technicianId: string,
  statuses: WarrantyVisitStatus[],
): Promise<WarrantyVisit> {
  const visits = await visitRepo.find({
    where: { warrantyClaimId: claimId, technicianId },
    order: { createdAt: 'DESC' },
  });
  const visit = visits.find((v) => statuses.includes(v.status));
  if (!visit) throw conflict('Chưa có lượt kiểm tra phù hợp để thực hiện thao tác này.');
  return visit;
}

/** Manages field-proof steps (en-route tracking, GPS geofence check-in, face, before/after photos) for warranty visits. */
@Injectable()
export class WarrantyVisitProofService {
  constructor(
    private readonly dataSource: DataSource,
    @InjectRepository(WarrantyVisit) private readonly visitRepo: Repository<WarrantyVisit>,
    @InjectRepository(WarrantyClaim) private readonly claimRepo: Repository<WarrantyClaim>,
    @InjectRepository(WarrantyVisitCheckIn) private readonly checkInRepo: Repository<WarrantyVisitCheckIn>,
    @InjectRepository(WarrantyVisitEvidence) private readonly evidenceRepo: Repository<WarrantyVisitEvidence>,
    private readonly evidenceStorage: OrderEvidenceStorage,
    private readonly configService: BusinessConfigService,
    private readonly config: ConfigService,
    private readonly notifier: WarrantyNotifier,
    private readonly auditLogService: AuditLogService,
    // forwardRef: checkin-face.service and checkin-face-review.service import each other; without it the type can be undefined at load time and @Optional silently injects nothing (no challenge, no face match).
    @Optional() @Inject(forwardRef(() => CheckinFaceService)) private readonly checkinFace?: CheckinFaceService,
    @Optional() @Inject(forwardRef(() => CheckinFaceReviewService)) private readonly checkinFaceReviews?: CheckinFaceReviewService,
  ) {}

  /** Like the booking check-in, every new warranty visit needs GPS, face and photos (PO 29/11/2026): no switch. */
  get enforced(): boolean {
    return true;
  }

  async siteOf(serviceOrderId: string): Promise<{ lat: number; lng: number } | null> {
    const order = await this.dataSource.manager.findOneBy(ServiceOrder, { id: serviceOrderId });
    if (!order) return null;
    const booking = await this.dataSource.manager.findOneBy(Booking, { id: order.bookingId });
    if (booking?.latitudeSnapshot == null || booking?.longitudeSnapshot == null) return null;
    const lat = Number(booking.latitudeSnapshot);
    const lng = Number(booking.longitudeSnapshot);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
    return { lat, lng };
  }

  async depart(claimId: string, technician: OrderActor): Promise<{ enRouteAt: string }> {
    const claim = await findOwnWarrantyClaim(this.claimRepo, claimId, technician.id, WarrantyClaimStatus.ACCEPTED);
    const visit = await findLatestWarrantyVisit(this.visitRepo, claim.id, technician.id, [WarrantyVisitStatus.SCHEDULED]);
    if (visit.enRouteAt) {
      return { enRouteAt: visit.enRouteAt.toISOString() };
    }
    if (!visit.scheduledAt) {
      throw conflict('Lượt kiểm tra chưa có lịch hẹn.');
    }

    const earlyMinutes = await this.configService.getInt('order.depart_early_minutes', 60);
    const opensAt = visit.scheduledAt.getTime() - earlyMinutes * 60_000;
    if (Date.now() < opensAt) {
      throw new BusinessException(
        ErrorCodes.ORDER_INVALID_TRANSITION,
        `Chỉ xuất phát được từ ${earlyMinutes} phút trước giờ hẹn`,
        { departAvailableAt: new Date(opensAt).toISOString() },
      );
    }

    const now = new Date();
    const updated = await this.dataSource.transaction(async (manager) => {
      const res = await manager
        .getRepository(WarrantyVisit)
        .update({ id: visit.id, status: WarrantyVisitStatus.SCHEDULED, enRouteAt: IsNull() }, { enRouteAt: now });
      if (res.affected === 1) {
        await manager.getRepository(WarrantyClaim).update({ id: claim.id }, { updatedAt: now });
      }
      return res.affected === 1;
    });

    if (!updated) {
      const fresh = await this.visitRepo.findOneBy({ id: visit.id });
      if (fresh?.enRouteAt) return { enRouteAt: fresh.enRouteAt.toISOString() };
      throw conflict('Lượt kiểm tra đã thay đổi trạng thái.');
    }

    await this.notifier.toUser(
      claim.customerId,
      'Kỹ thuật viên đang di chuyển',
      'Kỹ thuật viên đang trên đường đến kiểm tra bảo hành cho bạn.',
      'WARRANTY_TECH_EN_ROUTE',
      claim.serviceOrderId, claim.id,
    );
    return { enRouteAt: now.toISOString() };
  }

  async updateLocation(
    claimId: string,
    dto: { lat: number; lng: number; accuracyMeters?: number },
    technician: OrderActor,
  ): Promise<{ lat: number; lng: number; updatedAt: string }> {
    const claim = await findOwnWarrantyClaim(this.claimRepo, claimId, technician.id, WarrantyClaimStatus.ACCEPTED);
    const visit = await findLatestWarrantyVisit(this.visitRepo, claim.id, technician.id, [WarrantyVisitStatus.SCHEDULED]);
    if (!visit.enRouteAt || visit.arrivalVerifiedAt) {
      throw new BusinessException(ErrorCodes.ORDER_INVALID_TRANSITION, 'Chỉ cập nhật vị trí khi đang di chuyển.');
    }
    if (![dto.lat, dto.lng].every(Number.isFinite) || Math.abs(dto.lat) > 90 || Math.abs(dto.lng) > 180) {
      throw invalid('Invalid GPS coordinates');
    }

    const updatedAt = new Date();
    await this.visitRepo.update(
      { id: visit.id },
      { lastLat: dto.lat, lastLng: dto.lng, locationUpdatedAt: updatedAt },
    );
    return { lat: dto.lat, lng: dto.lng, updatedAt: updatedAt.toISOString() };
  }

  trackingOf(
    visit: Pick<WarrantyVisit, 'enRouteAt' | 'arrivalVerifiedAt' | 'lastLat' | 'lastLng' | 'locationUpdatedAt'> | null,
    claim: Pick<WarrantyClaim, 'status'>,
  ): { lat: number; lng: number; updatedAt: string | null } | null {
    if (
      !visit ||
      claim.status !== WarrantyClaimStatus.ACCEPTED ||
      !visit.enRouteAt ||
      visit.arrivalVerifiedAt ||
      visit.lastLat == null ||
      visit.lastLng == null
    ) {
      return null;
    }
    return {
      lat: Number(visit.lastLat),
      lng: Number(visit.lastLng),
      updatedAt: visit.locationUpdatedAt ? visit.locationUpdatedAt.toISOString() : null,
    };
  }

  async recordArrival(
    visit: WarrantyVisit,
    claim: WarrantyClaim,
    dto: { lat: number; lng: number; accuracyMeters: number; deviceInfo?: Record<string, unknown> },
  ): Promise<{ result: CheckInResult; distanceMeters: number | null; arrivalVerifiedAt: string | null }> {
    if (!visit.enRouteAt) {
      throw conflict('Hãy bấm xuất phát trước.');
    }
    if (
      ![dto.lat, dto.lng, dto.accuracyMeters].every(Number.isFinite) ||
      Math.abs(dto.lat) > 90 ||
      Math.abs(dto.lng) > 180 ||
      dto.accuracyMeters < 0
    ) {
      throw invalid('Invalid GPS coordinates');
    }

    const site = await this.siteOf(claim.serviceOrderId);
    if (!site) {
      throw new BusinessException(ErrorCodes.CHECKIN_OUT_OF_GEOFENCE, 'Địa chỉ sửa chữa chưa có tọa độ xác thực');
    }

    const radiusMeters = await this.configService.getInt('geofence.radius_meters', 5000);
    const minAccuracyMeters = await this.configService.getInt('geofence.min_gps_accuracy_meters', 5000);
    const evaluated = evaluateArrival({ site, fix: dto, radiusMeters, minAccuracyMeters });

    const now = new Date();
    const shouldVerifyArrival = evaluated.result === CheckInResult.VALID && !visit.arrivalVerifiedAt;

    await this.dataSource.transaction(async (manager) => {
      const checkIns = manager.getRepository(WarrantyVisitCheckIn);
      await checkIns.save(
        checkIns.create({
          warrantyVisitId: visit.id,
          technicianId: visit.technicianId,
          lat: dto.lat,
          lng: dto.lng,
          accuracyMeters: dto.accuracyMeters,
          distanceMeters: evaluated.distanceMeters,
          result: evaluated.result,
          checkedInAt: now,
          deviceInfo: dto.deviceInfo ?? null,
        }),
      );

      if (shouldVerifyArrival) {
        await manager.getRepository(WarrantyVisit).update(
          { id: visit.id, arrivalVerifiedAt: IsNull() },
          { arrivalVerifiedAt: now, lastLat: null, lastLng: null, locationUpdatedAt: null },
        );
        await manager.getRepository(WarrantyClaim).update({ id: claim.id }, { updatedAt: now });
      }
    });

    if (shouldVerifyArrival) {
      visit.arrivalVerifiedAt = now;
      visit.lastLat = null;
      visit.lastLng = null;
      visit.locationUpdatedAt = null;
      await this.tryClearCheckIn(visit);
      await this.notifier.toUser(
        claim.customerId,
        'Kỹ thuật viên đã đến nơi',
        'Kỹ thuật viên đã có mặt tại điểm hẹn để kiểm tra bảo hành.',
        'WARRANTY_TECH_ARRIVED',
        claim.serviceOrderId, claim.id,
      );
    } else if (evaluated.result === CheckInResult.OUT_OF_GEOFENCE || evaluated.result === CheckInResult.LOW_ACCURACY) {
      const reason =
        evaluated.result === CheckInResult.OUT_OF_GEOFENCE
          ? `vị trí cách điểm hẹn ${evaluated.distanceMeters ?? '?'} m (giới hạn ${radiusMeters} m)`
          : `độ chính xác GPS kém (${Math.round(dto.accuracyMeters)} m)`;
      await this.notifier.toManagers(
        'Check-in bảo hành bất thường',
        `Kỹ thuật viên xác nhận đến nơi cho yêu cầu bảo hành nhưng ${reason}.`,
        'WARRANTY_ARRIVAL_ANOMALY',
        claim.serviceOrderId, claim.id,
      );
    }

    return {
      result: evaluated.result,
      distanceMeters: evaluated.distanceMeters,
      arrivalVerifiedAt: visit.arrivalVerifiedAt ? visit.arrivalVerifiedAt.toISOString() : null,
    };
  }

  async tryClearCheckIn(visitOrId: WarrantyVisit | string): Promise<boolean> {
    const visit =
      typeof visitOrId === 'string'
        ? await this.visitRepo.findOneBy({ id: visitOrId })
        : (await this.visitRepo.findOneBy?.({ id: visitOrId.id })) ?? visitOrId;

    if (!visit || !visit.arrivalVerifiedAt || !visit.faceClearedAt || visit.status !== WarrantyVisitStatus.SCHEDULED) {
      return false;
    }

    const validCheckIn = await this.checkInRepo.findOne({
      where: { warrantyVisitId: visit.id, result: CheckInResult.VALID },
      order: { checkedInAt: 'DESC' },
    });

    const now = new Date();
    const res = await this.visitRepo.update(
      { id: visit.id, status: WarrantyVisitStatus.SCHEDULED },
      {
        status: WarrantyVisitStatus.CHECKED_IN,
        checkedInAt: now,
        checkInLat: validCheckIn ? String(validCheckIn.lat) : null,
        checkInLng: validCheckIn ? String(validCheckIn.lng) : null,
      },
    );
    if (res.affected === 1) {
      visit.status = WarrantyVisitStatus.CHECKED_IN;
      visit.checkedInAt = now;
      await this.claimRepo.update({ id: visit.warrantyClaimId }, { updatedAt: now });
      return true;
    }
    return false;
  }

  async issueFaceChallenge(
    claimId: string,
    technician: OrderActor,
  ): Promise<{ challenge: FaceChallenge | null; token?: string; expiresAt?: string }> {
    const claim = await findOwnWarrantyClaim(this.claimRepo, claimId, technician.id, WarrantyClaimStatus.ACCEPTED);
    const visit = await findLatestWarrantyVisit(this.visitRepo, claim.id, technician.id, [WarrantyVisitStatus.SCHEDULED]);
    // Same rule as the booking check-in: a challenge whenever face match is on (null when off).
    return this.checkinFace?.issueChallenge(visit.id, technician.id) ?? { challenge: null };
  }

  async uploadFace(
    claimId: string,
    technician: OrderActor,
    files: { file?: EvidenceFile[]; challengeFile?: EvidenceFile[] } | undefined,
    body: { challengeToken?: string; capturedAt?: string },
  ): Promise<{ evidence: WarrantyVisitEvidence; reviewStatus: 'pending' | null }> {
    const plain = files?.file?.[0];
    if (!plain) throw invalid('Thiếu ảnh khuôn mặt.');
    this.evidenceStorage.validate(plain);
    if (body.capturedAt && new Date(body.capturedAt) > new Date()) {
      throw invalid('Evidence timestamp cannot be in the future');
    }

    const challengeFile = files?.challengeFile?.[0];
    if (!challengeFile && this.checkinFace?.enforced) {
      throw invalid('Vui lòng cập nhật ứng dụng để chụp ảnh khuôn mặt check-in (cần 2 ảnh).');
    }

    const precheck = async (manager: import('typeorm').EntityManager) => {
      const claim = await manager.findOne(WarrantyClaim, {
        where: { id: claimId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!claim || claim.technicianId !== technician.id) throw notFound();
      if (claim.status !== WarrantyClaimStatus.ACCEPTED) {
        throw conflict('Yêu cầu bảo hành không ở bước phù hợp để thực hiện thao tác này.');
      }
      const visits = await manager.find(WarrantyVisit, {
        where: { warrantyClaimId: claim.id, technicianId: technician.id },
        order: { createdAt: 'DESC' },
      });
      const visit = visits.find((v) => v.status === WarrantyVisitStatus.SCHEDULED);
      if (!visit) throw conflict('Chưa có lượt kiểm tra phù hợp để thực hiện thao tác này.');
      if (!visit.arrivalVerifiedAt) throw conflict('Hãy xác nhận đã đến nơi trước.');
      if (visit.faceClearedAt) throw conflict('Khuôn mặt check-in đã được xác nhận.');
      const latestReview = await manager.findOne(CheckinFaceReview, {
        where: { warrantyVisitId: visit.id, technicianId: technician.id, status: In(['pending', 'approved', 'rejected']) },
        order: { createdAt: 'DESC' },
      });
      if (latestReview?.status === 'pending') {
        throw conflict('Khuôn mặt check-in đang chờ quản lý dịch vụ xác nhận.');
      }
      if (latestReview?.status === 'approved') {
        throw conflict('Khuôn mặt check-in đã được xác nhận.');
      }
      return { claim, visit };
    };

    const { claim, visit } = await this.dataSource.transaction(precheck);

    const verifyResult = challengeFile
      ? (await this.checkinFace?.verify({
          orderId: claim.serviceOrderId,
          visitId: visit.id,
          userId: technician.id,
          token: body.challengeToken,
          plain: plain.buffer,
          challengePhoto: challengeFile.buffer,
        })) ?? {}
      : {};

    const order = await this.dataSource.manager.findOneBy(ServiceOrder, { id: claim.serviceOrderId });
    const capturedAt = body.capturedAt ? new Date(body.capturedAt) : new Date();
    const mediaUrl = await this.evidenceStorage.upload(
      visit.id,
      technician.id,
      plain,
      order ? evidenceStampText(capturedAt, order.code) : undefined,
    );

    const now = new Date();
    const isPending = !!verifyResult.review?.pending;
    let savedEvidence: WarrantyVisitEvidence;
    try {
      savedEvidence = await this.dataSource.transaction(async (manager) => {
        await precheck(manager);
        const evRepo = manager.getRepository(WarrantyVisitEvidence);
        const saved = await evRepo.save(
          evRepo.create({
            warrantyVisitId: visit.id,
            uploaderId: technician.id,
            type: WarrantyEvidenceType.CHECKIN_FACE,
            mediaUrl,
            mimeType: plain.mimetype,
            fileSize: plain.size,
            note: verifyResult.note ?? null,
            capturedAt,
          }),
        );
        if (verifyResult.review) {
          const revRepo = manager.getRepository(CheckinFaceReview);
          await revRepo.save(
            revRepo.create({
              groupId: randomUUID(),
              serviceOrderId: null,
              warrantyVisitId: visit.id,
              technicianId: technician.id,
              evidenceId: saved.id,
              similarity: verifyResult.review.similarity,
              status: isPending ? 'pending' : 'approved',
            }),
          );
        }
        if (!isPending) {
          await manager.getRepository(WarrantyVisit).update({ id: visit.id }, { faceClearedAt: now });
        }
        await manager.getRepository(WarrantyClaim).update({ id: claim.id }, { updatedAt: now });
        return saved;
      });
    } catch (error) {
      await this.evidenceStorage.delete(mediaUrl);
      throw error;
    }

    if (!isPending) {
      visit.faceClearedAt = now;
      await this.tryClearCheckIn(visit);
    } else if (verifyResult.review) {
      await this.checkinFaceReviews?.notifyReviewRequired({ visitId: visit.id }, technician.id, verifyResult.review.similarity);
    }

    return { evidence: savedEvidence, reviewStatus: isPending ? 'pending' : null };
  }

  async customerProofsOf(
    claims: WarrantyClaim[],
    visitsByClaim: Map<string, WarrantyVisit>,
  ): Promise<Map<string, {
    enRouteAt: string | null;
    arrivedAt: string | null;
    distanceMeters: number | null;
    faceVerified: boolean;
    beforePhotos: string[];
    afterPhotos: string[];
  }>> {
    const out = new Map<string, {
      enRouteAt: string | null;
      arrivedAt: string | null;
      distanceMeters: number | null;
      faceVerified: boolean;
      beforePhotos: string[];
      afterPhotos: string[];
    }>();
    const visitList = claims
      .map((c) => ({ claim: c, visit: visitsByClaim.get(c.id) }))
      .filter((x): x is { claim: WarrantyClaim; visit: WarrantyVisit } => !!x.visit && x.visit.proofRequired);
    if (!visitList.length) return out;

    const visitIds = visitList.map((x) => x.visit.id);
    const visitsById = new Map(visitList.map((x) => [x.visit.id, x.visit]));
    const [summaries, evidences] = await Promise.all([
      this.summaryOf(visitIds, visitsById),
      this.evidenceRepo.find({
        where: {
          warrantyVisitId: In(visitIds),
          type: In([WarrantyEvidenceType.BEFORE, WarrantyEvidenceType.AFTER]),
        },
        order: { createdAt: 'ASC' },
      }),
    ]);

    const signedByVisit = new Map<string, { before: string[]; after: string[] }>();
    await Promise.all(
      evidences.map(async (e) => {
        const url = await this.evidenceStorage.signedUrl(e.mediaUrl);
        const bucket = signedByVisit.get(e.warrantyVisitId) ?? { before: [], after: [] };
        if (e.type === WarrantyEvidenceType.BEFORE) bucket.before.push(url);
        else if (e.type === WarrantyEvidenceType.AFTER) bucket.after.push(url);
        signedByVisit.set(e.warrantyVisitId, bucket);
      }),
    );

    for (const { claim, visit } of visitList) {
      const summary = summaries.get(visit.id);
      const photos = signedByVisit.get(visit.id) ?? { before: [], after: [] };
      const rawDist = summary?.distanceMeters ?? null;
      out.set(claim.id, {
        enRouteAt: summary?.enRouteAt ?? null,
        arrivedAt: summary?.arrivalVerifiedAt ?? null,
        distanceMeters: rawDist != null ? Math.round(rawDist / 10) * 10 : null,
        faceVerified: !!visit.faceClearedAt,
        beforePhotos: photos.before,
        afterPhotos: photos.after,
      });
    }
    return out;
  }

  async uploadEvidence(
    claimId: string,
    technician: OrderActor,
    body: { type: WarrantyEvidenceType; note?: string; capturedAt?: string },
    file?: EvidenceFile,
  ): Promise<WarrantyVisitEvidence> {
    this.evidenceStorage.validate(file);
    if (body.type !== WarrantyEvidenceType.BEFORE && body.type !== WarrantyEvidenceType.AFTER) {
      throw invalid('Loại ảnh bằng chứng bảo hành không hợp lệ.');
    }
    if (body.capturedAt && new Date(body.capturedAt) > new Date()) {
      throw invalid('Evidence timestamp cannot be in the future');
    }

    const max = await this.configService.getInt('evidence.max_count_per_type', 20);
    const expectedClaimStatus =
      body.type === WarrantyEvidenceType.BEFORE ? WarrantyClaimStatus.ACCEPTED : WarrantyClaimStatus.IN_PROGRESS;
    const expectedVisitStatus =
      body.type === WarrantyEvidenceType.BEFORE ? WarrantyVisitStatus.CHECKED_IN : WarrantyVisitStatus.INSPECTED;

    const checkEligible = async (manager: import('typeorm').EntityManager) => {
      const claim = await manager.findOne(WarrantyClaim, {
        where: { id: claimId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!claim || claim.technicianId !== technician.id) throw notFound();
      if (claim.status !== expectedClaimStatus) {
        throw new BusinessException(ErrorCodes.ORDER_INVALID_TRANSITION, 'Chưa thể tải ảnh bằng chứng ở bước hiện tại.');
      }
      const visits = await manager.find(WarrantyVisit, {
        where: { warrantyClaimId: claim.id, technicianId: technician.id },
        order: { createdAt: 'DESC' },
      });
      const visit = visits.find((v) => v.status === expectedVisitStatus);
      if (!visit) {
        throw new BusinessException(
          ErrorCodes.ORDER_INVALID_TRANSITION,
          body.type === WarrantyEvidenceType.BEFORE
            ? 'Cần hoàn tất check-in (GPS và khuôn mặt) trước khi chụp ảnh trước xử lý.'
            : 'Cần được duyệt xử lý bảo hành trước khi chụp ảnh sau xử lý.',
        );
      }
      const count = await manager.count(WarrantyVisitEvidence, {
        where: { warrantyVisitId: visit.id, type: body.type },
      });
      if (count >= max) throw invalid('Evidence limit exceeded');
      return { claim, visit };
    };

    const { claim, visit } = await this.dataSource.transaction(checkEligible);
    const order = await this.dataSource.manager.findOneBy(ServiceOrder, { id: claim.serviceOrderId });
    const capturedAt = body.capturedAt ? new Date(body.capturedAt) : new Date();
    const mediaUrl = await this.evidenceStorage.upload(
      visit.id,
      technician.id,
      file,
      order ? evidenceStampText(capturedAt, order.code) : undefined,
    );

    try {
      return await this.dataSource.transaction(async (manager) => {
        await checkEligible(manager);
        const repo = manager.getRepository(WarrantyVisitEvidence);
        const saved = await repo.save(
          repo.create({
            warrantyVisitId: visit.id,
            uploaderId: technician.id,
            type: body.type,
            mediaUrl,
            mimeType: file.mimetype,
            fileSize: file.size,
            note: body.note?.trim() || null,
            capturedAt,
          }),
        );
        await manager.getRepository(WarrantyClaim).update({ id: claim.id }, { updatedAt: new Date() });
        return saved;
      });
    } catch (error) {
      await this.evidenceStorage.delete(mediaUrl);
      throw error;
    }
  }

  async deleteEvidence(claimId: string, evidenceId: string, technician: OrderActor): Promise<void> {
    const deleted = await this.dataSource.transaction(async (manager) => {
      const claim = await manager.findOne(WarrantyClaim, {
        where: { id: claimId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!claim || claim.technicianId !== technician.id) throw notFound();

      const visits = await manager.find(WarrantyVisit, {
        where: { warrantyClaimId: claim.id, technicianId: technician.id },
        order: { createdAt: 'DESC' },
      });
      const visit = visits.find((v) => v.status !== WarrantyVisitStatus.CANCELLED);
      if (!visit) throw notFound();

      const found = await manager.findOne(WarrantyVisitEvidence, {
        where: { id: evidenceId, warrantyVisitId: visit.id },
      });
      if (!found) throw new BusinessException(ErrorCodes.NOT_FOUND, 'Evidence not found');

      if (found.type === WarrantyEvidenceType.CHECKIN_FACE) {
        throw new BusinessException(ErrorCodes.ORDER_INVALID_TRANSITION, 'Ảnh khuôn mặt check-in không xoá được.');
      }
      // A photo can go until its step is sent: the before photos until the proposal, the after photos until the re-service is reported done.
      const removableBefore = found.type === WarrantyEvidenceType.BEFORE
        && claim.status === WarrantyClaimStatus.ACCEPTED && visit.status === WarrantyVisitStatus.CHECKED_IN;
      const removableAfter = found.type === WarrantyEvidenceType.AFTER
        && claim.status === WarrantyClaimStatus.IN_PROGRESS && visit.status === WarrantyVisitStatus.INSPECTED;
      if (!removableBefore && !removableAfter) {
        throw new BusinessException(
          ErrorCodes.ORDER_INVALID_TRANSITION,
          'Ảnh chỉ được xoá khi bước của ảnh đó chưa được gửi.',
        );
      }

      await manager.delete(WarrantyVisitEvidence, { id: evidenceId, warrantyVisitId: visit.id });
      await this.auditLogService.logWithManager(manager, {
        actorUserId: technician.id,
        actorRole: technician.role,
        action: 'WARRANTY_EVIDENCE_DELETE',
        resourceType: 'warranty_visit',
        resourceId: visit.id,
        before: { evidenceId, claimId, type: found.type, mediaUrl: found.mediaUrl },
      });
      await manager.getRepository(WarrantyClaim).update({ id: claim.id }, { updatedAt: new Date() });
      return found;
    });

    await this.evidenceStorage.delete(deleted.mediaUrl);
  }

  async listEvidence(claimId: string, actor: OrderActor): Promise<WarrantyEvidenceItemView[]> {
    const claim = await this.claimRepo.findOne({ where: { id: claimId } });
    if (!claim) throw notFound();
    const isStaff = actor.role === Role.SERVICE_MANAGER || actor.role === Role.ADMIN;
    if (!isStaff && claim.technicianId !== actor.id) {
      throw notFound();
    }

    const visits = await this.visitRepo.find({
      where: { warrantyClaimId: claim.id },
      order: { createdAt: 'DESC' },
    });
    const visit = visits.find((v) => v.status !== WarrantyVisitStatus.CANCELLED) ?? visits[0];
    if (!visit) return [];

    const rows = await this.evidenceRepo.find({
      where: { warrantyVisitId: visit.id },
      order: { createdAt: 'ASC' },
    });
    return Promise.all(
      rows.map(async (item) => ({
        id: item.id,
        type: item.type,
        url: await this.evidenceStorage.signedUrl(item.mediaUrl),
        capturedAt: item.capturedAt ? item.capturedAt.toISOString() : null,
        note: item.note ?? null,
      })),
    );
  }

  async assertReadyForProposal(visit: WarrantyVisit, _result: WarrantyInspectionResult): Promise<void> {
    if (!visit.proofRequired) return;
    const minBefore = await this.configService.getInt('warranty.before.min_count', 1);
    const count = await this.evidenceRepo.count({
      where: { warrantyVisitId: visit.id, type: WarrantyEvidenceType.BEFORE },
    });
    if (count < minBefore) {
      throw invalid('Cần chụp ảnh trước khi xử lý.');
    }
  }

  async assertReadyForCompletion(visit: WarrantyVisit): Promise<void> {
    if (!visit.proofRequired) return;
    const minAfter = await this.configService.getInt('warranty.after.min_count', 1);
    const count = await this.evidenceRepo.count({
      where: { warrantyVisitId: visit.id, type: WarrantyEvidenceType.AFTER },
    });
    if (count < minAfter) {
      throw invalid('Cần chụp ảnh sau khi xử lý.');
    }
  }

  async recordCompletionPosition(
    visit: WarrantyVisit,
    claim: WarrantyClaim,
    dto: { lat?: number; lng?: number; accuracyMeters?: number },
  ): Promise<void> {
    if (
      dto.lat == null ||
      dto.lng == null ||
      ![dto.lat, dto.lng].every(Number.isFinite) ||
      Math.abs(dto.lat) > 90 ||
      Math.abs(dto.lng) > 180
    ) {
      return;
    }
    const site = await this.siteOf(claim.serviceOrderId);
    const completeDistanceMeters = site ? Math.round(haversineKm(site.lat, site.lng, dto.lat, dto.lng) * 1000) : null;
    await this.visitRepo.update(
      { id: visit.id },
      { completeLat: dto.lat, completeLng: dto.lng, completeDistanceMeters },
    );
  }

  async summaryOf(
    visitIds: string[],
    visitsById?: Map<string, WarrantyVisit>,
  ): Promise<Map<string, WarrantyVisitProofSummary>> {
    const result = new Map<string, WarrantyVisitProofSummary>();
    if (!visitIds.length) return result;

    const visitMap =
      visitsById ??
      new Map((await this.visitRepo.find({ where: { id: In(visitIds) } })).map((v) => [v.id, v]));

    const [checkIns, evidences, faceReviews, departEarlyMinutes] = await Promise.all([
      this.checkInRepo.find({
        where: { warrantyVisitId: In(visitIds) },
        order: { checkedInAt: 'DESC' },
      }),
      this.evidenceRepo.find({
        where: { warrantyVisitId: In(visitIds) },
        select: ['id', 'warrantyVisitId', 'type'],
      }),
      this.dataSource.getRepository(CheckinFaceReview).find({
        where: { warrantyVisitId: In(visitIds) },
        order: { createdAt: 'DESC' },
      }),
      this.configService.getInt('order.depart_early_minutes', 60),
    ]);

    const latestCheckInByVisit = new Map<string, WarrantyVisitCheckIn>();
    for (const c of checkIns) {
      if (!latestCheckInByVisit.has(c.warrantyVisitId)) {
        latestCheckInByVisit.set(c.warrantyVisitId, c);
      }
    }

    const countsByVisit = new Map<string, { before: number; after: number }>();
    for (const e of evidences) {
      const current = countsByVisit.get(e.warrantyVisitId) ?? { before: 0, after: 0 };
      if (e.type === WarrantyEvidenceType.BEFORE) current.before += 1;
      else if (e.type === WarrantyEvidenceType.AFTER) current.after += 1;
      countsByVisit.set(e.warrantyVisitId, current);
    }

    const latestFaceByVisit = new Map<string, CheckinFaceReview>();
    for (const r of faceReviews) {
      if (r.warrantyVisitId && !latestFaceByVisit.has(r.warrantyVisitId)) {
        latestFaceByVisit.set(r.warrantyVisitId, r);
      }
    }

    for (const visitId of visitIds) {
      const visit = visitMap.get(visitId);
      if (!visit) continue;
      const checkIn = latestCheckInByVisit.get(visitId);
      const counts = countsByVisit.get(visitId) ?? { before: 0, after: 0 };
      const faceReview = latestFaceByVisit.get(visitId);
      const faceStatus: WarrantyFaceStatus = faceReview
        ? faceReview.status
        : visit.faceClearedAt
          ? 'approved'
          : 'none';

      result.set(visitId, {
        proofRequired: Boolean(visit.proofRequired),
        enRouteAt: visit.enRouteAt ? visit.enRouteAt.toISOString() : null,
        departAvailableAt: visit.scheduledAt
          ? new Date(visit.scheduledAt.getTime() - departEarlyMinutes * 60_000).toISOString()
          : null,
        arrivalVerifiedAt: visit.arrivalVerifiedAt ? visit.arrivalVerifiedAt.toISOString() : null,
        arrivalResult: checkIn ? checkIn.result : null,
        distanceMeters: checkIn?.distanceMeters != null ? Number(checkIn.distanceMeters) : null,
        faceStatus,
        faceSimilarity: faceSimilarityOf(faceReviews, visitId),
        faceClearedAt: visit.faceClearedAt ? visit.faceClearedAt.toISOString() : null,
        beforeCount: counts.before,
        afterCount: counts.after,
        completeDistanceMeters:
          visit.completeDistanceMeters != null ? Number(visit.completeDistanceMeters) : null,
      });
    }

    return result;
  }
}
