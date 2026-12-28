import { BadRequestException, HttpException, Injectable, Logger, NotFoundException, Optional, ServiceUnavailableException } from '@nestjs/common';
import { DataSource, EntityManager, In, QueryFailedError } from 'typeorm';
import { BusinessException } from '../../../common/exceptions/business.exception';
import { ErrorCodes } from '../../../shared/constants/error-codes';
import { ChatAttachmentStorage, type ChatAttachmentContent, type ChatAttachmentFile } from '../../messaging/chat-attachment-storage.service';
import { NotificationsService } from '../../notifications/notifications.service';
import { User } from '../../users/entities/user.entity';
import { SupportCase } from '../entities/support-case.entity';
import { SupportCaseChatRead } from '../entities/support-case-chat-read.entity';
import { SupportCaseMessage, SupportChatChannel, SupportChatSenderRole } from '../entities/support-case-message.entity';
import {
  isSupportChatChannel,
  isSupportChatStaff,
  partyChannelFor,
  senderRoleOf,
  SUPPORT_CHAT_IMAGE_TEXT,
  SUPPORT_CHAT_MANAGER_LABEL,
  SUPPORT_CHAT_PREVIEW_LENGTH,
  supportChatChannels,
  supportChatParty,
  supportChatReadOnlyReason,
  SupportChatReadOnlyReason,
  SupportChatViewer,
} from './support-case-chat.policy';
import { technicianReplacedByConsent } from '../rebook-consent';
import { SupportChatGateway } from './support-case-chat.gateway';
import { assistedDraftSummary, type AssistedDraftSummary } from '../../booking-drafts/assisted-draft-summary';
import { AssistedBookingDraft } from '../../booking-drafts/entities/assisted-booking-draft.entity';
import { MOVE_READ_CURSOR_SQL, unreadAfterCursor } from './read-cursor';

export interface SupportChatMessageView {
  id: string;
  caseId: string;
  channel: SupportChatChannel;
  senderRole: SupportChatSenderRole;
  /** Null for a manager's message read by a customer or technician. */
  senderId: string | null;
  /** "FixHome" for a manager's message read by a customer or technician. */
  senderName: string | null;
  mine: boolean;
  content: string;
  /** Only on the viewer's own messages, so an optimistic bubble can be matched. */
  clientMessageId: string | null;
  createdAt: Date;
  /** The booking draft shown as a card under this message; null for an ordinary message. */
  assistedDraft: AssistedDraftSummary | null;
  /** The photo sent as this message; its bytes are at .../messages/:id/attachment. `content` then only names it for a plain list. */
  attachment: { kind: 'image'; mimeType: string } | null;
}

export interface SupportChatChannelView {
  caseId: string;
  channel: SupportChatChannel;
  canSend: boolean;
  readOnlyReason: SupportChatReadOnlyReason | null;
  /** The customer or technician, for staff only; null for the party itself. */
  counterpart: { userId: string; fullName: string | null } | null;
  unreadCount: number;
  lastMessage: { id: string; senderRole: SupportChatSenderRole; preview: string; createdAt: Date } | null;
  lastReadAt: Date | null;
  counterpartLastReadAt: Date | null;
  /** FINAL F06: the message each read mark stops at (V6 cursor); null for a mark written by an older app (time only). */
  lastReadMessageId: string | null;
  counterpartLastReadMessageId: string | null;
}

export interface SupportChatSendResult {
  message: SupportChatMessageView;
  duplicate: boolean;
}

export const SUPPORT_CHAT_NOTIFICATION_TYPE = 'SUPPORT_CHAT_MESSAGE';
const UNIQUE_VIOLATION = '23505';
const CLIENT_ID_INDEX = 'uq_support_case_messages_client';
const INVALID_IMAGE = 'Chỉ gửi được ảnh JPG, PNG hoặc WebP, tối đa 10 MB.';

/** What one send stores: text, or a photo already in private storage. */
interface SupportChatDraft {
  content: string;
  clientMessageId: string;
  attachment?: { ref: string; mimeType: string; size: number };
}

export function toViewer(actor: { id: string; role: string }): SupportChatViewer {
  return { id: actor.id, role: actor.role, staff: isSupportChatStaff(actor.role) };
}

/** A message as this viewer may see it: the manager behind a message stays hidden from the customer and technician. */
export function toMessageView(
  message: SupportCaseMessage,
  viewer: Pick<SupportChatViewer, 'id' | 'staff'>,
  names: ReadonlyMap<string, string>,
  drafts: ReadonlyMap<string, AssistedDraftSummary> = new Map(),
): SupportChatMessageView {
  const hideSender = !viewer.staff && message.senderRole === 'manager';
  const mine = message.senderId === viewer.id;
  return {
    id: message.id,
    caseId: message.caseId,
    channel: message.channel,
    senderRole: message.senderRole,
    senderId: hideSender ? null : message.senderId,
    senderName: hideSender ? SUPPORT_CHAT_MANAGER_LABEL : names.get(message.senderId) ?? null,
    mine,
    content: message.content,
    clientMessageId: mine ? message.clientMessageId : null,
    createdAt: message.createdAt,
    assistedDraft: (message.assistedDraftId && drafts.get(message.assistedDraftId)) || null,
    attachment: message.attachmentKind === 'image' ? { kind: 'image', mimeType: message.attachmentMime ?? 'image/jpeg' } : null,
  };
}

/**
 * B7 (SM 18/12/2026): chat on a support case, text and (SM-04, 27/12/2026) one private photo per message. Two threads per case, manager side with the customer and
 * manager side with the technician; each party only ever reaches its own. Staff (service managers, admins) read
 * both; only the manager who holds the case writes. A closed case is read-only for everyone.
 */
@Injectable()
export class SupportCaseChatService {
  private readonly logger = new Logger(SupportCaseChatService.name);

  constructor(
    private readonly dataSource: DataSource,
    @Optional() private readonly notifications?: NotificationsService,
    @Optional() private readonly gateway?: SupportChatGateway,
    @Optional() private readonly attachments?: ChatAttachmentStorage,
  ) {}

  // ------------------------------------------------------------------ access

  /** The case and the threads this viewer may read; one 404 for missing, foreign and channel-less cases. */
  private async access(
    manager: EntityManager,
    caseId: string,
    viewer: SupportChatViewer,
    requested?: string,
    lock = false,
  ): Promise<{ supportCase: SupportCase; channels: SupportChatChannel[] }> {
    const supportCase = await manager.findOne(SupportCase, {
      where: { id: caseId },
      ...(lock ? { lock: { mode: 'pessimistic_read' as const } } : {}),
    });
    if (!supportCase) throw new NotFoundException(`Support case ${caseId} not found`);
    let channels: SupportChatChannel[];
    if (viewer.staff) {
      channels = supportChatChannels(supportCase);
    } else {
      const own = partyChannelFor(supportCase, viewer);
      channels = own ? [own] : [];
    }
    if (requested !== undefined) {
      if (!isSupportChatChannel(requested) || !channels.includes(requested)) {
        throw new NotFoundException(`Support case ${caseId} not found`);
      }
      channels = [requested];
    }
    if (!channels.length) throw new NotFoundException(`Support case ${caseId} not found`);
    return { supportCase, channels };
  }

  /** A customer or technician has exactly one thread on their own case. */
  async partyChannel(caseId: string, actor: { id: string; role: string }): Promise<SupportChatChannel> {
    const viewer = toViewer(actor);
    const { channels } = await this.access(this.dataSource.manager, caseId, viewer);
    return channels[0];
  }

  // ------------------------------------------------------------------- reads

  async listChannels(caseId: string, actor: { id: string; role: string }): Promise<SupportChatChannelView[]> {
    const viewer = toViewer(actor);
    const manager = this.dataSource.manager;
    const { supportCase, channels } = await this.access(manager, caseId, viewer);
    return Promise.all(channels.map((channel) => this.channelView(manager, supportCase, channel, viewer)));
  }

  private async channelView(
    manager: EntityManager,
    supportCase: SupportCase,
    channel: SupportChatChannel,
    viewer: SupportChatViewer,
  ): Promise<SupportChatChannelView> {
    const partyId = supportChatParty(supportCase, channel);
    // Staff see when the party read; the party sees when the manager holding the case read.
    const counterpartId = viewer.staff ? partyId : supportCase.assignedManagerId ?? null;
    const [last, mine, theirs, counterpartUser] = await Promise.all([
      manager.findOne(SupportCaseMessage, {
        where: { caseId: supportCase.id, channel },
        order: { createdAt: 'DESC', id: 'DESC' },
      }),
      manager.findOneBy(SupportCaseChatRead, { caseId: supportCase.id, channel, userId: viewer.id }),
      counterpartId
        ? manager.findOneBy(SupportCaseChatRead, { caseId: supportCase.id, channel, userId: counterpartId })
        : Promise.resolve(null),
      viewer.staff && partyId
        ? manager.findOne(User, { where: { id: partyId }, select: { id: true, fullName: true } })
        : Promise.resolve(null),
    ]);
    const unreadCount = await this.unreadFor(manager, supportCase.id, channel, !viewer.staff, viewer.id);
    const replaced = channel === 'technician' && await technicianReplacedByConsent(manager, supportCase.id);
    const readOnlyReason = supportChatReadOnlyReason(supportCase, viewer, channel, replaced);
    return {
      caseId: supportCase.id,
      channel,
      canSend: readOnlyReason === null,
      readOnlyReason,
      counterpart: viewer.staff && partyId ? { userId: partyId, fullName: counterpartUser?.fullName ?? null } : null,
      unreadCount,
      lastMessage: last
        ? {
          id: last.id,
          senderRole: last.senderRole,
          preview: last.content.slice(0, SUPPORT_CHAT_PREVIEW_LENGTH),
          createdAt: last.createdAt,
        }
        : null,
      lastReadAt: mine?.lastReadAt ?? null,
      counterpartLastReadAt: theirs?.lastReadAt ?? null,
      lastReadMessageId: mine?.lastReadMessageId ?? null,
      counterpartLastReadMessageId: theirs?.lastReadMessageId ?? null,
    };
  }

  /**
   * Messages from the other side after the reader's cursor (time, id), compared in SQL against the stored row so the
   * timestamp keeps its microseconds. Same predicate as the inbox and the case list (unreadAfterCursor).
   */
  private async unreadFor(
    manager: EntityManager,
    caseId: string,
    channel: SupportChatChannel,
    readerIsParty: boolean,
    readerId: string,
  ): Promise<number> {
    const rows: Array<{ n: number | string }> = await manager.query(
      `SELECT count(*)::int AS n FROM support_case_messages m
         LEFT JOIN support_case_chat_reads r ON r.case_id = m.case_id AND r.channel = m.channel AND r.user_id = $3
        WHERE m.case_id = $1 AND m.channel = $2 AND ${readerIsParty ? "m.sender_role = 'manager'" : "m.sender_role <> 'manager'"}
          AND ${unreadAfterCursor('m', 'r')}`,
      [caseId, channel, readerId],
    );
    return Number(rows[0]?.n ?? 0);
  }

  /** Newest first; `before` is the id of the oldest message already shown (exact keyset, no timestamp rounding). */
  async listMessages(
    caseId: string,
    requested: string,
    actor: { id: string; role: string },
    query: { limit?: number; before?: string },
  ): Promise<{ data: SupportChatMessageView[]; nextBefore: string | null }> {
    const viewer = toViewer(actor);
    const manager = this.dataSource.manager;
    const { channels } = await this.access(manager, caseId, viewer, requested);
    const channel = channels[0];
    const limit = Math.min(Math.max(query.limit ?? 30, 1), 100);
    const qb = manager
      .createQueryBuilder(SupportCaseMessage, 'm')
      .where('m.case_id = :caseId AND m.channel = :channel', { caseId, channel })
      .orderBy('m.created_at', 'DESC')
      .addOrderBy('m.id', 'DESC')
      .take(limit + 1);
    if (query.before) {
      // A cursor from another thread matches nothing rather than leaking a position.
      qb.andWhere(
        `(m.created_at, m.id) < (SELECT c.created_at, c.id FROM support_case_messages c
           WHERE c.id = :before AND c.case_id = :caseId AND c.channel = :channel)`,
        { before: query.before },
      );
    }
    const rows = await qb.getMany();
    const page = rows.slice(0, limit);
    const [names, drafts] = await Promise.all([this.namesFor(manager, page, viewer), this.draftsFor(manager, page)]);
    return {
      data: page.map((m) => toMessageView(m, viewer, names, drafts)),
      nextBefore: rows.length > limit ? page[page.length - 1].id : null,
    };
  }

  private async namesFor(
    manager: EntityManager,
    messages: SupportCaseMessage[],
    viewer: Pick<SupportChatViewer, 'staff'>,
  ): Promise<Map<string, string>> {
    // A party never learns a manager's name, so those ids are not even looked up for them.
    const ids = [...new Set(messages.filter((m) => viewer.staff || m.senderRole !== 'manager').map((m) => m.senderId))];
    if (!ids.length) return new Map();
    const users = await manager.find(User, { where: { id: In(ids) }, select: { id: true, fullName: true } });
    return new Map(users.map((u) => [u.id, u.fullName]));
  }

  /** The drafts these messages carry, as they are now; only drafts of the message's own case. */
  private async draftsFor(manager: EntityManager, messages: SupportCaseMessage[]): Promise<Map<string, AssistedDraftSummary>> {
    const carriers = messages.filter((m) => m.assistedDraftId);
    if (!carriers.length) return new Map();
    const rows = await manager.find(AssistedBookingDraft, {
      where: { id: In([...new Set(carriers.map((m) => m.assistedDraftId as string))]), caseId: carriers[0].caseId },
    });
    return new Map(rows.map((row) => [row.id, assistedDraftSummary(row)]));
  }

  // ------------------------------------------------------------------ writes

  /**
   * request 27/12/2026: the message that carries a booking draft to the customer, written in the draft's own transaction. The
   * caller already holds the case lock and checked that the sender is the manager in charge of an open case.
   */
  async appendDraftMessage(tx: EntityManager, draft: AssistedBookingDraft, senderId: string, content: string): Promise<SupportCaseMessage> {
    return tx.save(SupportCaseMessage, tx.create(SupportCaseMessage, {
      caseId: draft.caseId, channel: 'customer' as const, senderId, senderRole: 'manager' as const, content,
      clientMessageId: `draft:${draft.id}:${draft.version}`, assistedDraftId: draft.id,
    }));
  }

  /** After commit: shows a draft message to both sides. The draft flow sends its own notice, so none is added here. */
  async publishDraftMessage(message: SupportCaseMessage): Promise<void> {
    const supportCase = await this.dataSource.manager.findOne(SupportCase, { where: { id: message.caseId } }).catch(() => null);
    if (supportCase) await this.publish(supportCase, message, null);
  }

  /** After commit: the card changed state (revised, withdrawn, accepted, declined). A missed event is recovered by the next read. */
  publishDraftChange(draft: AssistedBookingDraft): void {
    try {
      const payload = { caseId: draft.caseId, channel: 'customer', draft: assistedDraftSummary(draft) };
      this.gateway?.emitToCase(draft.caseId, 'support-chat:draft', payload);
      this.gateway?.emitToUser(draft.customerId, 'support-chat:draft', payload);
    } catch (error) {
      this.logger.warn(`Support draft publish failed for case ${draft.caseId}: ${error instanceof Error ? error.message : 'unknown'}`);
    }
  }

  async send(
    caseId: string,
    requested: string,
    actor: { id: string; role: string },
    dto: { content: string; clientMessageId: string },
  ): Promise<SupportChatSendResult> {
    return this.store(caseId, requested, toViewer(actor), { content: dto.content, clientMessageId: dto.clientMessageId });
  }

  /**
   * SM-04: a photo as one message, under exactly the rules of a text message (same thread, same right to write, same
   * retry id). Who may write is checked before the upload, so a stranger or a closed case never stores a file, and again
   * with the row, because an upload takes seconds. A file that ends up on no message is removed.
   */
  async sendImage(
    caseId: string,
    requested: string,
    actor: { id: string; role: string },
    clientMessageId: string,
    file?: ChatAttachmentFile,
  ): Promise<SupportChatSendResult> {
    const viewer = toViewer(actor);
    const manager = this.dataSource.manager;
    const { supportCase, channels } = await this.access(manager, caseId, viewer, requested);
    const channel = channels[0];
    const prior = await manager.findOneBy(SupportCaseMessage, { caseId, channel, senderId: viewer.id, clientMessageId });
    if (!prior) await this.requireWritable(manager, supportCase, viewer, channel);
    if (!this.attachments) throw new ServiceUnavailableException('Chat attachment storage is not configured');
    const image = this.inspectImage(this.attachments, file);
    const draft = { content: SUPPORT_CHAT_IMAGE_TEXT, clientMessageId };
    if (prior) {
      const message = this.sameOrConflict(prior, { ...draft, attachment: { ref: '', ...image } });
      return { message: toMessageView(message, viewer, await this.namesFor(manager, [message], viewer)), duplicate: true };
    }
    const ref = await this.attachments.upload(caseId, 'image', file as ChatAttachmentFile);
    try {
      const result = await this.store(caseId, requested, viewer, { ...draft, attachment: { ref, ...image } });
      if (result.duplicate) await this.attachments.discard(ref, caseId);
      return result;
    } catch (error) {
      // Refused: nothing points at the file. Any other failure may have happened after the row was stored, so the file stays.
      if (error instanceof HttpException) await this.attachments.discard(ref, caseId);
      throw error;
    }
  }

  private inspectImage(storage: ChatAttachmentStorage, file?: ChatAttachmentFile): { mimeType: string; size: number } {
    let detected: ReturnType<ChatAttachmentStorage['inspect']>;
    try {
      detected = storage.inspect(file);
    } catch {
      throw new BadRequestException(INVALID_IMAGE);
    }
    if (detected.kind !== 'image') throw new BadRequestException(INVALID_IMAGE);
    return { mimeType: detected.mimeType, size: (file as ChatAttachmentFile).size };
  }

  /** The bytes of one photo, for anyone who may read that thread; one 404 for another case, another thread and a text message. */
  async imageContent(caseId: string, requested: string, actor: { id: string; role: string }, messageId: string): Promise<ChatAttachmentContent> {
    const manager = this.dataSource.manager;
    const { channels } = await this.access(manager, caseId, toViewer(actor), requested);
    const message = await manager
      .createQueryBuilder(SupportCaseMessage, 'm')
      .addSelect('m.attachmentRef')
      .where('m.id = :messageId AND m.case_id = :caseId AND m.channel = :channel', { messageId, caseId, channel: channels[0] })
      .getOne();
    if (!message?.attachmentRef || message.attachmentKind !== 'image') throw new NotFoundException(`Support case ${caseId} not found`);
    if (!this.attachments) throw new ServiceUnavailableException('Chat attachment storage is not configured');
    return this.attachments.download(message.attachmentRef, caseId);
  }

  private async requireWritable(manager: EntityManager, supportCase: SupportCase, viewer: SupportChatViewer, channel: SupportChatChannel): Promise<void> {
    const replaced = channel === 'technician' && await technicianReplacedByConsent(manager, supportCase.id);
    const reason = supportChatReadOnlyReason(supportCase, viewer, channel, replaced);
    if (reason) {
      throw new BusinessException(ErrorCodes.SUPPORT_CHAT_READ_ONLY, 'Không thể gửi tin trong hồ sơ này', { reason });
    }
  }

  private async store(caseId: string, requested: string, viewer: SupportChatViewer, dto: SupportChatDraft): Promise<SupportChatSendResult> {
    let outcome: {
      message: SupportCaseMessage;
      duplicate: boolean;
      supportCase: SupportCase;
      notifyUserId: string | null;
    };
    try {
      outcome = await this.dataSource.transaction(async (tx) => {
        // FOR SHARE: a case closing at the same moment waits for this message or refuses it, never both.
        const { supportCase, channels } = await this.access(tx, caseId, viewer, requested, true);
        const channel = channels[0];
        const prior = await tx.findOneBy(SupportCaseMessage, {
          caseId, channel, senderId: viewer.id, clientMessageId: dto.clientMessageId,
        });
        // A retry returns what was stored, even after the case closed.
        if (prior) return { message: this.sameOrConflict(prior, dto), duplicate: true, supportCase, notifyUserId: null };

        await this.requireWritable(tx, supportCase, viewer, channel);
        const message = await tx.save(SupportCaseMessage, tx.create(SupportCaseMessage, {
          caseId,
          channel,
          senderId: viewer.id,
          senderRole: senderRoleOf(viewer),
          content: dto.content,
          clientMessageId: dto.clientMessageId,
          ...(dto.attachment ? {
            attachmentKind: 'image' as const, attachmentRef: dto.attachment.ref,
            attachmentMime: dto.attachment.mimeType, attachmentSize: dto.attachment.size,
          } : {}),
        }));

        // Manager writes reach the party; party writes reach the manager holding the case (none yet: nobody).
        const recipient = viewer.staff ? supportChatParty(supportCase, channel) : supportCase.assignedManagerId ?? null;
        let notifyUserId: string | null = null;
        if (recipient) {
          // Only the first unread message notifies, so a burst does not become a burst of notifications.
          const unread = await this.unreadFor(tx, caseId, channel, viewer.staff, recipient);
          if (unread === 1) notifyUserId = recipient;
        }
        return { message, duplicate: false, supportCase, notifyUserId };
      });
    } catch (error) {
      if (!this.isClientIdRace(error)) throw error;
      // Two retries of one message raced; the other one stored it.
      const { supportCase, channels } = await this.access(this.dataSource.manager, caseId, viewer, requested);
      const stored = await this.dataSource.manager.findOneBy(SupportCaseMessage, {
        caseId, channel: channels[0], senderId: viewer.id, clientMessageId: dto.clientMessageId,
      });
      if (!stored) throw error;
      outcome = { message: this.sameOrConflict(stored, dto), duplicate: true, supportCase, notifyUserId: null };
    }

    const names = await this.namesFor(this.dataSource.manager, [outcome.message], viewer);
    const view = toMessageView(outcome.message, viewer, names, await this.draftsFor(this.dataSource.manager, [outcome.message]));
    if (!outcome.duplicate) await this.publish(outcome.supportCase, outcome.message, outcome.notifyUserId);
    return { message: view, duplicate: outcome.duplicate };
  }

  /** A retry carries what was stored: the same text, or a photo of the same type and size. */
  private sameOrConflict(stored: SupportCaseMessage, sent: SupportChatDraft): SupportCaseMessage {
    const photo = sent.attachment ?? null;
    if (stored.content !== sent.content || (stored.attachmentKind === 'image') !== !!photo
      || (photo && (stored.attachmentMime !== photo.mimeType || stored.attachmentSize !== photo.size))) {
      throw new BusinessException(
        ErrorCodes.SUPPORT_CHAT_CLIENT_ID_REUSED,
        'clientMessageId đã được dùng cho một tin khác',
      );
    }
    return stored;
  }

  private isClientIdRace(error: unknown): boolean {
    if (!(error instanceof QueryFailedError)) return false;
    const driver = (error as QueryFailedError & { driverError?: { code?: string; constraint?: string } }).driverError;
    return driver?.code === UNIQUE_VIOLATION && driver.constraint === CLIENT_ID_INDEX;
  }

  async markRead(
    caseId: string,
    requested: string,
    actor: { id: string; role: string },
    throughMessageId?: string,
  ): Promise<{ lastReadAt: Date; lastReadMessageId: string | null }> {
    const viewer = toViewer(actor);
    const { supportCase, channels } = await this.access(this.dataSource.manager, caseId, viewer, requested);
    const channel = channels[0];
    // With `throughMessageId` the thread is read up to that message (the newest one the reader saw), never to the server clock:
    // a message that arrived but was not shown stays unread. Without it (older apps) the whole thread is read now.
    if (throughMessageId) {
      const seen = await this.dataSource.manager.findOne(SupportCaseMessage, { where: { id: throughMessageId, caseId, channel }, select: { id: true } });
      if (!seen) throw new NotFoundException(`Support case ${caseId} not found`);
    }
    const { lastReadAt, lastReadMessageId } = await this.moveCursor(this.dataSource.manager, caseId, channel, viewer.id, throughMessageId ?? null);
    const payload = { caseId, channel, side: viewer.staff ? 'manager' : 'party', lastReadAt, lastReadMessageId };
    this.gateway?.emitToCase(caseId, 'support-chat:read', payload);
    // The party sees "read" only from the manager holding the case, and their own other devices follow along.
    const partyId = supportChatParty(supportCase, channel);
    if (partyId && (!viewer.staff || viewer.id === supportCase.assignedManagerId)) {
      this.gateway?.emitToUser(partyId, 'support-chat:read', payload);
    }
    return { lastReadAt, lastReadMessageId };
  }

  /** Cursors only move forward, by (time, message id). Through a message: set from that row; otherwise the server clock. */
  private async moveCursor(
    manager: EntityManager,
    caseId: string,
    channel: SupportChatChannel,
    userId: string,
    throughMessageId: string | null,
  ): Promise<{ lastReadAt: Date; lastReadMessageId: string | null }> {
    const now = new Date();
    const rows: Array<{ last_read_at: Date; last_read_message_id: string | null }> = await manager.query(
      MOVE_READ_CURSOR_SQL, [caseId, channel, userId, now, throughMessageId]);
    return { lastReadAt: rows[0]?.last_read_at ?? now, lastReadMessageId: rows[0]?.last_read_message_id ?? null };
  }

  // ----------------------------------------------------------- after commit

  private async publish(supportCase: SupportCase, message: SupportCaseMessage, notifyUserId: string | null): Promise<void> {
    try {
      const staffNames = await this.namesFor(this.dataSource.manager, [message], { staff: true });
      const drafts = await this.draftsFor(this.dataSource.manager, [message]);
      // The staff room is shared by several managers, so `mine` there is computed by each client from senderId,
      // and clientMessageId rides along so the sending manager can match its pending bubble.
      this.gateway?.emitToCase(supportCase.id, 'support-chat:message', {
        caseId: supportCase.id,
        channel: message.channel,
        message: { ...toMessageView(message, { id: '', staff: true }, staffNames, drafts), clientMessageId: message.clientMessageId },
      });
      const partyId = supportChatParty(supportCase, message.channel);
      if (partyId) {
        const partyNames = await this.namesFor(this.dataSource.manager, [message], { staff: false });
        this.gateway?.emitToUser(partyId, 'support-chat:message', {
          caseId: supportCase.id,
          channel: message.channel,
          message: toMessageView(message, { id: partyId, staff: false }, partyNames, drafts),
        });
      }
      if (notifyUserId && this.notifications) {
        await this.notifications.createNotification({
          userId: notifyUserId,
          type: SUPPORT_CHAT_NOTIFICATION_TYPE,
          referenceType: 'SUPPORT_CASE',
          referenceId: supportCase.id,
          ...supportChatNotice(message.senderRole, message.channel),
        });
      }
    } catch (error) {
      // The message is stored; a missed live update or notice is recovered by the next read.
      this.logger.warn(`Support chat publish failed for case ${supportCase.id}: ${error instanceof Error ? error.message : 'unknown'}`);
    }
  }
}

/** Notification text never carries the message itself. */
export function supportChatNotice(
  senderRole: SupportChatSenderRole,
  channel: SupportChatChannel,
): { title: string; message: string } {
  if (senderRole === 'manager') {
    return {
      title: 'Tin nhắn mới từ FixHome',
      message: 'FixHome vừa nhắn cho bạn về yêu cầu hỗ trợ. Mở để xem.',
    };
  }
  return {
    title: 'Tin nhắn mới trong hồ sơ hỗ trợ',
    message: channel === 'customer'
      ? 'Khách hàng vừa nhắn trong hồ sơ hỗ trợ bạn đang phụ trách.'
      : 'Kỹ thuật viên vừa nhắn trong hồ sơ hỗ trợ bạn đang phụ trách.',
  };
}
