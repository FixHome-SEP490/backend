import { Column, Entity, Index } from 'typeorm';
import { BaseEntity } from '../../../database/base.entity';
import { CheckInResult } from '../../../shared/enums';

/** GPS arrival check-in attempt recorded for a warranty visit. */
@Entity('warranty_visit_check_ins')
@Index('ix_warranty_visit_check_ins_visit_checked', ['warrantyVisitId', 'checkedInAt'])
export class WarrantyVisitCheckIn extends BaseEntity {
  @Column({ name: 'warranty_visit_id', type: 'uuid' })
  warrantyVisitId: string;

  @Column({ name: 'technician_id', type: 'uuid' })
  technicianId: string;

  @Column({ type: 'decimal', precision: 10, scale: 7 })
  lat: number;

  @Column({ type: 'decimal', precision: 10, scale: 7 })
  lng: number;

  @Column({ name: 'accuracy_meters', type: 'decimal', precision: 8, scale: 2 })
  accuracyMeters: number;

  @Column({ name: 'distance_meters', type: 'decimal', precision: 10, scale: 2, nullable: true })
  distanceMeters?: number | null;

  @Column({ type: 'enum', enum: CheckInResult, enumName: 'check_in_result_enum' })
  result: CheckInResult;

  @Column({ name: 'checked_in_at', type: 'timestamptz', default: () => 'now()' })
  checkedInAt: Date;

  @Column({ name: 'device_info', type: 'jsonb', nullable: true })
  deviceInfo?: Record<string, unknown> | null;
}
