import { Column, CreateDateColumn, Entity, PrimaryGeneratedColumn } from 'typeorm';

/** FINAL F11: fake-money ledger for UAT. One HOLD and at most one RELEASE per hold; never a wallet row. */
@Entity('technician_sandbox_ledger_entries')
export class TechnicianSandboxLedgerEntry {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ name: 'hold_id', type: 'uuid' })
  holdId: string;

  @Column({ name: 'technician_id', type: 'uuid' })
  technicianId: string;

  @Column({ type: 'varchar', length: 16 })
  kind: 'HOLD' | 'RELEASE';

  @Column({ name: 'amount_vnd', type: 'bigint', transformer: { to: (v: number) => v, from: (v: string | number) => Number(v) } })
  amountVnd: number;

  @Column({ name: 'idempotency_key', type: 'varchar', length: 80 })
  idempotencyKey: string;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;
}
