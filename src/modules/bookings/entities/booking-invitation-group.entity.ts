import { Column, Entity, Index, JoinColumn, ManyToOne, OneToMany } from 'typeorm';
import { BaseEntity } from '../../../database/base.entity';
import { Booking } from './booking.entity';
import { BookingInvitation } from './booking-invitation.entity';

@Entity('booking_invitation_groups')
@Index('ix_booking_invitation_groups_booking', ['bookingId'])
export class BookingInvitationGroup extends BaseEntity {
  @Column({ name: 'booking_id', type: 'uuid' })
  bookingId: string;

  @ManyToOne(() => Booking, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'booking_id' })
  booking: Booking;

  @Column({ name: 'extension_used_at', type: 'timestamptz', nullable: true })
  extensionUsedAt?: Date | null;

  /**
   * R442: set in the same transaction that closes the booking because every
   * candidate of this round declined, expired or became ineligible. A CLOSED
   * booking without this marker is legacy/unknown and never treated as a
   * verified exhaustion.
   */
  @Column({ name: 'exhausted_at', type: 'timestamptz', nullable: true })
  exhaustedAt?: Date | null;

  @OneToMany(() => BookingInvitation, (invitation) => invitation.group)
  invitations: BookingInvitation[];
}
