import { Column, CreateDateColumn, Entity, PrimaryGeneratedColumn } from 'typeorm';
import type { ExitReasonCode, ExitConfigSnapshot, ObligationSnapshot } from '../cooperation.types';

/** V3 C: one confirmed exit, kept forever. Ends when a return request is approved. */
@Entity('technician_exit_episodes')
export class TechnicianExitEpisode {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ name: 'technician_id', type: 'uuid' })
  technicianId: string;

  @Column({ name: 'preview_id', type: 'uuid' })
  previewId: string;

  @Column({ name: 'request_id', type: 'uuid' })
  requestId: string;

  @Column({ name: 'request_fingerprint', type: 'char', length: 64 })
  requestFingerprint: string;

  @Column({ name: 'reason_code', type: 'varchar', length: 32 })
  reasonCode: ExitReasonCode;

  @Column({ name: 'reason_text', type: 'varchar', length: 500, nullable: true })
  reasonText: string | null;

  @Column({ name: 'policy_version', type: 'varchar', length: 32 })
  policyVersion: string;

  @Column({ name: 'config_snapshot', type: 'jsonb' })
  configSnapshot: ExitConfigSnapshot;

  @Column({ name: 'obligation_snapshot', type: 'jsonb' })
  obligationSnapshot: ObligationSnapshot;

  @Column({ name: 'receipt_no', type: 'varchar', length: 32 })
  receiptNo: string;

  @Column({ name: 'confirmed_at', type: 'timestamptz' })
  confirmedAt: Date;

  @Column({ name: 'obligations_cleared_at', type: 'timestamptz', nullable: true })
  obligationsClearedAt: Date | null;

  @Column({ name: 'ended_at', type: 'timestamptz', nullable: true })
  endedAt: Date | null;

  @Column({ name: 'ended_by_return_request_id', type: 'uuid', nullable: true })
  endedByReturnRequestId: string | null;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;
}
