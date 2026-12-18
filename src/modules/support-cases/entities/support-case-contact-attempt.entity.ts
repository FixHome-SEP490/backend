import { Column, Entity, PrimaryGeneratedColumn } from 'typeorm';

export const CONTACT_PARTIES = ['customer', 'technician'] as const;
export type ContactParty = (typeof CONTACT_PARTIES)[number];
export const CONTACT_OUTCOMES = ['REACHED', 'NO_ANSWER', 'BUSY', 'WRONG_NUMBER', 'CALLBACK_REQUESTED'] as const;
export type ContactOutcome = (typeof CONTACT_OUTCOMES)[number];

/** C05 (SM R2): one call the case owner made, append-only. Staff only; never shown to the customer or the technician. */
@Entity('support_case_contact_attempts')
export class SupportCaseContactAttempt {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ name: 'case_id', type: 'uuid' })
  caseId: string;

  @Column({ type: 'varchar', length: 16 })
  party: ContactParty;

  @Column({ type: 'varchar', length: 24 })
  outcome: ContactOutcome;

  @Column({ name: 'callback_at', type: 'timestamptz', nullable: true })
  callbackAt: Date | null;

  @Column({ type: 'varchar', length: 500, nullable: true })
  note: string | null;

  @Column({ name: 'recorded_by', type: 'uuid' })
  recordedBy: string;

  @Column({ name: 'recorded_at', type: 'timestamptz' })
  recordedAt: Date;

  @Column({ name: 'command_id', type: 'uuid' })
  commandId: string;

  @Column({ name: 'command_fingerprint', type: 'char', length: 64 })
  commandFingerprint: string;
}
