import { EntityManager, In } from 'typeorm';
import { BookingStatus, PaymentStatus, ServiceOrderStatus } from '../../shared/enums';
import { Booking } from '../bookings/entities/booking.entity';
import { ServiceOrder } from '../service-orders/entities/service-order.entity';
import { Invoice } from '../service-orders/entities/invoice.entity';
import { assertShippingFinancialCutoverAllowed } from './invoice-shipping-snapshot';
import { InterruptionRebook, InterruptionRebookSource } from '../bookings/entities/interruption-rebook.entity';
import { RepairFailureRebook, RepairFailureRebookSource } from '../bookings/entities/repair-failure-rebook.entity';
import { VisitGroupItem } from '../visit-groups/entities/visit-group-item.entity';
import type { VisitPaymentAllocation } from '../visit-groups/entities/visit-group-payment.entity';
import type { VoucherFundingAllocation } from '../vouchers/voucher-funding-allocation';
import { decideVisitInspection, inspectionFeeBasis, type InspectionFeeBasis, type VisitInspectionCandidate, type VisitInspectionStatus } from './inspection-fee';
import { readInspectionFeeTerms } from './inspection-fee-terms';

/** Where one device of a visit stands for the visit's single payment. */
export type VisitDeviceState = 'succeeded' | 'failed' | 'quote_declined' | 'cancelled' | 'open' | 'interrupted';

export interface VisitDeviceCharge {
  sequence: number;
  deviceLabel: string | null;
  bookingId: string;
  serviceName: string | null;
  serviceOrderId: string | null;
  orderCode: string | null;
  state: VisitDeviceState;
  invoiceId: string | null;
  amount: number;
  paid: boolean;
  /** What this device's amount is: a repair invoice, the visit's one inspection fee, or nothing. */
  charge: 'repair' | 'inspection' | 'none';
  financialFollowupRequired?: boolean;
  /** A stopped or failed device already booked again; its draft is consumed, so the customer is not offered it twice. */
  rebooked?: boolean;
  /** Where the new booking is: a visit when several devices were booked together, else the single booking. */
  rebookedTo?: { bookingId: string; visitGroupId: string | null };
}

/** The visit's one inspection fee (C5), or null when no device carries an agreed fee. */
export interface VisitInspectionFee {
  status: VisitInspectionStatus;
  amountVnd: number;
  serviceOrderId: string | null;
  invoiceId: string | null;
}

export interface VisitCharge {
  devices: VisitDeviceCharge[];
  inspectionFee?: VisitInspectionFee | null;
  /** Internal: the fee is due but its invoice is not issued yet; readyVisitCharge issues it. Never serialized. */
  inspectionToIssue?: InspectionFeeBasis;
  /** Unpaid invoices of the devices repaired, the split of the one payment. */
  allocations: VisitPaymentAllocation[];
  total: number;
  /** Devices still being worked on; the visit is paid once none is (PO 21/10/2026, D-MV-19). */
  waiting: number;
  ready: boolean;
  paid: boolean;
  financialFollowupRequired?: boolean;
}

/**
 * The visit's single payment as the server sees it now (PO 21/10/2026): only
 * devices repaired are charged (their invoice was issued when the technician
 * reported completion); a refused quote, "không sửa được" or a cancelled device
 * costs nothing on its own line. When the customer agreed to the inspection fee,
 * the visit may owe one fee instead (C5, see decideVisitInspection). With `lock`, the invoices are locked in id order, so a payment
 * applies exactly the amounts it read.
 */
export async function loadVisitCharge(manager: EntityManager, groupId: string, lock = false): Promise<VisitCharge> {
  const items = await manager.find(VisitGroupItem, { where: { groupId }, order: { sequence: 'ASC' } });
  const bookingIds = items.map((item) => item.bookingId);
  const bookings = bookingIds.length ? await manager.findBy(Booking, { id: In(bookingIds) }) : [];
  const orders = bookingIds.length ? await manager.findBy(ServiceOrder, { bookingId: In(bookingIds) }) : [];
  const orderIds = orders.map((order) => order.id);
  const invoices = orderIds.length
    ? await manager.find(Invoice, { where: { serviceOrderId: In(orderIds) }, order: { id: 'ASC' }, ...(lock ? { lock: { mode: 'pessimistic_write' as const } } : {}) })
    : [];
  const consumed = bookingIds.length
    ? (await Promise.all([InterruptionRebookSource, RepairFailureRebookSource].map((source) => manager.findBy(source, { sourceBookingId: In(bookingIds) })))).flat()
    : [];
  const rebookIds = consumed.map((source) => source.rebookId);
  const rebooks = rebookIds.length
    ? (await Promise.all([InterruptionRebook, RepairFailureRebook].map((rebook) => manager.findBy(rebook, { id: In(rebookIds) })))).flat()
    : [];
  const groupOfRebook = new Map(rebooks.map((rebook) => [rebook.id, rebook.targetVisitGroupId]));
  const rebookedTo = new Map(consumed.map((source) => [source.sourceBookingId,
    { bookingId: source.targetBookingId, visitGroupId: groupOfRebook.get(source.rebookId) ?? null }]));
  const bookingById = new Map(bookings.map((booking) => [booking.id, booking]));
  const orderByBooking = new Map(orders.map((order) => [order.bookingId, order]));
  const invoiceByOrder = new Map(invoices.map((invoice) => [invoice.serviceOrderId, invoice]));
  for (const invoice of invoices) assertShippingFinancialCutoverAllowed(invoice);

  // Preserve the pre-stop allocation eligibility for historical provider callbacks.
  // A stop may hold NEW collection, never reinterpret an already-frozen split.
  const historicallyChargeable = new Set<string>();
  const devices = items.map((item): VisitDeviceCharge => {
    const booking = bookingById.get(item.bookingId);
    const order = orderByBooking.get(item.bookingId) ?? null;
    const invoice = order ? invoiceByOrder.get(order.id) ?? null : null;
    let state: VisitDeviceState = 'open';
    if (item.outcome === 'failed' || item.outcome === 'quote_declined') state = item.outcome;
    else if (booking?.status === BookingStatus.CANCELLED || order?.status === ServiceOrderStatus.CANCELLED) state = 'cancelled';
    else if (order?.completionRequestedAt && invoice) state = 'succeeded';
    if (state === 'succeeded' && order) historicallyChargeable.add(order.id);
    const stopped = item.outcome === 'interrupted' && order?.status !== ServiceOrderStatus.CANCELLED;
    const charged = (state === 'succeeded' || stopped) && invoice ? Number(invoice.grandTotal) : 0;
    if (stopped) state = 'interrupted';
    return {
      sequence: item.sequence,
      deviceLabel: item.deviceLabel ?? null,
      bookingId: item.bookingId,
      serviceName: booking?.serviceNameSnapshot ?? null,
      serviceOrderId: order?.id ?? null,
      orderCode: order?.code ?? null,
      state,
      invoiceId: state === 'succeeded' || state === 'interrupted' ? invoice?.id ?? null : null,
      amount: charged,
      paid: (state === 'succeeded' || stopped) && invoice?.paymentStatus === PaymentStatus.PAID,
      charge: charged > 0 ? 'repair' : 'none',
      ...(stopped && invoice ? { financialFollowupRequired: true } : {}),
      ...((stopped || state === 'failed') && rebookedTo.has(item.bookingId) ? { rebooked: true, rebookedTo: rebookedTo.get(item.bookingId) } : {}),
    };
  });
  const allocations = devices
    .filter((device) => historicallyChargeable.has(device.serviceOrderId!) && !device.paid && device.amount > 0)
    .map((device) => ({ invoiceId: device.invoiceId!, serviceOrderId: device.serviceOrderId!, amount: device.amount }));
  const waiting = devices.filter((device) => device.state === 'open').length;

  // The visit's one inspection fee (C5). Untouched when no device carries agreed terms.
  const agreed = bookings.map((booking) => readInspectionFeeTerms(booking.inspectionFeeTerms)).find(Boolean) ?? null;
  let inspectionFee: VisitInspectionFee | null = null;
  let inspectionToIssue: InspectionFeeBasis | undefined;
  if (agreed) {
    const anySucceeded = devices.some((device) => device.state === 'succeeded');
    const anyInterrupted = items.some((item) => item.outcome === 'interrupted');
    const candidates: VisitInspectionCandidate[] = [];
    if (waiting === 0 && !anySucceeded && !anyInterrupted) {
      for (const device of devices) {
        if (device.state !== 'quote_declined' || !device.serviceOrderId) continue;
        const basis = await inspectionFeeBasis(manager, device.serviceOrderId);
        const invoice = invoiceByOrder.get(device.serviceOrderId) ?? null;
        candidates.push({ serviceOrderId: device.serviceOrderId, basis, invoice });
        if (basis) break;
      }
    }
    const decided = decideVisitInspection({ waiting, anySucceeded, anyInterrupted, candidates });
    const host = decided.host;
    const amountVnd = host?.basis?.amountVnd ?? agreed.amountVnd;
    inspectionFee = { status: decided.status, amountVnd, serviceOrderId: host?.serviceOrderId ?? null, invoiceId: host?.invoice?.id ?? null };
    if (host) {
      const device = devices.find((candidate) => candidate.serviceOrderId === host.serviceOrderId)!;
      device.charge = 'inspection';
      device.amount = amountVnd;
      device.invoiceId = host.invoice?.id ?? null;
      device.paid = decided.status === 'paid';
      if (decided.status === 'due' && host.invoice) {
        allocations.push({ invoiceId: host.invoice.id, serviceOrderId: host.serviceOrderId, amount: amountVnd });
      } else if (decided.status === 'due') {
        inspectionToIssue = host.basis!;
      }
    }
  }

  const total = allocations.reduce((sum, allocation) => sum + allocation.amount, 0) + (inspectionToIssue?.amountVnd ?? 0);
  const financialFollowupRequired = devices.some(device => device.financialFollowupRequired);
  return {
    devices,
    ...(inspectionFee ? { inspectionFee } : {}),
    ...(inspectionToIssue ? { inspectionToIssue } : {}),
    allocations,
    total,
    waiting,
    ready: !financialFollowupRequired && waiting === 0 && (allocations.length > 0 || !!inspectionToIssue),
    paid: !financialFollowupRequired && waiting === 0 && allocations.length === 0 && !inspectionToIssue &&
      (devices.some((device) => device.state === 'succeeded') || inspectionFee?.status === 'paid'),
    ...(financialFollowupRequired ? { financialFollowupRequired: true } : {}),
  };
}

/** True when a payment's frozen split still matches what is owed now, invoice for invoice. */
export function sameAllocations(frozen: VisitPaymentAllocation[], now: VisitPaymentAllocation[]): boolean {
  const key = (list: VisitPaymentAllocation[]) => list.map((a) => `${a.invoiceId}:${Number(a.amount)}`).sort().join('|');
  return frozen.length === now.length && key(frozen) === key(now);
}

/** The payment split for a funded visit; never mutates the original invoice charge. */
export function allocateFundedVisitCharge(
  charge: VisitCharge,
  funding: Pick<VoucherFundingAllocation, 'invoices' | 'total'>,
): { originalGross: number; customerDue: number; allocations: VisitPaymentAllocation[] } {
  const invalid = (): never => { throw new RangeError('Voucher visit allocation is inconsistent.'); };
  if (!charge.ready || charge.waiting !== 0 || charge.paid ||
      !Array.isArray(funding.invoices) || funding.invoices.length !== charge.allocations.length ||
      !Number.isSafeInteger(charge.total) || charge.total <= 0 ||
      funding.total.originalGrossVnd !== charge.total ||
      !Number.isSafeInteger(funding.total.customerDueVnd) || funding.total.customerDueVnd < 0) invalid();
  const byInvoice = new Map(charge.allocations.map(item => [item.invoiceId, item]));
  if (byInvoice.size !== charge.allocations.length) invalid();
  const seen = new Set<string>();
  const allocations = funding.invoices.map(invoice => {
    const original = byInvoice.get(invoice.invoiceId);
    if (!original || seen.has(invoice.invoiceId) ||
        original.amount !== invoice.originalGrossVnd ||
        !Number.isSafeInteger(invoice.customerDueVnd) || invoice.customerDueVnd < 0 ||
        invoice.customerDueVnd > original.amount) invalid();
    seen.add(invoice.invoiceId);
    return { invoiceId: original.invoiceId, serviceOrderId: original.serviceOrderId,
      amount: invoice.customerDueVnd };
  });
  if (allocations.reduce((sum, item) => sum + item.amount, 0) !== funding.total.customerDueVnd) invalid();
  return { originalGross: charge.total, customerDue: funding.total.customerDueVnd, allocations };
}
