import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  PayloadTooLargeException,
} from '@nestjs/common';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { createHash, randomUUID } from 'crypto';
import sharp from 'sharp';
import { DataSource, Repository, SelectQueryBuilder } from 'typeorm';
import { AccountStatus, DocumentType, OnboardingStatus, Role, VerificationStatus } from '../../shared/enums';
import { PaginationDto, PaginationMeta } from '../../shared/dto';
import { AuditLogService } from '../audit-log/audit-log.service';
import { User } from '../users/entities/user.entity';
import { TechnicianProfile } from '../technicians/entities/technician-profile.entity';
import { TechnicianVerification } from './entities/technician-verification.entity';
import { VerificationDocument } from './entities/verification-document.entity';
import { KycStorageService } from './kyc-storage.service';
import {
  CreateSupplementalDocumentDto,
  OwnerSupplementalDocumentDto,
  QueryStaffSupplementalDocumentsDto,
  QuerySupplementalDocumentsDto,
  StaffSupplementCategory,
  StaffSupplementalDocumentDto,
} from './dto/supplemental-documents.dto';
import { detectImageMimeType } from '../../shared/utils/media-signature';

const MAX_FILE_BYTES = 10 * 1024 * 1024;
const MAX_IMAGE_PIXELS = 25_000_000;
const MIME_EXTENSIONS: Record<string, string[]> = {
  'image/jpeg': ['jpg', 'jpeg'],
  'image/png': ['png'],
  'application/pdf': ['pdf'],
};
const CATEGORY_SET = new Set<string>(['identity_support', 'certificate', 'experience', 'meeting_record', 'other']);

export type SupplementalUpload = {
  buffer: Buffer;
  size: number;
  mimetype: string;
  originalname: string;
};

export type SupplementalContent = {
  buffer: Buffer;
  mimeType: 'image/jpeg' | 'image/png' | 'application/pdf';
  fileName: string;
};

type PreparedFile = {
  originalDigest: string;
  storedBytes: Buffer;
  mimeType: 'image/jpeg' | 'image/png' | 'application/pdf';
};

type AuthorizedTarget = {
  verification: TechnicianVerification;
  technician: User;
  profile: TechnicianProfile;
};

@Injectable()
export class SupplementalDocumentsService {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    @InjectRepository(VerificationDocument) private readonly documents: Repository<VerificationDocument>,
    private readonly storage: KycStorageService,
    private readonly audit: AuditLogService,
  ) {}

  async create(
    verificationId: string,
    actor: { id: string; role: Role },
    dto: CreateSupplementalDocumentDto,
    file?: SupplementalUpload,
  ): Promise<{ data: StaffSupplementalDocumentDto; replayed: boolean }> {
    if (actor.role !== Role.SERVICE_MANAGER) throw new ForbiddenException('Active Service Manager account required');
    const category = dto.category;
    if (!CATEGORY_SET.has(category)) throw new BadRequestException('Invalid supplemental document category');
    const internalNote = normalizeNote(dto.internalNote);
    const prepared = await prepareFile(file);
    const beforeUpload = await this.authorizedTarget(
      this.dataSource.manager,
      verificationId,
      actor,
      { write: true, lock: false },
    );
    const existing = await this.findRequest(this.documents.createQueryBuilder('d'), verificationId, dto.requestId);
    if (existing) {
      this.assertSameIntent(existing, actor.id, category, internalNote, prepared.originalDigest);
      return { data: await this.toStaffDto(existing), replayed: true };
    }

    // Preflight reads resolve current authorization and attempt before the network upload.
    // The transaction below repeats every check under locks before inserting.
    const uploaded = await this.storage.uploadStaffSupplement(
      beforeUpload.technician.id,
      prepared.storedBytes,
      prepared.mimeType,
    );
    const documentNameId = randomUUID();
    let result: { document: VerificationDocument; replayed: boolean };
    try {
      result = await this.dataSource.transaction(async (manager) => {
        const authorized = await this.authorizedTarget(manager, verificationId, actor, { write: true, lock: true });
        const docs = manager.getRepository(VerificationDocument);
        const prior = await this.findRequest(docs.createQueryBuilder('d'), verificationId, dto.requestId);
        if (prior) {
          this.assertSameIntent(prior, actor.id, category, internalNote, prepared.originalDigest);
          return { document: prior, replayed: true };
        }

        const document = docs.create({
          verificationId: authorized.verification.id,
          skillVerificationId: null,
          issuedById: null,
          documentType: DocumentType.OTHER,
          storageObjectPath: uploaded.storageObjectPath,
          fileName: `supplement-${documentNameId}.${uploaded.extension}`,
          fileSize: prepared.storedBytes.length,
          mimeType: prepared.mimeType,
          evidenceType: null,
          evidenceGroup: null,
          issuer: null,
          referenceNumber: null,
          issuedAt: null,
          expiresAt: null,
          claimedYears: null,
          reviewStatus: null,
          reviewNote: null,
          isStaffSupplement: true,
          supplementedById: actor.id,
          supplementCategory: category,
          internalNote,
          supplementRequestId: dto.requestId,
          supplementContentSha256: prepared.originalDigest,
        });
        const saved = await docs.save(document);
        await this.audit.logWithManagerStrict(manager, {
          actorUserId: actor.id,
          actorRole: Role.SERVICE_MANAGER,
          action: 'KYC_STAFF_SUPPLEMENT_ADDED',
          resourceType: 'technician_verification',
          resourceId: authorized.verification.id,
          before: null,
          after: { documentId: saved.id, category, source: 'SM_SUPPLEMENT' },
        });
        return { document: saved, replayed: false };
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        const raced = await this.findRequest(this.documents.createQueryBuilder('d'), verificationId, dto.requestId);
        if (raced) {
          this.assertSameIntent(raced, actor.id, category, internalNote, prepared.originalDigest);
          await this.removeIfConfirmedUnreferenced(uploaded.storageObjectPath);
          return { data: await this.toStaffDto(raced), replayed: true };
        }
      }
      // A transaction/connection error can have an unknown commit outcome.
      // Leave the object for the reference-aware 24h sweeper in that case.
      throw error;
    }

    if (result.document.storageObjectPath !== uploaded.storageObjectPath) {
      await this.removeIfConfirmedUnreferenced(uploaded.storageObjectPath);
    }
    return { data: await this.toStaffDto(result.document), replayed: result.replayed };
  }

  async listForStaff(
    verificationId: string,
    actor: { id: string; role: Role },
    query: QueryStaffSupplementalDocumentsDto,
  ): Promise<{ data: StaffSupplementalDocumentDto[]; meta: PaginationMeta }> {
    await this.assertActor(actor, [Role.ADMIN, Role.SERVICE_MANAGER]);
    const verification = await this.dataSource.getRepository(TechnicianVerification).findOne({ where: { id: verificationId } });
    if (!verification) throw new NotFoundException('Verification request not found');
    const qb = this.baseStaffQuery(this.documents.createQueryBuilder('d'), verificationId, true)
      .leftJoin('d.supplementedBy', 'u')
      .addSelect(['u.id', 'u.fullName'])
      .orderBy('d.createdAt', 'DESC')
      .addOrderBy('d.id', 'DESC')
      .skip(query.skip)
      .take(query.limit);
    const [rows, total] = await qb.getManyAndCount();
    const data = await Promise.all(rows.map((row) => this.toStaffDto(row)));
    return { data, meta: paginationMeta(query, total) };
  }

  async listForOwner(
    actor: { id: string; role: Role },
    query: QuerySupplementalDocumentsDto,
  ): Promise<{ data: OwnerSupplementalDocumentDto[]; meta: PaginationMeta }> {
    await this.assertActor(actor, [Role.TECHNICIAN]);
    const qb = this.documents.createQueryBuilder('d')
      .innerJoin('d.verification', 'v')
      .addSelect('d.supplementCategory')
      .where('d.isStaffSupplement = true')
      .andWhere('v.technicianId = :technicianId', { technicianId: actor.id });
    if (query.verificationId) {
      const own = await this.dataSource.getRepository(TechnicianVerification).findOne({
        where: { id: query.verificationId, technicianId: actor.id },
        select: { id: true },
      });
      if (!own) throw new NotFoundException('Verification request not found');
      qb.andWhere('d.verificationId = :verificationId', { verificationId: query.verificationId });
    }
    const [rows, total] = await qb.orderBy('d.createdAt', 'DESC').addOrderBy('d.id', 'DESC')
      .skip(query.skip).take(query.limit).getManyAndCount();
    return {
      data: rows.map((row) => this.toOwnerDto(row)),
      meta: paginationMeta(query, total),
    };
  }

  async contentForStaff(
    verificationId: string,
    documentId: string,
    actor: { id: string; role: Role },
  ): Promise<SupplementalContent> {
    await this.assertActor(actor, [Role.ADMIN, Role.SERVICE_MANAGER]);
    return this.loadContent(verificationId, documentId);
  }

  async contentForOwner(
    documentId: string,
    actor: { id: string; role: Role },
  ): Promise<SupplementalContent> {
    await this.assertActor(actor, [Role.TECHNICIAN]);
    const row = await this.findStaffDocument(documentId);
    if (!row) throw new NotFoundException('Supplemental document not found');
    const verification = await this.dataSource.getRepository(TechnicianVerification).findOne({
      where: { id: row.verificationId, technicianId: actor.id },
      select: { id: true },
    });
    if (!verification) throw new NotFoundException('Supplemental document not found');
    return this.readContent(row, actor.id);
  }

  private async authorizedTarget(
    manager: DataSource['manager'],
    verificationId: string,
    actor: { id: string; role: Role },
    options: { write: boolean; lock: boolean },
  ): Promise<AuthorizedTarget> {
    const users = manager.getRepository(User);
    const actorQuery = users.createQueryBuilder('u').select(['u.id', 'u.role', 'u.status', 'u.isActive'])
      .where('u.id = :actorId', { actorId: actor.id });
    if (options.lock) actorQuery.setLock('pessimistic_read');
    const currentActor = await actorQuery.getOne();
    const allowedRoles = options.write ? [Role.SERVICE_MANAGER] : [Role.ADMIN, Role.SERVICE_MANAGER];
    if (!currentActor || currentActor.role !== actor.role || !allowedRoles.includes(currentActor.role) || currentActor.status !== AccountStatus.ACTIVE || !currentActor.isActive) {
      throw new ForbiddenException('Active staff account required');
    }

    const verifications = manager.getRepository(TechnicianVerification);
    const selected = await verifications.findOne({ where: { id: verificationId } });
    if (!selected) throw new NotFoundException('Verification request not found');
    const targetQuery = users.createQueryBuilder('u').select(['u.id', 'u.role', 'u.status', 'u.isActive'])
      .where('u.id = :targetId', { targetId: selected.technicianId });
    if (options.lock) targetQuery.setLock('for_no_key_update');
    const technician = await targetQuery.getOne();
    if (!technician || technician.role !== Role.TECHNICIAN || technician.status !== AccountStatus.ACTIVE || !technician.isActive) {
      throw new NotFoundException('Verification request not found');
    }
    const latestQuery = verifications.createQueryBuilder('v').where('v.technicianId = :technicianId', { technicianId: technician.id })
      .orderBy('v.submittedAt', 'DESC').addOrderBy('v.createdAt', 'DESC').addOrderBy('v.id', 'DESC');
    if (options.lock) latestQuery.setLock('pessimistic_write');
    const latest = await latestQuery.getOne();
    if (!latest || latest.id !== verificationId || ![VerificationStatus.PENDING, VerificationStatus.VERIFIED].includes(latest.status)) {
      throw new ConflictException('Verification attempt is no longer current');
    }
    const profileQuery = manager.getRepository(TechnicianProfile).createQueryBuilder('p')
      .where('p.userId = :technicianId', { technicianId: technician.id });
    if (options.lock) profileQuery.setLock('pessimistic_read');
    const profile = await profileQuery.getOne();
    if (!profile || !isEligibleProfile(latest, profile)) throw new ConflictException('Technician profile is not eligible for supplemental documents');
    return { verification: latest, technician, profile };
  }

  private async assertActor(actor: { id: string; role: Role }, roles: Role[]): Promise<void> {
    const current = await this.dataSource.getRepository(User).findOne({
      where: { id: actor.id },
      select: { id: true, role: true, status: true, isActive: true },
    });
    if (!current || current.role !== actor.role || !roles.includes(current.role) || current.status !== AccountStatus.ACTIVE || !current.isActive) {
      throw new ForbiddenException('Active account with the required role is required');
    }
  }

  private baseStaffQuery(qb: SelectQueryBuilder<VerificationDocument>, verificationId: string, includeNote: boolean) {
    qb.where('d.verificationId = :verificationId', { verificationId })
      .andWhere('d.isStaffSupplement = true')
      .addSelect('d.supplementCategory')
      .addSelect('d.supplementedById');
    if (includeNote) qb.addSelect('d.internalNote');
    return qb;
  }

  private async findRequest(
    qb: SelectQueryBuilder<VerificationDocument>,
    verificationId: string,
    requestId: string,
  ): Promise<VerificationDocument | null> {
    return qb.addSelect([
      'd.supplementedById',
      'd.supplementCategory',
      'd.internalNote',
      'd.supplementRequestId',
      'd.supplementContentSha256',
    ])
      .where('d.verificationId = :verificationId', { verificationId })
      .andWhere('d.isStaffSupplement = true')
      .andWhere('d.supplementRequestId = :requestId', { requestId })
      .getOne();
  }

  private assertSameIntent(
    document: VerificationDocument,
    actorId: string,
    category: StaffSupplementCategory,
    note: string | null,
    digest: string,
  ): void {
    if (document.supplementedById !== actorId || document.supplementCategory !== category || (document.internalNote ?? null) !== note || document.supplementContentSha256 !== digest) {
      throw new ConflictException('requestId has already been used for different supplemental content');
    }
  }

  private async findStaffDocument(documentId: string): Promise<VerificationDocument | null> {
    return this.documents.createQueryBuilder('d')
      .addSelect('d.supplementCategory')
      .addSelect('d.supplementedById')
      .where('d.id = :documentId', { documentId })
      .andWhere('d.isStaffSupplement = true')
      .getOne();
  }

  private async loadContent(verificationId: string, documentId: string): Promise<SupplementalContent> {
    const row = await this.findStaffDocument(documentId);
    if (!row || row.verificationId !== verificationId) throw new NotFoundException('Supplemental document not found');
    const verification = await this.dataSource.getRepository(TechnicianVerification).findOne({
      where: { id: verificationId }, select: { id: true, technicianId: true },
    });
    if (!verification) throw new NotFoundException('Supplemental document not found');
    return this.readContent(row, verification.technicianId);
  }

  private async readContent(row: VerificationDocument, ownerId: string): Promise<SupplementalContent> {
    if (!row.storageObjectPath || !['image/jpeg', 'image/png', 'application/pdf'].includes(row.mimeType)) {
      throw new NotFoundException('Supplemental document not found');
    }
    const buffer = await this.storage.downloadStaffSupplement(row.storageObjectPath, ownerId);
    validateStoredBytes(buffer, row.mimeType);
    return { buffer, mimeType: row.mimeType as SupplementalContent['mimeType'], fileName: row.fileName };
  }

  private async toStaffDto(row: VerificationDocument): Promise<StaffSupplementalDocumentDto> {
    const uploader = row.supplementedById
      ? await this.dataSource.getRepository(User).findOne({ where: { id: row.supplementedById }, select: { id: true, fullName: true } })
      : null;
    if (!row.supplementCategory || !CATEGORY_SET.has(row.supplementCategory)) throw new NotFoundException('Supplemental document not found');
    return {
      id: row.id,
      verificationId: row.verificationId,
      source: 'SM_SUPPLEMENT',
      category: row.supplementCategory as StaffSupplementCategory,
      fileName: row.fileName,
      fileSize: row.fileSize,
      mimeType: row.mimeType,
      createdAt: row.createdAt,
      uploaderDisplayName: uploader?.fullName ?? 'Unavailable',
      ...(row.internalNote ? { internalNote: row.internalNote } : {}),
    };
  }

  private toOwnerDto(row: VerificationDocument): OwnerSupplementalDocumentDto {
    if (!row.supplementCategory || !CATEGORY_SET.has(row.supplementCategory)) throw new NotFoundException('Supplemental document not found');
    return {
      id: row.id,
      verificationId: row.verificationId,
      source: 'SM_SUPPLEMENT',
      category: row.supplementCategory as StaffSupplementCategory,
      fileName: row.fileName,
      fileSize: row.fileSize,
      mimeType: row.mimeType,
      createdAt: row.createdAt,
    };
  }

  private async removeIfConfirmedUnreferenced(path: string): Promise<void> {
    try {
      const rows = await this.dataSource.query(
        `SELECT EXISTS (SELECT 1 FROM verification_documents WHERE storage_object_path = $1)
          OR EXISTS (SELECT 1 FROM customer_verification_documents WHERE storage_object_path = $1) AS referenced`,
        [path],
      );
      if (rows[0]?.referenced === false) await this.storage.remove([path]);
    } catch {
      // Keep the object for the reference-aware sweeper when the reference check is uncertain.
    }
  }
}

function normalizeNote(value?: string): string | null {
  if (value === undefined) return null;
  if (typeof value !== 'string') throw new BadRequestException('internalNote must be plain text');
  const normalized = value.normalize('NFC').replace(/\r\n?/g, '\n').trim();
  const hasControlCharacter = [...normalized].some((character) => {
    const code = character.charCodeAt(0);
    return code <= 0x08 || code === 0x0b || code === 0x0c || (code >= 0x0e && code <= 0x1f) || code === 0x7f;
  });
  if (normalized.length > 1000 || hasControlCharacter) {
    throw new BadRequestException('internalNote must be plain text up to 1000 characters');
  }
  return normalized || null;
}

async function prepareFile(file?: SupplementalUpload): Promise<PreparedFile> {
  if (!file || !Buffer.isBuffer(file.buffer) || file.buffer.length === 0 || file.size !== file.buffer.length) {
    throw new BadRequestException('One supplemental document is required');
  }
  if (file.size > MAX_FILE_BYTES) throw new PayloadTooLargeException('Supplemental document exceeds 10 MiB');
  const allowedExtensions = MIME_EXTENSIONS[file.mimetype];
  const extension = file.originalname?.split(/[\\/]/).pop()?.split('.').pop()?.toLowerCase();
  if (!allowedExtensions || !extension || !allowedExtensions.includes(extension)) {
    throw new BadRequestException('Document extension does not match the declared MIME type');
  }

  let storedBytes = file.buffer;
  if (file.mimetype === 'image/jpeg' || file.mimetype === 'image/png') {
    if (detectImageMimeType(file.buffer) !== file.mimetype) throw new BadRequestException('Document content does not match the declared MIME type');
    try {
      const image = sharp(file.buffer, { limitInputPixels: MAX_IMAGE_PIXELS, failOn: 'warning' }).rotate();
      storedBytes = file.mimetype === 'image/jpeg'
        ? await image.jpeg({ quality: 88 }).toBuffer()
        : await image.png().toBuffer();
    } catch {
      throw new BadRequestException('Invalid image encoding');
    }
    if (storedBytes.length === 0 || storedBytes.length > MAX_FILE_BYTES || detectImageMimeType(storedBytes) !== file.mimetype) {
      throw new BadRequestException('Invalid normalized image');
    }
  } else {
    validatePdf(file.buffer);
  }
  return {
    originalDigest: createHash('sha256').update(file.buffer).digest('hex'),
    storedBytes,
    mimeType: file.mimetype as PreparedFile['mimeType'],
  };
}

function validatePdf(buffer: Buffer): void {
  const header = buffer.toString('ascii', 0, Math.min(buffer.length, 12));
  const tail = buffer.toString('latin1', Math.max(0, buffer.length - 1024));
  const start = tail.match(/startxref\s+(\d+)\s+%%EOF\s*$/);
  const full = buffer.toString('latin1');
  const xrefOffset = start ? Number(start[1]) : -1;
  const xrefAtOffset = xrefOffset >= 0 && xrefOffset < buffer.length
    ? buffer.toString('latin1', xrefOffset, Math.min(buffer.length, xrefOffset + 32))
    : '';
  if (
    !/^%PDF-\d\.\d/.test(header) ||
    !/\b\d+\s+\d+\s+obj\b/.test(full) ||
    !/\bendobj\b/.test(full) ||
    !start ||
    !(/^(xref\b|\d+\s+\d+\s+obj\b)/.test(xrefAtOffset))
  ) throw new BadRequestException('Invalid PDF structure');
}

function validateStoredBytes(buffer: Buffer, mimeType: string): void {
  if (mimeType === 'image/jpeg' || mimeType === 'image/png') {
    if (detectImageMimeType(buffer) !== mimeType) throw new NotFoundException('Supplemental document content is invalid');
  } else if (mimeType === 'application/pdf') {
    try { validatePdf(buffer); } catch { throw new NotFoundException('Supplemental document content is invalid'); }
  }
}

function isEligibleProfile(verification: TechnicianVerification, profile: TechnicianProfile): boolean {
  const submitted = profile.onboardingStatus === OnboardingStatus.SUBMITTED;
  const profilePending = profile.verificationStatus === VerificationStatus.PENDING && submitted;
  const profileVerified = profile.verificationStatus === VerificationStatus.VERIFIED &&
    [OnboardingStatus.SUBMITTED, OnboardingStatus.APPROVED].includes(profile.onboardingStatus);
  if (verification.status === VerificationStatus.PENDING) return profilePending;
  return verification.status === VerificationStatus.VERIFIED && !!profile.identityVerifiedAt && (profilePending || profileVerified);
}

function isUniqueViolation(error: unknown): boolean {
  const value = error as { code?: string; driverError?: { code?: string } };
  return value?.code === '23505' || value?.driverError?.code === '23505';
}

function paginationMeta(query: Pick<PaginationDto, 'page' | 'limit'>, total: number): PaginationMeta {
  return { page: query.page, limit: query.limit, total, totalPages: Math.ceil(total / query.limit) };
}
