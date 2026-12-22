// src/modules/service-orders/entities/service-order.entity.ts
import {
  Entity,
  Column,
  Index,
  Unique,
} from 'typeorm';
import { BaseEntity } from '../../../database/base.entity';
import { ServiceOrderStatus, PaymentStatus } from '../../../shared/enums';

@Entity('service_orders')
@Unique('uq_order_booking', ['bookingId'])
@Index('ix_order_status_created', ['status', 'createdAt'])
export class ServiceOrder extends BaseEntity {
  @Column({ name: 'booking_id', type: 'uuid' })
  bookingId: string;

  @Column({ type: 'varchar' })
  code: string;

  @Column({
    type: 'enum',
    enum: ServiceOrderStatus,
    default: ServiceOrderStatus.ACCEPTED,
  })
  status: ServiceOrderStatus;

  @Column({ name: 'scheduled_at', type: 'timestamptz', nullable: true })
  scheduledAt?: Date | null;

  /** BRX-063: when the "you have not set out" warning was sent; null until then. */
  @Column({ name: 'departure_warned_at', type: 'timestamptz', nullable: true })
  departureWarnedAt?: Date | null;

  /** PO 31/10/2026: the technician told the customer this order will start late; the customer's answer follows. */
  @Column({ name: 'delay_notice_minutes', type: 'int', nullable: true })
  delayNoticeMinutes?: number | null;

  @Column({ name: 'delay_noticed_at', type: 'timestamptz', nullable: true })
  delayNoticedAt?: Date | null;

  @Column({ name: 'delay_decision', type: 'varchar', length: 8, nullable: true })
  delayDecision?: 'wait' | 'switch' | 'cancel' | null;

  /** The customer agreed to wait until this time, for this assignment only; another technician does not inherit it. */
  @Column({ name: 'delay_wait_until', type: 'timestamptz', nullable: true })
  delayWaitUntil?: Date | null;

  @Column({ name: 'delay_wait_assignment_id', type: 'uuid', nullable: true })
  delayWaitAssignmentId?: string | null;

  /** Why the technician reported (one of DELAY_REASON_CODES), the job they are still on, and the support case the manager reads. */
  @Column({ name: 'delay_reason_code', type: 'varchar', length: 32, nullable: true })
  delayReasonCode?: string | null;

  @Column({ name: 'delay_current_order_id', type: 'uuid', nullable: true })
  delayCurrentOrderId?: string | null;

  @Column({ name: 'delay_support_case_id', type: 'uuid', nullable: true })
  delaySupportCaseId?: string | null;

  @Column({ name: 'started_at', type: 'timestamptz', nullable: true })
  startedAt?: Date | null;

  @Column({ name: 'completion_requested_at', type: 'timestamptz', nullable: true })
  completionRequestedAt?: Date | null;

  /** The customer asked the technician to update the declared parts before paying; the handover is reopened. */
  @Column({ name: 'handover_update_requested_at', type: 'timestamptz', nullable: true })
  handoverUpdateRequestedAt?: Date | null;

  @Column({ name: 'handover_update_note', type: 'text', nullable: true })
  handoverUpdateNote?: string | null;

  @Column({ name: 'completion_note', type: 'text', nullable: true })
  completionNote?: string | null;

  @Column({ name: 'completed_at', type: 'timestamptz', nullable: true })
  completedAt?: Date | null;

  @Column({ name: 'cancelled_at', type: 'timestamptz', nullable: true })
  cancelledAt?: Date | null;

  @Column({ name: 'labor_total', type: 'bigint', default: 0 })
  laborTotal: number;

  @Column({ name: 'parts_total', type: 'bigint', default: 0 })
  partsTotal: number;

  @Column({ name: 'grand_total', type: 'bigint', default: 0 })
  grandTotal: number;

  /** Legacy (before 21/12/2026): what the customer says they paid the technician directly for parts. Never billed. */
  @Column({ name: 'customer_reported_parts_paid_vnd', type: 'bigint', nullable: true, transformer: { to: (v?: number | null) => v, from: (v?: string | number | null) => (v == null ? null : Number(v)) } })
  customerReportedPartsPaidVnd?: number | null;

  @Column({
    name: 'payment_status',
    type: 'enum',
    enum: PaymentStatus,
    default: PaymentStatus.UNPAID,
  })
  paymentStatus: PaymentStatus;

  // Live GPS ping from the technician while EN_ROUTE (map tracking, not arrival check-in)
  @Column({ name: 'technician_last_lat', type: 'decimal', precision: 10, scale: 7, nullable: true })
  technicianLastLat?: number | null;

  @Column({ name: 'technician_last_lng', type: 'decimal', precision: 10, scale: 7, nullable: true })
  technicianLastLng?: number | null;

  /** Labor warranty fixed when the technician was assigned; used for fixed-price jobs (PO 10/10/2026). */
  @Column({ name: 'labor_warranty_days', type: 'int', nullable: true })
  laborWarrantyDays?: number | null;

  @Column({ name: 'technician_location_updated_at', type: 'timestamptz', nullable: true })
  technicianLocationUpdatedAt?: Date | null;

  // PO 14/12/2026: ETA and planned route for the customer's map, refreshed from the technician's pings.
  @Column({ name: 'eta_seconds', type: 'int', nullable: true })
  etaSeconds?: number | null;

  @Column({ name: 'eta_distance_meters', type: 'int', nullable: true })
  etaDistanceMeters?: number | null;

  /** 'maptiler' (MapTiler Directions) or 'estimate' (straight line, used when MapTiler is unavailable). */
  @Column({ name: 'eta_source', type: 'varchar', length: 16, nullable: true })
  etaSource?: 'maptiler' | 'estimate' | null;

  @Column({ name: 'eta_updated_at', type: 'timestamptz', nullable: true })
  etaUpdatedAt?: Date | null;

  /** Planned route as a precision-6 encoded polyline; null when only an estimate exists. */
  @Column({ name: 'route_geometry', type: 'text', nullable: true })
  routeGeometry?: string | null;

  /** Fixed at the valid check-in: the distance driven and the time from setting out. */
  @Column({ name: 'travel_distance_meters', type: 'int', nullable: true })
  travelDistanceMeters?: number | null;

  @Column({ name: 'travel_duration_seconds', type: 'int', nullable: true })
  travelDurationSeconds?: number | null;

  @Column({ name: 'nearby_notified_at', type: 'timestamptz', nullable: true })
  nearbyNotifiedAt?: Date | null;

  @Column({ name: 'checkin_reminded_at', type: 'timestamptz', nullable: true })
  checkinRemindedAt?: Date | null;
}
