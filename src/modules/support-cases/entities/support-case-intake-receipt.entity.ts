import { Column, CreateDateColumn, Entity, PrimaryColumn } from 'typeorm';

export type SupportCaseIntakeOutcome = 'created' | 'open_case';

/** A01: what one manager intake command did. The request id maps to exactly one case for good. */
@Entity('support_case_intake_receipts')
export class SupportCaseIntakeReceipt {
  @PrimaryColumn({ name: 'request_id', type: 'uuid' })
  requestId: string;

  @Column({ name: 'case_id', type: 'uuid' })
  caseId: string;

  @Column({ name: 'actor_user_id', type: 'uuid' })
  actorUserId: string;

  @Column({ name: 'service_order_id', type: 'uuid' })
  serviceOrderId: string;

  @Column({ name: 'case_type', type: 'varchar', length: 64 })
  caseType: string;

  @Column({ name: 'contact_source', type: 'varchar', length: 32 })
  contactSource: string;

  @Column({ type: 'varchar', length: 16 })
  outcome: SupportCaseIntakeOutcome;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;
}
