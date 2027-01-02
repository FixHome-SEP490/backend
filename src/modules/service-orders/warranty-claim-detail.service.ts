import { Injectable, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Not, Repository } from 'typeorm';
import { DataSource } from 'typeorm';
import { BusinessException } from '../../common/exceptions/business.exception';
import { ErrorCodes } from '../../shared/constants/error-codes';
import { Role } from '../../shared/enums';
import { User } from '../users/entities/user.entity';
import { StaffWarrantyClaimDto } from './dto/warranty-claim.dto';
import { Invoice } from './entities/invoice.entity';
import { InvoiceItem } from './entities/invoice-item.entity';
import { ServiceOrder } from './entities/service-order.entity';
import { TechnicianAssignment } from './entities/technician-assignment.entity';
import { WarrantyClaim } from './entities/warranty-claim.entity';
import { WarrantyCoverage } from './entities/warranty-coverage.entity';
import { WarrantyVisit } from './entities/warranty-visit.entity';
import { WarrantyClaimReadService } from './warranty-claim-read.service';
import { toVisitView } from './warranty-claim.mapper';
import { effectiveWarrantyStatus } from './warranty-coverage-status';
import { ownDeclineJudgeable, waitingFormerDeclines } from './warranty-former-decline';
import { WarrantyVisitProofService, type WarrantyEvidenceItemView } from './warranty-visit-proof.service';
import type { PartDeclarationView } from './part-records';

type Person = { id: string; fullName: string } | null;

/** Everything a service manager needs to judge one claim, in one read. */
export interface WarrantyClaimDetailDto extends StaffWarrantyClaimDto {
  detail: {
    decision: {
      finalResult: string | null;
      finalReasonCode: string | null;
      smOverrodeProposal: boolean;
      reviewedBy: Person;
      reviewedAt: Date | null;
      customerRespondedAt: Date | null;
      awaitingSince: Date | null;
      escalatedSupportCaseId: string | null;
      customerResponseNote: string | null;
    };
    declined: { by: Person; at: Date | null; reasonCode: string | null; note: string | null } | null;
    originalJob: {
      partRecords: PartDeclarationView[];
      completedAt: Date | null;
      paymentStatus: string;
      laborTotal: number;
      partsTotal: number;
      grandTotal: number;
      laborWarrantyDays: number | null;
      technicians: { id: string; fullName: string; assignedAt: Date; isActive: boolean }[];
      lines: {
        id: string;
        type: string;
        description: string;
        quantity: number;
        unitPrice: number;
        lineTotal: number;
        warrantyDays: number;
        partSource: string | null;
        partWarrantyOption: string | null;
        covered: boolean;
        /** The technician named this line as faulty when proposing a part fault. */
        faulty: boolean;
        /** How many of this line are faulty (the whole line unless the technician said fewer). */
        faultyQuantity: number;
      }[];
    };
    coverage: { id: string; startsAt: Date; expiresAt: Date; warrantyDays: number; status: string } | null;
    visits: (ReturnType<typeof toVisitView> & { technician: Person })[];
    otherClaims: { id: string; status: string; submittedAt: Date; itemDescription: string }[];
    evidence?: WarrantyEvidenceItemView[];
  };
}

@Injectable()
export class WarrantyClaimDetailService {
  constructor(
    private readonly dataSource: DataSource,
    @InjectRepository(WarrantyClaim) private readonly claimRepo: Repository<WarrantyClaim>,
    private readonly reader: WarrantyClaimReadService,
    @Optional() private readonly proof?: WarrantyVisitProofService,
  ) {}

  async get(claimId: string): Promise<WarrantyClaimDetailDto> {
    const claim = await this.claimRepo.findOne({ where: { id: claimId }, relations: ['technician'] });
    if (!claim) throw new BusinessException(ErrorCodes.NOT_FOUND, 'Không tìm thấy yêu cầu bảo hành.');
    const [view] = await this.reader.toStaffViews([claim]);
    const manager = this.dataSource.manager;

    const order = await manager.findOneBy(ServiceOrder, { id: claim.serviceOrderId });
    const assignments = await manager.find(TechnicianAssignment, { where: { serviceOrderId: claim.serviceOrderId }, order: { assignedAt: 'ASC' } });
    const invoice = await manager.findOneBy(Invoice, { serviceOrderId: claim.serviceOrderId });
    const lines = invoice ? await manager.find(InvoiceItem, { where: { invoiceId: invoice.id } }) : [];
    // The lines the technician found faulty; before the inspection (and for old claims) the line the claim was filed on.
    const coverageIds = claim.coveredCoverageIds?.length ? claim.coveredCoverageIds : claim.warrantyCoverageId ? [claim.warrantyCoverageId] : [];
    const coveredLines = coverageIds.length ? await manager.find(WarrantyCoverage, { where: { id: In(coverageIds) } }) : [];
    const coverage = coveredLines[0] ?? null;
    const visits = await manager.find(WarrantyVisit, { where: { warrantyClaimId: claim.id }, order: { createdAt: 'ASC' } });
    const faultyIds = new Set(visits.flatMap((v) => v.faultyInvoiceItemIds ?? []));
    const faultyQuantities = visits.reduce<Record<string, number>>((all, v) => ({ ...all, ...(v.faultyQuantities ?? {}) }), {});
    const others = await manager.find(WarrantyClaim, { where: { serviceOrderId: claim.serviceOrderId, id: Not(claim.id) }, order: { submittedAt: 'DESC' }, take: 10 });
    const otherIds = others.flatMap((c) => [...(c.coveredCoverageIds ?? []), c.warrantyCoverageId]).filter((id): id is string => !!id);
    const otherCoverages = otherIds.length ? await manager.find(WarrantyCoverage, { where: { id: In(otherIds) } }) : [];

    // The same review the view shows: the current technician's while it can be judged, else an earlier one's still to be judged.
    const formerDecline = !ownDeclineJudgeable(claim) && (claim.handoverCount ?? 0) >= 1
      ? (await waitingFormerDeclines(manager, [claim.id])).get(claim.id)?.[0]
      : undefined;

    const userIds = [...new Set([
      ...assignments.map((a) => a.technicianId), ...visits.map((v) => v.technicianId),
      claim.reviewedByManagerId, claim.declinedByTechnicianId, formerDecline?.technicianId,
    ].filter((id): id is string => !!id))];
    const users = userIds.length ? await manager.find(User, { where: { id: In(userIds) }, select: ['id', 'fullName'] }) : [];
    const person = (id?: string | null): Person => {
      const user = id ? users.find((u) => u.id === id) : undefined;
      return user ? { id: user.id, fullName: user.fullName } : null;
    };
    const lineLabel = (claimOf: WarrantyClaim) => {
      const coverageId = claimOf.coveredCoverageIds?.[0] ?? claimOf.warrantyCoverageId;
      if (!coverageId) return 'Yêu cầu bảo hành cho cả đơn';
      const itemId = otherCoverages.find((c) => c.id === coverageId)?.invoiceItemId;
      return lines.find((l) => l.id === itemId)?.description ?? 'Bảo hành dịch vụ';
    };

    const visitMap = new Map(visits.map((v) => [v.id, v]));
    const [proofByVisit, evidence] = await Promise.all([
      this.proof && visits.length ? this.proof.summaryOf(visits.map((v) => v.id), visitMap) : Promise.resolve(new Map()),
      this.proof ? this.proof.listEvidence(claimId, { id: 'system', role: Role.SERVICE_MANAGER }).catch(() => []) : Promise.resolve([]),
    ]);

    return {
      ...view,
      detail: {
        decision: {
          finalResult: claim.finalResult ?? null,
          finalReasonCode: claim.finalReasonCode ?? null,
          smOverrodeProposal: claim.smOverrodeProposal,
          reviewedBy: person(claim.reviewedByManagerId),
          reviewedAt: claim.reviewedAt ?? null,
          customerRespondedAt: claim.customerRespondedAt ?? null,
          awaitingSince: claim.awaitingSince ?? null,
          escalatedSupportCaseId: claim.escalatedSupportCaseId ?? null,
          customerResponseNote: claim.customerResponseNote ?? null,
        },
        declined: formerDecline
          ? { by: person(formerDecline.technicianId), at: formerDecline.declinedAt ? new Date(formerDecline.declinedAt) : null, reasonCode: formerDecline.reasonCode, note: formerDecline.note }
          : claim.declinedAt || claim.declinedByTechnicianId
          ? { by: person(claim.declinedByTechnicianId), at: claim.declinedAt ?? null, reasonCode: claim.declineReasonCode ?? null, note: claim.declineNote ?? null }
          : null,
        originalJob: {
          partRecords: view.originalPartRecords ?? [],
          completedAt: order?.completedAt ?? null,
          paymentStatus: invoice?.paymentStatus ?? order?.paymentStatus ?? 'unpaid',
          laborTotal: Number(invoice?.laborTotal ?? order?.laborTotal ?? 0),
          partsTotal: Number(invoice?.partsTotal ?? order?.partsTotal ?? 0),
          grandTotal: Number(invoice?.grandTotal ?? order?.grandTotal ?? 0),
          laborWarrantyDays: order?.laborWarrantyDays ?? null,
          technicians: assignments.map((a) => ({ id: a.technicianId, fullName: person(a.technicianId)?.fullName ?? '', assignedAt: a.assignedAt, isActive: a.isActive })),
          lines: lines.map((l) => ({
            id: l.id, type: l.type, description: l.description, quantity: l.quantity,
            unitPrice: Number(l.unitPrice), lineTotal: Number(l.lineTotal), warrantyDays: l.warrantyDaysSnapshot,
            partSource: l.partSource ?? null, partWarrantyOption: l.partWarrantyOption ?? null,
            covered: coveredLines.some((c) => c.invoiceItemId === l.id),
            faulty: faultyIds.has(l.id),
            faultyQuantity: faultyIds.has(l.id) ? (faultyQuantities[l.id] ?? l.quantity) : 0,
          })),
        },
        coverage: coverage
          ? {
              id: coverage.id, startsAt: coverage.startsAt, expiresAt: coverage.expiresAt,
              warrantyDays: coverage.warrantyDaysSnapshot, status: effectiveWarrantyStatus(coverage),
            }
          : null,
        visits: visits.map((v) => ({ ...toVisitView(v, proofByVisit.get(v.id) ?? null), technician: person(v.technicianId) })),
        otherClaims: others.map((c) => ({ id: c.id, status: c.status, submittedAt: c.submittedAt, itemDescription: lineLabel(c) })),
        evidence,
      },
    };
  }
}
