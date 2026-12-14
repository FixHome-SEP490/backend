// src/modules/service-orders/part-records.service.ts
import { Injectable } from '@nestjs/common';
import { DataSource, EntityManager, In } from 'typeorm';
import { OrderPartDeclaration } from './entities/order-part-declaration.entity';
import { RepairEvidence } from './entities/repair-evidence.entity';
import { ServiceOrder } from './entities/service-order.entity';
import { authorizeOrder } from './order-access';
import {
  computeMissing, loadPartConfig, receiptRequiredFor, toPartDeclarationViews, type PartConfig, type PartDeclarationView,
} from './part-records';
import { BusinessException } from '../../common/exceptions/business.exception';
import { ErrorCodes } from '../../shared/constants';
import { OldPartDisposition, PartDeclarationStatus, PART_EVIDENCE_TYPES, Role, ServiceOrderStatus, EvidenceType } from '../../shared/enums';
import { BusinessConfigService } from '../system-config/business-config.service';
import { AuditLogService } from '../audit-log/audit-log.service';
import { OrderEvidenceStorage } from '../media/order-evidence-storage.service';

type Actor = { id: string; role: string };

export interface PatchPartDeclarationInput {
  serial?: string | null;
  noSerial?: boolean;
  noOldPart?: boolean;
  noOldPartReason?: string | null;
  oldPartDisposition?: OldPartDisposition | null;
  receiptAmountVnd?: number | null;
}

const LOCKED = 'Hồ sơ linh kiện đã khóa';

@Injectable()
export class PartRecordsService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly configService: BusinessConfigService,
    private readonly auditLogService: AuditLogService,
    private readonly evidenceStorage: OrderEvidenceStorage,
  ) {}

  /** Approved, installed and not-used parts of the order; staff may also ask for the declared ones (?all=true). */
  async list(orderId: string, actor: Actor, all = false, expiringPhotos = false): Promise<PartDeclarationView[]> {
    await authorizeOrder(this.dataSource.manager, orderId, actor);
    const staff = [Role.SERVICE_MANAGER, Role.ADMIN].includes(actor.role as Role);
    const statuses = all && staff ? Object.values(PartDeclarationStatus) : [PartDeclarationStatus.APPROVED, PartDeclarationStatus.INSTALLED, PartDeclarationStatus.NOT_USED];
    const decls = await this.dataSource.manager.find(OrderPartDeclaration, { where: { serviceOrderId: orderId, status: In(statuses) }, order: { createdAt: 'ASC' } });
    return this.views(this.dataSource.manager, decls, all && staff && expiringPhotos);
  }

  /** Installed parts of the orders, with photos: what a warranty claim is judged against. */
  async installedByOrder(orderIds: string[]): Promise<Map<string, PartDeclarationView[]>> {
    const out = new Map<string, PartDeclarationView[]>();
    if (!orderIds.length) return out;
    const decls = await this.dataSource.manager.find(OrderPartDeclaration, { where: { serviceOrderId: In(orderIds), status: PartDeclarationStatus.INSTALLED }, order: { createdAt: 'ASC' } });
    for (const view of await this.views(this.dataSource.manager, decls)) out.set(view.serviceOrderId, [...(out.get(view.serviceOrderId) ?? []), view]);
    return out;
  }

  async patch(orderId: string, declId: string, input: PatchPartDeclarationInput, actor: Actor): Promise<PartDeclarationView> {
    return this.edit(orderId, declId, actor, 'PART_RECORD_UPDATED', PartDeclarationStatus.APPROVED, decl => {
      if (input.noSerial !== undefined) decl.noSerial = input.noSerial;
      if (input.serial !== undefined) decl.serial = input.serial?.trim() || null;
      if (decl.noSerial) decl.serial = null;
      if (input.noOldPart !== undefined) decl.noOldPart = input.noOldPart;
      if (input.noOldPartReason !== undefined) decl.noOldPartReason = input.noOldPartReason?.trim() || null;
      if (input.oldPartDisposition !== undefined) decl.oldPartDisposition = input.oldPartDisposition;
      if (decl.noOldPart) {
        decl.oldPartDisposition = null;
        if (!decl.noOldPartReason) throw new BusinessException(ErrorCodes.VALIDATION_FAILED, 'Cần ghi lý do không có linh kiện cũ');
      } else decl.noOldPartReason = null;
      if (input.receiptAmountVnd !== undefined) decl.receiptAmountVnd = input.receiptAmountVnd;
    });
  }

  async install(orderId: string, declId: string, actor: Actor): Promise<PartDeclarationView> {
    return this.edit(orderId, declId, actor, 'PART_RECORD_INSTALLED', PartDeclarationStatus.APPROVED, async (decl, manager, cfg) => {
      const photos = await this.photoCounts(manager, decl.id);
      const missing = computeMissing(decl, photos, receiptRequiredFor(decl, cfg));
      if (missing.length) throw new BusinessException(ErrorCodes.PART_RECORD_INCOMPLETE, 'Hồ sơ linh kiện chưa đủ', { missing });
      decl.status = PartDeclarationStatus.INSTALLED;
      decl.installedAt = new Date();
    });
  }

  async notUsed(orderId: string, declId: string, reason: string, actor: Actor): Promise<PartDeclarationView> {
    return this.edit(orderId, declId, actor, 'PART_RECORD_NOT_USED', PartDeclarationStatus.APPROVED, decl => {
      if (!reason?.trim()) throw new BusinessException(ErrorCodes.VALIDATION_FAILED, 'Cần ghi lý do không dùng linh kiện');
      decl.status = PartDeclarationStatus.NOT_USED;
      decl.notUsedReason = reason.trim();
    });
  }

  async reopen(orderId: string, declId: string, actor: Actor): Promise<PartDeclarationView> {
    return this.edit(orderId, declId, actor, 'PART_RECORD_REOPENED', [PartDeclarationStatus.INSTALLED, PartDeclarationStatus.NOT_USED], decl => {
      decl.status = PartDeclarationStatus.APPROVED;
      decl.installedAt = null;
      decl.notUsedReason = null;
    });
  }

  /** What the customer says they paid the technician for parts, asked once the technician has handed over. */
  async customerPaid(orderId: string, amountVnd: number, actor: Actor): Promise<{ customerReportedPaidVnd: number }> {
    await this.dataSource.transaction(async manager => {
      const order = await authorizeOrder(manager, orderId, actor, 'customer', true);
      if (!order.completionRequestedAt || [ServiceOrderStatus.COMPLETED, ServiceOrderStatus.CANCELLED].includes(order.status)) {
        throw new BusinessException(ErrorCodes.ORDER_INVALID_TRANSITION, 'Chỉ báo số tiền linh kiện sau khi kỹ thuật viên đã gửi bàn giao');
      }
      await manager.update(ServiceOrder, orderId, { customerReportedPartsPaidVnd: amountVnd });
      await this.auditLogService.logWithManager(manager, { actorUserId: actor.id, actorRole: actor.role, action: 'PART_CUSTOMER_PAID_REPORTED', resourceType: 'service_order', resourceId: orderId, after: { amountVnd } });
    });
    return { customerReportedPaidVnd: amountVnd };
  }

  private async edit(
    orderId: string, declId: string, actor: Actor, action: string, from: PartDeclarationStatus | PartDeclarationStatus[],
    change: (decl: OrderPartDeclaration, manager: EntityManager, cfg: PartConfig) => void | Promise<void>,
  ): Promise<PartDeclarationView> {
    return this.dataSource.transaction(async manager => {
      const order = await authorizeOrder(manager, orderId, actor, 'technician', true);
      if (order.status !== ServiceOrderStatus.UNDER_REPAIR || order.completionRequestedAt) throw new BusinessException(ErrorCodes.PART_DECLARATION_LOCKED, LOCKED);
      const decl = await manager.findOneBy(OrderPartDeclaration, { id: declId, serviceOrderId: orderId });
      if (!decl) throw new BusinessException(ErrorCodes.NOT_FOUND, 'Linh kiện không tồn tại');
      if (![from].flat().includes(decl.status)) throw new BusinessException(ErrorCodes.PART_DECLARATION_LOCKED, LOCKED);
      const before = decl.status;
      await change(decl, manager, await loadPartConfig(this.configService));
      await manager.save(OrderPartDeclaration, decl);
      await this.auditLogService.logWithManager(manager, { actorUserId: actor.id, actorRole: actor.role, action, resourceType: 'order_part_declaration', resourceId: decl.id, before: { status: before }, after: { status: decl.status } });
      return (await this.views(manager, [decl]))[0];
    });
  }

  private async photoCounts(manager: EntityManager, declId: string) {
    const rows = await manager.createQueryBuilder(RepairEvidence, 'e').select('e.type', 'type').addSelect('COUNT(*)', 'n')
      .where('e.part_declaration_id = :declId', { declId }).groupBy('e.type').getRawMany<{ type: string; n: string }>();
    const n = (t: EvidenceType) => Number(rows.find(r => r.type === t)?.n ?? 0);
    return { old: n(EvidenceType.PART_OLD), new: n(EvidenceType.PART_NEW), installed: n(EvidenceType.PART_INSTALLED), receipt: n(EvidenceType.PART_RECEIPT) };
  }

  private async views(manager: EntityManager, decls: OrderPartDeclaration[], expiringPhotos = false): Promise<PartDeclarationView[]> {
    if (!decls.length) return [];
    const evidences = await manager.find(RepairEvidence, { where: { partDeclarationId: In(decls.map(d => d.id)), type: In(PART_EVIDENCE_TYPES as EvidenceType[]) } });
    return toPartDeclarationViews(decls, evidences, await loadPartConfig(this.configService), (url, mimeType) =>
      expiringPhotos ? this.evidenceStorage.expiringPhotoUrl(url, mimeType) : this.evidenceStorage.signedUrl(url),
    );
  }
}
