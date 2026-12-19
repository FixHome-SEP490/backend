import { Column, CreateDateColumn, Entity, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

export type RebookProposalStatus = 'PENDING' | 'ACCEPTED' | 'DECLINED' | 'INVALIDATED';
export type RebookProposalInvalidation = 'MANAGER_WITHDREW' | 'CASE_CLOSED';

/** B01: a manager's rebook proposal on a support case, decided by the customer before the order changes. */
@Entity('support_case_rebook_proposals')
export class SupportCaseRebookProposal {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ name: 'case_id', type: 'uuid' })
  caseId: string;

  @Column({ name: 'service_order_id', type: 'uuid' })
  serviceOrderId: string;

  @Column({ name: 'booking_id', type: 'uuid' })
  bookingId: string;

  @Column({ name: 'customer_id', type: 'uuid' })
  customerId: string;

  @Column({ name: 'previous_technician_id', type: 'uuid' })
  previousTechnicianId: string;

  @Column({ type: 'varchar', length: 16 })
  status: RebookProposalStatus;

  @Column({ type: 'int', default: 1 })
  version: number;

  @Column({ name: 'public_reason', type: 'varchar', length: 500 })
  publicReason: string;

  @Column({ name: 'proposed_by', type: 'uuid' })
  proposedBy: string;

  @Column({ name: 'proposed_at', type: 'timestamptz' })
  proposedAt: Date;

  @Column({ name: 'propose_command_id', type: 'uuid' })
  proposeCommandId: string;

  @Column({ name: 'propose_fingerprint', type: 'char', length: 64 })
  proposeFingerprint: string;

  @Column({ name: 'decided_by', type: 'uuid', nullable: true })
  decidedBy: string | null;

  @Column({ name: 'decided_at', type: 'timestamptz', nullable: true })
  decidedAt: Date | null;

  @Column({ name: 'decision_command_id', type: 'uuid', nullable: true })
  decisionCommandId: string | null;

  @Column({ name: 'decision_fingerprint', type: 'char', length: 64, nullable: true })
  decisionFingerprint: string | null;

  @Column({ name: 'decline_note', type: 'varchar', length: 500, nullable: true })
  declineNote: string | null;

  @Column({ name: 'invalidated_reason', type: 'varchar', length: 32, nullable: true })
  invalidatedReason: RebookProposalInvalidation | null;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt: Date;
}
