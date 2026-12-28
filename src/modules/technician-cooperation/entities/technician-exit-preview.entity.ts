import { Column, CreateDateColumn, Entity, PrimaryGeneratedColumn } from 'typeorm';
import type { ExitReasonCode, ExitConfigSnapshot, ObligationSnapshot, ReserveQuote } from '../cooperation.types';

/** V3 C: what the technician saw at step 1 (short lived, no effect). */
@Entity('technician_exit_previews')
export class TechnicianExitPreview {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ name: 'technician_id', type: 'uuid' })
  technicianId: string;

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

  @Column({ name: 'reserve_quote', type: 'jsonb' })
  reserveQuote: ReserveQuote;

  @Column({ type: 'char', length: 64 })
  fingerprint: string;

  @Column({ name: 'expires_at', type: 'timestamptz' })
  expiresAt: Date;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;
}
