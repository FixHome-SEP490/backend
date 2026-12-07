import { Injectable, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { CostItemType, WarrantyStatus } from '../../shared/enums';
import { Booking } from '../bookings/entities/booking.entity';
import { PartRequest } from '../part-requests/entities/part-request.entity';
import { PartRequestItem } from '../part-requests/entities/part-request-item.entity';
import { User } from '../users/entities/user.entity';
import { StaffWarrantyClaimDto } from './dto/warranty-claim.dto';
import { Invoice } from './entities/invoice.entity';
import { InvoiceItem } from './entities/invoice-item.entity';
import { ServiceOrder } from './entities/service-order.entity';
import { WarrantyClaim } from './entities/warranty-claim.entity';
import { WarrantyCoverage } from './entities/warranty-coverage.entity';
import { WarrantyVisit } from './entities/warranty-visit.entity';
import { toClaimView, toVisitView } from './warranty-claim.mapper';
import { effectiveWarrantyStatus } from './warranty-coverage-status';
import { WarrantyVisitProofService } from './warranty-visit-proof.service';

/** Builds the technician/manager view of claims (order, customer, coverage and latest visit). */
@Injectable()
export class WarrantyClaimReadService {
  constructor(
    @InjectRepository(ServiceOrder) private readonly orderRepo: Repository<ServiceOrder>,
    @InjectRepository(Booking) private readonly bookingRepo: Repository<Booking>,
    @InjectRepository(User) private readonly userRepo: Repository<User>,
    @InjectRepository(WarrantyCoverage) private readonly coverageRepo: Repository<WarrantyCoverage>,
    @InjectRepository(WarrantyVisit) private readonly visitRepo: Repository<WarrantyVisit>,
    @InjectRepository(InvoiceItem) private readonly invoiceItemRepo: Repository<InvoiceItem>,
    @Optional() private readonly proof?: WarrantyVisitProofService,
  ) {}

  /** `hideFaceSimilarity`: the technician sees whether the face was accepted, not the match score. */
  async toStaffViews(claims: WarrantyClaim[], options: { hideFaceSimilarity?: boolean } = {}): Promise<StaffWarrantyClaimDto[]> {
    if (!claims.length) return [];
    const unique = <T>(values: T[]) => [...new Set(values)];

    const orders = await this.orderRepo.find({
      where: { id: In(unique(claims.map((c) => c.serviceOrderId))) },
    });
    const bookings = await this.bookingRepo.find({
      where: { id: In(unique(orders.map((o) => o.bookingId))) },
    });
    const customers = await this.userRepo.find({
      where: { id: In(unique(bookings.map((b) => b.customerId))) },
      select: ['id', 'fullName', 'phoneNumber'],
    });
    // Every warranty line of the claims' orders: the technician and the manager choose among them, and the page shows their standing.
    const coverages = await this.coverageRepo.find({
      where: { serviceOrderId: In(unique(claims.map((c) => c.serviceOrderId))) },
    });
    const itemIds = unique(coverages.map((c) => c.invoiceItemId).filter((id): id is string => !!id));
    const items = itemIds.length ? await this.invoiceItemRepo.find({ where: { id: In(itemIds) } }) : [];
    const itemName = new Map(items.map((item) => [item.id, item.description]));
    const itemById = new Map(items.map((item) => [item.id, item]));
    const visits = await this.visitRepo.find({
      where: { warrantyClaimId: In(claims.map((c) => c.id)) },
      order: { createdAt: 'DESC' },
    });

    // Part lines of each order's invoice (the technician names the faulty ones) and the free warranty part, if any.
    const manager = this.orderRepo.manager;
    const invoices = await manager.find(Invoice, { where: { serviceOrderId: In(orders.map((o) => o.id)) } });
    const partLines = invoices.length
      ? await this.invoiceItemRepo.find({ where: { invoiceId: In(invoices.map((i) => i.id)), type: CostItemType.PARTS_EQUIPMENT } })
      : [];
    const orderOfInvoice = new Map(invoices.map((i) => [i.id, i.serviceOrderId]));
    const requests = await manager.find(PartRequest, { where: { warrantyClaimId: In(claims.map((c) => c.id)) } });
    const requestByClaim = new Map(requests.map((r) => [r.warrantyClaimId as string, r]));
    const requestItems = requests.length ? await manager.find(PartRequestItem, { where: { partRequestId: In(requests.map((r) => r.id)) } }) : [];

    const orderById = new Map(orders.map((o) => [o.id, o]));
    const bookingById = new Map(bookings.map((b) => [b.id, b]));
    const customerById = new Map(customers.map((u) => [u.id, u]));
    const coverageById = new Map(coverages.map((c) => [c.id, c]));
    const latestVisit = new Map<string, WarrantyVisit>();
    for (const visit of visits) {
      if (!latestVisit.has(visit.warrantyClaimId)) latestVisit.set(visit.warrantyClaimId, visit);
    }
    const visitMap = new Map([...latestVisit.values()].map((v) => [v.id, v]));
    const proofByVisit = this.proof && visitMap.size
      ? await this.proof.summaryOf([...visitMap.keys()], visitMap)
      : new Map();

    const views = claims.map((claim) => {
      const order = orderById.get(claim.serviceOrderId);
      const booking = order ? bookingById.get(order.bookingId) : undefined;
      const customer = booking ? customerById.get(booking.customerId) : undefined;
      const coverage = claim.warrantyCoverageId ? coverageById.get(claim.warrantyCoverageId) : undefined;
      const describe = (c: WarrantyCoverage) => ({
        id: c.id,
        // What the customer is covered for: the invoice line, else the note, else a generic name.
        itemDescription: itemName.get(c.invoiceItemId ?? '') || c.note || 'Bảo hành dịch vụ',
        expiresAt: c.expiresAt,
      });
      const visit = latestVisit.get(claim.id);
      return {
        ...toClaimView(claim),
        order: {
          warrantyLines: coverages
            .filter((c) => c.serviceOrderId === claim.serviceOrderId)
            .map((c) => {
              const item = c.invoiceItemId ? itemById.get(c.invoiceItemId) : undefined;
              const status = effectiveWarrantyStatus(c);
              return {
                id: c.id,
                kind: item?.type === CostItemType.PARTS_EQUIPMENT ? ('part' as const) : ('labor' as const),
                name: itemName.get(c.invoiceItemId ?? '') || c.note || 'Bảo hành dịch vụ',
                invoiceItemId: c.invoiceItemId ?? null,
                quantity: item?.quantity ?? 1,
                warrantyDays: c.warrantyDaysSnapshot,
                expiresAt: c.expiresAt,
                status,
                // The same rule resolveCoveredLines applies: not voided, and in warranty on the day the claim was filed.
                eligible: c.status !== WarrantyStatus.VOIDED && +new Date(c.expiresAt) > +new Date(claim.submittedAt),
              };
            }),
          id: claim.serviceOrderId,
          code: order?.code ?? '',
          bookingId: order?.bookingId ?? '',
          serviceName: booking?.serviceNameSnapshot ?? '',
          addressSummary: booking?.addressTextSnapshot ?? '',
          customerName: customer?.fullName ?? '',
          customerPhone: customer?.phoneNumber ?? '',
          partLines: partLines
            .filter((line) => orderOfInvoice.get(line.invoiceId) === claim.serviceOrderId)
            .map((line) => ({ id: line.id, name: line.description, quantity: line.quantity, partSource: line.partSource ?? null })),
        },
        coverage: coverage ? describe(coverage) : null,
        coveredCoverages: (claim.coveredCoverageIds ?? []).map((id) => coverageById.get(id)).filter((c): c is WarrantyCoverage => !!c).map(describe),
        visit: visit ? toVisitView(visit, proofByVisit.get(visit.id) ?? null) : null,
        declineReview: claim.declineReview ?? null,
        declineReasonCode: claim.declineReasonCode ?? null,
        outcomeCode: claim.outcomeCode ?? null,
        refundAmount: claim.refundAmount ?? null,
        noShowFlaggedAt: claim.noShowFlaggedAt ?? null,
        autoApproved: claim.finalResult === 'covered_workmanship' && !!claim.reviewedAt && !claim.reviewedByManagerId,
        partRequest: requestByClaim.has(claim.id)
          ? (() => {
              const r = requestByClaim.get(claim.id) as PartRequest;
              return {
                id: r.id, status: r.status, faultyReturnDueAt: r.faultyReturnDueAt ?? null, faultyReturnedAt: r.faultyReturnedAt ?? null,
                faultyReturnChargedAt: r.faultyReturnChargedAt ?? null, faultyInspectionResult: r.faultyInspectionResult ?? null,
                chargeTechnician: r.chargeTechnician,
                items: requestItems.filter((i) => i.partRequestId === r.id).map((i) => ({ id: i.id, name: i.partNameSnapshot, quantity: i.quantity, usageStatus: i.usageStatus, faultyStatus: i.faultyStatus ?? null, faultyReceivedQty: i.faultyReceivedQty ?? 0 })),
              };
            })()
          : null,
      };
    });
    return options.hideFaceSimilarity
      ? views.map((view) => (view.visit?.proof ? { ...view, visit: { ...view.visit, proof: { ...view.visit.proof, faceSimilarity: null } } } : view))
      : views;
  }
}
