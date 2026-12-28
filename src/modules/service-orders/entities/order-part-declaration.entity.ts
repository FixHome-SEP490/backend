// src/modules/service-orders/entities/order-part-declaration.entity.ts
import { Column, Entity, Index } from 'typeorm';
import { BaseEntity } from '../../../database/base.entity';
import { OldPartDisposition, PartDeclarationSource, PartDeclarationStatus } from '../../../shared/enums';

const bigintNumber = { to: (v?: number | null) => v, from: (v?: string | number | null) => (v == null ? null : Number(v)) };

/**
 * A part the technician declares in a quotation or extra-cost request. Once `billed` its price is part of the invoice
 * total (PO 21/12/2026) and carries the warranty-operations fee; it is never part of commission. FixHome still
 * warrants workmanship only.
 */
@Entity('order_part_declarations')
@Index('ix_part_decl_order', ['serviceOrderId'])
export class OrderPartDeclaration extends BaseEntity {
  @Column({ name: 'service_order_id', type: 'uuid' })
  serviceOrderId: string;

  @Column({ name: 'quotation_id', type: 'uuid', nullable: true })
  quotationId: string | null;

  @Column({ name: 'additional_cost_request_id', type: 'uuid', nullable: true })
  additionalCostRequestId: string | null;

  @Column({ type: 'varchar', length: 200 })
  name: string;

  @Column({ name: 'brand_model', type: 'varchar', length: 200, nullable: true })
  brandModel: string | null;

  @Column({ type: 'int' })
  quantity: number;

  @Column({ type: 'enum', enum: PartDeclarationSource, enumName: 'part_declaration_source_enum' })
  source: PartDeclarationSource;

  /** The price joins the invoice (PO 21/12/2026). False for records from before that and for parts replaced in a warranty claim. */
  @Column({ type: 'boolean', default: false })
  billed: boolean;

  @Column({ name: 'reference_price_vnd', type: 'bigint', transformer: bigintNumber })
  referencePriceVnd: number;

  /** Days the technician promises for this part (0 = none). Evidence for disputes only: FixHome warrants labour. NULL = not recorded. */
  @Column({ name: 'warranty_days', type: 'int', nullable: true })
  warrantyDays: number | null;

  @Column({ type: 'text', nullable: true })
  note: string | null;

  @Column({ type: 'enum', enum: PartDeclarationStatus, enumName: 'part_declaration_status_enum', default: PartDeclarationStatus.DECLARED })
  status: PartDeclarationStatus;

  @Column({ type: 'varchar', length: 120, nullable: true })
  serial: string | null;

  @Column({ name: 'no_serial', type: 'boolean', default: false })
  noSerial: boolean;

  @Column({ name: 'no_old_part', type: 'boolean', default: false })
  noOldPart: boolean;

  @Column({ name: 'no_old_part_reason', type: 'varchar', length: 500, nullable: true })
  noOldPartReason: string | null;

  @Column({ name: 'old_part_disposition', type: 'enum', enum: OldPartDisposition, enumName: 'old_part_disposition_enum', nullable: true })
  oldPartDisposition: OldPartDisposition | null;

  @Column({ name: 'receipt_amount_vnd', type: 'bigint', nullable: true, transformer: bigintNumber })
  receiptAmountVnd: number | null;

  @Column({ name: 'not_used_reason', type: 'varchar', length: 500, nullable: true })
  notUsedReason: string | null;

  @Column({ name: 'installed_at', type: 'timestamptz', nullable: true })
  installedAt: Date | null;

  /** Set on a part recorded during a warranty visit as the replacement of `replacesId`. */
  @Column({ name: 'warranty_claim_id', type: 'uuid', nullable: true })
  warrantyClaimId: string | null;

  @Column({ name: 'replaces_id', type: 'uuid', nullable: true })
  replacesId: string | null;

  @Column({ name: 'replaced_by_id', type: 'uuid', nullable: true })
  replacedById: string | null;

  @Column({ name: 'replaced_at', type: 'timestamptz', nullable: true })
  replacedAt: Date | null;
}
