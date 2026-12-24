import { ConflictException } from '@nestjs/common';
import { In, type EntityManager } from 'typeorm';
import { appliedTo, collectible, guaranteeOf, visitScope, type Collectible } from '../booking-guarantee/booking-guarantee';
import { Invoice } from '../service-orders/entities/invoice.entity';
import { ServiceOrder } from '../service-orders/entities/service-order.entity';
import type { VoucherPaymentLink } from './entities/voucher-funding.entity';
import type { VoucherFundingAllocation, VoucherInvoiceFundingAllocation } from './voucher-funding-allocation';

type CoveredLink = Pick<VoucherPaymentLink, 'customerDueVnd' | 'guaranteeVnd' | 'guaranteeAllocations'>;

async function scopeOf(manager: EntityManager, scopeId: string, visit: boolean) {
  if (visit) return visitScope(scopeId);
  const order = await manager.findOneBy(ServiceOrder, { id: scopeId });
  return order ? { id: order.bookingId, visitGroupId: null } : null;
}

/** The voucher is taken off first; the booking guarantee then pays from what is left (contract 09B section 9). */
export async function collectibleAfterVoucher(manager: EntityManager, scopeId: string, visit: boolean,
  invoices: readonly Pick<VoucherInvoiceFundingAllocation, 'invoiceId' | 'customerDueVnd'>[], lock = false): Promise<Collectible> {
  const due = await collectible(manager, await scopeOf(manager, scopeId, visit),
    invoices.map(i => ({ invoiceId: i.invoiceId, serviceOrderId: visit ? '' : scopeId, amount: i.customerDueVnd })), lock);
  if (visit && due.held) {
    const rows = await manager.findBy(Invoice, { id: In(invoices.map(i => i.invoiceId)) });
    const orderOf = new Map(rows.map(row => [row.id, row.serviceOrderId]));
    for (const share of [...due.allocations, ...due.held.allocations]) share.serviceOrderId = orderOf.get(share.invoiceId) ?? '';
  }
  return due;
}

/** What a voucher payment really collects; `customerDueVnd` on the link stays the amount after the voucher alone. */
export const linkCollected = (link: CoveredLink): number => link.customerDueVnd - (link.guaranteeVnd ?? 0);

export const invoiceCollected = (link: CoveredLink, allocation: Pick<VoucherInvoiceFundingAllocation, 'invoiceId' | 'customerDueVnd'>): number =>
  allocation.customerDueVnd - appliedTo(link.guaranteeAllocations, allocation.invoiceId);

/** The frozen split of a link as the amounts collected, for allocateFundedVisitCharge. */
export function linkCollection(link: VoucherPaymentLink): VoucherFundingAllocation {
  return {
    invoices: link.allocationSnapshot.map(a => ({ ...a, customerDueVnd: invoiceCollected(link, a) })),
    total: { originalGrossVnd: link.originalGrossVnd, customerDueVnd: linkCollected(link) } as VoucherFundingAllocation['total'],
  };
}

/** The guarantee frozen on a link, locked for the transaction that settles it. */
export async function heldByLink(manager: EntityManager, link: VoucherPaymentLink): Promise<Collectible['held']> {
  const guarantee = await guaranteeOf(manager, await scopeOf(manager, link.scopeId, link.scopeKind === 'VISIT_GROUP'), true);
  const appliedVnd = link.guaranteeVnd ?? 0;
  if (guarantee?.status === 'HELD') return { guarantee, allocations: link.guaranteeAllocations ?? [], appliedVnd };
  if (appliedVnd > 0) throw new ConflictException('Khoản đảm bảo của lượt thanh toán này đã thay đổi.');
  return null;
}
