import { Column, Entity, Index } from 'typeorm';
import { BaseEntity } from '../../../database/base.entity';

export type PartReturnRequestStatus = 'PENDING' | 'ACCEPTED' | 'PARTIALLY_ACCEPTED' | 'REJECTED';
export type PartReturnConditionType = 'GOOD' | 'SCRATCHED' | 'DAMAGED';

@Entity('part_return_requests')
@Index('uq_part_return_requests_idem', ['technicianId', 'idempotencyKey'], { unique: true })
@Index('ix_part_return_requests_custody_status', ['custodyId', 'status'])
@Index('ix_part_return_requests_wh_status', ['warehouseId', 'status'])
@Index('ix_part_return_requests_tech_created', ['technicianId', 'createdAt'])
export class PartReturnRequest extends BaseEntity {
  @Column({ name: 'custody_id', type: 'uuid' }) custodyId: string;
  @Column({ name: 'service_order_id', type: 'uuid' }) serviceOrderId: string;
  @Column({ name: 'part_request_id', type: 'uuid' }) partRequestId: string;
  @Column({ name: 'part_request_item_id', type: 'uuid' }) partRequestItemId: string;
  @Column({ name: 'warehouse_id', type: 'uuid', nullable: true }) warehouseId: string | null;
  @Column({ name: 'technician_id', type: 'uuid' }) technicianId: string;
  @Column({ name: 'part_name_snapshot', type: 'varchar', length: 255 }) partNameSnapshot: string;

  @Column({ name: 'issued_qty', type: 'int' }) issuedQty: number;
  @Column({ name: 'used_qty', type: 'int' }) usedQty: number;
  @Column({ name: 'return_due_qty', type: 'int' }) returnDueQty: number;
  @Column({ name: 'declared_qty', type: 'int' }) declaredQty: number;
  @Column({ name: 'accepted_qty', type: 'int', default: 0 }) acceptedQty: number;
  @Column({ name: 'rejected_qty', type: 'int', default: 0 }) rejectedQty: number;

  @Column({ type: 'varchar', length: 24, default: 'PENDING' }) status: PartReturnRequestStatus;
  @Column({ type: 'varchar', length: 32, nullable: true }) condition: PartReturnConditionType | null;
  @Column({ name: 'rejection_reason', type: 'text', nullable: true }) rejectionReason: string | null;
  @Column({ name: 'technician_note', type: 'text', nullable: true }) technicianNote: string | null;
  @Column({ name: 'review_note', type: 'text', nullable: true }) reviewNote: string | null;
  @Column({ name: 'evidence_urls', type: 'jsonb', default: () => "'[]'::jsonb" }) evidenceUrls: string[];
  @Column({ name: 'reviewed_by_user_id', type: 'uuid', nullable: true }) reviewedByUserId: string | null;
  @Column({ name: 'reviewed_at', type: 'timestamptz', nullable: true }) reviewedAt: Date | null;
  @Column({ name: 'idempotency_key', type: 'varchar', length: 128 }) idempotencyKey: string;
}
