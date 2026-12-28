import { Column, CreateDateColumn, Entity, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

export type ReturnRequestStatus = 'REQUESTED' | 'NEEDS_INFO' | 'APPROVED' | 'REJECTED';

/** V3 C05: a technician who stopped asks to come back; a service manager decides. One open request per exit. */
@Entity('technician_return_requests')
export class TechnicianReturnRequest {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ name: 'episode_id', type: 'uuid' })
  episodeId: string;

  @Column({ name: 'technician_id', type: 'uuid' })
  technicianId: string;

  @Column({ name: 'request_id', type: 'uuid' })
  requestId: string;

  @Column({ name: 'request_fingerprint', type: 'char', length: 64 })
  requestFingerprint: string;

  @Column({ type: 'varchar', length: 16 })
  status: ReturnRequestStatus;

  @Column({ type: 'varchar', length: 2000 })
  reason: string;

  @Column({ name: 'public_note', type: 'varchar', length: 1000, nullable: true })
  publicNote: string | null;

  @Column({ name: 'internal_note', type: 'varchar', length: 2000, nullable: true })
  internalNote: string | null;

  @Column({ name: 'decided_by', type: 'uuid', nullable: true })
  decidedBy: string | null;

  @Column({ name: 'decided_at', type: 'timestamptz', nullable: true })
  decidedAt: Date | null;

  @Column({ name: 'decision_command_id', type: 'uuid', nullable: true })
  decisionCommandId: string | null;

  @Column({ name: 'decision_fingerprint', type: 'char', length: 64, nullable: true })
  decisionFingerprint: string | null;

  @Column({ type: 'int', default: 0 })
  version: number;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt: Date;
}
