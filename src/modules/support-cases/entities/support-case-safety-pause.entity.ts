import { Column, Entity, PrimaryGeneratedColumn } from 'typeorm';

/** D01 (SM R2): a case owner held the completion of an order for safety. In force while releasedAt is null. */
@Entity('support_case_safety_pauses')
export class SupportCaseSafetyPause {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ name: 'case_id', type: 'uuid' })
  caseId: string;

  @Column({ name: 'service_order_id', type: 'uuid' })
  serviceOrderId: string;

  @Column({ type: 'varchar', length: 500 })
  reason: string;

  @Column({ name: 'paused_by', type: 'uuid' })
  pausedBy: string;

  @Column({ name: 'paused_at', type: 'timestamptz' })
  pausedAt: Date;

  @Column({ name: 'pause_command_id', type: 'uuid' })
  pauseCommandId: string;

  @Column({ name: 'pause_fingerprint', type: 'char', length: 64 })
  pauseFingerprint: string;

  @Column({ name: 'released_by', type: 'uuid', nullable: true })
  releasedBy: string | null;

  @Column({ name: 'released_at', type: 'timestamptz', nullable: true })
  releasedAt: Date | null;

  @Column({ name: 'release_reason', type: 'varchar', length: 500, nullable: true })
  releaseReason: string | null;

  @Column({ name: 'release_command_id', type: 'uuid', nullable: true })
  releaseCommandId: string | null;

  @Column({ name: 'release_fingerprint', type: 'char', length: 64, nullable: true })
  releaseFingerprint: string | null;
}
