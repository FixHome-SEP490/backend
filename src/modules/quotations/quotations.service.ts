import { laborWarrantyDefault, maxLaborWarrantyDays } from '../service-orders/labor-warranty';
import { ModuleRef } from '@nestjs/core';
import { ServiceOrdersService } from '../service-orders/service-orders.service';
import { closeOrderNoAgreement } from '../service-orders/close-no-agreement';
import { expireAdditionalCosts } from '../service-orders/expire-additional-costs';
import { Injectable, ForbiddenException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, EntityManager, Repository } from 'typeorm';
import { Quotation } from './entities/quotation.entity';
import { QuotationItem } from './entities/quotation-item.entity';
import { AdditionalCostRequest } from '../service-orders/entities/additional-cost-request.entity';
import { AdditionalCostItem } from '../service-orders/entities/additional-cost-item.entity';
import { ServiceOrder } from '../service-orders/entities/service-order.entity';
import { Booking } from '../bookings/entities/booking.entity';
import { TechnicianAssignment } from '../service-orders/entities/technician-assignment.entity';
import { ArrivalCheckIn } from '../service-orders/entities/arrival-check-in.entity';
import { Invoice } from '../service-orders/entities/invoice.entity';
import { authorizeOrder } from '../service-orders/order-access';
import { BusinessException } from '../../common/exceptions/business.exception';
import { ErrorCodes } from '../../shared/constants';
import { QuotationStatus, AdditionalCostStatus, CostItemType, ServiceOrderStatus, ServicePricingMode, CheckInResult, CancelActor, PaymentStatus } from '../../shared/enums';
import { BusinessConfigService } from '../system-config/business-config.service';
import { AuditLogService } from '../audit-log/audit-log.service';
import { CreateCostItemDto, CreateQuotationDto, CreateAdditionalCostDto } from './quotation.dto';
import { NotificationsService } from '../notifications/notifications.service';
import { Optional } from '@nestjs/common';
import { recordVisitOutcome } from '../bookings/visit-group-guard';
import { inspectionFeeBasis, issueInspectionInvoice } from '../finance/inspection-fee';
import { INSPECTION_FEE_ACK_ACTION, QUOTE_REJECTED_REASON, readInspectionFeeTerms } from '../finance/inspection-fee-terms';
import { VisitGroup } from '../visit-groups/entities/visit-group.entity';
import { VisitGroupItem } from '../visit-groups/entities/visit-group-item.entity';
import { Service } from '../services/entities/service.entity';
import { RepairEvidence } from '../service-orders/entities/repair-evidence.entity';
import { OrderEvidenceStorage } from '../media/order-evidence-storage.service';
import { extraLaborOptions } from './extra-labor-options';
import { lockCustomer, settleEndedGuarantee } from '../booking-guarantee/booking-guarantee';
import { acknowledgeDecline, assertCostNotUnderReview, assertQuotationNotUnderReview, caseCode, reportAdditionalCost, reportQuotation, withCostDisputes, withDisputes, type QuoteDisputeView, type ReportQuotationDto } from '../booking-guarantee/quote-dispute';
import { approvePartDeclarations, declaredPartsTotal, loadDeclarationViews, loadPartConfig, savePartDeclarations, toPartDeclarationViews, type PartDeclarationView } from '../service-orders/part-records';
export { CreateCostItemDto, CreateQuotationDto, CreateAdditionalCostDto } from './quotation.dto';
type Actor = { id: string; role: string };
/** Every quotation the apps read says whether a manager is looking at it. */
type QuotationView = Quotation & { dispute: QuoteDisputeView | null };
type AdditionalCostView = AdditionalCostRequest & { dispute: QuoteDisputeView | null };
const EVIDENCE_REF = 'cloudinary://evidence/';

interface LaborWarrantyRule { days: number; max: number }

@Injectable()
export class QuotationsService {
  constructor(
    @InjectRepository(Quotation) private readonly quotationRepo: Repository<Quotation>,
    @InjectRepository(QuotationItem) private readonly quotationItemRepo: Repository<QuotationItem>,
    @InjectRepository(AdditionalCostRequest) private readonly additionalCostRepo: Repository<AdditionalCostRequest>,
    @InjectRepository(AdditionalCostItem) private readonly additionalCostItemRepo: Repository<AdditionalCostItem>,
    @InjectRepository(ServiceOrder) private readonly orderRepo: Repository<ServiceOrder>,
    @InjectRepository(Booking) private readonly bookingRepo: Repository<Booking>,
    @InjectRepository(TechnicianAssignment) private readonly assignmentRepo: Repository<TechnicianAssignment>,
    private readonly dataSource: DataSource,
    private readonly configService: BusinessConfigService,
    private readonly auditLogService: AuditLogService,
    @Optional() private readonly notificationsService?: NotificationsService,
    @Optional() private readonly moduleRef?: ModuleRef,
    @Optional() private readonly evidenceStorage?: OrderEvidenceStorage,
  ) {}

  /** Labor warranty for a new quotation or additional cost: the order's (or technician's) default, and the ceiling. */
  private async laborWarranty(manager: EntityManager, order: ServiceOrder, technicianId: string): Promise<LaborWarrantyRule> {
    const booking = await manager.findOneByOrFail(Booking, { id: order.bookingId });
    const days = order.laborWarrantyDays ?? await laborWarrantyDefault(manager, technicianId, booking.serviceId);
    return { days, max: await maxLaborWarrantyDays(manager) };
  }

  /** An issued invoice closes the extras, except the unpaid one of a handover the customer reopened: it is reissued when the technician hands over again. */
  private async invoiceLocksExtras(manager: EntityManager, order: ServiceOrder): Promise<boolean> {
    const invoice = await manager.findOneBy(Invoice, { serviceOrderId: order.id });
    return !!invoice && !(order.handoverUpdateRequestedAt && invoice.paymentStatus === PaymentStatus.UNPAID);
  }

  private async validateItems<T extends CreateCostItemDto>(manager: EntityManager, items: T[], labor: LaborWarrantyRule, allowEmpty = false): Promise<T[]> {
    if (!items?.length && allowEmpty) return [];
    if (!items?.length) throw new BusinessException(ErrorCodes.VALIDATION_FAILED, 'Cần ít nhất một dòng chi phí.');
    const validated: T[] = [];
    for (const input of items) {
      const item = { ...input };
      if (!Object.values(CostItemType).includes(item.type) || !Number.isInteger(item.quantity) || item.quantity < 1 || !item.description?.trim()) {
        throw new BusinessException(ErrorCodes.VALIDATION_FAILED, 'Invalid cost item');
      }
      if (item.type === CostItemType.LABOR) {
        if (!Number.isInteger(item.unitPrice) || item.unitPrice < 0) throw new BusinessException(ErrorCodes.VALIDATION_FAILED, 'Invalid labor unit price');
        if (item.partSource || item.partCatalogId || item.partWarrantyOption || item.warrantyFee || item.warrantyTermDays) {
          throw new BusinessException(ErrorCodes.VALIDATION_FAILED, 'Part warranty fields are not allowed on labor');
        }
        // Labor warranty the technician declares for this job (PO 10/10/2026); their default when left out.
        item.warrantyDays ??= labor.days;
        if (item.warrantyDays > labor.max) {
          throw new BusinessException(ErrorCodes.VALIDATION_FAILED, `Bảo hành công tối đa ${labor.max} ngày`);
        }
      } else {
        throw new BusinessException(ErrorCodes.VALIDATION_FAILED, 'Dòng báo giá chỉ nhận tiền công; linh kiện hãy khai ở mục khai báo linh kiện để tính cùng hóa đơn.');
      }
      validated.push(item);
    }
    return validated;
  }

  /** Rows as the apps read them: with the parts declared next to each. */
  private async withParts<T extends { id: string }>(manager: EntityManager, key: 'quotationId' | 'additionalCostRequestId', rows: T[]): Promise<Array<T & { partDeclarations: PartDeclarationView[] }>> {
    const byId = await loadDeclarationViews(manager, key, rows.map(r => r.id), await loadPartConfig(this.configService));
    return rows.map(r => Object.assign(r, { partDeclarations: byId.get(r.id) ?? [] }));
  }

  /** Quotations as the apps read them: with their declared parts and their dispute. */
  private async quotationViews(manager: EntityManager, quotes: Quotation[]): Promise<QuotationView[]> {
    return withDisputes(manager, await this.withParts(manager, 'quotationId', quotes));
  }

  async createQuotation(orderId: string, dto: CreateQuotationDto, actor: Actor): Promise<QuotationView> {
    return this.dataSource.transaction(async manager => {
      const order = await authorizeOrder(manager, orderId, actor, 'technician', true);
      const booking = await manager.findOneByOrFail(Booking, { id: order.bookingId });
      if (booking.pricingModeSnapshot !== ServicePricingMode.INSPECTION_REQUIRED || order.status !== ServiceOrderStatus.EN_ROUTE) throw new BusinessException(ErrorCodes.ORDER_INVALID_TRANSITION, 'Official quotation requires inspection service in EN_ROUTE');
      if (!await manager.findOneBy(ArrivalCheckIn, { serviceOrderId: orderId, technicianId: actor.id, result: CheckInResult.VALID })) throw new BusinessException(ErrorCodes.CHECKIN_OUT_OF_GEOFENCE, 'Verified arrival required before quotation');
      if (await manager.findOneBy(Quotation, { serviceOrderId: orderId, status: QuotationStatus.APPROVED })) throw new BusinessException(ErrorCodes.ADDITIONAL_COST_IMMUTABLE, 'Approved base quotation is immutable; use additional costs');
      const pending = await manager.findOneBy(Quotation, { serviceOrderId: orderId, status: QuotationStatus.SENT });
      if (pending) await assertQuotationNotUnderReview(manager, pending.id);
      if (dto.items?.some(i => i.serviceId)) throw new BusinessException(ErrorCodes.VALIDATION_FAILED, 'Báo giá không chọn dịch vụ từ danh mục phát sinh');
      const items = await this.validateItems(manager, dto.items, await this.laborWarranty(manager, order, actor.id));
      const laborTotal = items.filter(i => i.type === CostItemType.LABOR).reduce((v,i) => v+i.quantity*i.unitPrice,0);
      const partsTotal = items.filter(i => i.type === CostItemType.PARTS_EQUIPMENT).reduce((v,i) => v+i.quantity*i.unitPrice,0) + declaredPartsTotal(dto.partDeclarations);
      // Labour is the only money of a quotation line (declared parts are priced on their own): it may not be set below the service's own floor.
      const floor = Number((await manager.findOneBy(Service, { id: booking.serviceId }))?.minPrice ?? 0);
      if (floor > 0 && laborTotal < floor) {
        throw new BusinessException(ErrorCodes.LABOR_BELOW_SERVICE_MINIMUM, `Tiền công tối thiểu cho dịch vụ này là ${floor.toLocaleString('vi-VN')} đ`, { minimumVnd: floor });
      }
      const version = await manager.count(Quotation, { where: { serviceOrderId: orderId } }) + 1;
      await manager.update(Quotation, { serviceOrderId: orderId, status: QuotationStatus.SENT }, { status: QuotationStatus.SUPERSEDED });
      const quote = await manager.save(Quotation, manager.create(Quotation, { serviceOrderId: orderId, technicianId: actor.id, status: QuotationStatus.SENT, version, laborTotal, partsTotal, note: dto.note || null, sentAt: new Date() }));
      quote.items = await manager.save(QuotationItem, items.map(item => manager.create(QuotationItem, { ...item, quotationId: quote.id, lineTotal: item.quantity*item.unitPrice, warrantyDaysSnapshot: item.warrantyDays ?? 0 })));
      const declared = await savePartDeclarations(manager, orderId, { quotationId: quote.id }, dto.partDeclarations);
      await this.auditLogService.logWithManager(manager, { actorUserId: actor.id, actorRole: actor.role, action: 'QUOTATION_CREATED', resourceType: 'quotation', resourceId: quote.id, after: { version, laborTotal, partsTotal } });
      if (this.notificationsService && booking.customerId) {
        void this.notificationsService.createNotification({
          userId: booking.customerId,
          title: 'Báo giá sửa chữa đã sẵn sàng',
          message: `Kỹ thuật viên đã lập báo giá chính thức cho đơn #${order.code} với tổng chi phí ${Number(laborTotal + partsTotal).toLocaleString('vi-VN')}đ. Vui lòng xem và xác nhận.`,
          type: 'QUOTATION_SUBMITTED',
          referenceId: order.id,
          referenceType: 'SERVICE_ORDER',
        });
      }
      return Object.assign(quote, { partDeclarations: await toPartDeclarationViews(declared, [], await loadPartConfig(this.configService)), dispute: null });
    });
  }

  async findByOrderId(orderId: string, actor: Actor): Promise<QuotationView[]> {
    await authorizeOrder(this.dataSource.manager, orderId, actor);
    return this.quotationViews(this.dataSource.manager, await this.quotationRepo.find({ where: { serviceOrderId: orderId }, relations: ['items'], order: { createdAt: 'DESC' } }));
  }
  async findById(id: string, actor: Actor): Promise<QuotationView> {
    const quote = await this.quotationRepo.findOne({ where: { id }, relations: ['items'] });
    if (!quote) throw new ForbiddenException('Quotation not found');
    await authorizeOrder(this.dataSource.manager, quote.serviceOrderId, actor);
    return (await this.quotationViews(this.dataSource.manager, [quote]))[0];
  }

  /** "Báo cáo báo giá": the customer's or the technician's side of a quote dispute. One case per quotation. */
  async reportQuotation(id: string, dto: ReportQuotationDto, actor: Actor): Promise<{ supportCaseId: string; caseCode: string; quotation: QuotationView }> {
    return this.dataSource.transaction(async manager => {
      const dispute = await reportQuotation(manager, id, dto, actor);
      // Read directly: a technician whose order closed no longer has access to it, only to their own quotation.
      const quote = await manager.findOneOrFail(Quotation, { where: { id }, relations: ['items'] });
      return { supportCaseId: dispute.supportCaseId, caseCode: caseCode(dispute.supportCaseId), quotation: (await this.quotationViews(manager, [quote]))[0] };
    });
  }

  /** The technician has seen that the customer refused. Nothing is cancelled again and no money moves. */
  async acknowledgeDecline(id: string, actor: Actor): Promise<QuotationView> {
    return this.dataSource.transaction(async manager => (await this.quotationViews(manager, [await acknowledgeDecline(manager, id, actor)]))[0]);
  }

  async decideQuotation(id: string, action: 'APPROVE' | 'REJECT', actor: Actor, inspectionFeeAcknowledged = false, reason?: string): Promise<QuotationView> {
    const ref = await this.quotationRepo.findOneBy({ id });
    if (!ref) throw new ForbiddenException('Quotation not found');
    const decided = await this.dataSource.transaction(async manager => {
      if (action === 'REJECT') {
        // Rejection closes the Booking below. Take its locks BEFORE the Order,
        // matching cannot-continue/rebook and avoiding Order -> Booking inversion.
        await lockCustomer(manager, actor.id);
        const reference = await authorizeOrder(manager, ref.serviceOrderId, actor, 'customer');
        const booking = await manager.findOne(Booking, { where: { id: reference.bookingId } });
        if (!booking) throw new ForbiddenException('Booking not found');
        if (booking.visitGroupId) {
          const lead = await manager.findOne(VisitGroupItem, { where: { groupId: booking.visitGroupId }, order: { sequence: 'ASC' } });
          if (!lead) throw new ForbiddenException('Visit group not found');
          await manager.findOne(Booking, { where: { id: lead.bookingId, customerId: actor.id }, lock: { mode: 'pessimistic_write' } });
          await manager.findOne(VisitGroup, { where: { id: booking.visitGroupId, customerId: actor.id }, lock: { mode: 'pessimistic_write' } });
        }
        if (!await manager.findOne(Booking, { where: { id: reference.bookingId, customerId: actor.id }, lock: { mode: 'pessimistic_write' } })) {
          throw new ForbiddenException('Booking not found');
        }
      }
      const order = await authorizeOrder(manager, ref.serviceOrderId, actor, 'customer', true);
      const quote = await manager.findOneOrFail(Quotation, { where: { id }, relations: ['items'] });
      const target = action === 'APPROVE' ? QuotationStatus.APPROVED : QuotationStatus.REJECTED;
      if (!['APPROVE','REJECT'].includes(action)) throw new BusinessException(ErrorCodes.VALIDATION_FAILED, 'Invalid decision');
      if (quote.status === target) return (await withDisputes(manager, [quote]))[0];
      if (quote.status !== QuotationStatus.SENT || order.status !== ServiceOrderStatus.EN_ROUTE) throw new BusinessException(ErrorCodes.ADDITIONAL_COST_ALREADY_DECIDED, 'Quotation is no longer pending');
      await assertQuotationNotUnderReview(manager, quote.id);
      if (action === 'APPROVE') {
        await manager.save(QuotationItem, quote.items);
        await manager.update(ServiceOrder, order.id, { laborTotal: quote.laborTotal, partsTotal: quote.partsTotal, grandTotal: Number(quote.laborTotal)+Number(quote.partsTotal)+quote.items.reduce((v,i)=>v+Number(i.warrantyFee ?? 0),0) });
        await approvePartDeclarations(manager, { quotationId: quote.id });
      }
      // A booking that agreed to the inspection fee refuses only with the fee acknowledged (PO bản 5, mục 4.1 nhóm 4).
      const feeTerms = action === 'REJECT'
        ? readInspectionFeeTerms((await manager.findOneByOrFail(Booking, { id: order.bookingId })).inspectionFeeTerms)
        : null;
      if (feeTerms && !inspectionFeeAcknowledged) {
        throw new BusinessException(ErrorCodes.INSPECTION_FEE_ACK_REQUIRED, 'Vui lòng xác nhận phí kiểm tra trước khi từ chối báo giá', { amountVnd: feeTerms.amountVnd, policyVersion: feeTerms.policyVersion });
      }
      if (action === 'REJECT') {
        await closeOrderNoAgreement(manager, order, actor, CancelActor.CUSTOMER, QUOTE_REJECTED_REASON);
        await this.auditLogService.logWithManager(manager, { actorUserId: actor.id, actorRole: actor.role, action: 'ORDER_TRANSITION', resourceType: 'service_order', resourceId: order.id, before: { status: order.status }, after: { status: ServiceOrderStatus.CANCELLED, reason: QUOTE_REJECTED_REASON } });
        // Refused on site: this device of a visit is not repaired; an agreed inspection fee is decided below and by the visit charge.
        await recordVisitOutcome(manager, await manager.findOneByOrFail(Booking, { id: order.bookingId }), 'quote_declined', 'Khách từ chối báo giá');
      }
      quote.status = target;
      quote.decidedAt = new Date();
      if (action === 'REJECT') quote.declineReason = reason?.trim().slice(0, 300) || null;
      await manager.save(Quotation, quote);
      await this.auditLogService.logWithManager(manager, { actorUserId: actor.id, actorRole: actor.role, action: 'QUOTATION_DECISION', resourceType: 'quotation', resourceId: id, after: { action, ...(quote.declineReason ? { reason: quote.declineReason } : {}) } });
      if (feeTerms) {
        // The strict receipt the fee basis reads; failing to write it fails the refusal.
        await this.auditLogService.logWithManagerStrict(manager, { actorUserId: actor.id, actorRole: actor.role, action: INSPECTION_FEE_ACK_ACTION, resourceType: 'quotation', resourceId: quote.id,
          after: { version: 1, serviceOrderId: order.id, amountVnd: feeTerms.amountVnd, policyVersion: feeTerms.policyVersion } });
        await this.issueSoloInspectionInvoice(manager, order.id, actor);
      }
      // A held guarantee is never charged by the refusal: it waits for a manager, unless one already found this quotation reasonable.
      if (action === 'REJECT') await settleEndedGuarantee(manager, await manager.findOneBy(Booking, { id: order.bookingId }), actor);
      if (this.notificationsService && quote.technicianId) {
        void this.notificationsService.createNotification({
          userId: quote.technicianId,
          title: target === QuotationStatus.APPROVED ? 'Báo giá đã được phê duyệt' : 'Khách hàng từ chối báo giá',
          message: target === QuotationStatus.APPROVED
            ? `Khách hàng đã duyệt bảng báo giá cho đơn #${order.code}. Bạn có thể tiến hành sửa chữa ngay.`
            : `Khách hàng đã từ chối bảng báo giá cho đơn #${order.code}.${quote.declineReason ? ` Lý do: ${quote.declineReason}` : ''}`,
          type: target === QuotationStatus.APPROVED ? 'QUOTATION_APPROVED' : 'QUOTATION_REJECTED',
          referenceId: order.id,
          referenceType: 'SERVICE_ORDER',
        });
      }
      return (await withDisputes(manager, [quote]))[0];
    });
    // PO 08/10/2026: no separate "start repair" step; an approved quotation on a
    // checked-in order with its product photo moves it to repair by itself.
    if (decided.status === QuotationStatus.APPROVED && this.moduleRef) {
      const orders = this.moduleRef.get(ServiceOrdersService, { strict: false });
      await orders.autoStartRepair(ref.serviceOrderId);
    }
    return decided;
  }

  async createAdditionalCost(orderId: string, dto: CreateAdditionalCostDto, actor: Actor): Promise<AdditionalCostView> {
    return this.dataSource.transaction(async manager => {
      const order = await authorizeOrder(manager, orderId, actor, 'technician', true);
      return this.saveAdditional(manager, order, dto, actor);
    });
  }

  /**
   * A line with a serviceId is priced from the catalog (what this technician may offer, see extraLaborOptions); the
   * client's price is ignored. Any other line is the technician's own price (no photo or cap required).
   */
  private async resolveExtraItems(manager: EntityManager, order: ServiceOrder, dto: CreateAdditionalCostDto, actor: Actor) {
    const options = dto.items?.some(i => i.serviceId) ? await extraLaborOptions(manager, actor.id) : [];
    const items = (dto.items ?? []).map(input => {
      if (!input.serviceId) return { ...input, priceSource: 'custom' as const, serviceId: null, variantCode: null, scopeSnapshot: null as string | null };
      const option = options.find(o => o.serviceId === input.serviceId && o.variantCode === (input.variantCode ?? null));
      if (!option) throw new BusinessException(ErrorCodes.EXTRA_LABOR_OPTION_INVALID, 'Dịch vụ này không có trong danh mục phát sinh của bạn hoặc giá đã thay đổi. Hãy chọn lại.');
      return {
        ...input, type: CostItemType.LABOR, priceSource: 'catalog' as const, serviceId: option.serviceId, variantCode: option.variantCode, scopeSnapshot: option.scopeVi,
        description: option.scopeVi ? `${option.serviceName} - ${option.scopeVi}` : option.serviceName,
        unitPrice: option.laborPriceVnd, warrantyDays: input.warrantyDays ?? option.warrantyDays,
      };
    });
    return items;
  }

  /**
   * The photos attached to an additional cost, kept as the stored reference (`cloudinary://evidence/...`), never as a
   * signed link that dies after 5 minutes. Each URL must be a photo of this order that this technician uploaded.
   */
  private async evidenceRefs(manager: EntityManager, order: ServiceOrder, urls: string[] | undefined, actor: Actor): Promise<string[] | null> {
    const wanted = [...new Set((urls ?? []).filter(Boolean))];
    if (!wanted.length) return null;
    const own = await manager.findBy(RepairEvidence, { serviceOrderId: order.id, uploaderId: actor.id });
    const refs = new Set<string>();
    for (const url of wanted) {
      const hit = own.find(e => e.mediaUrl.startsWith(EVIDENCE_REF) && e.mediaUrl.length > EVIDENCE_REF.length && url.includes(e.mediaUrl.slice(EVIDENCE_REF.length)));
      if (!hit) throw new BusinessException(ErrorCodes.VALIDATION_FAILED, 'Ảnh đính kèm không thuộc đơn này.');
      refs.add(hit.mediaUrl);
    }
    return [...refs];
  }

  /** Stored references become fresh signed links for the response; old rows that kept a link are returned as they are. */
  private async signEvidence(urls: string[] | null | undefined): Promise<string[] | null | undefined> {
    if (!urls) return urls;
    const out: string[] = [];
    for (const url of urls) {
      if (!url.startsWith(EVIDENCE_REF)) { out.push(url); continue; }
      try { if (this.evidenceStorage) out.push(await this.evidenceStorage.signedUrl(url)); } catch { /* one unreadable photo must not hide the cost */ }
    }
    return out;
  }

  private async saveAdditional(manager: EntityManager, order: ServiceOrder, dto: CreateAdditionalCostDto, actor: Actor, supersedesId?: string): Promise<AdditionalCostView> {
    if (order.status !== ServiceOrderStatus.UNDER_REPAIR || order.completionRequestedAt || await this.invoiceLocksExtras(manager, order)) throw new BusinessException(ErrorCodes.ORDER_INVALID_TRANSITION, 'Chỉ gửi chi phí phát sinh khi đang sửa chữa và chưa chốt hóa đơn.');
    if (!dto.reason?.trim()) throw new BusinessException(ErrorCodes.VALIDATION_FAILED, 'Vui lòng nhập lý do chi phí phát sinh.');
    const picked = await this.resolveExtraItems(manager, order, dto, actor);
    // An extra request may carry only parts (PO 21/12/2026): their prices are billed with the labour.
    const items = await this.validateItems(manager, picked, await this.laborWarranty(manager, order, actor.id), !!dto.partDeclarations?.length);
    const evidenceUrls = await this.evidenceRefs(manager, order, dto.evidenceUrls, actor);
    const labor = items.filter(i=>i.type===CostItemType.LABOR).reduce((v,i)=>v+i.quantity*i.unitPrice,0);
    const parts = items.filter(i=>i.type===CostItemType.PARTS_EQUIPMENT).reduce((v,i)=>v+i.quantity*i.unitPrice,0) + declaredPartsTotal(dto.partDeclarations);
    const ttl = await this.configService.getInt('additional_cost.approval_ttl_minutes',60);
    const cost = await manager.save(AdditionalCostRequest, manager.create(AdditionalCostRequest, {
      serviceOrderId: order.id,
      technicianId: actor.id,
      status: AdditionalCostStatus.PENDING_APPROVAL,
      reason: dto.reason,
      totalLaborDelta: labor,
      totalPartsDelta: parts,
      expiresAt: new Date(Date.now()+ttl*60000),
      supersedesId,
      evidenceUrls,
    }));
    cost.items = await manager.save(AdditionalCostItem, items.map(item=>manager.create(AdditionalCostItem, { ...item, requestId: cost.id, lineTotal: item.quantity*item.unitPrice, warrantyDays: item.warrantyDays ?? 0 })));
    const declared = await savePartDeclarations(manager, order.id, { additionalCostRequestId: cost.id }, dto.partDeclarations);
    await this.auditLogService.logWithManager(manager, { actorUserId: actor.id, actorRole: actor.role, action: 'ADDITIONAL_COST_CREATED', resourceType: 'additional_cost_request', resourceId: cost.id, after: { supersedesId, labor, parts, catalogLines: items.filter(i => i.priceSource === 'catalog').length, customLines: items.filter(i => i.priceSource === 'custom').length, customTotal: items.filter(i => i.priceSource === 'custom').reduce((v, i) => v + i.quantity * i.unitPrice, 0) } });
    if (this.notificationsService) {
      void (async () => {
        try {
          const booking = await this.dataSource.manager.findOneBy(Booking, { id: order.bookingId });
          if (booking?.customerId) {
            const totalDelta = Number(labor) + Number(parts);
            const partsOnly = Number(labor) === 0 && Number(parts) > 0;
            await this.notificationsService.createNotification({
              userId: booking.customerId,
              title: partsOnly ? 'Bổ sung linh kiện' : 'Phát sinh chi phí sửa chữa',
              message: `Kỹ thuật viên đề xuất ${partsOnly ? 'bổ sung linh kiện' : 'thêm chi phí công phát sinh'} (+${totalDelta.toLocaleString('vi-VN')}đ) cho đơn #${order.code}: "${dto.reason}". Vui lòng xem và phê duyệt.`,
              type: 'ADDITIONAL_COST_REQUESTED',
              referenceId: order.id,
              referenceType: 'SERVICE_ORDER',
            });
          }
        } catch {
          // ignore notification error
        }
      })();
    }
    return Object.assign(cost, { evidenceUrls: await this.signEvidence(cost.evidenceUrls), partDeclarations: await toPartDeclarationViews(declared, [], await loadPartConfig(this.configService)), dispute: null });
  }

  async listExtraLaborOptions(orderId: string, actor: Actor) {
    return this.dataSource.transaction(async manager => {
      await authorizeOrder(manager, orderId, actor, 'technician');
      return extraLaborOptions(manager, actor.id);
    });
  }

  /** Additional costs as the apps read them: with their declared parts, signed photos and dispute. */
  private async costViews(manager: EntityManager, costs: AdditionalCostRequest[]): Promise<AdditionalCostView[]> {
    const rows = await withCostDisputes(manager, await this.withParts(manager, 'additionalCostRequestId', costs));
    for (const row of rows) row.evidenceUrls = await this.signEvidence(row.evidenceUrls);
    return rows;
  }

  async findAdditionalCostsByOrderId(orderId: string, actor: Actor): Promise<AdditionalCostView[]> {
    return this.dataSource.transaction(async manager => {
      await authorizeOrder(manager, orderId, actor, 'read', true);
      await expireAdditionalCosts(manager, orderId);
      return this.costViews(manager, await manager.find(AdditionalCostRequest, { where: { serviceOrderId: orderId }, relations: ['items'], order: { createdAt: 'DESC' } }));
    });
  }

  /** "Báo chi phí phát sinh không hợp lý": the same case flow as a quotation, on this one cost. */
  async reportAdditionalCost(id: string, dto: ReportQuotationDto, actor: Actor): Promise<{ supportCaseId: string; caseCode: string; additionalCost: AdditionalCostView }> {
    return this.dataSource.transaction(async manager => {
      const dispute = await reportAdditionalCost(manager, id, dto, actor);
      const cost = await manager.findOneOrFail(AdditionalCostRequest, { where: { id }, relations: ['items'] });
      return { supportCaseId: dispute.supportCaseId, caseCode: caseCode(dispute.supportCaseId), additionalCost: (await this.costViews(manager, [cost]))[0] };
    });
  }

  async decideAdditionalCost(id: string, action: 'APPROVE' | 'REJECT', actor: Actor): Promise<AdditionalCostView> {
    const ref = await this.additionalCostRepo.findOneBy({ id });
    if (!ref) throw new ForbiddenException('Additional cost not found');
    return this.dataSource.transaction(async manager => {
      const order = await authorizeOrder(manager, ref.serviceOrderId, actor, 'customer', true);
      const cost = await manager.findOneOrFail(AdditionalCostRequest, { where: { id }, relations: ['items'] });
      if (!['APPROVE','REJECT'].includes(action)) throw new BusinessException(ErrorCodes.VALIDATION_FAILED, 'Invalid decision');
      const target = action === 'APPROVE' ? AdditionalCostStatus.APPROVED : AdditionalCostStatus.REJECTED;
      if (cost.status === target) return (await withCostDisputes(manager, [cost]))[0];
      if (cost.status === AdditionalCostStatus.PENDING_APPROVAL) await assertCostNotUnderReview(manager, cost.id);
      if (cost.status !== AdditionalCostStatus.PENDING_APPROVAL || cost.expiresAt <= new Date() || order.status !== ServiceOrderStatus.UNDER_REPAIR || order.completionRequestedAt || await this.invoiceLocksExtras(manager, order)) throw new BusinessException(ErrorCodes.ADDITIONAL_COST_ALREADY_DECIDED, 'Chi phí phát sinh không còn chờ duyệt hoặc đơn đã chốt hóa đơn.');
      if (action === 'APPROVE') {
        await manager.save(AdditionalCostItem, cost.items);
        await manager.update(ServiceOrder, order.id, {
          laborTotal: Number(order.laborTotal) + Number(cost.totalLaborDelta),
          partsTotal: Number(order.partsTotal) + Number(cost.totalPartsDelta),
          grandTotal: Number(order.grandTotal) + Number(cost.totalLaborDelta) + Number(cost.totalPartsDelta) + cost.items.reduce((v, i) => v + Number(i.warrantyFee ?? 0), 0),
        });
        await approvePartDeclarations(manager, { additionalCostRequestId: cost.id });
      }
      cost.status = target;
      cost.decidedAt = new Date();
      cost.decidedByCustomerId = actor.id;
      await this.auditLogService.logWithManager(manager, { actorUserId: actor.id, actorRole: actor.role, action: 'ADDITIONAL_COST_DECISION', resourceType: 'additional_cost_request', resourceId: id, after: { action } });
      if (this.notificationsService && cost.technicianId) {
        void this.notificationsService.createNotification({
          userId: cost.technicianId,
          title: target === AdditionalCostStatus.APPROVED ? 'Khách đã đồng ý đề xuất của bạn' : 'Khách đã từ chối đề xuất của bạn',
          message: target === AdditionalCostStatus.APPROVED
            ? `Khách đã đồng ý đề xuất chi phí phát sinh cho đơn #${order.code}. Bạn có thể sửa thêm phần phát sinh.`
            : `Khách đã từ chối đề xuất chi phí phát sinh cho đơn #${order.code}. Bạn tiếp tục công việc theo phạm vi đã chốt.`,
          type: target === AdditionalCostStatus.APPROVED ? 'ADDITIONAL_COST_APPROVED' : 'ADDITIONAL_COST_REJECTED',
          referenceId: order.id,
          referenceType: 'SERVICE_ORDER',
        });
      }
      const saved = await manager.save(cost);
      saved.evidenceUrls = await this.signEvidence(saved.evidenceUrls); // after the save: the signed link is never written to the database
      return (await withCostDisputes(manager, [saved]))[0];
    });
  }

  async reviseAdditionalCost(id: string, dto: CreateAdditionalCostDto, actor: Actor): Promise<AdditionalCostView> {
    const ref = await this.additionalCostRepo.findOneBy({ id });
    if (!ref) throw new ForbiddenException('Additional cost not found');
    return this.dataSource.transaction(async manager => {
      const order = await authorizeOrder(manager, ref.serviceOrderId, actor, 'technician', true);
      const old = await manager.findOneByOrFail(AdditionalCostRequest, { id });
      if (old.status === AdditionalCostStatus.APPROVED) throw new BusinessException(ErrorCodes.ADDITIONAL_COST_IMMUTABLE, 'Approved cost is immutable');
      await assertCostNotUnderReview(manager, id);
      const revised = await this.saveAdditional(manager, order, dto, actor, id);
      if (old.status === AdditionalCostStatus.PENDING_APPROVAL) await manager.update(AdditionalCostRequest, id, { status: AdditionalCostStatus.CANCELLED });
      return revised;
    });
  }

  /**
   * A single device's inspection invoice is issued in the refusal's transaction. A visit's is
   * issued by its checkout (C5). A savepoint keeps a refused write from blocking the refusal itself.
   */
  private async issueSoloInspectionInvoice(manager: EntityManager, orderId: string, actor: Actor): Promise<void> {
    const basis = await inspectionFeeBasis(manager, orderId);
    if (!basis || basis.visitGroupId) return;
    await manager.query('SAVEPOINT inspection_fee_issue');
    try {
      await issueInspectionInvoice(manager, basis, await this.configService.getInt('commission.rate_bps', 1000));
      await manager.query('RELEASE SAVEPOINT inspection_fee_issue');
    } catch (error) {
      await manager.query('ROLLBACK TO SAVEPOINT inspection_fee_issue');
      await this.auditLogService.logWithManager(manager, { actorUserId: actor.id, actorRole: actor.role, action: 'INSPECTION_INVOICE_NOT_ISSUED', resourceType: 'service_order', resourceId: orderId,
        after: { reason: String((error as Error)?.message ?? 'unknown').slice(0, 200) } });
    }
  }
}
