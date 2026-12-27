import { Column, Entity, Index } from 'typeorm';
import { BaseEntity } from '../../../database/base.entity';

export type QuoteDisputeStatus = 'OPEN' | 'REASONABLE' | 'UNREASONABLE' | 'REVISION_REQUESTED';
/** What is disputed: the first quotation, or an additional cost sent while the order is being repaired. */
export type QuoteDisputeTargetType = 'INITIAL_QUOTATION' | 'ADDITIONAL_COST';

/**
 * One dispute per quotation version (PO 24/12/2026), always on its own support case: reported by the customer before
 * deciding, by the technician after a refusal, or opened by a refusal that holds a guarantee.
 * The dispute of an additional cost (SM-03, 27/12/2026) has no quotation: it never closes the order nor touches a guarantee.
 */
@Entity('quote_disputes')
@Index('uq_quote_disputes_quotation', ['quotationId'], { unique: true })
@Index('uq_quote_disputes_additional_cost', ['additionalCostRequestId'], { unique: true })
@Index('ix_quote_disputes_case', ['supportCaseId'])
@Index('ix_quote_disputes_order', ['serviceOrderId'])
export class QuoteDispute extends BaseEntity {
  @Column({ name: 'target_type', type: 'varchar', length: 24, default: 'INITIAL_QUOTATION' }) targetType: QuoteDisputeTargetType;
  /** Set for `INITIAL_QUOTATION` only. */
  @Column({ name: 'quotation_id', type: 'uuid', nullable: true }) quotationId: string | null;
  /** Set for `ADDITIONAL_COST` only. A revised cost is another row, so this is one version of the proposal. */
  @Column({ name: 'additional_cost_request_id', type: 'uuid', nullable: true }) additionalCostRequestId: string | null;
  @Column({ name: 'service_order_id', type: 'uuid' }) serviceOrderId: string;
  @Column({ name: 'support_case_id', type: 'uuid' }) supportCaseId: string;
  @Column({ type: 'varchar', length: 24, default: 'OPEN' }) status: QuoteDisputeStatus;
  @Column({ name: 'customer_reason', type: 'varchar', length: 500, nullable: true }) customerReason: string | null;
  @Column({ name: 'technician_reason', type: 'varchar', length: 500, nullable: true }) technicianReason: string | null;
  @Column({ name: 'customer_request_id', type: 'uuid', nullable: true }) customerRequestId: string | null;
  @Column({ name: 'technician_request_id', type: 'uuid', nullable: true }) technicianRequestId: string | null;
  /** Quotation line or declared part ids. */
  @Column({ name: 'reported_item_ids', type: 'jsonb', default: () => "'[]'::jsonb" }) reportedItemIds: string[];
  @Column({ name: 'conclusion_text', type: 'varchar', length: 500, nullable: true }) conclusionText: string | null;
  @Column({ name: 'decided_at', type: 'timestamptz', nullable: true }) decidedAt: Date | null;
  @Column({ name: 'decided_by', type: 'uuid', nullable: true }) decidedBy: string | null;
  @Column({ name: 'decision_request_id', type: 'uuid', nullable: true }) decisionRequestId: string | null;
}
