import { EntityManager, In } from 'typeorm';
import { Booking } from '../bookings/entities/booking.entity';
import { BookingInvitation } from '../bookings/entities/booking-invitation.entity';
import { BookingStatus, InvitationStatus } from '../../shared/enums';
import type { ServiceOrder } from './entities/service-order.entity';
import type { TechnicianAssignment } from './entities/technician-assignment.entity';

/**
 * A booking has at most one ServiceOrder, so once that order is cancelled the
 * booking is over too. Every path that cancels an order must call this, or the
 * booking stays MATCHED: the customer cannot cancel it and the next invited
 * technician is told someone already took it.
 */
export async function closeBookingForCancelledOrder(manager: EntityManager, bookingId: string): Promise<void> {
  await manager.update(Booking, bookingId, { status: BookingStatus.CANCELLED });
  await manager.update(
    BookingInvitation,
    { bookingId, status: In([InvitationStatus.PENDING, InvitationStatus.STANDBY]) },
    { status: InvitationStatus.CANCELLED, respondedAt: new Date() },
  );
}

/**
 * BRX-063: when the "you have not set out" warning is due. The appointment
 * time is the start of the customer's window (or the order's scheduled time),
 * never earlier than the technician's acceptance, plus the grace minutes.
 */
export function departureWarningDue(
  windowStart: Date | null | undefined,
  scheduledAt: Date | null | undefined,
  acceptedAt: Date,
  graceMinutes: number,
): Date | null {
  const start = windowStart ?? scheduledAt;
  if (!start) return null;
  const from = Math.max(new Date(start).getTime(), new Date(acceptedAt).getTime());
  return new Date(from + graceMinutes * 60_000);
}

/**
 * When the wait the customer is agreeing to ends. The notice says the order starts N minutes late, so
 * it counts from the appointment, not from the tap: answering again or later never extends it.
 */
export function delayWaitDeadline(windowStart: Date | null | undefined, scheduledAt: Date | null | undefined, delayMinutes: number | null | undefined): Date | null {
  const start = windowStart ?? scheduledAt;
  return start && delayMinutes ? new Date(new Date(start).getTime() + delayMinutes * 60_000) : null;
}

/** The agreed wait, only while the assignment it was given to still holds the order. */
export function effectiveWaitUntil(
  order: Pick<ServiceOrder, 'delayWaitUntil' | 'delayWaitAssignmentId'>, assignment: Pick<TechnicianAssignment, 'id'>,
): Date | null {
  return order.delayWaitUntil && order.delayWaitAssignmentId === assignment.id ? new Date(order.delayWaitUntil) : null;
}
