// src/modules/service-orders/entities/warranty-visit.entity.ts
import { Column, Entity, Index, JoinColumn, ManyToOne } from 'typeorm';
import { BaseEntity } from '../../../database/base.entity';
import { PartSealStatus, WarrantyInspectionResult, WarrantyVisitStatus } from '../../../shared/enums';
import { WarrantyClaim } from './warranty-claim.entity';

const nullableNumberTransformer = {
  to: (v?: number | null) => v,
  from: (v?: string | number | null) => (v == null ? null : Number(v)),
};

@Entity('warranty_visits')
@Index('idx_warranty_visits_claim_status', ['warrantyClaimId', 'status'])
export class WarrantyVisit extends BaseEntity {
  @Column({ name: 'warranty_claim_id', type: 'uuid' })
  warrantyClaimId: string;

  @ManyToOne(() => WarrantyClaim, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'warranty_claim_id' })
  warrantyClaim: WarrantyClaim;

  @Column({ name: 'technician_id', type: 'uuid' })
  technicianId: string;

  @Column({
    type: 'enum',
    enum: WarrantyVisitStatus,
    enumName: 'warranty_visit_status_enum',
    default: WarrantyVisitStatus.SCHEDULED,
  })
  status: WarrantyVisitStatus;

  @Column({ name: 'scheduled_at', type: 'timestamptz', nullable: true })
  scheduledAt: Date | null;

  @Column({ name: 'checked_in_at', type: 'timestamptz', nullable: true })
  checkedInAt: Date | null;

  @Column({ name: 'check_in_lat', type: 'decimal', precision: 10, scale: 7, nullable: true })
  checkInLat: string | null;

  @Column({ name: 'check_in_lng', type: 'decimal', precision: 10, scale: 7, nullable: true })
  checkInLng: string | null;

  @Column({
    name: 'proposed_result',
    type: 'enum',
    enum: WarrantyInspectionResult,
    enumName: 'warranty_inspection_result_enum',
    nullable: true,
  })
  proposedResult: WarrantyInspectionResult | null;

  @Column({ name: 'not_covered_reason_code', type: 'varchar', length: 40, nullable: true })
  notCoveredReasonCode: string | null;

  @Column({ type: 'text', nullable: true })
  findings: string | null;

  @Column({ name: 'evidence_refs', type: 'jsonb', nullable: true })
  evidenceRefs: string[] | null;

  /** Invoice lines of the original job the technician says are faulty (part fault only). */
  @Column({ name: 'faulty_invoice_item_ids', type: 'jsonb', nullable: true })
  faultyInvoiceItemIds: string[] | null;

  /** How many of each faulty line are faulty (line id → count); null means the whole line. */
  @Column({ name: 'faulty_quantities', type: 'jsonb', nullable: true })
  faultyQuantities: Record<string, number> | null;

  /** covered_part: the part records of the original job the technician says are faulty; each must be replaced before the re-service is reported done. */
  @Column({ name: 'faulty_part_ids', type: 'jsonb', nullable: true })
  faultyPartIds: string[] | null;

  /** Reason and photos for each warranty line (labour) and each faulty part named at the visit; null on visits before PO 23/12/2026. */
  @Column({ name: 'line_findings', type: 'jsonb', nullable: true })
  lineFindings: Array<{ kind: 'labor' | 'part'; id: string; reason: string; evidenceRefs: string[] }> | null;

  /** What was done again for each faulty labour line (reason of the conclusion → remedy), with its photos; null before PO 23/12/2026. */
  @Column({ name: 'line_completions', type: 'jsonb', nullable: true })
  lineCompletions: Array<{ id: string; notes: string; evidenceRefs: string[] }> | null;

  /** Seal and serial seen at the warranty visit for each part installed on the original job. */
  @Column({ name: 'part_checks', type: 'jsonb', nullable: true })
  partChecks: Array<{ declarationId: string; sealStatus: PartSealStatus; observedSerial: string | null; serialMatches: boolean | null; photoRef: string }> | null;

  @Column({ name: 're_service_notes', type: 'text', nullable: true })
  reServiceNotes: string | null;

  @Column({ name: 're_service_evidence_refs', type: 'jsonb', nullable: true })
  reServiceEvidenceRefs: string[] | null;

  @Column({ name: 'completed_at', type: 'timestamptz', nullable: true })
  completedAt: Date | null;

  @Column({ name: 'proof_required', type: 'boolean', default: false })
  proofRequired: boolean;

  @Column({ name: 'en_route_at', type: 'timestamptz', nullable: true })
  enRouteAt: Date | null;

  @Column({ name: 'last_lat', type: 'decimal', precision: 10, scale: 7, nullable: true, transformer: nullableNumberTransformer })
  lastLat: number | null;

  @Column({ name: 'last_lng', type: 'decimal', precision: 10, scale: 7, nullable: true, transformer: nullableNumberTransformer })
  lastLng: number | null;

  @Column({ name: 'location_updated_at', type: 'timestamptz', nullable: true })
  locationUpdatedAt: Date | null;

  @Column({ name: 'arrival_verified_at', type: 'timestamptz', nullable: true })
  arrivalVerifiedAt: Date | null;

  @Column({ name: 'face_cleared_at', type: 'timestamptz', nullable: true })
  faceClearedAt: Date | null;

  @Column({ name: 'complete_lat', type: 'decimal', precision: 10, scale: 7, nullable: true, transformer: nullableNumberTransformer })
  completeLat: number | null;

  @Column({ name: 'complete_lng', type: 'decimal', precision: 10, scale: 7, nullable: true, transformer: nullableNumberTransformer })
  completeLng: number | null;

  @Column({ name: 'complete_distance_meters', type: 'decimal', precision: 10, scale: 2, nullable: true, transformer: nullableNumberTransformer })
  completeDistanceMeters: number | null;
}
