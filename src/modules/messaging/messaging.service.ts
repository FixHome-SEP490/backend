// src/modules/messaging/messaging.service.ts
import { ensureBookingConversation } from './ensure-conversation';
import { BadRequestException, Injectable, Logger, Optional, ServiceUnavailableException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, In, IsNull, LessThan, Repository } from 'typeorm';
import { Conversation } from './entities/conversation.entity';
import { Message } from './entities/message.entity';
import { Booking } from '../bookings/entities/booking.entity';
import { User } from '../users/entities/user.entity';
import { BusinessException } from '../../common/exceptions/business.exception';
import { ErrorCodes } from '../../shared/constants';
import { BookingStatus, ConversationStatus, InvitationStatus, Role, WARRANTY_CLAIM_ACTIVE_STATUSES } from '../../shared/enums';
import { EditMessageDto, ListMessagesQueryDto, SendAttachmentDto, SendMessageDto } from './messaging.dto';
import { Service } from '../services/entities/service.entity';
import { buildAcceptGreeting } from './accept-greeting';
import { ChatAttachmentContent, ChatAttachmentFile, ChatAttachmentStorage } from './chat-attachment-storage.service';
import { contactClosedReason, ORDER_CONTACT_CLOSED_STATUSES } from '../service-orders/order-contact-lock';
import type { OrderContactClosedReason } from '../service-orders/order-contact-lock';
import { MediaStreamTokens, VideoUnavailableError } from '../../shared/cloudinary';
import type { VideoStream } from '../../shared/cloudinary';
import type { VideoMimeType } from '../../shared/utils/media-signature';

/** Zero-width and other invisible characters a phone keyboard can insert; trim() keeps them. */
const INVISIBLE = /[\s\u200B-\u200F\u2060-\u2064\uFEFF\u00AD\u180E]/gu;
export function hasVisibleText(value: string | null | undefined): boolean {
  return !!value && value.replace(INVISIBLE, '').length > 0;
}

export interface ChatActor {
  id: string;
  role: Role | string;
}

export interface ConversationParticipantView {
  id: string;
  fullName: string;
  avatarUrl: string | null;
  role: string;
}

export interface ConversationView {
  id: string;
  bookingId: string;
  serviceOrderId: string | null;
  status: ConversationStatus;
  /** Booked service name, shown as the small note under the counterpart name. */
  serviceName: string | null;
  /**
   * The order's code (FH-...), so threads with the same person about the same
   * service can be told apart in the list (PO 18/10/2026). Null before an order exists.
   */
  orderCode: string | null;
  counterpart: ConversationParticipantView;
  lastMessageAt: string | null;
  lastMessagePreview: string | null;
  unreadCount: number;
  canSend: boolean;
  /**
   * Why a participant cannot write although the thread is still the active one:
   * `order_completed` once the order is completed and no warranty claim is open
   * on it (PO 18/10/2026), `order_cancelled` once it is cancelled (PO 30/12/2026).
   * Null otherwise.
   */
  closedReason: OrderContactClosedReason | null;
}

export interface MessageAttachmentView {
  kind: 'image' | 'video';
  mimeType: string;
  sizeBytes: number | null;
}

export interface MessageView {
  id: string;
  conversationId: string;
  senderId: string;
  content: string;
  createdAt: string;
  editedAt: string | null;
  isDeleted: boolean;
  clientMessageId: string | null;
  /** Sent by the system on the sender's behalf; clients show a small label. */
  isAutomated: boolean;
  /** The photo or video sent with the message; its bytes are at GET /messages/:id/attachment. Null after retraction. */
  attachment: MessageAttachmentView | null;
}

const DEFAULT_PAGE_SIZE = 30;
const PREVIEW_MAX_LENGTH = 255;
const RETRACTED_PREVIEW = 'Tin nhắn đã được gỡ';
const ATTACHMENT_PREVIEW = { image: 'Đã gửi một ảnh', video: 'Đã gửi một video' } as const;

/** The participant fields a thread shows (see toParticipantView). */
const PARTICIPANT_COLUMNS = { id: true, fullName: true, avatarUrl: true, role: true } as const;

@Injectable()
export class MessagingService {
  private readonly logger = new Logger(MessagingService.name);

  constructor(
    @InjectRepository(Conversation)
    private readonly conversationRepo: Repository<Conversation>,
    @InjectRepository(Message)
    private readonly messageRepo: Repository<Message>,
    @Optional() private readonly attachmentStorage?: ChatAttachmentStorage,
    @Optional() private readonly streamTokens?: MediaStreamTokens,
  ) {}

  /** Viewing links already checked against the thread, re-checked once a minute. */
  private readonly videoGrants = new Map<string, { until: number; message: Message }>();

  // ---------------------------------------------------------------- lifecycle

  /**
   * Spec 8.6: the conversation opens when the Technician actually receives the
   * Booking. Called inside the matching transaction that flips an invitation to
   * PENDING, so chat and invitation can never disagree. Idempotent: replaying a
   * matching round must not create a second thread for the same pair.
   */
  async ensureConversation(
    manager: EntityManager,
    booking: Booking,
    technicianId: string,
  ): Promise<Conversation> {
    return ensureBookingConversation(manager, booking, technicianId);
  }

  /**
   * Spec 8.6: on Accept the winning thread follows the ServiceOrder and every
   * other thread of that Booking becomes read-only. History is never deleted --
   * the losing threads stay readable, they just stop accepting messages.
   */
  async attachToServiceOrder(
    manager: EntityManager,
    bookingId: string,
    technicianId: string,
    serviceOrderId: string,
  ): Promise<void> {
    await manager.update(
      Conversation,
      { bookingId, technicianId },
      { serviceOrderId, status: ConversationStatus.ACTIVE },
    );
    await manager
      .createQueryBuilder()
      .update(Conversation)
      .set({ status: ConversationStatus.READ_ONLY })
      .where('booking_id = :bookingId AND technician_id != :technicianId', {
        bookingId,
        technicianId,
      })
      .execute();
  }

  // ------------------------------------------------------------- authorization

  private isParticipant(conversation: Conversation, actor: ChatActor): boolean {
    return (
      conversation.customerId === actor.id ||
      conversation.technicianId === actor.id
    );
  }

  /**
   * Ownership check that doubles as the IDOR guard. A non-participant gets the
   * same answer as a stranger asking for a row that does not exist, so thread
   * ids stay unguessable (OWNERSHIP_DENIED maps to 404 on purpose).
   */
  private async loadReadable(
    conversationId: string,
    actor: ChatActor,
    tx?: EntityManager,
  ): Promise<Conversation> {
    const conversation = await (tx ? tx.getRepository(Conversation) : this.conversationRepo).findOne({
      where: { id: conversationId },
      relations: ['customer', 'technician'],
    });
    const readable =
      conversation &&
      (this.isParticipant(conversation, actor) || actor.role === Role.ADMIN);
    if (!readable) {
      throw new BusinessException(
        ErrorCodes.OWNERSHIP_DENIED,
        'Conversation not found',
      );
    }
    return conversation;
  }

  /**
   * Writing needs more than reading: Admin is read-only on threads, and a thread
   * that lost the matching round is read-only for everyone.
   */
  private async loadWritable(
    conversationId: string,
    actor: ChatActor,
    tx?: EntityManager,
  ): Promise<Conversation> {
    const conversation = await this.loadReadable(conversationId, actor, tx);
    if (!this.isParticipant(conversation, actor)) {
      throw new BusinessException(
        ErrorCodes.RBAC_FORBIDDEN,
        'Only the customer and the technician of this booking can send messages',
      );
    }
    if (conversation.status !== ConversationStatus.ACTIVE) {
      throw new BusinessException(
        ErrorCodes.CONFLICT,
        'This conversation is read-only',
      );
    }
    const closed = await this.closedReasonOf(conversation.serviceOrderId, tx);
    if (closed) {
      throw new BusinessException(
        ErrorCodes.CONVERSATION_CLOSED,
        closed === 'order_cancelled'
          ? 'The order is cancelled; the chat is closed'
          : 'The order is completed; the chat opens again while a warranty claim is in progress',
      );
    }
    if (await this.isInvitationLapsed(conversation, tx)) {
      throw new BusinessException(ErrorCodes.CONFLICT, 'This conversation is read-only');
    }
    return conversation;
  }

  /**
   * loadWritable() at the moment of saving, inside the saving transaction: the order, and the warranty claim that keeps an
   * ended one open, stay locked until it commits, so neither can close in between. Rows are taken in the order every
   * cancel takes them (customer, order, then the technician through the message's sender), so the two never deadlock.
   */
  private async assertStillWritable(conversationId: string, actor: ChatActor, tx: EntityManager): Promise<void> {
    if (actor.role === Role.CUSTOMER) await tx.query('SELECT id FROM users WHERE id = $1 FOR KEY SHARE', [actor.id]);
    const { serviceOrderId } = await this.loadReadable(conversationId, actor, tx);
    if (serviceOrderId) {
      await tx.query('SELECT id FROM service_orders WHERE id = $1 FOR SHARE', [serviceOrderId]);
      await tx.query('SELECT id FROM warranty_claims WHERE service_order_id = $1 AND status::text = ANY($2::text[]) FOR SHARE',
        [serviceOrderId, [...WARRANTY_CLAIM_ACTIVE_STATUSES]]);
    }
    await this.loadWritable(conversationId, actor, tx);
  }

  /**
   * PO 24/12/2026 (S5): before an order exists the thread belongs to the invitation. Neither side writes or calls once
   * that invitation is answered, expired or replaced, or the booking stops matching, unless this technician got the job.
   * Worked out each time, because an invitation expires on the clock with no row changing. Returns the lapsed threads.
   */
  private async lapsedInvitations(conversations: Array<Pick<Conversation, 'id' | 'serviceOrderId'>>, tx: EntityManager = this.conversationRepo.manager): Promise<Set<string>> {
    const ids = conversations.filter((conversation) => !conversation.serviceOrderId).map((conversation) => conversation.id);
    if (ids.length === 0) return new Set();
    const rows: Array<{ id: string }> | undefined = await tx.query(
      `SELECT c.id
         FROM conversations c
         JOIN bookings b ON b.id = c.booking_id
        WHERE c.id = ANY($1::uuid[])
          AND NOT (b.status::text = $2 AND EXISTS (
                SELECT 1 FROM booking_invitations i
                 WHERE i.booking_id = c.booking_id AND i.technician_id = c.technician_id
                   AND i.status::text = $3 AND i.expires_at > now()))
          AND NOT EXISTS (
                SELECT 1 FROM technician_assignments ta
                  JOIN service_orders o ON o.id = ta.service_order_id
                 WHERE o.booking_id = c.booking_id AND ta.technician_id = c.technician_id AND ta.is_active)`,
      [ids, BookingStatus.MATCHING, InvitationStatus.PENDING],
    );
    return new Set((rows ?? []).map((row) => row.id));
  }

  private async isInvitationLapsed(conversation: Pick<Conversation, 'id' | 'serviceOrderId'>, tx?: EntityManager): Promise<boolean> {
    return (await this.lapsedInvitations([conversation], tx)).has(conversation.id);
  }

  /**
   * PO 18/10/2026: a completed order closes the chat between the customer and
   * the technician; it opens again while a warranty claim on that order is in
   * progress, and closes once the claim is resolved or rejected. PO 30/12/2026:
   * a cancelled order closes it the same way (chat and call). Worked out from
   * the order and its claims each time, so it can never drift from them.
   */
  private async closedByCompletion(serviceOrderIds: Array<string | null | undefined>, tx: EntityManager = this.conversationRepo.manager): Promise<Map<string, OrderContactClosedReason>> {
    const ids = [...new Set(serviceOrderIds.filter((id): id is string => typeof id === 'string' && id.length > 0))];
    if (ids.length === 0) return new Map();
    const rows: Array<{ id: string; status: string }> | undefined = await tx.query(
      `SELECT so.id, so.status::text AS status
         FROM service_orders so
        WHERE so.id = ANY($1::uuid[])
          AND so.status::text = ANY($2::text[])
          AND NOT EXISTS (
                SELECT 1 FROM warranty_claims wc
                 WHERE wc.service_order_id = so.id AND wc.status::text = ANY($3::text[]))`,
      [ids, [...ORDER_CONTACT_CLOSED_STATUSES], [...WARRANTY_CLAIM_ACTIVE_STATUSES]],
    );
    return new Map((rows ?? []).flatMap((row) => {
      const reason = contactClosedReason(row.status);
      return reason ? [[row.id, reason] as const] : [];
    }));
  }

  /** Order codes by order id, one query for the whole thread list. */
  private async orderCodes(serviceOrderIds: Array<string | null | undefined>): Promise<Map<string, string>> {
    const ids = [...new Set(serviceOrderIds.filter((id): id is string => typeof id === 'string' && id.length > 0))];
    if (ids.length === 0) return new Map();
    const rows: Array<{ id: string; code: string }> | undefined = await this.conversationRepo.manager.query(
      `SELECT id, code FROM service_orders WHERE id = ANY($1::uuid[])`,
      [ids],
    );
    return new Map((rows ?? []).map((row) => [row.id, row.code]));
  }

  private async closedReasonOf(serviceOrderId: string | null | undefined, tx?: EntityManager): Promise<OrderContactClosedReason | null> {
    if (!serviceOrderId) return null;
    return (await this.closedByCompletion([serviceOrderId], tx)).get(serviceOrderId) ?? null;
  }

  /** Rooms the socket may join. Membership is resolved server-side, never trusted from the client. */
  async listConversationIdsForUser(userId: string): Promise<string[]> {
    const rows = await this.conversationRepo.find({
      where: [{ customerId: userId }, { technicianId: userId }],
      select: { id: true },
    });
    return rows.map((row) => row.id);
  }

  async isMember(conversationId: string, userId: string): Promise<boolean> {
    const count = await this.conversationRepo.count({
      where: [
        { id: conversationId, customerId: userId },
        { id: conversationId, technicianId: userId },
      ],
    });
    return count > 0;
  }

  /**
   * Authorisation and routing for a call invite, resolved in one query: it
   * returns the other participant, or null when this person may not start a
   * call in this thread.
   *
   * A call obeys the same rule as a message (CHAT-BR-01): it lives inside a
   * booking-scoped conversation and only while that conversation is ACTIVE.
   * Once the order closes and the thread turns read-only, neither side can
   * call any more. Returning the peer id from the same lookup means the
   * gateway never has to take a user id from the client.
   */
  async resolveCallPeer(
    conversationId: string,
    userId: string,
  ): Promise<string | null> {
    const conversation = await this.conversationRepo.findOne({
      where: { id: conversationId },
      select: { id: true, customerId: true, technicianId: true, status: true, serviceOrderId: true },
    });
    if (!conversation) return null;
    if (conversation.status !== ConversationStatus.ACTIVE) return null;
    if (await this.closedReasonOf(conversation.serviceOrderId)) return null;
    if (await this.isInvitationLapsed(conversation)) return null;
    if (conversation.customerId === userId) return conversation.technicianId;
    if (conversation.technicianId === userId) return conversation.customerId;
    return null;
  }

  /** The same rule as a message or a call, for socket hints such as typing. */
  async canWrite(conversationId: string, userId: string): Promise<boolean> {
    return (await this.resolveCallPeer(conversationId, userId)) !== null;
  }

  // ------------------------------------------------------------------ queries

  async listMyConversations(actor: ChatActor): Promise<ConversationView[]> {
    const conversations = await this.conversationRepo.find({
      where: [{ customerId: actor.id }, { technicianId: actor.id }],
      relations: ['customer', 'technician'],
      // Only what the thread list shows (PO 14/10/2026: Supabase egress); the two
      // users used to come back whole for every thread on every visit.
      select: {
        id: true, createdAt: true, bookingId: true, customerId: true, technicianId: true, serviceOrderId: true,
        status: true, serviceNameSnapshot: true, lastMessageAt: true, lastMessagePreview: true,
        customer: PARTICIPANT_COLUMNS,
        technician: PARTICIPANT_COLUMNS,
      },
      // Threads with recent messages first. PostgreSQL sorts NULL first under
      // DESC, which put every never-used thread above the live ones.
      order: { lastMessageAt: { direction: 'DESC', nulls: 'LAST' }, createdAt: 'DESC' },
    });
    if (conversations.length === 0) return [];

    const orderIds = conversations.map((conversation) => conversation.serviceOrderId);
    const [unread, closed, codes, lapsed] = await Promise.all([
      this.unreadCountsFor(actor.id),
      this.closedByCompletion(orderIds),
      this.orderCodes(orderIds),
      this.lapsedInvitations(conversations),
    ]);
    return conversations.map((conversation) =>
      this.toConversationView(
        conversation,
        actor,
        unread.get(conversation.id) ?? 0,
        conversation.serviceOrderId ? closed.get(conversation.serviceOrderId) ?? null : null,
        conversation.serviceOrderId ? codes.get(conversation.serviceOrderId) ?? null : null,
        lapsed.has(conversation.id),
      ),
    );
  }

  async getConversation(
    conversationId: string,
    actor: ChatActor,
  ): Promise<ConversationView> {
    const conversation = await this.loadReadable(conversationId, actor);
    const [unread, closed, codes, lapsed] = await Promise.all([
      this.unreadCountsFor(actor.id),
      this.closedReasonOf(conversation.serviceOrderId),
      this.orderCodes([conversation.serviceOrderId]),
      this.isInvitationLapsed(conversation),
    ]);
    return this.toConversationView(
      conversation,
      actor,
      unread.get(conversation.id) ?? 0,
      closed,
      conversation.serviceOrderId ? codes.get(conversation.serviceOrderId) ?? null : null,
      lapsed,
    );
  }

  /**
   * Keyset paging on (conversation_id, created_at): the thread screen asks for
   * the newest page first and walks backwards with `before`, so scrolling up
   * stays O(page) no matter how long the history grows.
   */
  async listMessages(
    conversationId: string,
    actor: ChatActor,
    query: ListMessagesQueryDto,
  ): Promise<{ data: MessageView[]; nextBefore: string | null }> {
    await this.loadReadable(conversationId, actor);
    const limit = query.limit ?? DEFAULT_PAGE_SIZE;

    let createdBefore: Date | undefined;
    if (query.before) {
      const parsed = new Date(query.before);
      if (Number.isNaN(parsed.getTime())) {
        throw new BusinessException(
          ErrorCodes.VALIDATION_FAILED,
          'before must be an ISO timestamp',
        );
      }
      createdBefore = parsed;
    }

    const rows = await this.messageRepo.find({
      where: {
        conversationId,
        ...(createdBefore ? { createdAt: LessThan(createdBefore) } : {}),
      },
      order: { createdAt: 'DESC', id: 'DESC' },
      take: limit + 1,
    });

    const page = rows.slice(0, limit);
    const nextBefore =
      rows.length > limit && page.length > 0
        ? page[page.length - 1].createdAt.toISOString()
        : null;

    // Return oldest-first so the client can append without reversing.
    return {
      data: page.reverse().map((row) => this.toMessageView(row)),
      nextBefore,
    };
  }

  // ------------------------------------------------------------------ commands

  /**
   * The technician's first message on an accepted job, written for them: a
   * greeting with the order and the appointment, plus what the customer
   * already worked out with the assistant when the booking came from that
   * conversation. Called after the accept has committed; one per order and
   * technician, so a replayed accept does not send it twice. Returns null when
   * nothing was sent.
   */
  async postAcceptGreeting(params: {
    bookingId: string;
    technicianId: string;
    serviceOrderId: string;
    orderCode: string;
  }): Promise<MessageView | null> {
    const manager = this.conversationRepo.manager;
    const conversation = await manager.findOneBy(Conversation, {
      bookingId: params.bookingId,
      technicianId: params.technicianId,
    });
    if (!conversation || conversation.status !== ConversationStatus.ACTIVE) return null;

    const clientMessageId = `auto-accept:${params.serviceOrderId}`;
    const already = await this.messageRepo.findOneBy({
      conversationId: conversation.id,
      senderId: params.technicianId,
      clientMessageId,
    });
    if (already) return null;

    const booking = await manager.findOneBy(Booking, { id: params.bookingId });
    if (!booking) return null;
    const [technician, service] = await Promise.all([
      manager.findOne(User, { where: { id: params.technicianId }, select: { id: true, fullName: true } }),
      booking.serviceId
        ? manager.findOne(Service, { where: { id: booking.serviceId }, relations: { category: true } })
        : Promise.resolve(null),
    ]);

    const content = buildAcceptGreeting({
      technicianName: technician?.fullName ?? null,
      categoryName: service?.category?.name ?? null,
      serviceName: booking.serviceNameSnapshot ?? service?.name ?? null,
      orderCode: params.orderCode,
      preferredStartAt: booking.preferredStartAt ?? null,
      preferredEndAt: booking.preferredEndAt ?? null,
      aiSummary: booking.aiSummary ?? null,
    });

    const saved = await this.messageRepo.save(
      this.messageRepo.create({
        conversationId: conversation.id,
        senderId: params.technicianId,
        content,
        clientMessageId,
        isAutomated: true,
      }),
    );
    await this.touchConversation(conversation, saved.createdAt, content);
    return this.toMessageView(saved);
  }

  /** One automated line in the thread recording how a call ended; the caller is its sender. */
  async recordCallLog(conversationId: string, callerId: string, content: string): Promise<MessageView | null> {
    const conversation = await this.conversationRepo.findOneBy({ id: conversationId });
    if (!conversation) return null;
    const saved = await this.messageRepo.save(
      this.messageRepo.create({ conversationId, senderId: callerId, content, isAutomated: true }),
    );
    await this.touchConversation(conversation, saved.createdAt, content);
    return this.toMessageView(saved);
  }

  /**
   * Saves a message once per (thread, sender, client id). Without a client id it simply saves.
   * With one, a transaction-scoped advisory lock serialises overlapping tries, so the second
   * finds the first instead of inserting a twin. `guard` runs in the same transaction, right before the insert.
   */
  private async saveOnce(
    conversationId: string,
    senderId: string,
    clientMessageId: string | undefined,
    insert: (repo: Repository<Message>) => Promise<Message>,
    guard?: (tx: EntityManager) => Promise<void>,
  ): Promise<{ message: Message; replayed: boolean }> {
    if (!clientMessageId && !guard) return { message: await insert(this.messageRepo), replayed: false };
    return this.messageRepo.manager.transaction(async (tx) => {
      const repo = tx.getRepository(Message);
      if (clientMessageId) {
        await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`chat-message:${conversationId}:${senderId}:${clientMessageId}`]);
        const first = await repo.findOneBy({ conversationId, senderId, clientMessageId });
        if (first) return { message: first, replayed: true };
      }
      await guard?.(tx);
      return { message: await insert(repo), replayed: false };
    });
  }

  async sendMessage(
    conversationId: string,
    actor: ChatActor,
    dto: SendMessageDto,
  ): Promise<{ message: MessageView; conversation: Conversation }> {
    const conversation = await this.loadWritable(conversationId, actor);

    if (!hasVisibleText(dto.content)) throw new BadRequestException('Tin nhắn trống.');

    // Replaying the same client id must not duplicate the bubble after a retry, even when the
    // retry overlaps the first try (double tap, resend on a weak connection).
    const saved = await this.saveOnce(conversationId, actor.id, dto.clientMessageId, (repo) =>
      repo.save(
        repo.create({
          conversationId,
          senderId: actor.id,
          content: dto.content,
          clientMessageId: dto.clientMessageId ?? null,
        }),
      ),
    );
    if (saved.replayed) return { message: this.toMessageView(saved.message), conversation };
    const message = saved.message;

    await this.touchConversation(conversation, message.createdAt, dto.content);
    return { message: this.toMessageView(message), conversation };
  }

  /**
   * A photo or short video with an optional caption (PO 18/10/2026). Same rules
   * as a text message: only the two participants of an open thread may send,
   * and replaying the client id returns the first bubble instead of a second file.
   */
  async sendAttachment(
    conversationId: string,
    actor: ChatActor,
    dto: SendAttachmentDto,
    file?: ChatAttachmentFile,
  ): Promise<{ message: MessageView; conversation: Conversation }> {
    const conversation = await this.loadWritable(conversationId, actor);
    if (!this.attachmentStorage) throw new ServiceUnavailableException('Chat attachment storage is not configured');
    const detected = this.attachmentStorage.inspect(file);
    const content = dto.content ?? '';

    if (dto.clientMessageId) {
      const duplicate = await this.messageRepo.findOneBy({ conversationId, senderId: actor.id, clientMessageId: dto.clientMessageId });
      if (duplicate) return { message: this.toMessageView(duplicate), conversation };
    }

    const reference = await this.attachmentStorage.upload(conversation.id, detected.kind, file as ChatAttachmentFile);
    let allowed = false;
    // A resend on a weak connection can overlap its first try (the upload takes seconds): the first saved wins.
    const result = await this.saveOnce(conversationId, actor.id, dto.clientMessageId, (repo) =>
      repo.save(
        repo.create({
          conversationId,
          senderId: actor.id,
          content,
          clientMessageId: dto.clientMessageId ?? null,
          attachmentKind: detected.kind,
          attachmentRef: reference,
          attachmentMime: detected.mimeType,
          attachmentSize: (file as ChatAttachmentFile).size,
        }),
      ),
    async (tx) => {
      // Long enough, too, for the order or the invitation to end, or for another technician to take over.
      await this.assertStillWritable(conversationId, actor, tx);
      allowed = true;
    }).catch(async (error: unknown) => {
      // Refused before the insert: nothing points at the file.
      if (!allowed) await this.attachmentStorage!.discard(reference, conversation.id);
      throw error;
    });
    if (result.replayed) {
      await this.attachmentStorage.discard(reference, conversation.id);
      return { message: this.toMessageView(result.message), conversation };
    }
    const saved = result.message;
    await this.touchConversation(conversation, saved.createdAt, content || ATTACHMENT_PREVIEW[detected.kind]);
    return { message: this.toMessageView(saved), conversation };
  }

  /** The bytes of a message's photo or video, for anyone who may read the thread. */
  /**
   * A viewing link for a video in a thread I can read (PO 18/10/2026): the
   * player streams and seeks it instead of downloading it whole first.
   */
  async attachmentVideoLink(messageId: string, actor: ChatActor): Promise<{ url: string; posterUrl: string; expiresAt: string }> {
    const message = await this.readableAttachment(messageId, actor);
    if (message.attachmentKind !== 'video') throw new BusinessException(ErrorCodes.OWNERSHIP_DENIED, 'Attachment not found');
    if (!this.streamTokens || !this.attachmentStorage) throw new ServiceUnavailableException('Chat attachment storage is not configured');
    const { token, expiresAt } = this.streamTokens.issue({ k: 'm', id: messageId, u: actor.id, r: actor.role });
    return { url: `/messages/attachment/stream/${token}`, posterUrl: `/messages/attachment/stream/${token}/poster`, expiresAt };
  }

  /** Opens the video a link names; null when the link is forged, expired or its holder may no longer read the thread. */
  async openAttachmentVideo(token: string, range: string | undefined, part: 'video' | 'poster'): Promise<VideoStream | null> {
    const grant = this.streamTokens?.verify(token, 'm');
    if (!grant || !this.attachmentStorage) return null;
    let message: Message;
    const cached = this.videoGrants.get(token);
    if (cached && cached.until > Date.now()) {
      message = cached.message;
    } else {
      try {
        message = await this.readableAttachment(grant.id, { id: grant.u, role: grant.r as Role });
      } catch {
        this.videoGrants.delete(token);
        return null;
      }
      if (message.attachmentKind !== 'video') return null;
      if (this.videoGrants.size > 2000) this.videoGrants.clear();
      this.videoGrants.set(token, { until: Date.now() + 60_000, message });
    }
    try {
      return await this.attachmentStorage.openVideo(message.attachmentRef!, message.conversationId, message.attachmentMime as VideoMimeType, range, part);
    } catch (error) {
      // Storage unreachable or a stored reference it cannot read: the video is unavailable for now, not a server fault.
      if (error instanceof VideoUnavailableError || error instanceof BadRequestException) {
        throw new ServiceUnavailableException('Chat attachment is unavailable');
      }
      throw error;
    }
  }

  private async readableAttachment(messageId: string, actor: ChatActor): Promise<Message> {
    const message = await this.messageRepo
      .createQueryBuilder('m')
      .addSelect('m.attachmentRef')
      .where('m.id = :id', { id: messageId })
      .getOne();
    if (!message) throw new BusinessException(ErrorCodes.OWNERSHIP_DENIED, 'Message not found');
    // Same answer for a stranger as for a missing row (IDOR guard).
    await this.loadReadable(message.conversationId, actor);
    if (message.deletedAt || !message.attachmentRef || !message.attachmentKind) {
      throw new BusinessException(ErrorCodes.OWNERSHIP_DENIED, 'Attachment not found');
    }
    return message;
  }

  async attachmentContent(messageId: string, actor: ChatActor): Promise<ChatAttachmentContent> {
    const message = await this.messageRepo
      .createQueryBuilder('m')
      .addSelect('m.attachmentRef')
      .where('m.id = :id', { id: messageId })
      .getOne();
    if (!message) throw new BusinessException(ErrorCodes.OWNERSHIP_DENIED, 'Message not found');
    // Same answer for a stranger as for a missing row (IDOR guard).
    await this.loadReadable(message.conversationId, actor);
    if (message.deletedAt || !message.attachmentRef || !message.attachmentKind) {
      throw new BusinessException(ErrorCodes.OWNERSHIP_DENIED, 'Attachment not found');
    }
    if (!this.attachmentStorage) throw new ServiceUnavailableException('Chat attachment storage is not configured');
    return this.attachmentStorage.download(message.attachmentRef, message.conversationId);
  }

  async editMessage(
    messageId: string,
    actor: ChatActor,
    dto: EditMessageDto,
  ): Promise<{ message: MessageView; conversation: Conversation }> {
    const message = await this.loadOwnMessage(messageId, actor);
    const conversation = await this.loadWritable(message.conversationId, actor);

    message.content = dto.content;
    message.editedAt = new Date();
    const saved = await this.messageRepo.save(message);

    if (await this.isLatestVisible(conversation.id, saved.id)) {
      await this.touchConversation(
        conversation,
        conversation.lastMessageAt ?? saved.createdAt,
        dto.content,
      );
    }
    return { message: this.toMessageView(saved), conversation };
  }

  /**
   * Retraction keeps the row and blanks the body. Deleting it outright would
   * renumber the thread under the other side while they are looking at it.
   */
  async deleteMessage(
    messageId: string,
    actor: ChatActor,
  ): Promise<{ message: MessageView; conversation: Conversation }> {
    const message = await this.loadOwnMessage(messageId, actor);
    const conversation = await this.loadWritable(message.conversationId, actor);

    message.deletedAt = new Date();
    message.content = '';
    const saved = await this.messageRepo.save(message);

    if (await this.isLatestVisible(conversation.id, saved.id)) {
      await this.touchConversation(
        conversation,
        conversation.lastMessageAt ?? saved.createdAt,
        RETRACTED_PREVIEW,
      );
    }
    return { message: this.toMessageView(saved), conversation };
  }

  async markRead(
    conversationId: string,
    actor: ChatActor,
  ): Promise<{ conversationId: string; readAt: string }> {
    const conversation = await this.loadReadable(conversationId, actor);
    const readAt = new Date();
    if (conversation.customerId === actor.id) {
      await this.conversationRepo.update(conversation.id, {
        customerLastReadAt: readAt,
      });
    } else if (conversation.technicianId === actor.id) {
      await this.conversationRepo.update(conversation.id, {
        technicianLastReadAt: readAt,
      });
    }
    return { conversationId: conversation.id, readAt: readAt.toISOString() };
  }

  // ------------------------------------------------------------------ helpers

  private async loadOwnMessage(
    messageId: string,
    actor: ChatActor,
  ): Promise<Message> {
    const message = await this.messageRepo.findOneBy({ id: messageId });
    if (!message || message.senderId !== actor.id) {
      throw new BusinessException(
        ErrorCodes.OWNERSHIP_DENIED,
        'Message not found',
      );
    }
    if (message.deletedAt) {
      throw new BusinessException(
        ErrorCodes.CONFLICT,
        'Message was already retracted',
      );
    }
    return message;
  }

  private async isLatestVisible(
    conversationId: string,
    messageId: string,
  ): Promise<boolean> {
    const latest = await this.messageRepo.findOne({
      where: { conversationId, deletedAt: IsNull() },
      order: { createdAt: 'DESC', id: 'DESC' },
      select: { id: true },
    });
    return !latest || latest.id === messageId;
  }

  private async touchConversation(
    conversation: Conversation,
    lastMessageAt: Date,
    preview: string,
  ): Promise<void> {
    const trimmed = preview.slice(0, PREVIEW_MAX_LENGTH);
    conversation.lastMessageAt = lastMessageAt;
    conversation.lastMessagePreview = trimmed;
    await this.conversationRepo.update(conversation.id, {
      lastMessageAt,
      lastMessagePreview: trimmed,
    });
  }

  private async unreadCountsFor(userId: string): Promise<Map<string, number>> {
    const rows: { id: string; unread: string }[] = await this.conversationRepo
      .manager.query(
        `SELECT m.conversation_id AS id, COUNT(*)::int AS unread
           FROM messages m
           JOIN conversations c ON c.id = m.conversation_id
          WHERE (c.customer_id = $1 OR c.technician_id = $1)
            AND m.sender_id <> $1
            AND m.deleted_at IS NULL
            AND m.created_at > COALESCE(
                  CASE WHEN c.customer_id = $1
                       THEN c.customer_last_read_at
                       ELSE c.technician_last_read_at END,
                  to_timestamp(0))
          GROUP BY m.conversation_id`,
        [userId],
      );
    return new Map(rows.map((row) => [row.id, Number(row.unread)]));
  }

  private toParticipantView(user: User | undefined): ConversationParticipantView {
    return {
      id: user?.id ?? '',
      fullName: user?.fullName ?? 'Người dùng FixHome',
      avatarUrl: user?.avatarUrl ?? null,
      role: user?.role ?? '',
    };
  }

  private toConversationView(
    conversation: Conversation,
    actor: ChatActor,
    unreadCount: number,
    closedReason: OrderContactClosedReason | null = null,
    orderCode: string | null = null,
    invitationLapsed = false,
  ): ConversationView {
    const viewerIsCustomer = conversation.customerId === actor.id;
    const counterpart = viewerIsCustomer
      ? conversation.technician
      : conversation.customer;

    return {
      id: conversation.id,
      bookingId: conversation.bookingId,
      serviceOrderId: conversation.serviceOrderId ?? null,
      status: conversation.status,
      serviceName: conversation.serviceNameSnapshot ?? null,
      orderCode,
      counterpart: this.toParticipantView(counterpart),
      lastMessageAt: conversation.lastMessageAt?.toISOString() ?? null,
      lastMessagePreview: conversation.lastMessagePreview ?? null,
      unreadCount,
      canSend:
        conversation.status === ConversationStatus.ACTIVE &&
        this.isParticipant(conversation, actor) &&
        !closedReason &&
        !invitationLapsed,
      closedReason:
        conversation.status === ConversationStatus.ACTIVE ? closedReason : null,
    };
  }

  private toMessageView(message: Message): MessageView {
    const kind = message.attachmentKind;
    return {
      id: message.id,
      conversationId: message.conversationId,
      senderId: message.senderId,
      content: message.deletedAt ? '' : message.content,
      createdAt: message.createdAt.toISOString(),
      editedAt: message.editedAt?.toISOString() ?? null,
      isDeleted: !!message.deletedAt,
      clientMessageId: message.clientMessageId ?? null,
      isAutomated: message.isAutomated === true,
      attachment:
        !message.deletedAt && (kind === 'image' || kind === 'video')
          ? { kind, mimeType: message.attachmentMime ?? '', sizeBytes: message.attachmentSize ?? null }
          : null,
    };
  }

  /** Participants of a thread, used to fan out thread-list updates. */
  async participantIds(conversationId: string): Promise<string[]> {
    const conversation = await this.conversationRepo.findOne({
      where: { id: conversationId },
      select: { customerId: true, technicianId: true },
    });
    if (!conversation) return [];
    return [conversation.customerId, conversation.technicianId];
  }

  /**
   * Both participants with their names, in the one query participantIds makes: a sent message
   * fans out the thread-list update and names its sender on the other person's phone.
   */
  async participants(conversationId: string): Promise<Array<{ id: string; fullName: string | null }>> {
    const conversation = await this.conversationRepo.findOne({
      where: { id: conversationId },
      relations: { customer: true, technician: true },
      select: {
        id: true,
        customerId: true,
        technicianId: true,
        customer: { id: true, fullName: true },
        technician: { id: true, fullName: true },
      },
    });
    if (!conversation) return [];
    return [
      { id: conversation.customerId, fullName: conversation.customer?.fullName ?? null },
      { id: conversation.technicianId, fullName: conversation.technician?.fullName ?? null },
    ];
  }

  async conversationsByIds(ids: string[]): Promise<Conversation[]> {
    if (ids.length === 0) return [];
    return this.conversationRepo.find({ where: { id: In(ids) } });
  }
}
