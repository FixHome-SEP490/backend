// src/modules/service-orders/entities/warranty-claim.entity.ts
import { Entity, Column, ManyToOne, JoinColumn } from 'typeorm';
import { BaseEntity } from '../../../database/base.entity';
import { WarrantyClaimStatus, WarrantyCustomerPrompt } from '../../../shared/enums';
import { ServiceOrder } from './service-order.entity';
import { WarrantyCoverage } from './warranty-coverage.entity';
import { User } from '../../users/entities/user.entity';

export type WarrantyCustomerResponse = 'agreed' | 'disputed';

@Entity('warranty_claims')
export class WarrantyClaim extends BaseEntity {
  @Column({ name: 'service_order_id', type: 'uuid' })
  serviceOrderId: string;

  @ManyToOne(() => ServiceOrder, { onDelete: 'RESTRICT' })
  @JoinColumn({ name: 'service_order_id' })
  serviceOrder: ServiceOrder;

  /** Legacy: the line a claim was filed on before claims became order-level. Null for claims filed since. */
  @Column({ name: 'warranty_coverage_id', type: 'uuid', nullable: true })
  warrantyCoverageId: string | null;

  @ManyToOne(() => WarrantyCoverage, { onDelete: 'RESTRICT', nullable: true })
  @JoinColumn({ name: 'warranty_coverage_id' })
  warrantyCoverage: WarrantyCoverage | null;

  /** The warranty lines the technician found faulty at the inspection (a manager may change them); empty until then. */
  @Column({ name: 'covered_coverage_ids', type: 'uuid', array: true, nullable: true })
  coveredCoverageIds: string[] | null;

  @Column({ name: 'customer_id', type: 'uuid' })
  customerId: string;

  @ManyToOne(() => User, { onDelete: 'RESTRICT' })
  @JoinColumn({ name: 'customer_id' })
  customer: User;

  @Column({ name: 'technician_id', type: 'uuid', nullable: true })
  technicianId: string | null;

  @ManyToOne(() => User, { onDelete: 'RESTRICT' })
  @JoinColumn({ name: 'technician_id' })
  technician: User | null;

  @Column({ type: 'text' })
  description: string;

  @Column({ name: 'evidence_refs', type: 'jsonb', nullable: true })
  evidenceRefs: string[] | null;

  @Column({
    type: 'enum',
    enum: WarrantyClaimStatus,
    enumName: 'warranty_claim_status_enum',
    default: WarrantyClaimStatus.SUBMITTED,
  })
  status: WarrantyClaimStatus;

  @Column({ name: 'submitted_after_expiry', type: 'boolean', default: false })
  submittedAfterExpiry: boolean;

  @Column({ name: 'customer_response', type: 'varchar', length: 16, nullable: true })
  customerResponse: WarrantyCustomerResponse | null;

  @Column({ name: 'customer_responded_at', type: 'timestamptz', nullable: true })
  customerRespondedAt: Date | null;

  /** What the customer wrote when disputing the result. */
  @Column({ name: 'customer_response_note', type: 'text', nullable: true })
  customerResponseNote: string | null;

  @Column({ name: 'escalated_support_case_id', type: 'uuid', nullable: true })
  escalatedSupportCaseId: string | null;

  @Column({ name: 'awaiting_prompt', type: 'varchar', length: 16, nullable: true })
  awaitingPrompt: WarrantyCustomerPrompt | null;

  @Column({ name: 'declined_by_technician_id', type: 'uuid', nullable: true })
  declinedByTechnicianId: string | null;

  @Column({ name: 'decline_reason_code', type: 'varchar', length: 32, nullable: true })
  declineReasonCode: string | null;

  @Column({ name: 'decline_note', type: 'text', nullable: true })
  declineNote: string | null;

  /** The technician reported the item cannot be fixed (PO 21/12/2026); cleared when a manager hands the claim over. */
  @Column({ name: 'unfixable_reported_at', type: 'timestamptz', nullable: true })
  unfixableReportedAt: Date | null;

  @Column({ name: 'unfixable_note', type: 'text', nullable: true })
  unfixableNote: string | null;

  @Column({ name: 'unfixable_evidence_refs', type: 'text', array: true, nullable: true })
  unfixableEvidenceRefs: string[] | null;

  /** Photos or documents the technician attached to the reason for not coming (a manager reads them). */
  @Column({ name: 'decline_evidence_refs', type: 'jsonb', nullable: true })
  declineEvidenceRefs: string[] | null;

  @Column({ name: 'declined_at', type: 'timestamptz', nullable: true })
  declinedAt: Date | null;

  @Column({ name: 'final_result', type: 'varchar', length: 32, nullable: true })
  finalResult: string | null;

  @Column({ name: 'final_reason_code', type: 'varchar', length: 40, nullable: true })
  finalReasonCode: string | null;

  @Column({ name: 'sm_overrode_proposal', type: 'boolean', default: false })
  smOverrodeProposal: boolean;

  @Column({ name: 'reviewed_by_manager_id', type: 'uuid', nullable: true })
  reviewedByManagerId: string | null;

  @Column({ name: 'reviewed_at', type: 'timestamptz', nullable: true })
  reviewedAt: Date | null;

  /** When the claim started waiting for the customer; the auto-close deadline counts from here. */
  @Column({ name: 'awaiting_since', type: 'timestamptz', nullable: true })
  awaitingSince: Date | null;

  @Column({ name: 'last_reminder_at', type: 'timestamptz', nullable: true })
  lastReminderAt: Date | null;

  @Column({ name: 'no_show_flagged_at', type: 'timestamptz', nullable: true })
  noShowFlaggedAt: Date | null;

  /** When the technician was reminded to accept; the manager flag follows tech_response_hours after the claim was given. */
  @Column({ name: 'tech_reminded_at', type: 'timestamptz', nullable: true })
  techRemindedAt: Date | null;

  /** How many times a manager handed the claim to another technician. */
  @Column({ name: 'handover_count', type: 'int', default: 0 })
  handoverCount: number;

  /** A manager accepted the technician's reason: the customer picks a new session with the same technician. */
  @Column({ name: 'customer_slot_required', type: 'boolean', default: false })
  customerSlotRequired: boolean;

  /** A decline the manager still has to judge (pending), or has judged valid or invalid. */
  @Column({ name: 'decline_review', type: 'varchar', length: 12, nullable: true })
  declineReview: 'pending' | 'valid' | 'invalid' | null;

  @Column({ name: 'outcome_code', type: 'varchar', length: 12, nullable: true })
  outcomeCode: 'fixed' | 'unfixed' | 'rejected' | null;

  @Column({ name: 'refund_amount', type: 'bigint', nullable: true, transformer: { to: (v: number | null) => v, from: (v: string | null) => (v == null ? null : Number(v)) } })
  refundAmount: number | null;

  /** The session the customer chose from the technician's free calendar; null on claims made before sessions existed. */
  @Column({ name: 'preferred_date', type: 'date', nullable: true })
  preferredDate: string | null;

  @Column({ name: 'preferred_slot', type: 'varchar', length: 10, nullable: true })
  preferredSlot: 'morning' | 'afternoon' | 'evening' | null;

  @Column({ name: 'customer_reschedule_count', type: 'int', default: 0 })
  customerRescheduleCount: number;

  @Column({ name: 'submitted_at', type: 'timestamptz', default: () => 'now()' })
  submittedAt: Date;

  @Column({ name: 'resolved_at', type: 'timestamptz', nullable: true })
  resolvedAt?: Date | null;

  @Column({ name: 'resolution_notes', type: 'text', nullable: true })
  resolutionNotes?: string | null;
}
