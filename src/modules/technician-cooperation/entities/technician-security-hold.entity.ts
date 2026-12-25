import { Column, CreateDateColumn, Entity, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

export type HoldLedger = 'SANDBOX' | 'LIVE';
export type HoldState = 'HELD' | 'RELEASED';
/** Why a HELD hold is not released yet, from the last reconcile read (null once released). */
export type HoldPendingReason = 'ACTIVE_ORDERS' | 'ACTIVE_WARRANTIES' | 'OPEN_CLAIMS' | 'READ_FAILED';

/**
 * FINAL F11: the one security hold of a technician, shared by every exit that needs it (reserves.hold_id). Released
 * once, when none of the orders of those exits is still in progress, under warranty or with an open claim. LIVE (FH-13)
 * lowers what can be withdrawn; SANDBOX is fake money. At most one HELD row per technician and ledger.
 */
@Entity('technician_security_holds')
export class TechnicianSecurityHold {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ name: 'technician_id', type: 'uuid' })
  technicianId: string;

  @Column({ type: 'varchar', length: 16 })
  ledger: HoldLedger;

  @Column({ type: 'varchar', length: 16 })
  state: HoldState;

  @Column({ name: 'amount_vnd', type: 'bigint', transformer: { to: (v: number) => v, from: (v: string | number) => Number(v) } })
  amountVnd: number;

  @Column({ name: 'hold_key', type: 'uuid' })
  holdKey: string;

  @Column({ name: 'release_key', type: 'varchar', length: 80, nullable: true })
  releaseKey: string | null;

  @Column({ name: 'held_at', type: 'timestamptz' })
  heldAt: Date;

  @Column({ name: 'released_at', type: 'timestamptz', nullable: true })
  releasedAt: Date | null;

  @Column({ name: 'release_reason', type: 'varchar', length: 64, nullable: true })
  releaseReason: string | null;

  @Column({ name: 'pending_reason', type: 'varchar', length: 64, nullable: true })
  pendingReason: HoldPendingReason | null;

  @Column({ name: 'last_checked_at', type: 'timestamptz', nullable: true })
  lastCheckedAt: Date | null;

  @Column({ name: 'review_required', type: 'boolean', default: false })
  reviewRequired: boolean;

  @Column({ name: 'review_reason', type: 'varchar', length: 64, nullable: true })
  reviewReason: string | null;

  @Column({ type: 'int', default: 0 })
  version: number;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt: Date;
}
