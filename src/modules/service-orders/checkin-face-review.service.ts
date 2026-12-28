import { ConflictException, forwardRef, Inject, Injectable, Logger, NotFoundException, OnModuleDestroy, OnModuleInit, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, EntityManager, IsNull, LessThan, Repository } from 'typeorm';
import { randomUUID } from 'crypto';
import { startBackgroundJob } from '../../common/background-job';
import { BusinessException } from '../../common/exceptions/business.exception';
import { ErrorCodes } from '../../shared/constants';
import { DocumentType, EvidenceType, Role, WarrantyEvidenceType } from '../../shared/enums';
import { OrderEvidenceStorage } from '../media/order-evidence-storage.service';
import { NotificationsService } from '../notifications/notifications.service';
import { BusinessConfigService } from '../system-config/business-config.service';
import { VerificationDocument } from '../technician-verifications/entities/verification-document.entity';
import { KycStorageService } from '../technician-verifications/kyc-storage.service';
import { User } from '../users/entities/user.entity';
import { CheckinFaceReview, CheckinFaceReviewStatus } from './entities/checkin-face-review.entity';
import { RepairEvidence } from './entities/repair-evidence.entity';
import { ServiceOrder } from './entities/service-order.entity';
import { WarrantyClaim } from './entities/warranty-claim.entity';
import { WarrantyVisit } from './entities/warranty-visit.entity';
import { WarrantyVisitEvidence } from './entities/warranty-visit-evidence.entity';
import { WarrantyVisitProofService } from './warranty-visit-proof.service';

export type FaceScope = { orderId: string } | { visitId: string };

export type CheckinFaceReviewListItem = {
  id: string;
  kind: 'order' | 'warranty';
  status: CheckinFaceReviewStatus;
  similarity: number | null;
  createdAt: string;
  reviewedAt: string | null;
  reviewNote: string | null;
  orderId: string;
  orderCode: string;
  warrantyClaimId: string | null;
  technicianId: string;
  technicianName: string;
};

/** FINAL F03: what an approval needs and is missing; both photos are required, nothing is inferred for older rows. */
export type FaceEvidenceGap = 'checkin_photo_missing' | 'registered_photo_missing';
export const FACE_EVIDENCE_INCOMPLETE_MESSAGE =
  'Chưa đủ ảnh để xác nhận khuôn mặt (thiếu ảnh check-in hoặc ảnh đăng ký). Hãy yêu cầu kỹ thuật viên chụp lại.';

/** The check-in photo this row was decided on: the evidence it names, of the same order or visit, by the same technician. */
async function checkinEvidenceOf(manager: EntityManager, row: CheckinFaceReview): Promise<RepairEvidence | WarrantyVisitEvidence | null> {
  if (!row.evidenceId) return null;
  return row.warrantyVisitId
    ? manager.findOneBy(WarrantyVisitEvidence, { id: row.evidenceId, warrantyVisitId: row.warrantyVisitId, uploaderId: row.technicianId, type: WarrantyEvidenceType.CHECKIN_FACE })
    : row.serviceOrderId
      ? manager.findOneBy(RepairEvidence, { id: row.evidenceId, serviceOrderId: row.serviceOrderId, uploaderId: row.technicianId, type: EvidenceType.CHECKIN_FACE })
      : null;
}

/** The registered face the check-in was compared with: the technician's newest face photo stored no later than the row. */
async function registeredFaceOf(manager: EntityManager, row: CheckinFaceReview): Promise<VerificationDocument | null> {
  return manager.getRepository(VerificationDocument).createQueryBuilder('d').innerJoin('d.verification', 'v')
    .where('v.technician_id = :technicianId', { technicianId: row.technicianId })
    .andWhere('d.document_type = :type', { type: DocumentType.FACE_PHOTO })
    .andWhere('d.storage_object_path IS NOT NULL')
    .andWhere('d.created_at <= :at', { at: row.createdAt })
    .orderBy('d.created_at', 'DESC')
    .getOne();
}

export async function faceEvidenceGaps(manager: EntityManager, rows: CheckinFaceReview[]): Promise<FaceEvidenceGap[]> {
  const gaps = new Set<FaceEvidenceGap>();
  for (const row of rows) {
    if (!(await checkinEvidenceOf(manager, row))) gaps.add('checkin_photo_missing');
    if (!(await registeredFaceOf(manager, row))) gaps.add('registered_photo_missing');
  }
  return [...gaps];
}

const BATCH = 20;
const MINUTE_MS = 60_000;

/** Service manager review of a check-in face that did not match the registered face, and the alerts around it. */
@Injectable()
export class CheckinFaceReviewService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(CheckinFaceReviewService.name);
  private timer: NodeJS.Timeout | null = null;

  constructor(
    @InjectRepository(CheckinFaceReview) private readonly reviews: Repository<CheckinFaceReview>,
    @InjectRepository(VerificationDocument) private readonly documents: Repository<VerificationDocument>,
    private readonly dataSource: DataSource,
    private readonly notifications: NotificationsService,
    private readonly config: BusinessConfigService,
    private readonly evidenceStorage: OrderEvidenceStorage,
    private readonly kyc: KycStorageService,
    @Optional() @Inject(forwardRef(() => WarrantyVisitProofService)) private readonly warrantyProof?: WarrantyVisitProofService,
  ) {}

  onModuleInit(): void {
    this.timer = startBackgroundJob('checkin face review reminder', this.logger, async () => { await this.sweepOverdue(); });
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  private scopeClause(scope: FaceScope): { column: string; id: string } {
    return 'visitId' in scope
      ? { column: 'r.warranty_visit_id', id: scope.visitId }
      : { column: 'r.service_order_id', id: scope.orderId };
  }

  /** Retake requests since the technician's last outcome for this order or warranty visit. */
  async retakeCount(scope: FaceScope, technicianId: string): Promise<number> {
    const { column, id } = this.scopeClause(scope);
    const last = await this.reviews.createQueryBuilder('r')
      .select('MAX(r.created_at)', 'at')
      .where(`${column} = :id AND r.technician_id = :technicianId AND r.status != :retake`, { id, technicianId, retake: 'retake' })
      .getRawOne<{ at: Date | null }>();
    const query = this.reviews.createQueryBuilder('r')
      .where(`${column} = :id AND r.technician_id = :technicianId AND r.status = :retake`, { id, technicianId, retake: 'retake' });
    if (last?.at) query.andWhere('r.created_at > :at', { at: last.at });
    return query.getCount();
  }

  async recordRetake(scope: FaceScope, technicianId: string, similarity: number): Promise<void> {
    await this.reviews.save(this.reviews.create({
      groupId: randomUUID(),
      serviceOrderId: 'orderId' in scope ? scope.orderId : null,
      warrantyVisitId: 'visitId' in scope ? scope.visitId : null,
      technicianId,
      similarity,
      status: 'retake',
    }));
  }

  /** A face clearly unlike the registered one: managers hear at once, even though the technician may retake. */
  async notifyFlagged(scope: FaceScope, technicianId: string, similarity: number): Promise<void> {
    const { label, name, referenceId, referenceType } = await this.describe(scope, technicianId);
    await this.notifyManagers(
      'CHECKIN_FACE_FLAGGED',
      'Khuôn mặt check-in lệch rõ',
      `Kỹ thuật viên ${name} check-in ${label} nhưng khuôn mặt chỉ khớp ảnh đăng ký ${similarity}%. Hệ thống đã yêu cầu chụp lại.`,
      referenceId,
      referenceType,
    );
  }

  async notifyReviewRequired(scope: FaceScope, technicianId: string, similarity: number | null): Promise<void> {
    const { label, name, referenceId, referenceType } = await this.describe(scope, technicianId);
    await this.notifyManagers(
      'CHECKIN_FACE_REVIEW_REQUIRED',
      'Cần xác nhận khuôn mặt check-in',
      `Khuôn mặt của kỹ thuật viên ${name} ở ${label} chưa khớp ảnh đăng ký${similarity == null ? '' : ` (${similarity}%)`}. Vui lòng xem và xác nhận.`,
      referenceId,
      referenceType,
    );
  }

  async list(query: { status?: 'pending' | 'approved' | 'rejected'; page: number; limit: number }) {
    const status = query.status ?? 'pending';
    const inner = `SELECT DISTINCT ON (r.group_id) r.id, r.status, r.similarity, r.created_at, r.reviewed_at, r.review_note,
        COALESCE(r.service_order_id, wc.service_order_id) AS order_id, o.code AS order_code,
        CASE WHEN r.warranty_visit_id IS NOT NULL THEN 'warranty' ELSE 'order' END AS kind,
        wc.id AS warranty_claim_id,
        u.id AS technician_id, u.full_name AS technician_name
      FROM checkin_face_reviews r
      LEFT JOIN warranty_visits wv ON wv.id = r.warranty_visit_id
      LEFT JOIN warranty_claims wc ON wc.id = wv.warranty_claim_id
      LEFT JOIN service_orders o ON o.id = COALESCE(r.service_order_id, wc.service_order_id)
      JOIN users u ON u.id = r.technician_id
      WHERE r.status = $1
      ORDER BY r.group_id, o.code`;
    // FH-10: every card in one read, over all pages; the filtered total is one of them.
    const [rows, perStatus] = await Promise.all([
      this.dataSource.query(`SELECT * FROM (${inner}) t ORDER BY t.created_at DESC LIMIT $2 OFFSET $3`, [status, query.limit, (query.page - 1) * query.limit]),
      this.dataSource.query('SELECT status, COUNT(DISTINCT group_id)::int AS n FROM checkin_face_reviews GROUP BY status') as Promise<Array<{ status: string; n: number }>>,
    ]);
    const data: CheckinFaceReviewListItem[] = rows.map((r: Record<string, unknown>) => ({
      id: r.id as string,
      kind: (r.kind as 'order' | 'warranty') ?? 'order',
      status: r.status as CheckinFaceReviewStatus,
      similarity: r.similarity == null ? null : Number(r.similarity),
      createdAt: new Date(r.created_at as string).toISOString(),
      reviewedAt: r.reviewed_at ? new Date(r.reviewed_at as string).toISOString() : null,
      reviewNote: (r.review_note as string | null) ?? null,
      orderId: (r.order_id as string) ?? '',
      orderCode: (r.order_code as string) ?? '',
      warrantyClaimId: (r.warranty_claim_id as string | null) ?? null,
      technicianId: r.technician_id as string,
      technicianName: r.technician_name as string,
    }));
    const count = (value: string) => Number(perStatus.find((row) => row.status === value)?.n ?? 0);
    const counts = { pending: count('pending'), approved: count('approved'), rejected: count('rejected') };
    return { data, total: counts[status], counts };
  }

  /** The two photos to compare, as short-lived signed URLs; a photo that cannot be read comes back null. */
  async detail(id: string) {
    const review = await this.reviews.findOneBy({ id });
    if (!review || review.status === 'retake') throw new NotFoundException('Không tìm thấy yêu cầu xác nhận khuôn mặt');
    const isWarranty = !!review.warrantyVisitId;
    const visit = isWarranty ? await this.dataSource.manager.findOneBy(WarrantyVisit, { id: review.warrantyVisitId! }) : null;
    const claim = visit ? await this.dataSource.manager.findOneBy(WarrantyClaim, { id: visit.warrantyClaimId }) : null;
    const resolvedOrderId = review.serviceOrderId ?? claim?.serviceOrderId ?? null;

    const [order, technician, evidence, registered, retakeCount] = await Promise.all([
      resolvedOrderId ? this.dataSource.manager.findOneBy(ServiceOrder, { id: resolvedOrderId }) : null,
      this.dataSource.manager.findOneBy(User, { id: review.technicianId }),
      checkinEvidenceOf(this.dataSource.manager, review),
      registeredFaceOf(this.dataSource.manager, review),
      this.retakesBefore(review),
    ]);
    const checkinPhotoUrl = evidence ? await this.evidenceStorage.signedUrl(evidence.mediaUrl).catch(() => null) : null;
    const registeredPhotoUrl = registered?.storageObjectPath
      ? await this.kyc.createSignedAccess(registered.storageObjectPath, review.technicianId).then(a => a.signedUrl).catch(() => null)
      : null;
    // FINAL F03: 'missing' = no record to show (approval refused); 'unreadable' = the record exists but its file could not be signed now (retry).
    const photoState = (has: boolean, url: string | null) => (!has ? 'missing' : url ? 'ready' : 'unreadable') as 'missing' | 'ready' | 'unreadable';
    const missing: FaceEvidenceGap[] = [
      ...(evidence ? [] : ['checkin_photo_missing' as const]),
      ...(registered ? [] : ['registered_photo_missing' as const]),
    ];
    return {
      id: review.id,
      kind: isWarranty ? ('warranty' as const) : ('order' as const),
      status: review.status,
      similarity: review.similarity ?? null,
      retakeCount,
      createdAt: review.createdAt.toISOString(),
      reviewedAt: review.reviewedAt?.toISOString() ?? null,
      reviewNote: review.reviewNote ?? null,
      orderId: resolvedOrderId ?? '',
      orderCode: order?.code ?? '',
      warrantyClaimId: claim?.id ?? null,
      technicianId: review.technicianId,
      technicianName: technician?.fullName ?? '',
      checkinPhotoUrl,
      registeredPhotoUrl,
      checkinPhotoState: photoState(!!evidence, checkinPhotoUrl),
      registeredPhotoState: photoState(!!registered, registeredPhotoUrl),
      missing,
      canApprove: review.status === 'pending' && missing.length === 0,
    };
  }

  /** Approve opens the next step for every order of the visit (or clears warranty check-in); reject asks the technician to retake. */
  async review(id: string, reviewerId: string, input: { approve: boolean; note?: string }): Promise<void> {
    const note = input.note?.trim() || null;
    if (!input.approve && (!note || note.length < 5)) {
      throw new BusinessException(ErrorCodes.VALIDATION_FAILED, 'Nhập lý do từ chối (ít nhất 5 ký tự).');
    }
    const now = new Date();
    const target = await this.dataSource.transaction(async manager => {
      const row = await manager.findOne(CheckinFaceReview, { where: { id }, lock: { mode: 'pessimistic_write' } });
      if (!row) throw new NotFoundException('Không tìm thấy yêu cầu xác nhận khuôn mặt');
      if (row.status !== 'pending') throw new ConflictException('Yêu cầu này đã được xử lý.');
      if (input.approve) {
        // FINAL F03: every order of the visit needs its own check-in photo and the registered face it was compared with.
        const group = await manager.find(CheckinFaceReview, { where: { groupId: row.groupId, status: 'pending' } });
        const gaps = await faceEvidenceGaps(manager, group.length ? group : [row]);
        if (gaps.length) throw new BusinessException(ErrorCodes.CHECKIN_FACE_EVIDENCE_INCOMPLETE, FACE_EVIDENCE_INCOMPLETE_MESSAGE, { gaps });
      }
      await manager.update(CheckinFaceReview, { groupId: row.groupId, status: 'pending' }, {
        status: input.approve ? 'approved' : 'rejected',
        reviewedBy: reviewerId,
        reviewedAt: now,
        reviewNote: note,
      });
      if (row.warrantyVisitId && input.approve) {
        await manager.update(WarrantyVisit, { id: row.warrantyVisitId }, { faceClearedAt: now });
      }
      return row;
    });

    if (target.warrantyVisitId && input.approve) {
      await this.warrantyProof?.tryClearCheckIn(target.warrantyVisitId);
    }

    const scope: FaceScope = target.warrantyVisitId
      ? { visitId: target.warrantyVisitId }
      : { orderId: target.serviceOrderId! };
    const { label, referenceId, referenceType } = await this.describe(scope, target.technicianId);
    try {
      await this.notifications.createNotification(input.approve
        ? {
          userId: target.technicianId,
          type: 'CHECKIN_FACE_APPROVED',
          referenceId,
          referenceType,
          title: 'Khuôn mặt check-in đã được xác nhận',
          message: `Quản lý dịch vụ đã xác nhận khuôn mặt của bạn ở ${label}. Bạn có thể tiếp tục chụp ảnh trước xử lý.`,
        }
        : {
          userId: target.technicianId,
          type: 'CHECKIN_FACE_REJECTED',
          referenceId,
          referenceType,
          title: 'Khuôn mặt check-in chưa được xác nhận',
          message: `Lý do: ${note}. Vui lòng chụp lại ảnh khuôn mặt check-in ở ${label}.`,
        });
    } catch (error) {
      this.logger.warn(`Check-in face decision notification failed: ${(error as Error).message}`);
    }
  }

  /** Reminds the managers once about a request that waited longer than the configured minutes. */
  async sweepOverdue(now = new Date()): Promise<void> {
    const minutes = await this.config.getInt('checkin_face.review_sla_minutes', 10);
    const overdue = await this.reviews.find({
      where: { status: 'pending', remindedAt: IsNull(), createdAt: LessThan(new Date(now.getTime() - minutes * MINUTE_MS)) },
      order: { createdAt: 'ASC' },
      take: BATCH,
    });
    const seen = new Set<string>();
    for (const row of overdue) {
      if (seen.has(row.groupId)) continue;
      seen.add(row.groupId);
      try {
        const scope: FaceScope = row.warrantyVisitId
          ? { visitId: row.warrantyVisitId }
          : { orderId: row.serviceOrderId! };
        const { label, name, referenceId, referenceType } = await this.describe(scope, row.technicianId);
        await this.notifyManagers(
          'CHECKIN_FACE_REVIEW_OVERDUE',
          'Khuôn mặt check-in đang chờ quá lâu',
          `Kỹ thuật viên ${name} đang chờ xác nhận khuôn mặt ở ${label} hơn ${minutes} phút.`,
          referenceId,
          referenceType,
        );
        await this.reviews.update({ groupId: row.groupId, status: 'pending' }, { remindedAt: now });
      } catch (error) {
        this.logger.warn(`Check-in face reminder failed: ${(error as Error).message}`);
      }
    }
  }

  private async retakesBefore(review: CheckinFaceReview): Promise<number> {
    const isVisit = !!review.warrantyVisitId;
    const col = isVisit ? 'r.warranty_visit_id' : 'r.service_order_id';
    const subjectId = isVisit ? review.warrantyVisitId : review.serviceOrderId;
    const params = { subjectId, t: review.technicianId, retake: 'retake', at: review.createdAt };
    const previous = await this.reviews.createQueryBuilder('r').select('MAX(r.created_at)', 'at')
      .where(`${col} = :subjectId AND r.technician_id = :t AND r.status != :retake AND r.created_at < :at`, params)
      .getRawOne<{ at: Date | null }>();
    const query = this.reviews.createQueryBuilder('r')
      .where(`${col} = :subjectId AND r.technician_id = :t AND r.status = :retake AND r.created_at < :at`, params);
    if (previous?.at) query.andWhere('r.created_at > :prev', { prev: previous.at });
    return query.getCount();
  }

  private async describe(
    scope: FaceScope,
    technicianId: string,
  ): Promise<{ code: string; name: string; label: string; referenceId: string; referenceType: 'SERVICE_ORDER' | 'WARRANTY_CLAIM' }> {
    const technician = await this.dataSource.manager.findOneBy(User, { id: technicianId });
    const name = technician?.fullName ?? '';
    if ('visitId' in scope) {
      const visit = await this.dataSource.manager.findOneBy(WarrantyVisit, { id: scope.visitId });
      const claim = visit ? await this.dataSource.manager.findOneBy(WarrantyClaim, { id: visit.warrantyClaimId }) : null;
      const order = claim ? await this.dataSource.manager.findOneBy(ServiceOrder, { id: claim.serviceOrderId }) : null;
      const code = order?.code ?? '';
      return {
        code,
        name,
        label: code ? `đơn ${code} (bảo hành)` : '(bảo hành)',
        referenceId: claim?.id ?? scope.visitId,
        referenceType: 'WARRANTY_CLAIM',
      };
    }
    const order = await this.dataSource.manager.findOneBy(ServiceOrder, { id: scope.orderId });
    const code = order?.code ?? '';
    return {
      code,
      name,
      label: `đơn ${code}`,
      referenceId: scope.orderId,
      referenceType: 'SERVICE_ORDER',
    };
  }

  private async notifyManagers(
    type: string,
    title: string,
    message: string,
    referenceId: string,
    referenceType: 'SERVICE_ORDER' | 'WARRANTY_CLAIM' = 'SERVICE_ORDER',
  ): Promise<void> {
    try {
      const managers = await this.dataSource.manager.find(User, { where: { role: Role.SERVICE_MANAGER, isActive: true }, select: ['id'] });
      await this.notifications.createManyNotifications(managers.map(m => ({
        userId: m.id, title, message, type, referenceId, referenceType,
      })));
    } catch (error) {
      this.logger.warn(`Check-in face notification failed: ${(error as Error).message}`);
    }
  }
}
