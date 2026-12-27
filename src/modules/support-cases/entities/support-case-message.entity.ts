import { Column, Entity, Index } from 'typeorm';
import { BaseEntity } from '../../../database/base.entity';

export type SupportChatChannel = 'customer' | 'technician';
export type SupportChatSenderRole = 'manager' | 'customer' | 'technician';

/** B7: one text message on a support case thread (manager side with the customer, or with the technician). */
@Entity('support_case_messages')
@Index('uq_support_case_messages_client', ['caseId', 'channel', 'senderId', 'clientMessageId'], { unique: true })
@Index('ix_support_case_messages_thread', ['caseId', 'channel', 'createdAt', 'id'])
export class SupportCaseMessage extends BaseEntity {
  @Column({ name: 'case_id', type: 'uuid' })
  caseId: string;

  @Column({ type: 'varchar', length: 16 })
  channel: SupportChatChannel;

  @Column({ name: 'sender_id', type: 'uuid' })
  senderId: string;

  @Column({ name: 'sender_role', type: 'varchar', length: 16 })
  senderRole: SupportChatSenderRole;

  @Column({ type: 'text' })
  content: string;

  @Column({ name: 'client_message_id', type: 'varchar', length: 64 })
  clientMessageId: string;

  /** request 27/12/2026: the booking draft this message carries to the customer (written by the draft flow, never by a client). */
  @Column({ name: 'assisted_draft_id', type: 'uuid', nullable: true })
  assistedDraftId?: string | null;
}
