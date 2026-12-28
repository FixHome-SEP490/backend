// src/modules/service-orders/warranty-part-replacement.service.ts
// A part swapped during a warranty visit is recorded as its own part record (evidence only, no part warranty);
// the record it replaces is kept, marked replaced and linked both ways. Whatever the conclusion, the technician may record it.
import { Injectable } from '@nestjs/common';
import { DataSource, EntityManager, In } from 'typeorm';
import { BusinessException } from '../../common/exceptions/business.exception';
import { ErrorCodes } from '../../shared/constants';
import { EvidenceType, PART_EVIDENCE_TYPES, PartDeclarationSource, PartDeclarationStatus, WarrantyClaimStatus, WarrantyVisitStatus } from '../../shared/enums';
import { AuditLogService } from '../audit-log/audit-log.service';
import { EvidenceFile, OrderEvidenceStorage, evidenceStampText } from '../media/order-evidence-storage.service';
import { OrderPartDeclaration } from './entities/order-part-declaration.entity';
import { RepairEvidence } from './entities/repair-evidence.entity';
import { ServiceOrder } from './entities/service-order.entity';
import { WarrantyClaim } from './entities/warranty-claim.entity';
import { WarrantyVisit } from './entities/warranty-visit.entity';
import type { OrderActor } from './order-access';
import { applyPartPatch, computeMissing, loadPartConfig, receiptRequiredFor, type PartDeclarationView, type PartPatchInput } from './part-records';
import { PartRecordsService } from './part-records.service';
import { BusinessConfigService } from '../system-config/business-config.service';

const LOCKED = 'Hồ sơ linh kiện thay thế đã khóa';
const MAX_PHOTOS_PER_TYPE = 5;
/** A claim the technician can still be working on; a closed one keeps its records as they are. */
const OPEN_CLAIM = [WarrantyClaimStatus.ACCEPTED, WarrantyClaimStatus.INSPECTED, WarrantyClaimStatus.IN_PROGRESS, WarrantyClaimStatus.AWAITING_CUSTOMER];
const ON_SITE_VISIT = [WarrantyVisitStatus.CHECKED_IN, WarrantyVisitStatus.INSPECTED, WarrantyVisitStatus.COMPLETED];

export interface CreatePartReplacementInput {
  replacesId: string;
  name?: string;
  brandModel?: string | null;
  quantity?: number;
  source?: PartDeclarationSource;
  referencePriceVnd?: number;
  warrantyDays?: number;
}

const notFound = (message: string) => new BusinessException(ErrorCodes.NOT_FOUND, message);
const invalid = (message: string) => new BusinessException(ErrorCodes.VALIDATION_FAILED, message);

@Injectable()
export class WarrantyPartReplacementService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly configService: BusinessConfigService,
    private readonly auditLogService: AuditLogService,
    private readonly evidenceStorage: OrderEvidenceStorage,
    private readonly partRecords: PartRecordsService,
  ) {}

  /** Starts the record of the new part (approved, no customer step: nothing is billed). Name, brand and quantity default to the old part's. */
  async create(claimId: string, technician: OrderActor, input: CreatePartReplacementInput): Promise<PartDeclarationView> {
    return this.dataSource.transaction(async manager => {
      const claim = await this.guard(manager, claimId, technician);
      const old = await manager.findOneBy(OrderPartDeclaration, { id: input.replacesId, serviceOrderId: claim.serviceOrderId, status: PartDeclarationStatus.INSTALLED });
      if (!old) throw notFound('Linh kiện cần thay không nằm trong hồ sơ đã lắp của đơn gốc.');
      const existing = await manager.findOneBy(OrderPartDeclaration, { replacesId: old.id, status: In([PartDeclarationStatus.APPROVED, PartDeclarationStatus.INSTALLED]) });
      if (existing) {
        // A record left unfinished is picked up again; a finished one cannot be replaced twice from the same old part.
        if (existing.status === PartDeclarationStatus.APPROVED && existing.warrantyClaimId === claim.id) {
          // What is typed on the start form again wins over what was saved before.
          if (input.name?.trim()) existing.name = input.name.trim();
          if (input.brandModel !== undefined) existing.brandModel = input.brandModel?.trim() || null;
          if (existing.source !== PartDeclarationSource.CUSTOMER_SUPPLIED) {
            if (input.referencePriceVnd != null) existing.referencePriceVnd = input.referencePriceVnd;
            if (input.warrantyDays != null) existing.warrantyDays = input.warrantyDays;
          }
          await manager.save(OrderPartDeclaration, existing);
          return this.partRecords.viewOf(manager, existing);
        }
        throw new BusinessException(ErrorCodes.CONFLICT, 'Linh kiện này đã có bản thay thế.');
      }
      const source = input.source ?? old.source;
      // The technician states what he promises for the new part, for disputes later (FixHome warrants labour only).
      if (source !== PartDeclarationSource.CUSTOMER_SUPPLIED && input.warrantyDays == null) throw invalid('Hãy ghi số ngày bảo hành linh kiện thay thế (0 nếu không bảo hành).');
      const row = await manager.save(OrderPartDeclaration, manager.create(OrderPartDeclaration, {
        serviceOrderId: claim.serviceOrderId, quotationId: null, additionalCostRequestId: null, warrantyClaimId: claim.id, replacesId: old.id,
        name: input.name?.trim() || old.name,
        brandModel: input.brandModel === undefined ? old.brandModel : input.brandModel?.trim() || null,
        quantity: input.quantity ?? old.quantity,
        source,
        referencePriceVnd: source === PartDeclarationSource.CUSTOMER_SUPPLIED ? 0 : (input.referencePriceVnd ?? 0),
        warrantyDays: source === PartDeclarationSource.CUSTOMER_SUPPLIED ? null : (input.warrantyDays ?? null),
        note: null, status: PartDeclarationStatus.APPROVED,
      }));
      await this.audit(manager, technician, 'WARRANTY_PART_REPLACEMENT_STARTED', row, { replacesId: old.id });
      return this.partRecords.viewOf(manager, row);
    });
  }

  /** A photo of the part taken out, the new part or the installed part. Returns the record with its photos. */
  async uploadPhoto(
    claimId: string, declId: string, technician: OrderActor,
    body: { type: EvidenceType; capturedAt?: string }, file?: EvidenceFile,
  ): Promise<PartDeclarationView> {
    this.evidenceStorage.validate(file);
    if (!PART_EVIDENCE_TYPES.includes(body.type)) throw invalid('Loại ảnh linh kiện không hợp lệ.');
    if (body.capturedAt && new Date(body.capturedAt) > new Date()) throw invalid('Evidence timestamp cannot be in the future');
    const check = async (manager: EntityManager) => {
      const claim = await this.guard(manager, claimId, technician);
      const decl = await this.openRecord(manager, claim, declId);
      if (await manager.count(RepairEvidence, { where: { partDeclarationId: decl.id, type: body.type } }) >= MAX_PHOTOS_PER_TYPE) throw invalid('Evidence limit exceeded');
      return { claim, decl };
    };
    const { claim } = await this.dataSource.transaction(check);
    const order = await this.dataSource.manager.findOneBy(ServiceOrder, { id: claim.serviceOrderId });
    const capturedAt = body.capturedAt ? new Date(body.capturedAt) : new Date();
    const mediaUrl = await this.evidenceStorage.upload(claim.serviceOrderId, technician.id, file as EvidenceFile, order ? evidenceStampText(capturedAt, order.code) : undefined);
    try {
      return await this.dataSource.transaction(async manager => {
        const { claim: fresh, decl } = await check(manager); // the state may have changed during the upload
        await manager.save(RepairEvidence, manager.create(RepairEvidence, {
          serviceOrderId: fresh.serviceOrderId, uploaderId: technician.id, type: body.type, mediaUrl,
          mimeType: (file as EvidenceFile).mimetype, fileSize: (file as EvidenceFile).size, note: null, capturedAt, partDeclarationId: decl.id,
        }));
        return this.partRecords.viewOf(manager, decl);
      });
    } catch (error) {
      await this.evidenceStorage.delete(mediaUrl);
      throw error;
    }
  }

  async deletePhoto(claimId: string, declId: string, evidenceId: string, technician: OrderActor): Promise<PartDeclarationView> {
    const { found, view } = await this.dataSource.transaction(async manager => {
      const claim = await this.guard(manager, claimId, technician);
      const decl = await this.openRecord(manager, claim, declId);
      const evidence = await manager.findOneBy(RepairEvidence, { id: evidenceId, partDeclarationId: decl.id });
      if (!evidence) throw notFound('Không tìm thấy ảnh.');
      await manager.delete(RepairEvidence, { id: evidence.id });
      await this.audit(manager, technician, 'WARRANTY_PART_REPLACEMENT_PHOTO_DELETED', decl, { evidenceId, type: evidence.type });
      return { found: evidence, view: await this.partRecords.viewOf(manager, decl) };
    });
    try { await this.evidenceStorage.delete(found.mediaUrl); } catch { /* non-blocking */ }
    return view;
  }

  /** Saves the fields typed so far without finishing, so an unfinished record comes back as it was left. */
  async save(claimId: string, declId: string, technician: OrderActor, input: PartPatchInput): Promise<PartDeclarationView> {
    return this.dataSource.transaction(async manager => {
      const claim = await this.guard(manager, claimId, technician);
      const decl = await this.openRecord(manager, claim, declId);
      applyPartPatch(decl, input);
      await manager.save(OrderPartDeclaration, decl);
      return this.partRecords.viewOf(manager, decl);
    });
  }

  /** Finishes the record once it is complete; the old record turns replaced in the same transaction and its content is untouched. */
  async install(claimId: string, declId: string, technician: OrderActor, input: PartPatchInput): Promise<PartDeclarationView> {
    return this.dataSource.transaction(async manager => {
      const claim = await this.guard(manager, claimId, technician);
      const decl = await this.openRecord(manager, claim, declId);
      applyPartPatch(decl, input);
      const photos = await this.partRecords.photoCounts(manager, decl.id);
      // A claim handed to another technician is paid for the part from the old technician's wallet and FixHome, so the new part needs its real price and receipt (PO 21/12/2026).
      const paidByFixHome = (claim.handoverCount ?? 0) >= 1 && decl.source !== PartDeclarationSource.CUSTOMER_SUPPLIED;
      if (paidByFixHome && !(Number(decl.referencePriceVnd) > 0)) throw invalid('Nhập giá linh kiện thay thế để được thanh toán.');
      const missing = computeMissing(decl, photos, paidByFixHome || receiptRequiredFor(decl, await loadPartConfig(this.configService)));
      if (missing.length) throw new BusinessException(ErrorCodes.PART_RECORD_INCOMPLETE, 'Hồ sơ linh kiện chưa đủ', { missing });
      const old = await manager.findOne(OrderPartDeclaration, { where: { id: decl.replacesId as string }, lock: { mode: 'pessimistic_write' } });
      if (!old || old.status !== PartDeclarationStatus.INSTALLED) throw new BusinessException(ErrorCodes.CONFLICT, 'Linh kiện cũ không còn ở trạng thái đã lắp.');
      const now = new Date();
      decl.status = PartDeclarationStatus.INSTALLED;
      decl.installedAt = now;
      old.status = PartDeclarationStatus.REPLACED;
      old.replacedAt = now;
      old.replacedById = decl.id;
      await manager.save(OrderPartDeclaration, [decl, old]);
      await this.audit(manager, technician, 'WARRANTY_PART_REPLACED', decl, { replacesId: old.id });
      return this.partRecords.viewOf(manager, decl);
    });
  }

  /** Drops an unfinished replacement; the old part stays installed. */
  async discard(claimId: string, declId: string, technician: OrderActor): Promise<void> {
    const photos = await this.dataSource.transaction(async manager => {
      const claim = await this.guard(manager, claimId, technician);
      const decl = await this.openRecord(manager, claim, declId);
      const rows = await manager.find(RepairEvidence, { where: { partDeclarationId: decl.id } });
      await manager.delete(RepairEvidence, { partDeclarationId: decl.id });
      await manager.delete(OrderPartDeclaration, { id: decl.id });
      await this.audit(manager, technician, 'WARRANTY_PART_REPLACEMENT_DISCARDED', decl, { replacesId: decl.replacesId });
      return rows;
    });
    for (const photo of photos) {
      try { await this.evidenceStorage.delete(photo.mediaUrl); } catch { /* non-blocking */ }
    }
  }

  /** The claim is the caller's and still open, and the technician has been on site for it. */
  private async guard(manager: EntityManager, claimId: string, technician: OrderActor): Promise<WarrantyClaim> {
    const claim = await manager.findOne(WarrantyClaim, { where: { id: claimId }, lock: { mode: 'pessimistic_write' } });
    if (!claim || claim.technicianId !== technician.id) throw notFound('Không tìm thấy yêu cầu bảo hành.');
    if (!OPEN_CLAIM.includes(claim.status)) throw new BusinessException(ErrorCodes.PART_DECLARATION_LOCKED, LOCKED);
    const onSite = await manager.count(WarrantyVisit, { where: { warrantyClaimId: claim.id, technicianId: technician.id, status: In(ON_SITE_VISIT) } });
    if (!onSite) throw new BusinessException(ErrorCodes.CONFLICT, 'Cần xác nhận đã đến nơi trước khi ghi linh kiện thay thế.');
    return claim;
  }

  private async openRecord(manager: EntityManager, claim: WarrantyClaim, declId: string): Promise<OrderPartDeclaration> {
    const decl = await manager.findOneBy(OrderPartDeclaration, { id: declId, warrantyClaimId: claim.id });
    if (!decl) throw notFound('Linh kiện không tồn tại.');
    if (decl.status !== PartDeclarationStatus.APPROVED) throw new BusinessException(ErrorCodes.PART_DECLARATION_LOCKED, LOCKED);
    return decl;
  }

  private audit(manager: EntityManager, actor: OrderActor, action: string, decl: OrderPartDeclaration, after: Record<string, unknown>) {
    return this.auditLogService.logWithManager(manager, { actorUserId: actor.id, actorRole: actor.role, action, resourceType: 'order_part_declaration', resourceId: decl.id, after: { warrantyClaimId: decl.warrantyClaimId, ...after } });
  }
}
