import { AccountStatus } from '../../shared/enums';
import { Injectable, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { CostItemType, PaymentStatus, WarrantyClaimStatus, WarrantyStatus, WarrantyVisitStatus } from '../../shared/enums';
import { Booking } from '../bookings/entities/booking.entity';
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
import { PartRecordsService } from './part-records.service';
import { partSuggestion } from './part-records';
import { technicianShareOfRefund } from './warranty-cost.service';
import { ownDeclineJudgeable, waitingFormerDeclines } from './warranty-former-decline';
import { WARRANTY_CLOSED_STATUSES, warrantyNeedsAction } from './warranty-needs-action';

/** Bug 441: before a technician accepts a warranty invitation they see the area, not the street address (same as an order invitation). */
export function invitationArea(address: string | null | undefined): string {
  const parts = String(address ?? '').split(',').map((p) => p.trim()).filter(Boolean);
  return parts.slice(-2).join(', ');
}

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
    @Optional() private readonly partRecords?: PartRecordsService,
  ) {}

  /**
   * `hideFaceSimilarity`: a technician reads (whether the face was accepted, not the match score). `formerTechnician`: one the
   * claim was handed away from, who reads its history but no longer reaches the customer.
   */
  async toStaffViews(claims: WarrantyClaim[], options: { hideFaceSimilarity?: boolean; formerTechnician?: boolean } = {}): Promise<StaffWarrantyClaimDto[]> {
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
    // What an "unfixed" close would refund and cost, for the manager's close box (only claims that can still be closed that way).
    const previewOf = new Map<string, NonNullable<StaffWarrantyClaimDto['refundPreview']>>();
    for (const claim of claims.filter((c) => (c.handoverCount ?? 0) >= 1 && !['resolved', 'rejected'].includes(c.status))) {
      const invoice = invoices.find((i) => i.serviceOrderId === claim.serviceOrderId);
      if (!invoice || invoice.paymentStatus !== PaymentStatus.PAID) continue;
      const [row] = await manager.query(`SELECT COALESCE(SUM("amount"), 0) AS total FROM "customer_wallet_transactions" WHERE "type" = 'refund' AND "reference_type" = 'SERVICE_ORDER' AND "reference_id" = $1`, [claim.serviceOrderId]) as { total: string }[];
      const refunded = Number(row?.total ?? 0), paid = Number(invoice.grandTotal);
      previewOf.set(claim.id, { paid, refunded, maxRefund: Math.max(0, paid - refunded), technicianDebitIfAll: Math.max(0, technicianShareOfRefund(invoice, paid) - technicianShareOfRefund(invoice, refunded)) });
    }

    const orderById = new Map(orders.map((o) => [o.id, o]));
    const bookingById = new Map(bookings.map((b) => [b.id, b]));
    const customerById = new Map(customers.map((u) => [u.id, u]));
    const coverageById = new Map(coverages.map((c) => [c.id, c]));
    const latestVisit = new Map<string, WarrantyVisit>();
    // L05: when the latest inspected visit was reported, the steady start of an inspected claim's wait (newest first, as in SQL).
    const inspectedAt = new Map<string, Date>();
    for (const visit of visits) {
      if (!latestVisit.has(visit.warrantyClaimId)) latestVisit.set(visit.warrantyClaimId, visit);
      if (visit.status === WarrantyVisitStatus.INSPECTED && !inspectedAt.has(visit.warrantyClaimId)) inspectedAt.set(visit.warrantyClaimId, visit.updatedAt);
    }
    const visitMap = new Map([...latestVisit.values()].map((v) => [v.id, v]));
    const proofByVisit = this.proof && visitMap.size
      ? await this.proof.summaryOf([...visitMap.keys()], visitMap)
      : new Map();

    // What an unfixable claim cost the technician who did the order (their share of the refund), read from the wallet entry it left.
    const unfixed = claims.filter((c) => c.outcomeCode === 'unfixed');
    const debitRows = unfixed.length
      ? await manager.query(
        `SELECT idempotency_key AS key, amount FROM wallet_transactions WHERE idempotency_key = ANY($1::text[])`,
        [unfixed.map((c) => `WARRANTY_CHARGE:${c.id}:UNFIXED`)],
      ) as Array<{ key: string; amount: string }>
      : [];
    const debitOf = new Map(debitRows.map((row) => [row.key, Number(row.amount)]));
    const orderIds = unique(claims.map((c) => c.serviceOrderId));
    const partsByOrder = this.partRecords ? await this.partRecords.installedByOrder(orderIds) : new Map();
    const replacedByOrder = this.partRecords ? await this.partRecords.replacedByOrder(orderIds) : new Map();

    // Staff only: a reason of an earlier technician still to be judged. The technician who holds the claim now does not read it.
    const handed = options.hideFaceSimilarity ? [] : claims.filter((c) => (c.handoverCount ?? 0) >= 1).map((c) => c.id);
    const formerDeclines = await waitingFormerDeclines(manager, handed);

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
      // L05: the same rule as the queue view and the inbox badge (callers load claim.technician for technician_locked).
      const formerDecline = formerDeclines.get(claim.id)?.[0] ?? null;
      const waiting = warrantyNeedsAction(claim, { inspectedAt: inspectedAt.get(claim.id), formerDecline });
      // One review at a time, in the fields the manager's screens already read: the current technician's while it can be judged, then the earlier one's.
      const decline = formerDecline && !ownDeclineJudgeable(claim)
        ? { review: 'pending' as const, reasonCode: formerDecline.reasonCode, note: formerDecline.note, evidenceRefs: formerDecline.evidenceRefs }
        : { review: claim.declineReview, reasonCode: claim.declineReasonCode, note: claim.declineNote, evidenceRefs: claim.declineEvidenceRefs };
      // Bug 441: the technician's view of an invitation not accepted yet hides who and exactly where.
      const masked = options.hideFaceSimilarity === true && claim.status === WarrantyClaimStatus.SUBMITTED;
      // P1-03: a technician has the customer's number while he is on the claim. Closed or handed away, it is blank ('' as in
      // hideParticipantPhones: the apps require a string); names and address stay for the history.
      const phoneHidden = masked || options.formerTechnician === true
        || (options.hideFaceSimilarity === true && WARRANTY_CLOSED_STATUSES.some((status) => status === claim.status));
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
          addressSummary: masked ? invitationArea(booking?.addressTextSnapshot) : booking?.addressTextSnapshot ?? '',
          customerName: masked ? 'Khách hàng' : customer?.fullName ?? '',
          customerPhone: phoneHidden ? '' : customer?.phoneNumber ?? '',
          partLines: partLines
            .filter((line) => orderOfInvoice.get(line.invoiceId) === claim.serviceOrderId)
            // the id the technician picks as faulty is the part declaration the line was made from
            .map((line) => ({ id: line.sourceItemId ?? line.id, name: line.description, quantity: line.quantity, partSource: line.partSource ?? null })),
        },
        coverage: coverage ? describe(coverage) : null,
        coveredCoverages: (claim.coveredCoverageIds ?? []).map((id) => coverageById.get(id)).filter((c): c is WarrantyCoverage => !!c).map(describe),
        visit: visit ? toVisitView(visit, proofByVisit.get(visit.id) ?? null) : null,
        originalPartRecords: partsByOrder.get(claim.serviceOrderId) ?? [],
        replacedPartRecords: replacedByOrder.get(claim.serviceOrderId) ?? [],
        partChecks: visit?.partChecks ?? null,
        partSuggestion: partSuggestion(visit?.partChecks),
        declineReview: decline.review ?? null,
        declineReasonCode: decline.reasonCode ?? null,
        declineNote: decline.note ?? null,
        unfixableReportedAt: claim.unfixableReportedAt ? new Date(claim.unfixableReportedAt).toISOString() : null,
        unfixableNote: claim.unfixableNote ?? null,
        unfixableEvidenceRefs: claim.unfixableEvidenceRefs ?? null,
        declineEvidenceRefs: decline.evidenceRefs ?? null,
        technicianLocked: !!claim.technician && (claim.technician.status !== AccountStatus.ACTIVE || !claim.technician.isActive),
        handoverCount: claim.handoverCount ?? 0,
        outcomeCode: claim.outcomeCode ?? null,
        refundAmount: claim.refundAmount ?? null,
        refundPreview: previewOf.get(claim.id) ?? null,
        technicianDebit: debitOf.get(`WARRANTY_CHARGE:${claim.id}:UNFIXED`) ?? null,
        awaitingSince: claim.awaitingSince ?? null,
        noShowFlaggedAt: claim.noShowFlaggedAt ?? null,
        autoApproved: claim.finalResult === 'covered_workmanship' && !!claim.reviewedAt && !claim.reviewedByManagerId,
        needsAction: waiting.needsAction,
        needsActionReason: waiting.reason,
        needsActionSince: waiting.since ? waiting.since.toISOString() : null,
      };
    });
    // Technician reads: no face match score, and no manager-queue fields (why the claim waits for a manager).
    return options.hideFaceSimilarity
      ? views.map(({ needsAction: _needsAction, needsActionReason: _reason, needsActionSince: _since, ...view }) =>
        (view.visit?.proof ? { ...view, visit: { ...view.visit, proof: { ...view.visit.proof, faceSimilarity: null } } } : view))
      : views;
  }
}
