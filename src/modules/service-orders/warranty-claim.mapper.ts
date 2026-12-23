import { WarrantyClaimStatus } from '../../shared/enums';
import {
  WarrantyClaimViewDto,
  WarrantyCustomerProofDto,
  WarrantyVisitProofDto,
  WarrantyVisitViewDto,
} from './dto/warranty-claim.dto';
import { WarrantyClaim } from './entities/warranty-claim.entity';
import { WarrantyVisit } from './entities/warranty-visit.entity';
import type { PartDeclarationView } from './part-records';

/** Decline codes the sweep sets by itself; any other code is a reason the technician reported. */
export const SYSTEM_FLAGS = new Set(['no_response', 'no_show']);

/** Actor-safe claim view: only id and name of the technician, never contact or account data. */
export function toClaimView(claim: WarrantyClaim, inspectionScheduledAt?: Date | null): WarrantyClaimViewDto {
  return {
    id: claim.id,
    serviceOrderId: claim.serviceOrderId,
    warrantyCoverageId: claim.warrantyCoverageId ?? null,
    coveredCoverageIds: claim.coveredCoverageIds ?? [],
    status: claim.status,
    description: claim.description,
    evidenceRefs: claim.evidenceRefs ?? null,
    submittedAfterExpiry: claim.submittedAfterExpiry,
    customerResponse: claim.customerResponse ?? null,
    awaitingPrompt: claim.awaitingPrompt ?? null,
    resolutionNotes: claim.resolutionNotes ?? null,
    submittedAt: claim.submittedAt,
    resolvedAt: claim.resolvedAt ?? null,
    technician: claim.technician
      ? { id: claim.technician.id, fullName: claim.technician.fullName }
      : null,
    preferredDate: claim.preferredDate ? String(claim.preferredDate).slice(0, 10) : null,
    preferredSlot: claim.preferredSlot ?? null,
    rescheduleCount: claim.customerRescheduleCount ?? 0,
    customerSlotRequired: !!claim.customerSlotRequired,
    unavailableReview: claim.declineReview === 'pending' && !!claim.declineReasonCode && !SYSTEM_FLAGS.has(claim.declineReasonCode),
    ...(inspectionScheduledAt !== undefined ? { inspectionScheduledAt } : {}),
  };
}

// Claim states after the service manager approved or closed it: only then does the customer read the inspection.
const DECIDED = new Set<string>([
  WarrantyClaimStatus.IN_PROGRESS, WarrantyClaimStatus.AWAITING_CUSTOMER, WarrantyClaimStatus.DISPUTED,
  WarrantyClaimStatus.RESOLVED, WarrantyClaimStatus.REJECTED,
]);

/**
 * The customer's view: the claim, immediate field-proof timeline/photos when available,
 * and, once decided, the approved result with the technician's findings and the outcome.
 */
export function toCustomerClaimView(
  claim: WarrantyClaim,
  visit?: WarrantyVisit | null,
  proof?: WarrantyCustomerProofDto | null,
  partRecords?: PartDeclarationView[],
  replacedPartRecords?: PartDeclarationView[],
): WarrantyClaimViewDto {
  // The lines the technician found faulty are the technician's proposal until a manager has decided: the customer reads them only then.
  const decided = DECIDED.has(claim.status);
  const view = {
    ...toClaimView(claim, visit ? visit.scheduledAt ?? null : null),
    coveredCoverageIds: decided ? claim.coveredCoverageIds ?? [] : [],
    visitCheckedInAt: visit?.checkedInAt ?? null,
  };
  const withProof = { ...(proof !== undefined ? { ...view, proof } : view), ...(partRecords ? { originalPartRecords: partRecords } : {}), ...(replacedPartRecords ? { replacedPartRecords } : {}) };
  if (!visit || !claim.finalResult || !DECIDED.has(claim.status)) return withProof;
  return {
    ...withProof,
    inspection: {
      result: claim.finalResult,
      reasonCode: claim.finalReasonCode ?? null,
      findings: visit.findings ?? null,
      evidenceRefs: visit.evidenceRefs ?? null,
      reServiceNotes: visit.reServiceNotes ?? null,
      reServiceEvidenceRefs: visit.reServiceEvidenceRefs ?? null,
      faultyPartIds: visit.faultyPartIds ?? null,
      lineFindings: visit.lineFindings ?? null,
      lineCompletions: visit.lineCompletions ?? null,
      checkedInAt: visit.checkedInAt ?? null,
      completedAt: visit.completedAt ?? null,
    },
    // What the technician saw on the parts, shown once the manager has decided; the suggestion stays with staff.
    partChecks: visit.partChecks ?? null,
    outcomeCode: claim.outcomeCode ?? null,
    refundAmount: claim.refundAmount ?? null,
  };
}

export function toVisitView(visit: WarrantyVisit, proof?: WarrantyVisitProofDto | null): WarrantyVisitViewDto {
  return {
    id: visit.id,
    status: visit.status,
    scheduledAt: visit.scheduledAt ?? null,
    checkedInAt: visit.checkedInAt ?? null,
    proposedResult: visit.proposedResult ?? null,
    notCoveredReasonCode: visit.notCoveredReasonCode ?? null,
    findings: visit.findings ?? null,
    evidenceRefs: visit.evidenceRefs ?? null,
    faultyInvoiceItemIds: visit.faultyInvoiceItemIds ?? null,
    faultyQuantities: visit.faultyQuantities ?? null,
    faultyPartIds: visit.faultyPartIds ?? null,
    lineFindings: visit.lineFindings ?? null,
    lineCompletions: visit.lineCompletions ?? null,
    reServiceNotes: visit.reServiceNotes ?? null,
    reServiceEvidenceRefs: visit.reServiceEvidenceRefs ?? null,
    completedAt: visit.completedAt ?? null,
    ...(proof !== undefined ? { proof } : {}),
  };
}
