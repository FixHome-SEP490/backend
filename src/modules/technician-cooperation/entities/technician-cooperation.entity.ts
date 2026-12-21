import { Column, CreateDateColumn, Entity, PrimaryColumn, UpdateDateColumn } from 'typeorm';

export type CooperationState = 'ACTIVE' | 'EXITED';

/** V3 C: whether a technician still cooperates. No row means ACTIVE. */
@Entity('technician_cooperations')
export class TechnicianCooperation {
  @PrimaryColumn({ name: 'technician_id', type: 'uuid' })
  technicianId: string;

  @Column({ type: 'varchar', length: 16, default: 'ACTIVE' })
  state: CooperationState;

  @Column({ name: 'current_episode_id', type: 'uuid', nullable: true })
  currentEpisodeId: string | null;

  @Column({ type: 'int', default: 0 })
  version: number;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt: Date;
}
