// src/modules/service-orders/entities/invoice.entity.ts
// Spec v1.4: Invoice must separate FIXHOME/TECHNICIAN parts and snapshot commission rate
import { Entity, Column, OneToMany } from 'typeorm';
import { BaseEntity } from '../../../database/base.entity';
import { InvoiceKind, PaymentStatus } from '../../../shared/enums';
import { InvoiceItem } from './invoice-item.entity';
import type { ShippingPolicyVersion } from '../../finance/shipping-finance.policy';

@Entity('invoices')
export class Invoice extends BaseEntity {
  @Column({ name: 'service_order_id', type: 'uuid' })
  serviceOrderId: string;

  /** Immutable (DB trigger). INSPECTION: one inspection fee line on a CANCELLED order. */
  @Column({ type: 'varchar', length: 16, default: InvoiceKind.REPAIR })
  kind: InvoiceKind;

  @Column({ name: 'labor_total', type: 'bigint', default: 0 })
  laborTotal: number;

  @Column({ name: 'parts_total', type: 'bigint', default: 0 })
  partsTotal: number;

  // Spec v1.4: Separate FIXHOME vs TECHNICIAN parts for settlement
  @Column({ name: 'fixhome_parts_total', type: 'bigint', default: 0 })
  fixHomePartsTotal: number;

  @Column({ name: 'technician_parts_total', type: 'bigint', default: 0 })
  technicianPartsTotal: number;

  // BRX-061: Record warranty fees separately
  @Column({ name: 'technician_part_warranty_fee_total', type: 'bigint', default: 0 })
  technicianPartWarrantyFeeTotal: number;

  // PO 21/12/2026: fee on declared parts, withheld from the technician's payout, never added to grandTotal.
  @Column({ name: 'parts_warranty_ops_fee', type: 'bigint', default: 0 })
  partsWarrantyOpsFee: number;

  @Column({ name: 'parts_warranty_ops_rate_snapshot', type: 'numeric', precision: 5, scale: 4, default: 0 })
  partsWarrantyOpsRateSnapshot: number;

  @Column({ name: 'shipping_fee', type: 'bigint', default: 0 })
  shippingFee: number;

  @Column({ name: 'shipping_policy_version', type: 'varchar', length: 24, default: 'LEGACY_100_0' })
  shippingPolicyVersion: ShippingPolicyVersion;

  // NULL only for historical legacy rows. No historical monetary backfill.
  @Column({ name: 'customer_shipping_share', type: 'bigint', nullable: true })
  customerShippingShare?: number | null;

  @Column({ name: 'technician_shipping_share', type: 'bigint', nullable: true })
  technicianShippingShare?: number | null;

  // Generated/verified by PostgreSQL at INSERT; immutable with the financial snapshot.
  @Column({ name: 'shipping_shipments', type: 'jsonb', nullable: true })
  shippingShipments?: Array<{
    partRequestId: string;
    additionalCostId: string;
    termsVersion: number | null;
    zeroQuoteVersion?: number;
    consentVersion?: number;
    receiptVersion: number;
    shippingPolicyVersion: 'W3_70_30_V1';
    shippingFee: number;
    customerShippingShare: number;
    technicianShippingShare: number;
  }> | null;

  @Column({ name: 'grand_total', type: 'bigint', default: 0 })
  grandTotal: number;

  @Column({ name: 'commission_base', type: 'varchar', default: 'LABOR' })
  commissionBase: string;

  // Spec v1.4 BRX-026: Commission rate must be snapshotted
  @Column({
    name: 'commission_rate_snapshot',
    type: 'decimal',
    precision: 5,
    scale: 4,
    default: 0.1,
  })
  commissionRateSnapshot: number;

  @Column({ name: 'commission_amount', type: 'bigint', default: 0 })
  commissionAmount: number;

  @Column({
    name: 'payment_status',
    type: 'enum',
    enum: PaymentStatus,
    default: PaymentStatus.UNPAID,
  })
  paymentStatus: PaymentStatus;

  @Column({ name: 'issued_at', type: 'timestamptz', default: () => 'now()' })
  issuedAt: Date;

  @Column({ name: 'paid_at', type: 'timestamptz', nullable: true })
  paidAt?: Date | null;

  @OneToMany(() => InvoiceItem, (item) => item.invoice)
  items: InvoiceItem[];
}

