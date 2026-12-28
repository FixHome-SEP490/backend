import { Column, CreateDateColumn, Entity, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';
import type { AssistedQuote } from '../assisted-booking-quote';

export const ASSISTED_DRAFT_STATUSES = ['PENDING', 'ACCEPTED', 'DECLINED', 'WITHDRAWN', 'EXPIRED', 'INVALIDATED'] as const;
export type AssistedDraftStatus = (typeof ASSISTED_DRAFT_STATUSES)[number];

/** D2 (SM UAT closure 23/12/2026): a booking request a service manager prepared for the customer of a support case. */
@Entity('assisted_booking_drafts')
export class AssistedBookingDraft {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ name: 'case_id', type: 'uuid' }) caseId: string;
  @Column({ name: 'customer_id', type: 'uuid' }) customerId: string;
  @Column({ name: 'proposed_by', type: 'uuid' }) proposedBy: string;
  @Column({ type: 'varchar', length: 16 }) status: AssistedDraftStatus;
  @Column({ type: 'int', default: 1 }) version: number;
  @Column({ type: 'varchar', length: 16 }) kind: 'booking' | 'visit_group';
  /** The parsed request exactly as the customer's accept submits it: `{kind, data}`. */
  @Column({ type: 'jsonb' }) request: { kind: 'booking' | 'visit_group'; data: Record<string, unknown> };
  /** What the service manager saw when preparing; the accept recomputes it. */
  @Column({ type: 'jsonb' }) quote: AssistedQuote;
  @Column({ name: 'quote_fingerprint', type: 'char', length: 64 }) quoteFingerprint: string;
  @Column({ name: 'context_note', type: 'varchar', length: 500, nullable: true }) contextNote: string | null;
  @Column({ name: 'propose_command_id', type: 'uuid' }) proposeCommandId: string;
  @Column({ name: 'propose_fingerprint', type: 'char', length: 64 }) proposeFingerprint: string;
  @Column({ name: 'revise_command_id', type: 'uuid', nullable: true }) reviseCommandId: string | null;
  @Column({ name: 'revise_fingerprint', type: 'char', length: 64, nullable: true }) reviseFingerprint: string | null;
  @Column({ name: 'expires_at', type: 'timestamptz' }) expiresAt: Date;
  @Column({ name: 'decided_by', type: 'uuid', nullable: true }) decidedBy: string | null;
  @Column({ name: 'decided_at', type: 'timestamptz', nullable: true }) decidedAt: Date | null;
  @Column({ name: 'decision_operation_key', type: 'uuid', nullable: true }) decisionOperationKey: string | null;
  @Column({ name: 'decision_fingerprint', type: 'char', length: 64, nullable: true }) decisionFingerprint: string | null;
  @Column({ name: 'decline_note', type: 'varchar', length: 500, nullable: true }) declineNote: string | null;
  @Column({ name: 'invalidated_reason', type: 'varchar', length: 32, nullable: true }) invalidatedReason: string | null;
  @Column({ name: 'booking_id', type: 'uuid', nullable: true }) bookingId: string | null;
  @Column({ name: 'visit_group_id', type: 'uuid', nullable: true }) visitGroupId: string | null;
  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' }) createdAt: Date;
  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' }) updatedAt: Date;
}
