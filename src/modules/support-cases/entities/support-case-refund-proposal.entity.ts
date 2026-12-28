import { Column, CreateDateColumn, Entity, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

export const REFUND_PROPOSAL_STATUSES = ['PENDING', 'EXECUTED', 'REJECTED', 'WITHDRAWN', 'EXPIRED', 'FAILED'] as const;
export type RefundProposalStatus = (typeof REFUND_PROPOSAL_STATUSES)[number];

/** bigint VND read back as a number (every amount here is far below 2^53). */
const vnd = { to: (value: number | null) => value, from: (value: string | null) => (value === null ? null : Number(value)) };

/** D3: a service manager's wallet refund proposal on a support case, decided by another service manager. */
@Entity('support_case_refund_proposals')
export class SupportCaseRefundProposal {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ name: 'case_id', type: 'uuid' }) caseId: string;
  @Column({ name: 'service_order_id', type: 'uuid' }) serviceOrderId: string;
  @Column({ name: 'invoice_id', type: 'uuid' }) invoiceId: string;
  @Column({ name: 'customer_id', type: 'uuid' }) customerId: string;
  @Column({ type: 'varchar', length: 16 }) status: RefundProposalStatus;
  @Column({ name: 'amount_vnd', type: 'bigint', transformer: vnd }) amountVnd: number;
  @Column({ name: 'gross_refund_vnd', type: 'bigint', nullable: true, transformer: vnd }) grossRefundVnd: number | null;
  @Column({ type: 'boolean', default: false }) funded: boolean;
  @Column({ name: 'liable_party', type: 'varchar', length: 16 }) liableParty: string;
  @Column({ type: 'varchar', length: 2000 }) reason: string;
  @Column({ name: 'evidence_refs', type: 'jsonb', nullable: true }) evidenceRefs: string[] | null;
  @Column({ name: 'invoice_grand_total_vnd', type: 'bigint', transformer: vnd }) invoiceGrandTotalVnd: number;
  @Column({ name: 'refunded_before_vnd', type: 'bigint', transformer: vnd }) refundedBeforeVnd: number;
  @Column({ name: 'case_workflow_version', type: 'int' }) caseWorkflowVersion: number;
  @Column({ name: 'proposed_by', type: 'uuid' }) proposedBy: string;
  @Column({ name: 'proposed_at', type: 'timestamptz', default: () => 'now()' }) proposedAt: Date;
  @Column({ name: 'propose_command_id', type: 'uuid' }) proposeCommandId: string;
  @Column({ name: 'propose_fingerprint', type: 'char', length: 64 }) proposeFingerprint: string;
  @Column({ name: 'expires_at', type: 'timestamptz' }) expiresAt: Date;
  @Column({ name: 'decided_by', type: 'uuid', nullable: true }) decidedBy: string | null;
  @Column({ name: 'decided_at', type: 'timestamptz', nullable: true }) decidedAt: Date | null;
  @Column({ name: 'decision_command_id', type: 'uuid', nullable: true }) decisionCommandId: string | null;
  @Column({ name: 'decision_fingerprint', type: 'char', length: 64, nullable: true }) decisionFingerprint: string | null;
  @Column({ name: 'decision_note', type: 'varchar', length: 500, nullable: true }) decisionNote: string | null;
  @Column({ name: 'failure_code', type: 'varchar', length: 64, nullable: true }) failureCode: string | null;
  @Column({ name: 'customer_wallet_transaction_id', type: 'uuid', nullable: true }) customerWalletTransactionId: string | null;
  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' }) createdAt: Date;
  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' }) updatedAt: Date;
}
