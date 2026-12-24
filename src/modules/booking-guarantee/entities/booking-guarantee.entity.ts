import { Column, Entity, Index } from 'typeorm';
import { BaseEntity } from '../../../database/base.entity';

export const GUARANTEE_STATUSES = ['HELD', 'REVIEW_PENDING', 'APPLIED', 'RELEASED', 'RETAINED'] as const;
export type GuaranteeStatus = (typeof GUARANTEE_STATUSES)[number];

/** How much of the guarantee paid one invoice. */
export interface GuaranteeAllocation {
  invoiceId: string;
  serviceOrderId: string;
  amountVnd: number;
}

/**
 * The optional guarantee of one booking or one whole visit (PO 24/12/2026). The money left the customer's spendable
 * balance but is nobody's income while HELD or REVIEW_PENDING. It ends once: applied + released + retained = amount.
 * The database keeps that sum, one row per booking or visit, and an ended row unchanged.
 */
@Entity('booking_guarantees')
@Index('uq_booking_guarantees_booking', ['bookingId'], { unique: true })
@Index('uq_booking_guarantees_visit_group', ['visitGroupId'], { unique: true })
export class BookingGuarantee extends BaseEntity {
  @Column({ name: 'customer_id', type: 'uuid' }) customerId: string;
  /** Exactly one of the two: a solo booking, or the visit every device shares. */
  @Column({ name: 'booking_id', type: 'uuid', nullable: true }) bookingId: string | null;
  @Column({ name: 'visit_group_id', type: 'uuid', nullable: true }) visitGroupId: string | null;
  @Column({ type: 'varchar', length: 16, default: 'HELD' }) status: GuaranteeStatus;
  /** The terms agreed to; never changed by a later configuration. */
  @Column({ name: 'policy_version', type: 'varchar', length: 64 }) policyVersion: string;
  @Column({ name: 'amount_vnd', type: 'int' }) amountVnd: number;
  @Column({ name: 'technician_share_bps', type: 'int' }) technicianShareBps: number;
  @Column({ name: 'applied_vnd', type: 'int', default: 0 }) appliedVnd: number;
  @Column({ name: 'released_vnd', type: 'int', default: 0 }) releasedVnd: number;
  @Column({ name: 'retained_vnd', type: 'int', default: 0 }) retainedVnd: number;
  @Column({ name: 'technician_share_vnd', type: 'int', default: 0 }) technicianShareVnd: number;
  @Column({ name: 'platform_share_vnd', type: 'int', default: 0 }) platformShareVnd: number;
  @Column({ type: 'jsonb', default: () => "'[]'::jsonb" }) allocations: GuaranteeAllocation[];
  /** Who would earn a kept guarantee; set when a review starts. */
  @Column({ name: 'technician_id', type: 'uuid', nullable: true }) technicianId: string | null;
  @Column({ name: 'support_case_id', type: 'uuid', nullable: true }) supportCaseId: string | null;
  @Column({ name: 'reason_text', type: 'varchar', length: 500, nullable: true }) reasonText: string | null;
  @Column({ name: 'decided_by', type: 'uuid', nullable: true }) decidedBy: string | null;
  @Column({ name: 'decision_request_id', type: 'uuid', nullable: true }) decisionRequestId: string | null;
  @Column({ name: 'held_at', type: 'timestamptz' }) heldAt: Date;
  @Column({ name: 'settled_at', type: 'timestamptz', nullable: true }) settledAt: Date | null;
}
