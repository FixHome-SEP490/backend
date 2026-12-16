import { EntityManager } from 'typeorm';
import type { NotificationsService } from '../notifications/notifications.service';
import { ensureBookingConversation } from '../messaging/ensure-conversation';
import { Booking } from './entities/booking.entity';
import { BookingInvitation } from './entities/booking-invitation.entity';
import { BookingInvitationGroup } from './entities/booking-invitation-group.entity';
import { BookingStatus, InvitationStatus } from '../../shared/enums';
import { technicianEligibility } from './technician-eligibility';
import { mirrorGroupStatus } from './visit-group-guard';

/**
 * Runs when an invitation is handed to the next technician in the shortlist.
 * Spec 8.6 opens the conversation at exactly this moment -- the technician has
 * received the booking -- so the hook lives inside the same transaction and the
 * thread can never exist without its invitation, or the other way round.
 */
export type OnInvitationActivated = (
  manager: EntityManager,
  booking: Booking,
  technicianId: string,
) => Promise<void>;

export interface ActivateNextResult {
  outcome: 'not_matching' | 'already_pending' | 'activated' | 'returned_submitted' | 'closed';
  manualRound: boolean;
  exhaustedGroupId: string | null;
}

interface ExhaustionContextRow {
  latestGroupId: string | null;
  latestManualAcceptOnly: boolean | null;
  hasAnyOrder: boolean;
  hasOpenOrAccepted: boolean;
  latestGroupCount: number | string;
  latestGroupTerminalCustomerCount: number | string;
  latestGroupBound: boolean;
}

function hasValidFutureWindow(preferredEndAt: unknown, now: Date): boolean {
  if (preferredEndAt == null) return false;
  const end = preferredEndAt instanceof Date ? preferredEndAt : new Date(String(preferredEndAt));
  return Number.isFinite(end.getTime()) && end.getTime() > now.getTime();
}

async function inspectExhaustionContext(
  manager: EntityManager,
  booking: Booking,
): Promise<ExhaustionContextRow | null> {
  if (typeof manager.query !== 'function') return null;
  const rows = await manager.query(
    `SELECT
       (SELECT bi.group_id
          FROM booking_invitations bi
         WHERE bi.booking_id = $1
         ORDER BY bi.priority_order DESC, bi.id DESC
         LIMIT 1) AS "latestGroupId",
       (SELECT bi.manual_accept_only
          FROM booking_invitations bi
         WHERE bi.booking_id = $1
         ORDER BY bi.priority_order DESC, bi.id DESC
         LIMIT 1) AS "latestManualAcceptOnly",
       EXISTS (
         SELECT 1
           FROM service_orders so
           JOIN bookings b ON b.id = so.booking_id
          WHERE b.id = $1 OR ($2::uuid IS NOT NULL AND b.visit_group_id = $2::uuid)
       ) AS "hasAnyOrder",
       EXISTS (
         SELECT 1
           FROM booking_invitations bi
          WHERE bi.booking_id = $1
            AND bi.status::text IN ('pending', 'standby', 'accepted')
       ) AS "hasOpenOrAccepted",
       (SELECT COUNT(*)::int
          FROM booking_invitations bi
         WHERE bi.booking_id = $1
           AND bi.group_id IS NOT NULL
           AND bi.group_id = (
             SELECT bi2.group_id
               FROM booking_invitations bi2
              WHERE bi2.booking_id = $1
              ORDER BY bi2.priority_order DESC, bi2.id DESC
              LIMIT 1
           )) AS "latestGroupCount",
       (SELECT COUNT(*)::int
          FROM booking_invitations bi
         WHERE bi.booking_id = $1
           AND bi.group_id IS NOT NULL
           AND bi.group_id = (
             SELECT bi2.group_id
               FROM booking_invitations bi2
              WHERE bi2.booking_id = $1
              ORDER BY bi2.priority_order DESC, bi2.id DESC
              LIMIT 1
           )
           AND bi.status::text IN ('declined', 'expired')
           AND bi.manual_accept_only IS FALSE) AS "latestGroupTerminalCustomerCount",
       EXISTS (
         SELECT 1
           FROM booking_invitation_groups g
          WHERE g.booking_id = $1
            AND g.id = (
              SELECT bi2.group_id
                FROM booking_invitations bi2
               WHERE bi2.booking_id = $1
               ORDER BY bi2.priority_order DESC, bi2.id DESC
               LIMIT 1
            )
       ) AS "latestGroupBound"`,
    [booking.id, booking.visitGroupId ?? null],
  ) as ExhaustionContextRow[] | undefined;
  const row = rows?.[0];
  if (!row || !('latestGroupBound' in row)) return null;
  return row;
}

/** Caller holds the Booking row lock for the whole decision. */
export async function activateNextInvitation(
  manager: EntityManager,
  booking: Booking,
  ttl: number,
  onActivated?: OnInvitationActivated,
): Promise<ActivateNextResult> {
    if (booking.status !== BookingStatus.MATCHING) {
      return { outcome: 'not_matching', manualRound: false, exhaustedGroupId: null };
    }
    if (await manager.findOneBy(BookingInvitation, { bookingId: booking.id, status: InvitationStatus.PENDING })) {
      return { outcome: 'already_pending', manualRound: false, exhaustedGroupId: null };
    }
    const standby = await manager.find(BookingInvitation, { where: { bookingId: booking.id, status: InvitationStatus.STANDBY }, order: { priorityOrder: 'ASC' } });
    // Invite only the first eligible technician in customer priority order. The second
    // technician remains STANDBY, without an invitation deadline or conversation, until
    // the first DECLINES or expires. The caller holds the Booking row lock.
    for (const invitation of standby) {
      if (!(await technicianEligibility(manager, invitation.technicianId, booking)).eligible) {
        await manager.update(BookingInvitation, invitation.id, { status: InvitationStatus.EXPIRED, respondedAt: new Date() });
        continue;
      }
      const invitedAt = new Date();
      const expiresAt = new Date(invitedAt.getTime() + ttl * 60000);
      await manager.update(BookingInvitation, invitation.id, { status: InvitationStatus.PENDING, invitedAt, expiresAt });
      await onActivated?.(manager, booking, invitation.technicianId);
      return { outcome: 'activated', manualRound: false, exhaustedGroupId: null };
    }

    const now = new Date();
    const context = await inspectExhaustionContext(manager, booking);
    const futureWindow = hasValidFutureWindow(booking.preferredEndAt, now);

    // R4.42: A declined/expired staff-manual invitation returns a still-valid unassigned
    // request to SUBMITTED (client-compatible for reschedule, customer shortlist, or another
    // SM send) without setting exhaustedAt or resurrecting cancelled customer invitations.
    if (context?.latestManualAcceptOnly === true) {
      if (futureWindow && context.hasAnyOrder === false && context.hasOpenOrAccepted === false) {
        await manager.update(Booking, booking.id, { status: BookingStatus.SUBMITTED });
        await mirrorGroupStatus(manager, booking, BookingStatus.SUBMITTED);
        return { outcome: 'returned_submitted', manualRound: true, exhaustedGroupId: null };
      }
      await manager.update(Booking, booking.id, { status: BookingStatus.CLOSED });
      await mirrorGroupStatus(manager, booking, BookingStatus.CLOSED);
      return { outcome: 'closed', manualRound: true, exhaustedGroupId: null };
    }

    await manager.update(Booking, booking.id, { status: BookingStatus.CLOSED });
    await mirrorGroupStatus(manager, booking, BookingStatus.CLOSED);

    const latestGroupCount = Number(context?.latestGroupCount ?? 0);
    const latestGroupTerminal = Number(context?.latestGroupTerminalCustomerCount ?? 0);
    if (
      context &&
      context.latestGroupId &&
      context.latestGroupBound === true &&
      latestGroupCount > 0 &&
      latestGroupCount === latestGroupTerminal &&
      context.hasAnyOrder === false &&
      context.hasOpenOrAccepted === false &&
      futureWindow
    ) {
      await manager.update(
        BookingInvitationGroup,
        { id: context.latestGroupId, bookingId: booking.id },
        { exhaustedAt: now },
      );
      return { outcome: 'closed', manualRound: false, exhaustedGroupId: context.latestGroupId };
    }

    return { outcome: 'closed', manualRound: false, exhaustedGroupId: null };
}

/**
 * What happens when an invitation reaches a technician, on every path that
 * activates one (first round, rematch after a withdrawal or a reschedule, the
 * background sweep): the conversation opens (spec 8.6) and the technician is
 * told. A rematch used to activate the next invitation silently, so it usually
 * expired before the technician knew it existed.
 */
export function invitationActivatedHook(
  /** Collects the notice; the caller sends it after its transaction commits. */
  onNotice: (notice: Parameters<NotificationsService['createNotification']>[0]) => void,
  openConversation: OnInvitationActivated = async (manager, booking, technicianId) => { await ensureBookingConversation(manager, booking, technicianId); },
): OnInvitationActivated {
  return async (manager, booking, technicianId) => {
    await openConversation(manager, booking, technicianId);
    onNotice({
      userId: technicianId,
      title: 'Lời mời nhận việc mới!',
      message: 'Bạn có một lời mời nhận việc mới từ khách hàng. Vui lòng kiểm tra và phản hồi sớm trước khi hết hạn.',
      type: 'BOOKING_INVITATION',
      referenceId: booking.id,
      referenceType: 'BOOKING',
    });
  };
}
