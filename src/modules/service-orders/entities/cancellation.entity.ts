// src/modules/service-orders/entities/cancellation.entity.ts
import { Entity, Column } from 'typeorm';
import { BaseEntity } from '../../../database/base.entity';
import { CancelActor, CompensationStatus } from '../../../shared/enums';

@Entity('cancellations')
export class Cancellation extends BaseEntity {
  @Column({ name: 'service_order_id', type: 'uuid' })
  serviceOrderId: string;

  @Column({ type: 'enum', enum: CancelActor })
  actor: CancelActor;

  @Column({ name: 'actor_user_id', type: 'uuid' })
  actorUserId: string;

  @Column({ type: 'text' })
  reason: string;

  @Column({ name: 'state_at_cancel', type: 'varchar' })
  stateAtCancel: string;

  @Column({ name: 'strike_applied', type: 'boolean', default: false })
  strikeApplied: boolean;

  @Column({
    name: 'compensation_status',
    type: 'enum',
    enum: CompensationStatus,
    default: CompensationStatus.NOT_ELIGIBLE,
  })
  compensationStatus: CompensationStatus;

  /** The assignment that held the order when it was cancelled; null on rows written before it was recorded. */
  @Column({ name: 'technician_assignment_id', type: 'uuid', nullable: true })
  technicianAssignmentId?: string | null;

  /**
   * True when the writer recorded who held the order at that moment, so a null `technicianAssignmentId` means no
   * technician held it. False on older rows (and writers that do not record it): unknown, never guessed (L02).
   */
  @Column({ name: 'assignment_recorded', type: 'boolean', default: false })
  assignmentRecorded: boolean;

  @Column({ name: 'reviewed_by_user_id', type: 'uuid', nullable: true })
  reviewedByUserId?: string | null;
}
