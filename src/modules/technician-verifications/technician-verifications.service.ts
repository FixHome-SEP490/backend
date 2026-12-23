import { applyDateRange, applyPersonSearch } from '../../shared/utils/queue-filters';
// src/modules/technician-verifications/technician-verifications.service.ts
import {
  ConflictException,
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { TechnicianVerification } from './entities/technician-verification.entity';
import { VerificationDocument } from './entities/verification-document.entity';
import {
  VerificationStatus,
  DocumentType,
  AccountStatus,
  Role,
  OnboardingStatus,
} from '../../shared/enums';
import { User } from '../users/entities/user.entity';
import { PaginationMeta } from '../../shared/dto';
import { TechnicianProfile } from '../technicians/entities/technician-profile.entity';
import { AuditLogService } from '../audit-log/audit-log.service';
import { NotificationsService } from '../notifications/notifications.service';
import { FaceMatchService } from '../face-match/face-match.service';
import { birthDate, maxExperienceYears } from '../technicians/technician-declaration';
import {
  KycStorageService,
  KycSignedAccess,
  KycSignedUpload,
} from './kyc-storage.service';
import {
  SubmitVerificationDto,
  RejectVerificationDto,
  QueryVerificationsDto,
  RequestKycUploadUrlDto,
  TechnicianVerificationResponseDto,
} from './dto';
import {
  toTechnicianVerificationResponse,
  toTechnicianVerificationResponseList,
} from './technician-verifications.mapper';
import { lockActiveReviewer, lockLatestKyc, lockTechnicianProfile } from '../technician-office-visits/review-attempt';

@Injectable()
export class TechnicianVerificationsService {
  constructor(
    @InjectRepository(TechnicianVerification)
    private readonly verificationRepository: Repository<TechnicianVerification>,
    @InjectRepository(VerificationDocument)
    private readonly documentRepository: Repository<VerificationDocument>,
    private readonly auditLogService: AuditLogService,
    private readonly storageService: KycStorageService,
    @Optional() private readonly notificationsService?: NotificationsService,
    @Optional() private readonly faceMatch?: FaceMatchService,
  ) {}

  async submitVerification(
    technicianId: string,
    dto: SubmitVerificationDto,
  ): Promise<TechnicianVerificationResponseDto> {
    this.validateSubmissionDocuments(dto);

    const extensions: Record<string, string[]> = {
      'image/jpeg': ['jpg', 'jpeg'],
      'image/png': ['png'],
      'image/webp': ['webp'],
      'application/pdf': ['pdf'],
      'video/webm': ['webm'],
      'video/mp4': ['mp4'],
    };
    for (const doc of dto.documents) {
      this.storageService.validateObjectPath(
        doc.storageObjectPath,
        technicianId,
      );
      if (
        !extensions[doc.mimeType]?.includes(
          doc.fileName.split('.').pop()?.toLowerCase(),
        )
      )
        throw new BadRequestException(
          'Document extension does not match MIME type',
        );
    }
    // The path proves the owner, the bucket proves the upload: a path that was
    // never uploaded through the signed upload URL is refused before anything
    // is saved.
    // The existence checks and the face match are independent network calls: they run together.
    const [present, face] = await Promise.all([
      Promise.all(dto.documents.map((doc) => this.storageService.objectExists(doc.storageObjectPath, technicianId))),
      this.matchFace(technicianId, dto).then(
        (score) => ({ score }),
        (error: unknown) => ({ error }),
      ),
    ]);
    if (present.some((exists) => !exists))
      throw new BadRequestException(
        'Không tìm thấy giấy tờ đã tải lên. Vui lòng tải lại ảnh hoặc video rồi gửi hồ sơ.',
      );
    if ('error' in face) throw face.error;
    const faceMatchScore = face.score;
    const verification = await this.verificationRepository.manager.transaction(async (manager) => {
      const technician = await manager
        .getRepository(User)
        .findOne({
          where: { id: technicianId },
          lock: { mode: 'for_no_key_update' },
        });
      if (
        !technician ||
        technician.role !== Role.TECHNICIAN ||
        technician.status !== AccountStatus.ACTIVE ||
        !technician.isActive
      )
        throw new ForbiddenException('Active technician account required');
      const verifications = manager.getRepository(TechnicianVerification);
      const documentRepository = manager.getRepository(VerificationDocument);
      // Check if already pending
      const pending = await verifications.findOne({
        where: { technicianId, status: VerificationStatus.PENDING },
      });
      if (pending) {
        throw new ConflictException(
          'You already have a pending verification request under review.',
        );
      }

      // Check if already verified
      const verified = await verifications.findOne({
        where: { technicianId, status: VerificationStatus.VERIFIED },
      });
      if (verified) {
        throw new ConflictException('Your technician account is already verified.');
      }

      const dateOfBirth = birthDate(technician.dateOfBirth);
      if (maxExperienceYears(dateOfBirth) === null) {
        throw new BadRequestException('Vui lòng kiểm tra ngày sinh trên CCCD. Kỹ thuật viên phải đủ 18 tuổi.');
      }

      const verification = verifications.create({
        technicianId,
        dateOfBirth,
        status: VerificationStatus.PENDING,
        submittedAt: new Date(),
        faceMatchScore,
        faceMatchAt: faceMatchScore === null ? null : new Date(),
      });

      const savedVerification = await verifications.save(verification);

      const documents = dto.documents.map((doc) =>
        documentRepository.create({
          verificationId: savedVerification.id,
          documentType: doc.documentType,
          storageObjectPath: doc.storageObjectPath,
          fileName: doc.fileName,
          fileSize: doc.fileSize,
          mimeType: doc.mimeType,
        }),
      );

      savedVerification.documents = await documentRepository.save(documents);

      await manager.getRepository(TechnicianProfile).update(
        { userId: technicianId },
        {
          verificationStatus: VerificationStatus.PENDING,
        },
      );

      return savedVerification;
    });

    return toTechnicianVerificationResponse(verification);
  }

  async createDocumentUploadUrl(
    technicianId: string,
    dto: RequestKycUploadUrlDto,
  ): Promise<KycSignedUpload> {
    const technician = await this.verificationRepository.manager
      .getRepository(User)
      .findOne({ where: { id: technicianId }, select: { id: true, role: true, status: true, isActive: true } });
    if (
      !technician ||
      technician.role !== Role.TECHNICIAN ||
      technician.status !== AccountStatus.ACTIVE ||
      !technician.isActive
    )
      throw new ForbiddenException('Active technician account required');

    return this.storageService.createSignedUploadUrl(
      technicianId,
      dto.mimeType,
    );
  }

  async getMyVerification(
    technicianId: string,
  ): Promise<TechnicianVerificationResponseDto | null> {
    const verification = await this.verificationRepository.findOne({
      where: { technicianId },
      order: { submittedAt: 'DESC' },
      relations: ['documents'],
    });
    return verification ? toTechnicianVerificationResponse(verification) : null;
  }

  async findAll(
    query: QueryVerificationsDto,
  ): Promise<{
    data: TechnicianVerificationResponseDto[];
    meta: PaginationMeta;
  }> {
    const qb = this.verificationRepository
      .createQueryBuilder('v')
      .leftJoinAndSelect('v.technician', 'technician')
      .leftJoinAndSelect('v.documents', 'documents')
      .leftJoinAndSelect('v.reviewedBy', 'reviewedBy');

    if (query.status) {
      qb.andWhere('v.status = :status', { status: query.status });
    }
    // FINAL F09: by technician name / email / phone, and by the day the request was sent.
    applyPersonSearch(qb, 'technician', query.search);
    applyDateRange(qb, 'v.submitted_at', query);

    qb.orderBy('v.submittedAt', 'DESC');
    qb.skip(query.skip).take(query.limit);

    const [data, total] = await qb.getManyAndCount();

    const meta: PaginationMeta = {
      page: query.page,
      limit: query.limit,
      total,
      totalPages: Math.ceil(total / query.limit),
    };

    return { data: toTechnicianVerificationResponseList(data), meta };
  }

  async findById(id: string): Promise<TechnicianVerificationResponseDto> {
    const verification = await this.verificationRepository.findOne({
      where: { id },
      relations: ['technician', 'documents', 'reviewedBy'],
    });

    if (!verification) {
      throw new NotFoundException(
        `Verification request with ID ${id} not found`,
      );
    }

    const profile = await this.verificationRepository.manager
      .getRepository(TechnicianProfile)
      .findOne({
        where: { userId: verification.technicianId },
        relations: ['skills', 'skills.service', 'serviceAreas'],
        // Separate queries: skills x areas joined together multiply the rows (see TechniciansService.getMyProfile).
        relationLoadStrategy: 'query',
      });

    return toTechnicianVerificationResponse(verification, profile ?? undefined);
  }

  async approveVerification(
    id: string,
    reviewerId: string,
  ): Promise<TechnicianVerificationResponseDto> {
    const verification = await this.review(
      id,
      reviewerId,
      VerificationStatus.VERIFIED,
      null,
    );
    return toTechnicianVerificationResponse(verification);
  }

  async rejectVerification(
    id: string,
    reviewerId: string,
    dto: RejectVerificationDto,
  ): Promise<TechnicianVerificationResponseDto> {
    if (!dto.rejectionReason || dto.rejectionReason.trim().length < 5)
      throw new BadRequestException('Rejection reason is required');
    const verification = await this.review(
      id,
      reviewerId,
      VerificationStatus.REJECTED,
      dto.rejectionReason.trim(),
    );
    return toTechnicianVerificationResponse(verification);
  }

  async isVerified(technicianId: string): Promise<boolean> {
    return this.verificationRepository.exists({
      where: {
        technicianId,
        status: VerificationStatus.VERIFIED,
        technician: {
          role: Role.TECHNICIAN,
          status: AccountStatus.ACTIVE,
          isActive: true,
        },
      },
    });
  }

  private async review(
    id: string,
    reviewerId: string,
    status: VerificationStatus,
    rejectionReason: string | null,
  ): Promise<TechnicianVerification> {
    const outcome = await this.verificationRepository.manager.transaction(async (manager) => {
      const reviewer = await lockActiveReviewer(manager, reviewerId, [Role.ADMIN, Role.SERVICE_MANAGER]);
      const verifications = manager.getRepository(TechnicianVerification);
      const verification = await verifications.findOne({ where: { id } });
      if (!verification)
        throw new NotFoundException('Verification request not found');
      const technician = await manager
        .getRepository(User)
        .findOne({
          where: { id: verification.technicianId },
          lock: { mode: 'for_no_key_update' },
        });
      if (
        !technician ||
        technician.role !== Role.TECHNICIAN ||
        technician.status !== AccountStatus.ACTIVE ||
        !technician.isActive
      )
        throw new ForbiddenException('Technician account is inactive');
      const latestKyc = await lockLatestKyc(manager, verification.technicianId);
      if (latestKyc?.id !== id) {
        throw new ConflictException('Only the latest identity review can be processed.');
      }
      const profile = await lockTechnicianProfile(manager, verification.technicianId);
      if (!profile) throw new NotFoundException('Technician profile not found');
      if (latestKyc.status !== VerificationStatus.PENDING) {
        throw new ConflictException('Verification request is already processed');
      }
      if (status === VerificationStatus.VERIFIED && latestKyc.dateOfBirth && latestKyc.dateOfBirth !== birthDate(technician.dateOfBirth)) {
        throw new BadRequestException('Ngày sinh không khớp hồ sơ đã nộp. Vui lòng từ chối để kỹ thuật viên cập nhật giấy tờ.');
      }
      const reviewedAt = new Date();
      const result = await verifications.update(
        { id, status: VerificationStatus.PENDING },
        {
          status,
          reviewedById: reviewerId,
          reviewedAt,
          rejectionReason,
          // Frozen at approval: the profile name can be edited later, the
          // identity that was checked against the ID card cannot.
          ...(status === VerificationStatus.VERIFIED
              ? { verifiedFullName: technician.fullName, dateOfBirth: latestKyc.dateOfBirth ?? birthDate(technician.dateOfBirth) }
            : {}),
        },
      );
      if (result.affected !== 1)
        throw new ConflictException(
          'Verification request is already processed',
        );

      // Confirming identity only invites the technician to the office (PO 09/11/2026). The technician becomes
      // APPROVED, gets a wallet and can take jobs only after the profile review that follows the visit.
      profile.verificationStatus = status === VerificationStatus.VERIFIED ? VerificationStatus.PENDING : status;
      if (status === VerificationStatus.VERIFIED) profile.identityVerifiedAt = reviewedAt;
      if (status === VerificationStatus.REJECTED) {
        profile.onboardingStatus = OnboardingStatus.REJECTED;
      }
      profile.reviewRevision = (profile.reviewRevision ?? 0) + 1;
      await manager.getRepository(TechnicianProfile).save(profile);

      await this.auditLogService.logWithManagerStrict(manager, {
        actorUserId: reviewerId,
        actorRole: reviewer.role,
        action:
          status === VerificationStatus.VERIFIED
            ? 'KYC_VERIFICATION_APPROVED'
            : 'KYC_VERIFICATION_REJECTED',
        resourceType: 'technician_verification',
        resourceId: id,
        before: { status: verification.status },
        after: {
          status,
          profileVerificationStatus: profile.verificationStatus,
          reviewedById: reviewerId,
          rejectionReason,
        },
      });

      const updated = await verifications.findOne({
        where: { id },
        relations: ['documents', 'technician', 'reviewedBy'],
      });
      if (!updated)
        throw new NotFoundException('Verification request not found');
      return { updated, technicianId: verification.technicianId, reviewMode: profile.reviewMode ?? null };
    });
    if (this.notificationsService) {
      if (status === VerificationStatus.VERIFIED) {
        const copy = outcome.reviewMode === 'online'
          ? {
              title: 'Danh tính đã được xác nhận',
              message: 'Danh tính đã được xác nhận. FixHome đang xét duyệt hồ sơ và sẽ thông báo kết quả.',
            }
          : outcome.reviewMode === 'in_person'
            ? {
                title: 'Danh tính đã được xác nhận - Đặt lịch lên trụ sở',
                message: 'Danh tính của bạn đã được xác nhận. Vui lòng chọn trụ sở và giờ hẹn để gặp trực tiếp, mang theo bản công chứng bằng cấp để FixHome kiểm tra và duyệt hồ sơ.',
              }
            : {
                title: 'Danh tính đã được xác nhận',
                message: 'Danh tính của bạn đã được xác nhận. FixHome sẽ thông báo bước tiếp theo.',
              };
        void this.notificationsService.createNotification({
          userId: outcome.technicianId,
          ...copy,
          type: 'KYC_IDENTITY_APPROVED',
          referenceType: 'technician_verification',
          referenceId: id,
        });
      } else if (status === VerificationStatus.REJECTED) {
        void this.notificationsService.createNotification({
          userId: outcome.technicianId,
          title: 'Hồ sơ xác thực KYC cần bổ sung',
          message: `Hồ sơ xác thực của bạn chưa đạt yêu cầu. Lý do: ${rejectionReason || 'Vui lòng kiểm tra lại thông tin và giấy tờ'}.`,
          type: 'KYC_REJECTED',
          referenceType: 'technician_verification',
          referenceId: id,
        });
      }
    }
    return outcome.updated;
  }

  async getSignedDocumentAccess(
    documentId: string,
    actor: { id: string; role: Role },
    expectedVerificationId?: string,
  ): Promise<KycSignedAccess> {
    const document = await this.documentRepository.findOne({
      where: { id: documentId },
      relations: ['verification'],
    });
    if (!document || !document.verification) {
      throw new NotFoundException('Verification document not found');
    }
    if (document.isStaffSupplement === true) {
      throw new NotFoundException('Verification document not found');
    }
    if (
      expectedVerificationId &&
      document.verificationId !== expectedVerificationId
    ) {
      throw new NotFoundException('Verification document not found');
    }

    const isAdmin = actor.role === Role.ADMIN || actor.role === Role.SERVICE_MANAGER;
    const isOwner =
      actor.role === Role.TECHNICIAN &&
      document.verification.technicianId === actor.id;
    if (!isAdmin && !isOwner) {
      throw new ForbiddenException(
        'You do not have permission to access this KYC document',
      );
    }
    if (!document.storageObjectPath) {
      throw new NotFoundException(
        'This KYC document has no private storage reference',
      );
    }

    return this.storageService.createSignedAccess(
      document.storageObjectPath,
      document.verification.technicianId,
    );
  }

  /**
   * Selfie vs the CCCD front photo, outside the row lock (it is a network call). Below the threshold or
   * no face found => the technician retakes. Provider off/unreachable or no comparable image => null,
   * and the admin reviews by eye as before.
   */
  private async matchFace(technicianId: string, dto: SubmitVerificationDto): Promise<number | null> {
    if (!this.faceMatch?.enabled) return null;
    const image = (type: DocumentType) =>
      dto.documents.find((d) => d.documentType === type && d.mimeType.startsWith('image/'));
    const front = image(DocumentType.CITIZEN_ID_FRONT);
    const face = image(DocumentType.FACE_PHOTO);
    if (!front || !face) return null;
    const [idCard, selfie] = await Promise.all([
      this.storageService.download(front.storageObjectPath, technicianId),
      this.storageService.download(face.storageObjectPath, technicianId),
    ]);
    const result = await this.faceMatch.compare(selfie, idCard);
    if (result.outcome === 'skipped') return null;
    if (result.outcome === 'no_face')
      throw new BadRequestException('Không nhận diện được khuôn mặt trong ảnh CCCD hoặc ảnh chân dung. Vui lòng chụp lại rõ mặt, đủ sáng.');
    if (result.similarity < this.faceMatch.threshold)
      throw new BadRequestException('Khuôn mặt ở ảnh chân dung không khớp với ảnh trên CCCD. Vui lòng chụp lại.');
    return result.similarity;
  }

  private validateSubmissionDocuments(dto: SubmitVerificationDto): void {
    const documents = dto.documents ?? [];
    const hasCitizenId = documents.some(
      (document) =>
        document.documentType === DocumentType.CITIZEN_ID_FRONT ||
        document.documentType === DocumentType.CITIZEN_ID_BACK,
    );
    if (!hasCitizenId)
      throw new BadRequestException(
        'At least one CCCD image is required for verification',
      );

    if (
      !documents.some(
        (document) => document.documentType === DocumentType.FACE_PHOTO
          || document.documentType === DocumentType.FACE_VIDEO,
      )
    )
      throw new BadRequestException('A face photo or face video is required for verification');
  }
}
