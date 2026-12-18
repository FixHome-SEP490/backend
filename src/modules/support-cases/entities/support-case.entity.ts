import { Column, Entity, Index } from 'typeorm';
import { BaseEntity } from '../../../database/base.entity';
import { SupportCaseStatus, SupportCaseType } from '../../../shared/enums';
import {
  SUPPORT_CASE_MAX_DESCRIPTION_LENGTH,
  SUPPORT_CASE_MAX_REASON_LENGTH,
  SUPPORT_CASE_MAX_RESOLUTION_CODE_LENGTH,
  SUPPORT_CASE_MAX_RESOLUTION_REASON_LENGTH,
} from '../support-case.constants';

@Entity('support_cases')
@Index('idx_support_cases_status_created_at', ['status', 'createdAt'])
@Index('idx_support_cases_case_type_created_at', ['caseType', 'createdAt'])
@Index('idx_support_cases_service_order_id', ['serviceOrderId'])
@Index('idx_support_cases_booking_id', ['bookingId'])
@Index('idx_support_cases_assigned_manager_id', ['assignedManagerId'])
@Index('uq_support_cases_request_id', ['requestId'], { unique: true, where: 'request_id IS NOT NULL' })
export class SupportCase extends BaseEntity {
  @Column({
    name: 'case_type',
    type: 'enum',
    enum: SupportCaseType,
    enumName: 'support_case_type_enum',
  })
  caseType: SupportCaseType;

  @Column({
    type: 'enum',
    enum: SupportCaseStatus,
    enumName: 'support_case_status_enum',
    default: SupportCaseStatus.OPEN,
  })
  status: SupportCaseStatus;

  @Column({ name: 'booking_id', type: 'uuid', nullable: true })
  bookingId: string | null;

  @Column({ name: 'service_order_id', type: 'uuid', nullable: true })
  serviceOrderId: string | null;

  @Column({ name: 'customer_id', type: 'uuid', nullable: true })
  customerId: string | null;

  @Column({ name: 'technician_id', type: 'uuid', nullable: true })
  technicianId: string | null;

  @Column({ name: 'created_by_user_id', type: 'uuid', nullable: true })
  createdByUserId: string | null;

  @Column({ name: 'assigned_manager_id', type: 'uuid', nullable: true })
  assignedManagerId: string | null;

  @Column({
    type: 'varchar',
    length: SUPPORT_CASE_MAX_REASON_LENGTH,
  })
  reason: string;

  @Column({
    type: 'varchar',
    length: SUPPORT_CASE_MAX_DESCRIPTION_LENGTH,
    nullable: true,
  })
  description: string | null;

  @Column({
    name: 'resolution_code',
    type: 'varchar',
    length: SUPPORT_CASE_MAX_RESOLUTION_CODE_LENGTH,
    nullable: true,
  })
  resolutionCode: string | null;

  @Column({
    name: 'resolution_reason',
    type: 'varchar',
    length: SUPPORT_CASE_MAX_RESOLUTION_REASON_LENGTH,
    nullable: true,
  })
  resolutionReason: string | null;

  @Column({ name: 'evidence_refs', type: 'jsonb', nullable: true })
  evidenceRefs: string[] | null;

  @Column({ name: 'resolved_at', type: 'timestamptz', nullable: true })
  resolvedAt: Date | null;

  @Column({ name: 'is_urgent', type: 'boolean', default: false })
  isUrgent: boolean;

  @Column({ name: 'respond_by', type: 'timestamptz', nullable: true })
  respondBy: Date | null;

  @Column({ name: 'hold_completion', type: 'boolean', default: false })
  holdCompletion: boolean;

  @Column({ name: 'request_intent', type: 'varchar', length: 32, nullable: true })
  requestIntent: 'stop_or_replace' | null;

  @Column({ name: 'workflow_version', type: 'integer', default: 0 })
  workflowVersion: number;

  /** How a manager-opened case came in; NULL for cases opened by customers, technicians or the system. */
  @Column({ name: 'contact_source', type: 'varchar', length: 32, nullable: true })
  contactSource: 'customer_call' | 'technician_call' | 'manager_initiated' | 'other' | null;

  /** The manager's command id; a retry with the same id returns this case. */
  @Column({ name: 'request_id', type: 'uuid', nullable: true })
  requestId: string | null;

  /** B03: the one new order of a consented rebook, linked when the new technician accepts; the original serviceOrderId stays. */
  /** C06 (SM R2): the closed case this follow-up continues; null for every other case. */
  @Column({ name: 'parent_case_id', type: 'uuid', nullable: true })
  parentCaseId?: string | null;

  @Column({ name: 'rebook_service_order_id', type: 'uuid', nullable: true })
  rebookServiceOrderId?: string | null;

  @Column({ name: 'interruption_command_id', type: 'uuid', nullable: true })
  interruptionCommandId: string | null;

  @Column({ name: 'interruption_fingerprint', type: 'char', length: 64, nullable: true })
  interruptionFingerprint: string | null;

  @Column({ name: 'reason_class', type: 'varchar', length: 32, nullable: true })
  reasonClass: 'technician_skill_gap' | 'non_technician_exception' | null;

  @Column({ name: 'reason_code', type: 'varchar', length: 48, nullable: true })
  reasonCode: string | null;

  @Column({ type: 'varchar', length: 32, nullable: true })
  responsibility: 'pending_sm_review' | 'technician_fault' | 'no_technician_fault' | 'inconclusive' | null;

  @Column({ name: 'responsibility_command_id', type: 'uuid', nullable: true })
  responsibilityCommandId: string | null;

  @Column({ name: 'responsibility_actor_id', type: 'uuid', nullable: true })
  responsibilityActorId: string | null;

  @Column({ name: 'responsibility_reason', type: 'varchar', length: 2000, nullable: true })
  responsibilityReason: string | null;

  @Column({ name: 'responsibility_evidence_refs', type: 'jsonb', nullable: true })
  responsibilityEvidenceRefs: string[] | null;

  @Column({ name: 'responsibility_decided_at', type: 'timestamptz', nullable: true })
  responsibilityDecidedAt: Date | null;

  @Column({ name: 'liable_party', type: 'varchar', length: 16, nullable: true })
  liableParty: string | null;

  @Column({ name: 'amount', type: 'bigint', nullable: true, transformer: { to: (v?: number | null) => v, from: (v?: string | null) => (v == null ? null : Number(v)) } })
  amount: number | null;

  /** Verified original-gross basis, distinct from amount (customer NET). */
  @Column({ name: 'voucher_gross_refund_vnd', type: 'bigint', nullable: true,
    transformer: { to: (v?: number | null) => v, from: (v?: string | null) => (v == null ? null : Number(v)) } })
  voucherGrossRefundVnd: number | null;
}
