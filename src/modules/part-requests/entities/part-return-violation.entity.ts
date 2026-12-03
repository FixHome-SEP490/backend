import { Column, Entity, Index } from 'typeorm';
import { BaseEntity } from '../../../database/base.entity';

export type PartReturnViolationStatus = 'OPEN' | 'RESOLVED' | 'WAIVED';
export type PartReturnViolationResolutionType = 'RETURNED' | 'COMPENSATED_EXTERNAL' | 'WRITTEN_OFF';

@Entity('part_return_violations')
@Index('ix_part_return_violations_tech_status', ['technicianId', 'status'])
export class PartReturnViolation extends BaseEntity {
  @Column({ name: 'custody_id', type: 'uuid' }) custodyId: string;
  @Column({ name: 'service_order_id', type: 'uuid' }) serviceOrderId: string;
  @Column({ name: 'part_request_id', type: 'uuid' }) partRequestId: string;
  @Column({ name: 'warehouse_id', type: 'uuid', nullable: true }) warehouseId: string | null;
  @Column({ name: 'technician_id', type: 'uuid' }) technicianId: string;
  @Column({ name: 'part_name_snapshot', type: 'varchar', length: 255 }) partNameSnapshot: string;
  @Column({ name: 'outstanding_qty_snapshot', type: 'int' }) outstandingQtySnapshot: number;
  @Column({ name: 'due_at', type: 'timestamptz' }) dueAt: Date;
  @Column({ type: 'varchar', length: 24, default: 'OPEN' }) status: PartReturnViolationStatus;
  @Column({ name: 'resolution_type', type: 'varchar', length: 32, nullable: true }) resolutionType: PartReturnViolationResolutionType | null;
  @Column({ name: 'resolved_at', type: 'timestamptz', nullable: true }) resolvedAt: Date | null;
  @Column({ name: 'resolved_by_user_id', type: 'uuid', nullable: true }) resolvedByUserId: string | null;
  @Column({ name: 'resolution_reason', type: 'text', nullable: true }) resolutionReason: string | null;
  @Column({ name: 'evidence_urls', type: 'jsonb', default: () => "'[]'::jsonb" }) evidenceUrls: string[];
}
