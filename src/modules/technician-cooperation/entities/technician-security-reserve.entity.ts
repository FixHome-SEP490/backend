import { Column, CreateDateColumn, Entity, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';
import type { ReserveQuote } from '../cooperation.types';

export type ReserveState = 'NONE' | 'HELD' | 'RELEASED' | 'OWNER_REVIEW';

/**
 * V3 C03: the security reserve of one exit. Never deducted, never a debt: HELD only lowers what can be withdrawn, and is
 * released exactly once. With technician.cooperation_reserve_live off it is always NONE (display only).
 */
@Entity('technician_security_reserves')
export class TechnicianSecurityReserve {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ name: 'episode_id', type: 'uuid' })
  episodeId: string;

  @Column({ name: 'technician_id', type: 'uuid' })
  technicianId: string;

  /** The shared hold this exit uses (LIVE or SANDBOX); null when nothing is held (or a V3 reserve held on its own). */
  @Column({ name: 'hold_id', type: 'uuid', nullable: true })
  holdId: string | null;

  @Column({ name: 'wallet_id', type: 'uuid', nullable: true })
  walletId: string | null;

  @Column({ type: 'varchar', length: 16 })
  state: ReserveState;

  @Column({ name: 'amount_vnd', type: 'bigint', transformer: { to: (v: number) => v, from: (v: string | number) => Number(v) } })
  amountVnd: number;

  @Column({ type: 'jsonb' })
  quote: ReserveQuote;

  @Column({ name: 'held_at', type: 'timestamptz', nullable: true })
  heldAt: Date | null;

  @Column({ name: 'released_at', type: 'timestamptz', nullable: true })
  releasedAt: Date | null;

  @Column({ name: 'release_reason', type: 'varchar', length: 64, nullable: true })
  releaseReason: string | null;

  @Column({ type: 'int', default: 0 })
  version: number;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt: Date;
}
