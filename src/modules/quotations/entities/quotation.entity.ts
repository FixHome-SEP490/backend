// src/modules/quotations/entities/quotation.entity.ts
// Spec v1.4: Quotations must be versioned; approved versions are immutable (BRX-020)
import { Entity, Column, OneToMany } from 'typeorm';
import { BaseEntity } from '../../../database/base.entity';
import { QuotationStatus } from '../../../shared/enums';
import { QuotationItem } from './quotation-item.entity';

@Entity('quotations')
export class Quotation extends BaseEntity {
  @Column({ name: 'service_order_id', type: 'uuid' })
  serviceOrderId: string;

  @Column({ name: 'technician_id', type: 'uuid' })
  technicianId: string;

  @Column({
    type: 'enum',
    enum: QuotationStatus,
    default: QuotationStatus.DRAFT,
  })
  status: QuotationStatus;

  // Spec v1.4: Track revision history
  @Column({ type: 'int', default: 1 })
  version: number;

  @Column({ name: 'labor_total', type: 'bigint', default: 0 })
  laborTotal: number;

  @Column({ name: 'parts_total', type: 'bigint', default: 0 })
  partsTotal: number;

  @Column({ type: 'text', nullable: true })
  note?: string | null;

  @Column({ name: 'sent_at', type: 'timestamptz', nullable: true })
  sentAt?: Date | null;

  @Column({ name: 'decided_at', type: 'timestamptz', nullable: true })
  decidedAt?: Date | null;

  /** The customer's words when declining (PO 24/12/2026). */
  @Column({ name: 'decline_reason', type: 'varchar', length: 300, nullable: true })
  declineReason?: string | null;

  /** The technician has read that the customer declined; changes no order and no money. */
  @Column({ name: 'decline_acknowledged_at', type: 'timestamptz', nullable: true })
  declineAcknowledgedAt?: Date | null;

  @OneToMany(() => QuotationItem, (item) => item.quotation)
  items: QuotationItem[];
}

