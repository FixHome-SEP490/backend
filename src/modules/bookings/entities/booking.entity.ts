// src/modules/bookings/entities/booking.entity.ts
import {
  Entity,
  Column,
  ManyToOne,
  JoinColumn,
  OneToMany,
  Index,
} from 'typeorm';
import { BaseEntity } from '../../../database/base.entity';
import { User } from '../../users/entities/user.entity';
import { Service } from '../../services/entities/service.entity';
import { Address } from '../../users/entities/address.entity';
import { BookingStatus, ServicePricingMode, UrgencyLevel } from '../../../shared/enums';
import { BookingMedia } from './booking-media.entity';
import { BookingInvitation } from './booking-invitation.entity';
import type { AiBookingSummary } from '../../ai-diagnosis/ai-chat-summary';
import type { CatalogV2DeviceAttributes } from '../../../database/catalog-v2/catalog-v2-device-attributes';
import type { InspectionFeeTerms } from '../../finance/inspection-fee-terms';
import type { CatalogV2BookingPricingSnapshot } from '../../../database/catalog-v2/catalog-v2-pricing-binding';
import { tidyAddressText } from '../../../shared/utils/address-text';

@Entity('bookings')
@Index('ix_bookings_customer', ['customerId', 'createdAt'])
@Index('ix_bookings_status', ['status'])
export class Booking extends BaseEntity {
  @Column({ name: 'customer_id', type: 'uuid' })
  customerId: string;

  @ManyToOne(() => User, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'customer_id' })
  customer: User;

  @Column({ name: 'service_id', type: 'uuid' })
  serviceId: string;

  @ManyToOne(() => Service, { onDelete: 'RESTRICT' })
  @JoinColumn({ name: 'service_id' })
  service: Service;

  @Column({ name: 'address_id', type: 'uuid', nullable: true })
  addressId?: string | null;

  @ManyToOne(() => Address, { onDelete: 'SET NULL', nullable: true })
  @JoinColumn({ name: 'address_id' })
  address?: Address | null;

  // Spec v1.4: Address snapshot so history doesn't change if customer edits address book
  // Read back tidied (no postcode, country or repeated ward), PO 12/10/2026; stored text is left as saved.
  @Column({
    name: 'address_text_snapshot',
    type: 'text',
    nullable: true,
    transformer: { to: (value?: string | null) => value, from: (value: string | null) => (value == null ? value : tidyAddressText(value)) },
  })
  addressTextSnapshot?: string | null;

  @Column({ name: 'province_snapshot', type: 'varchar', length: 100, nullable: true })
  provinceSnapshot?: string | null;

  @Column({ name: 'district_snapshot', type: 'varchar', length: 100, nullable: true })
  districtSnapshot?: string | null;

  @Column({ name: 'province_name_snapshot', type: 'varchar', length: 100, nullable: true })
  provinceNameSnapshot?: string | null;

  @Column({ name: 'district_name_snapshot', type: 'varchar', length: 100, nullable: true })
  districtNameSnapshot?: string | null;

  @Column({ name: 'service_name_snapshot', type: 'varchar', length: 255, nullable: true })
  serviceNameSnapshot?: string | null;

  @Column({ name: 'latitude_snapshot', type: 'decimal', precision: 10, scale: 7, nullable: true })
  latitudeSnapshot?: number | null;

  @Column({ name: 'longitude_snapshot', type: 'decimal', precision: 10, scale: 7, nullable: true })
  longitudeSnapshot?: number | null;

  @Column({ type: 'text' })
  description: string;

  // Spec v1.4: Customer chooses preferred time window (start + end), not exact arrival minute
  @Column({ name: 'preferred_start_at', type: 'timestamptz', nullable: true })
  preferredStartAt?: Date | null;

  @Column({ name: 'preferred_end_at', type: 'timestamptz', nullable: true })
  preferredEndAt?: Date | null;

  @Column({
    name: 'pricing_mode_snapshot',
    type: 'enum',
    enum: ServicePricingMode,
    nullable: true,
  })
  pricingModeSnapshot?: ServicePricingMode | null;

  @Column({
    name: 'fixed_unit_price_snapshot',
    type: 'numeric',
    precision: 12,
    scale: 2,
    nullable: true,
  })
  fixedUnitPriceSnapshot?: number | null;

  @Column({ type: 'int', default: 1 })
  quantity: number;

  @Column({ name: 'scope_snapshot', type: 'text', nullable: true })
  scopeSnapshot?: string | null;

  @Column({
    type: 'enum',
    enum: UrgencyLevel,
    default: UrgencyLevel.MEDIUM,
  })
  urgency: UrgencyLevel;

  /** scheduled = one morning/afternoon/evening arrival session; urgent = come now. Not repair duration. */
  @Column({ name: 'booking_mode', type: 'varchar', length: 16, default: 'scheduled' })
  bookingMode: 'scheduled' | 'urgent';

  @Column({ name: 'slot', type: 'varchar', length: 16, nullable: true })
  slot?: 'morning' | 'afternoon' | 'evening' | null;

  /** Free note for the technician, apart from the problem description. */
  @Column({ name: 'customer_note', type: 'text', nullable: true })
  customerNote?: string | null;

  /** Customer-reported facts frozen at booking time; never a source of price binding. */
  @Column({ name: 'device_attributes_snapshot', type: 'jsonb', nullable: true })
  deviceAttributesSnapshot?: CatalogV2DeviceAttributes | null;

  /** Server-resolved variant identity, approved S/scope or nonbinding inspection basis. */
  @Column({ name: 'catalog_v2_pricing_snapshot', type: 'jsonb', nullable: true })
  catalogV2PricingSnapshot?: CatalogV2BookingPricingSnapshot | null;

  /** Inspection fee policy the customer agreed to when booking; immutable (DB trigger). Null: no fee. */
  @Column({ name: 'inspection_fee_terms', type: 'jsonb', nullable: true })
  inspectionFeeTerms?: InspectionFeeTerms | null;

  /** Set when this booking is one device of a VisitGroup (PO 04/11/2026, up to five devices in one visit). */
  @Column({ name: 'visit_group_id', type: 'uuid', nullable: true })
  visitGroupId?: string | null;

  /** Times the customer moved the arrival session; one move per booking (PO 21/10/2026). */
  @Column({ name: 'reschedule_count', type: 'int', default: 0 })
  rescheduleCount: number;

  @Column({
    type: 'enum',
    enum: BookingStatus,
    default: BookingStatus.SUBMITTED,
  })
  status: BookingStatus;

  /**
   * Frozen copy of the customer's conversation with the assistant when the
   * booking was made from one. Advisory only; the technician reads it in the
   * first chat message after accepting.
   */
  @Column({ name: 'ai_summary', type: 'jsonb', nullable: true })
  aiSummary?: AiBookingSummary | null;

  @OneToMany(() => BookingMedia, (m) => m.booking)
  media: BookingMedia[];

  @OneToMany(() => BookingInvitation, (inv) => inv.booking)
  invitations: BookingInvitation[];
}

