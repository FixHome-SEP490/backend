import { Column, CreateDateColumn, Entity, PrimaryGeneratedColumn } from 'typeorm';

export const ADMIN_RESPONSE_CONCLUSIONS = ['SUPPORT_MANAGER_PLAN', 'REJECT_REQUEST', 'NEED_MORE_INFO'] as const;
export type AdminResponseConclusion = typeof ADMIN_RESPONSE_CONCLUSIONS[number];

/** D02 (SM R2): an admin's answer to one escalation of a case. Internal: only staff read the note. */
@Entity('support_case_admin_responses')
export class SupportCaseAdminResponse {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ name: 'case_id', type: 'uuid' })
  caseId: string;

  /** The SUPPORT_CASE_ESCALATE_ADMIN audit this answers; one answer per escalation. */
  @Column({ name: 'escalation_audit_id', type: 'uuid' })
  escalationAuditId: string;

  @Column({ name: 'admin_id', type: 'uuid' })
  adminId: string;

  @Column({ type: 'varchar', length: 32 })
  conclusion: AdminResponseConclusion;

  @Column({ type: 'varchar', length: 2000 })
  note: string;

  @Column({ name: 'command_id', type: 'uuid' })
  commandId: string;

  @Column({ name: 'command_fingerprint', type: 'char', length: 64 })
  commandFingerprint: string;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;
}
