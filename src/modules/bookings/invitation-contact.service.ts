import { ForbiddenException, HttpException, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import { BusinessException } from '../../common/exceptions/business.exception';
import { ErrorCodes } from '../../shared/constants';
import { BookingStatus, InvitationStatus, Role } from '../../shared/enums';
import { AuditLogService } from '../audit-log/audit-log.service';
import { MessagingService } from '../messaging/messaging.service';
import { BusinessConfigService } from '../system-config/business-config.service';
import { User } from '../users/entities/user.entity';
import { BookingInvitation } from './entities/booking-invitation.entity';
import { Booking } from './entities/booking.entity';

export const INVITATION_CONTACT_ENABLED_KEY = 'invitation_contact.enabled';
export const INVITATION_CONTACT_ACTION = 'INVITATION_CONTACT_VIEW';
export const INVITATION_CONVERSATION_ACTION = 'INVITATION_CONVERSATION_OPEN';

/** Off unless the key says exactly "true"; a missing row is off. */
export async function invitationContactEnabled(config: BusinessConfigService): Promise<boolean> {
  return (await config.getString(INVITATION_CONTACT_ENABLED_KEY, 'false')).trim() === 'true';
}

/**
 * PO 24/12/2026 (S5): the one technician holding a live invitation may call or message the customer before answering it.
 * Nothing here accepts the job or creates an order. The booking is locked first, as every matching command does, so the
 * invitation cannot expire, be declined or go to somebody else while the answer is prepared. The audit row commits before
 * anything is returned (no audit, no contact: 503) and never holds the phone number.
 */
@Injectable()
export class InvitationContactService {
  private readonly logger = new Logger(InvitationContactService.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly configService: BusinessConfigService,
    private readonly auditLogService: AuditLogService,
    private readonly messagingService: MessagingService,
  ) {}

  /** `phone` is null when the customer's account has none. */
  async contact(invitationId: string, actor: { id: string; role: string }): Promise<{ customerName: string; phone: string | null }> {
    return this.withLiveInvitation(invitationId, actor, INVITATION_CONTACT_ACTION, async (manager, booking) => {
      const customer = await manager.findOne(User, { where: { id: booking.customerId }, select: { id: true, fullName: true, phoneNumber: true } });
      const phone = customer?.phoneNumber?.trim() || null;
      return { result: { customerName: customer?.fullName ?? '', phone }, audit: { hasPhone: phone !== null } };
    });
  }

  /** The booking's own thread with this technician; whether they may still write is checked again on every send. */
  async conversation(invitationId: string, actor: { id: string; role: string }): Promise<{ conversationId: string }> {
    return this.withLiveInvitation(invitationId, actor, INVITATION_CONVERSATION_ACTION, async (manager, booking) => {
      const { id: conversationId } = await this.messagingService.ensureConversation(manager, booking, actor.id);
      return { result: { conversationId }, audit: { conversationId } };
    });
  }

  private async withLiveInvitation<T>(
    invitationId: string, actor: { id: string; role: string }, action: string,
    work: (manager: EntityManager, booking: Booking) => Promise<{ result: T; audit: Record<string, unknown> }>,
  ): Promise<T> {
    if (actor.role !== Role.TECHNICIAN) throw new ForbiddenException('Technician role required');
    if (!await invitationContactEnabled(this.configService)) {
      throw new BusinessException(ErrorCodes.RBAC_FORBIDDEN, 'Chưa mở liên hệ với khách trước khi nhận việc.');
    }
    try {
      return await this.dataSource.transaction(async (manager) => {
        // Somebody else's invitation answers like one that does not exist.
        const ref = await manager.findOneBy(BookingInvitation, { id: invitationId, technicianId: actor.id });
        if (!ref) throw new ForbiddenException('Invitation not found');
        const booking = await manager.findOne(Booking, { where: { id: ref.bookingId }, lock: { mode: 'pessimistic_write' } });
        // Read again under the lock: it may have been answered while this waited.
        const invitation = await manager.findOneBy(BookingInvitation, { id: invitationId, technicianId: actor.id });
        if (!booking || booking.status !== BookingStatus.MATCHING || invitation?.status !== InvitationStatus.PENDING) {
          throw new BusinessException(ErrorCodes.INVITATION_ALREADY_TAKEN, 'Invitation is no longer active');
        }
        if (!invitation.expiresAt || invitation.expiresAt <= new Date()) {
          throw new BusinessException(ErrorCodes.INVITATION_EXPIRED, 'Invitation expired');
        }
        const { result, audit } = await work(manager, booking);
        await this.auditLogService.logWithManagerStrict(manager, {
          actorUserId: actor.id, actorRole: actor.role, action, resourceType: 'booking_invitation', resourceId: invitationId,
          before: null, after: { bookingId: booking.id, customerId: booking.customerId, ...audit },
        });
        return result;
      });
    } catch (error) {
      if (error instanceof HttpException && error.getStatus() < 500) throw error;
      // The error itself is not logged: a driver error can carry the row.
      this.logger.warn(`${action} failed; nothing was returned`);
      throw new ServiceUnavailableException('Chưa mở được liên hệ với khách. Vui lòng thử lại.');
    }
  }
}
