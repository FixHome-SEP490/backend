import { Column, Entity, PrimaryColumn } from 'typeorm';
import type { SupportChatChannel } from './support-case-message.entity';

/** B7: how far one person has read one support case thread. */
@Entity('support_case_chat_reads')
export class SupportCaseChatRead {
  @PrimaryColumn({ name: 'case_id', type: 'uuid' })
  caseId: string;

  @PrimaryColumn({ type: 'varchar', length: 16 })
  channel: SupportChatChannel;

  @PrimaryColumn({ name: 'user_id', type: 'uuid' })
  userId: string;

  @Column({ name: 'last_read_at', type: 'timestamptz' })
  lastReadAt: Date;
}
