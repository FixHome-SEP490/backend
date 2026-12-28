import type { EntityManager } from 'typeorm';
import { InvoiceKind, PaymentStatus } from '../../shared/enums';
import { InvoiceItem } from '../service-orders/entities/invoice-item.entity';
import type { Invoice } from '../service-orders/entities/invoice.entity';
import { inspectionFeeBasis, type InspectionFeeBasis } from './inspection-fee';
import { INSPECTION_FEE_SOURCE_TYPE } from './inspection-fee-terms';
import { loadVisitCharge } from './visit-charge';

/**
 * The basis of a valid INSPECTION invoice, paid or not: every condition of mục 4.1
 * plus, for a visit, C5 naming this exact invoice. Null for REPAIR or on any doubt.
 */
export async function inspectionInvoiceBasis(
  manager: EntityManager,
  invoice: Pick<Invoice, 'id' | 'kind' | 'serviceOrderId' | 'laborTotal' | 'grandTotal'>,
): Promise<InspectionFeeBasis | null> {
  if (invoice.kind !== InvoiceKind.INSPECTION) return null;
  const basis = await inspectionFeeBasis(manager, invoice.serviceOrderId);
  if (!basis || Number(invoice.laborTotal) !== basis.amountVnd || Number(invoice.grandTotal) !== basis.amountVnd) return null;
  const lines = await manager.findBy(InvoiceItem, { invoiceId: invoice.id });
  if (lines.length !== 1 || lines[0].sourceType !== INSPECTION_FEE_SOURCE_TYPE || lines[0].sourceItemId !== basis.scopeId) return null;
  if (basis.visitGroupId) {
    const fee = (await loadVisitCharge(manager, basis.visitGroupId)).inspectionFee;
    if (!fee || (fee.status !== 'due' && fee.status !== 'paid') ||
        fee.serviceOrderId !== invoice.serviceOrderId || fee.invoiceId !== invoice.id) return null;
  }
  return basis;
}

/** The one exception that lets a CANCELLED order's invoice be paid. REPAIR invoices are never payable here. */
export async function isPayableInspectionInvoice(
  manager: EntityManager,
  invoice: Pick<Invoice, 'id' | 'kind' | 'serviceOrderId' | 'laborTotal' | 'grandTotal' | 'paymentStatus'>,
): Promise<boolean> {
  return invoice.paymentStatus === PaymentStatus.UNPAID && !!(await inspectionInvoiceBasis(manager, invoice));
}
