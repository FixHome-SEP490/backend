import { In, type EntityManager } from 'typeorm';
import { BusinessException } from '../../common/exceptions/business.exception';
import { ErrorCodes } from '../../shared/constants';
import {
  AccountStatus, BookingStatus, CancelActor, QuotationStatus, Role, ServiceOrderStatus, SupportCaseStatus, SupportCaseType,
  WalletTransactionType,
} from '../../shared/enums';
import { AuditLog } from '../audit-log/entities/audit-log.entity';
import { Booking } from '../bookings/entities/booking.entity';
import { applyCustomerWalletEntry } from '../customer-wallet/customer-wallet.service';
import { QUOTE_REJECTED_REASON } from '../finance/inspection-fee-terms';
import { Notification } from '../notifications/entities/notification.entity';
import { ON_BEHALF_OF_CUSTOMER_PREFIX, SYSTEM_CANCEL_REASONS } from '../service-orders/cancel-reasons';
import { ONSITE_INTERRUPTION_ACTION, ONSITE_STOP_ACTION } from '../service-orders/onsite-interruption';
import { TechnicianReportReasonCode } from '../support-cases/dto/technician-report.dto';
import { SupportCase } from '../support-cases/entities/support-case.entity';
import { User } from '../users/entities/user.entity';
import { VisitGroup } from '../visit-groups/entities/visit-group.entity';
import { VisitGroupItem } from '../visit-groups/entities/visit-group-item.entity';
import { creditTechnician } from '../wallet/wallet-entry';
import { BookingGuarantee, GUARANTEE_STATUSES, type GuaranteeAllocation, type GuaranteeStatus } from './entities/booking-guarantee.entity';
import { QuoteDispute, type QuoteDisputeStatus } from './entities/quote-dispute.entity';
import { guaranteeOutcomes } from './guarantee-outcome';
import { GUARANTEE_ENABLED_KEY, guaranteeOffer, guaranteeOffered, type GuaranteePolicy } from './guarantee-policy';

/**
 * The optional booking guarantee (PO 24/12/2026, contract 09B). Plain functions on the caller's transaction, because
 * a booking can end on many paths and each must settle the guarantee in its own transaction.
 *
 * Lock order everywhere: customer (users) → bookings → orders → support case → guarantee → customer wallet → technician wallet.
 * Money is held once and leaves once: every settlement locks the row, checks it is still open, and writes; the ledger
 * keys carry the guarantee id, and the database refuses a second change of an ended row.
 */
export const GUARANTEE_REFERENCE = 'BOOKING_GUARANTEE';
/** How long a manager has before a held guarantee under review counts as overdue. Overdue only reminds. */
export const GUARANTEE_REVIEW_RESPOND_HOURS = 24;

const OPEN_STATUSES: GuaranteeStatus[] = ['HELD', 'REVIEW_PENDING'];
type ScopeBooking = { id: string; visitGroupId?: string | null };
type Actor = { id: string | null; role: string };
const SYSTEM: Actor = { id: null, role: 'system' };
export const vnd = (amount: number) => `${amount.toLocaleString('vi-VN')}đ`;

const isGuarantee = (row: unknown): row is BookingGuarantee => {
  const r = row as Partial<BookingGuarantee> | null | undefined;
  return !!r && (GUARANTEE_STATUSES as readonly string[]).includes(String(r.status)) && Number(r.amountVnd) > 0;
};

/** The guarantee a booking belongs to (its visit's when it is one device of a visit), or null. */
export async function guaranteeOf(manager: EntityManager, booking: ScopeBooking | null | undefined, lock = false): Promise<BookingGuarantee | null> {
  if (!booking) return null;
  const row = await manager.findOne(BookingGuarantee, {
    where: booking.visitGroupId ? { visitGroupId: booking.visitGroupId } : { bookingId: booking.id },
    ...(lock ? { lock: { mode: 'pessimistic_write' as const } } : {}),
  });
  return isGuarantee(row) ? row : null;
}

/**
 * First in the lock order: the customer's row, so two commands about one customer's guarantee never cross. NO KEY UPDATE
 * serializes them without blocking the notices and audit rows other commands insert about the customer. Outside a
 * transaction it is a no-op.
 */
export async function lockCustomer(manager: EntityManager, customerId: string | null | undefined): Promise<void> {
  if (customerId && manager.queryRunner?.isTransactionActive) await manager.query('SELECT id FROM users WHERE id = $1 FOR NO KEY UPDATE', [customerId]);
}

/** The same row, found from a booking, order, visit or invoice, and only when it has a guarantee held: everything else locks nothing new. */
export async function lockGuaranteeCustomer(manager: EntityManager, scope: { bookingId?: string; serviceOrderId?: string; visitGroupId?: string; invoiceId?: string | null; supportCaseId?: string }): Promise<void> {
  if (!manager.queryRunner?.isTransactionActive) return;
  await manager.query(
    `SELECT id FROM users WHERE id = (
       SELECT g.customer_id FROM booking_guarantees g JOIN bookings b ON b.id = g.booking_id OR b.visit_group_id = g.visit_group_id
         LEFT JOIN service_orders so ON so.booking_id = b.id LEFT JOIN invoices i ON i.service_order_id = so.id
        WHERE g.status = 'HELD' AND (b.visit_group_id = $1::uuid OR so.id = $2::uuid OR i.id = $3::uuid OR b.id = $4::uuid
          OR so.id = (SELECT sc.service_order_id FROM support_cases sc WHERE sc.id = $5::uuid)) LIMIT 1) FOR NO KEY UPDATE`,
    [scope.visitGroupId ?? null, scope.serviceOrderId ?? null, scope.invoiceId ?? null, scope.bookingId ?? null, scope.supportCaseId ?? null]);
}

/** Customer, then the visit's lead booking and the visit, then this booking: the order every cancel uses. */
export async function lockBookingChain(manager: EntityManager, booking: Pick<Booking, 'id' | 'visitGroupId' | 'customerId'>): Promise<void> {
  await lockCustomer(manager, booking.customerId);
  const lock = { mode: 'pessimistic_write' as const };
  if (booking.visitGroupId) {
    const lead = await manager.findOne(VisitGroupItem, { where: { groupId: booking.visitGroupId }, order: { sequence: 'ASC' } });
    if (lead) await manager.findOne(Booking, { where: { id: lead.bookingId }, lock });
    await manager.findOne(VisitGroup, { where: { id: booking.visitGroupId }, lock });
  }
  await manager.findOne(Booking, { where: { id: booking.id }, lock });
}

async function audit(manager: EntityManager, actor: Actor, action: string, guaranteeId: string, after: Record<string, unknown>): Promise<void> {
  // Strict: a money decision without its audit row must not commit.
  await manager.insert(AuditLog, { actorUserId: actor.id, actorRole: actor.role, action, resourceType: 'booking_guarantee',
    resourceId: guaranteeId, before: null, after: after as never, ip: null, userAgent: null });
}

/** In the caller's transaction, so a notice exists only when its change committed. */
export async function tell(manager: EntityManager, userIds: Array<string | null | undefined>, title: string, message: string, type: string,
  referenceType: string, referenceId: string): Promise<void> {
  const ids = [...new Set(userIds.filter((id): id is string => !!id))];
  if (ids.length) await manager.insert(Notification, ids.map(userId => ({ userId, title, message, type, referenceType, referenceId, isRead: false })));
}

export async function activeManagerIds(manager: EntityManager): Promise<string[]> {
  const rows = await manager.find(User, { where: { role: Role.SERVICE_MANAGER, status: AccountStatus.ACTIVE, isActive: true }, select: { id: true } });
  return rows.map(row => row.id);
}

/**
 * Sets the money aside in the transaction that creates the booking. The caller has created the booking or visit and
 * holds the customer's row; anything thrown here takes the booking back with it.
 */
export async function holdGuarantee(manager: EntityManager, input: {
  customerId: string; policy: GuaranteePolicy; consent: { policyVersion: string }; bookingId?: string; visitGroupId?: string; now?: Date;
}): Promise<BookingGuarantee> {
  const { customerId, policy } = input;
  if (!await guaranteeOffered(manager, policy, customerId)) {
    throw new BusinessException(ErrorCodes.GUARANTEE_NOT_OFFERED, 'Khoản đảm bảo hiện không áp dụng cho yêu cầu này. Bạn vẫn đặt lịch bình thường.');
  }
  const [wallet] = await manager.query('SELECT balance FROM customer_wallets WHERE user_id = $1 FOR UPDATE', [customerId]) as Array<{ balance: string }>;
  const balance = Number(wallet?.balance ?? 0);
  if (input.consent.policyVersion !== policy.policyVersion) {
    throw new BusinessException(ErrorCodes.GUARANTEE_POLICY_CHANGED, 'Điều khoản khoản đảm bảo vừa thay đổi. Vui lòng xem lại trước khi đặt lịch.',
      { policy: guaranteeOffer(policy, true, balance) });
  }
  if (balance < policy.amountVnd) {
    throw new BusinessException(ErrorCodes.GUARANTEE_INSUFFICIENT_BALANCE, 'Số dư ví không đủ để giữ khoản đảm bảo. Bạn có thể nạp thêm hoặc đặt lịch không cần đảm bảo.',
      { requiredVnd: policy.amountVnd, availableVnd: balance, shortfallVnd: policy.amountVnd - balance });
  }
  const guarantee = await manager.save(BookingGuarantee, manager.create(BookingGuarantee, {
    customerId, bookingId: input.visitGroupId ? null : input.bookingId ?? null, visitGroupId: input.visitGroupId ?? null,
    status: 'HELD', policyVersion: policy.policyVersion, amountVnd: policy.amountVnd, technicianShareBps: policy.technicianShareBps,
    appliedVnd: 0, releasedVnd: 0, retainedVnd: 0, technicianShareVnd: 0, platformShareVnd: 0, allocations: [],
    heldAt: input.now ?? new Date(),
  }));
  await applyCustomerWalletEntry(manager, { userId: customerId, type: 'guarantee_hold', amount: guarantee.amountVnd,
    idempotencyKey: `GUARANTEE_HOLD:${guarantee.id}`, referenceType: GUARANTEE_REFERENCE, referenceId: guarantee.id,
    description: 'Giữ khoản đảm bảo đặt lịch' });
  await audit(manager, { id: customerId, role: Role.CUSTOMER }, 'BOOKING_GUARANTEE_HELD', guarantee.id, {
    amountVnd: guarantee.amountVnd, policyVersion: guarantee.policyVersion, bookingId: guarantee.bookingId, visitGroupId: guarantee.visitGroupId });
  await tell(manager, [customerId], 'Đã giữ khoản đảm bảo', `FixHome đang giữ ${vnd(guarantee.amountVnd)} trong ví của bạn để đảm bảo cho ${guarantee.visitGroupId ? 'lịch sửa nhiều thiết bị' : 'lịch'} vừa đặt. Tiền chưa bị thu.`,
    'GUARANTEE_HELD', guarantee.visitGroupId ? 'VISIT_GROUP' : 'BOOKING', (guarantee.visitGroupId ?? guarantee.bookingId)!);
  return guarantee;
}

/** Writes the one terminal state of a locked guarantee. Returns false when it had already ended. */
async function settle(manager: EntityManager, guarantee: BookingGuarantee, values: Partial<BookingGuarantee> & { status: GuaranteeStatus }): Promise<boolean> {
  if (!OPEN_STATUSES.includes(guarantee.status)) return false;
  const next = { ...values, settledAt: new Date() };
  const written = await manager.update(BookingGuarantee, { id: guarantee.id, status: In(OPEN_STATUSES) }, next as never);
  if (written.affected !== 1) throw new BusinessException(ErrorCodes.CONFLICT, 'Khoản đảm bảo vừa được xử lý. Vui lòng tải lại.');
  Object.assign(guarantee, next);
  if (guarantee.releasedVnd > 0) {
    await applyCustomerWalletEntry(manager, { userId: guarantee.customerId, type: 'guarantee_release', amount: guarantee.releasedVnd,
      idempotencyKey: `GUARANTEE_RELEASE:${guarantee.id}`, referenceType: GUARANTEE_REFERENCE, referenceId: guarantee.id,
      description: 'Trả khoản đảm bảo về ví' });
  }
  return true;
}

type NoticeReference = readonly [referenceType: string, referenceId: string];

/** What a notice about this guarantee names and opens: the order it was decided on, the visit it covers, or the booking while there is no order. */
async function noticeTarget(manager: EntityManager, g: BookingGuarantee): Promise<{ of: string; caseType: SupportCaseType | null; reference: NoticeReference }> {
  const found = (await guaranteeOutcomes(manager, [g.id])).get(g.id);
  const reference: NoticeReference = found?.orderId ? ['SERVICE_ORDER', found.orderId] : g.visitGroupId ? ['VISIT_GROUP', g.visitGroupId] : ['BOOKING', g.bookingId!];
  const code = found?.orderCode ? `đơn #${found.orderCode}` : '';
  return { of: code ? ` của ${code}` : g.visitGroupId ? ' của lịch sửa nhiều thiết bị' : ' của lịch đặt', caseType: found?.caseType ?? null, reference };
}

/** Everything back to the customer. Safe to repeat. */
export async function releaseGuarantee(manager: EntityManager, guarantee: BookingGuarantee, input: {
  reasonText: string; actor?: Actor; decision?: { by: string; requestId: string };
}): Promise<boolean> {
  const done = await settle(manager, guarantee, { status: 'RELEASED', releasedVnd: guarantee.amountVnd, appliedVnd: 0, retainedVnd: 0,
    reasonText: input.reasonText.slice(0, 500), ...(input.decision ? { decidedBy: input.decision.by, decisionRequestId: input.decision.requestId } : {}) });
  if (!done) return false;
  await audit(manager, input.actor ?? SYSTEM, 'BOOKING_GUARANTEE_RELEASED', guarantee.id, { releasedVnd: guarantee.releasedVnd, reason: guarantee.reasonText,
    supportCaseId: guarantee.supportCaseId, decision: input.decision ?? null });
  const target = await noticeTarget(manager, guarantee);
  await tell(manager, [guarantee.customerId], 'Khoản đảm bảo đã về ví', `FixHome đã trả ${vnd(guarantee.amountVnd)} khoản đảm bảo${target.of} về ví của bạn. Lý do: ${guarantee.reasonText}`,
    'GUARANTEE_RELEASED', ...target.reference);
  // A conclusion about a quotation has its own notice to the technician; one about a cancelled visit has none.
  if (input.decision && target.caseType === SupportCaseType.CANCELLATION_REVIEW) {
    await tell(manager, [guarantee.technicianId], 'Quản lý đã kết luận về khoản đảm bảo', `Khoản đảm bảo${target.of} được trả lại cho khách, ví của bạn không có thay đổi. Lý do: ${guarantee.reasonText}`,
      'GUARANTEE_RELEASED', ...target.reference);
  }
  return true;
}

/** Integer split with no đồng lost: the technician's share is rounded down, the platform takes the rest. */
export function splitRetained(amountVnd: number, technicianShareBps: number): { technicianShareVnd: number; platformShareVnd: number } {
  const technicianShareVnd = Math.floor(amountVnd * technicianShareBps / 10000);
  return { technicianShareVnd, platformShareVnd: amountVnd - technicianShareVnd };
}

/** Kept after a service manager's decision: the technician's share to their wallet, the rest is the platform's. */
export async function retainGuarantee(manager: EntityManager, guarantee: BookingGuarantee, input: {
  reasonText: string; technicianId: string; supportCaseId: string; actor: Actor; decision?: { by: string; requestId: string };
}): Promise<boolean> {
  const split = splitRetained(guarantee.amountVnd, guarantee.technicianShareBps);
  const done = await settle(manager, guarantee, { status: 'RETAINED', retainedVnd: guarantee.amountVnd, appliedVnd: 0, releasedVnd: 0, ...split,
    technicianId: input.technicianId, supportCaseId: input.supportCaseId, reasonText: input.reasonText.slice(0, 500),
    ...(input.decision ? { decidedBy: input.decision.by, decisionRequestId: input.decision.requestId } : {}) });
  if (!done) return false;
  if (split.technicianShareVnd > 0) {
    await creditTechnician(manager, input.technicianId, { type: WalletTransactionType.GUARANTEE_COMPENSATION, amount: split.technicianShareVnd,
      referenceType: GUARANTEE_REFERENCE, referenceId: guarantee.id, idempotencyKey: `GUARANTEE_COMPENSATION:${guarantee.id}`,
      description: 'Phần của kỹ thuật viên từ khoản đảm bảo được giữ hợp lệ' });
  }
  await audit(manager, input.actor, 'BOOKING_GUARANTEE_RETAINED', guarantee.id, { retainedVnd: guarantee.retainedVnd, ...split, technicianId: input.technicianId,
    reason: guarantee.reasonText, supportCaseId: input.supportCaseId, decision: input.decision ?? null });
  const target = await noticeTarget(manager, guarantee);
  await tell(manager, [guarantee.customerId], 'Khoản đảm bảo đã được giữ', `Theo kết luận của quản lý dịch vụ, FixHome giữ ${vnd(guarantee.amountVnd)} khoản đảm bảo${target.of}. Ví của bạn không bị trừ thêm. Lý do: ${guarantee.reasonText}`,
    'GUARANTEE_RETAINED', ...target.reference);
  if (split.technicianShareVnd > 0) {
    await tell(manager, [input.technicianId], 'Đã cộng khoản đảm bảo vào ví', `Ví của bạn được cộng ${vnd(split.technicianShareVnd)} từ khoản đảm bảo${target.of} theo kết luận của quản lý dịch vụ. Lý do: ${guarantee.reasonText}`,
      'GUARANTEE_RETAINED', ...target.reference);
  }
  return true;
}

export interface InvoiceShare { invoiceId: string; serviceOrderId: string; amount: number }

/** Spreads a held guarantee over the invoices in the order given; never more than an invoice or than the guarantee. */
export function allocateGuarantee(amountVnd: number, invoices: InvoiceShare[]): GuaranteeAllocation[] {
  let left = amountVnd;
  const out: GuaranteeAllocation[] = [];
  for (const invoice of invoices) {
    const amount = Math.min(left, Math.max(0, invoice.amount));
    if (amount <= 0) continue;
    out.push({ invoiceId: invoice.invoiceId, serviceOrderId: invoice.serviceOrderId, amountVnd: amount });
    left -= amount;
  }
  return out;
}

/** The guarantee a payment may use, locked, with what it covers of these invoices. Null when nothing is held. */
export async function heldForInvoices(manager: EntityManager, booking: ScopeBooking | null | undefined, invoices: InvoiceShare[], lock = false): Promise<{
  guarantee: BookingGuarantee; allocations: GuaranteeAllocation[]; appliedVnd: number;
} | null> {
  const guarantee = await guaranteeOf(manager, booking, lock);
  if (!guarantee || guarantee.status !== 'HELD') return null;
  const allocations = allocateGuarantee(guarantee.amountVnd, invoices);
  return { guarantee, allocations, appliedVnd: allocations.reduce((sum, a) => sum + a.amountVnd, 0) };
}

/** Closes an invoice the guarantee covers in full; the scope is an order, or a visit of several devices. Never throws. */
export interface GuaranteeSettler { settleCoveredByGuarantee(scopeId: string): Promise<boolean> }
export const GUARANTEE_SETTLER = Symbol('GUARANTEE_SETTLER');

export interface Collectible {
  held: Awaited<ReturnType<typeof heldForInvoices>>;
  /** The same invoices with what the customer still pays of each. */
  allocations: InvoiceShare[];
  dueVnd: number;
}

/**
 * What a payment collects for these invoices: their amounts (after a voucher, when there is one) less what the held
 * guarantee pays. Every payment method asks this with `lock` in the transaction that pays, then hands `held` to applyGuarantee.
 */
export async function collectible(manager: EntityManager, booking: ScopeBooking | null | undefined, invoices: InvoiceShare[], lock = false): Promise<Collectible> {
  const held = await heldForInvoices(manager, booking, invoices, lock);
  const allocations = invoices.map(i => ({ invoiceId: i.invoiceId, serviceOrderId: i.serviceOrderId, amount: i.amount - appliedTo(held?.allocations, i.invoiceId) }));
  return { held, allocations, dueVnd: allocations.reduce((sum, a) => sum + a.amount, 0) };
}

/** The booking a visit's guarantee is found by. */
export const visitScope = (visitGroupId: string): ScopeBooking => ({ id: visitGroupId, visitGroupId });

/** What the guarantee pays of one invoice, from amounts already allocated. */
export const appliedTo = (allocations: GuaranteeAllocation[] | undefined, invoiceId: string): number =>
  (allocations ?? []).filter(a => a.invoiceId === invoiceId).reduce((sum, a) => sum + a.amountVnd, 0);

/**
 * The paid end of a guarantee, in the transaction that marks the invoice(s) paid: the allocated part pays the invoice,
 * the rest goes back to the wallet. With cash the technician collected only the remainder, so the allocated part is
 * credited to their wallet; paid online, the order settlement already pays them from the full invoice.
 */
export async function applyGuarantee(manager: EntityManager, held: { guarantee: BookingGuarantee; allocations: GuaranteeAllocation[]; appliedVnd: number } | null,
  input: { cashTechnicians?: Map<string, string>; actor?: Actor } = {}): Promise<void> {
  if (!held) return;
  const { guarantee, allocations, appliedVnd } = held;
  if (appliedVnd <= 0) {
    await releaseGuarantee(manager, guarantee, { reasonText: 'Hóa đơn không cần dùng khoản đảm bảo.', actor: input.actor });
    return;
  }
  const releasedVnd = guarantee.amountVnd - appliedVnd;
  const done = await settle(manager, guarantee, { status: 'APPLIED', appliedVnd, releasedVnd, retainedVnd: 0, allocations,
    reasonText: releasedVnd > 0 ? 'Đã trừ vào hóa đơn sửa chữa, phần còn lại trả về ví.' : 'Đã trừ vào hóa đơn sửa chữa.' });
  if (!done) return;
  const cash: Array<{ technicianId: string; invoiceId: string; serviceOrderId: string; amountVnd: number }> = [];
  for (const allocation of allocations) {
    const technicianId = input.cashTechnicians?.get(allocation.invoiceId);
    if (!technicianId) continue;
    await creditTechnician(manager, technicianId, { type: WalletTransactionType.ADJUSTMENT, amount: allocation.amountVnd,
      referenceType: GUARANTEE_REFERENCE, referenceId: guarantee.id, idempotencyKey: `GUARANTEE_CASH_CREDIT:${guarantee.id}:${allocation.invoiceId}`,
      description: 'Phần hóa đơn khách đã trả bằng khoản đảm bảo (đơn thu tiền mặt)' });
    cash.push({ technicianId, invoiceId: allocation.invoiceId, serviceOrderId: allocation.serviceOrderId, amountVnd: allocation.amountVnd });
  }
  await audit(manager, input.actor ?? SYSTEM, 'BOOKING_GUARANTEE_APPLIED', guarantee.id, { appliedVnd, releasedVnd, allocations, cashCredits: cash });
  const target = await noticeTarget(manager, guarantee);
  await tell(manager, [guarantee.customerId], 'Đã trừ khoản đảm bảo vào hóa đơn', releasedVnd > 0
    ? `Khoản đảm bảo${target.of} đã trừ ${vnd(appliedVnd)} vào hóa đơn, còn ${vnd(releasedVnd)} đã trả về ví của bạn.`
    : `Khoản đảm bảo${target.of} đã trừ ${vnd(appliedVnd)} vào hóa đơn của bạn.`, 'GUARANTEE_APPLIED', ...target.reference);
  if (!cash.length) return;
  const orders = await manager.query('SELECT id, code FROM service_orders WHERE id = ANY($1::uuid[])', [cash.map(credit => credit.serviceOrderId)]) as Array<{ id: string; code: string }>;
  for (const credit of cash) {
    const code = (Array.isArray(orders) ? orders : []).find(order => order.id === credit.serviceOrderId)?.code;
    await tell(manager, [credit.technicianId], 'Đã cộng phần đảm bảo vào ví',
      `Khách trả ${vnd(credit.amountVnd)} của hóa đơn${code ? ` đơn #${code}` : ''} bằng khoản đảm bảo. FixHome đã cộng số tiền này vào ví của bạn.`,
      'GUARANTEE_APPLIED', 'SERVICE_ORDER', credit.serviceOrderId);
  }
}

/** One device of the booking or visit, as the ending rules read it. */
export interface GuaranteeDevice {
  bookingId: string;
  bookingStatus: string;
  windowOver: boolean;
  orderId: string | null;
  orderCode: string | null;
  orderStatus: string | null;
  paid: boolean;
  /** Who holds the order now; null when nobody does. */
  activeTechnicianId: string | null;
  cancelActor: string | null;
  cancelReason: string | null;
  stateAtCancel: string | null;
  /** Who held the order when it was cancelled; null when nobody did. */
  cancelTechnicianId: string | null;
  quotationId: string | null;
  quotationStatus: string | null;
  quotationTechnicianId: string | null;
  disputeStatus: QuoteDisputeStatus | null;
  disputeCaseId: string | null;
  /** The technician stopped this order at the customer's home; it stays open for reconciliation but no work follows. */
  stopReason: string | null;
  stopTechnicianId: string | null;
}

export type GuaranteeEnding =
  | { kind: 'OPEN' }
  | { kind: 'RELEASE'; reasonText: string }
  | { kind: 'REVIEW'; by: 'quote' | 'cancellation'; device: GuaranteeDevice; technicianId: string }
  | { kind: 'RETAIN'; device: GuaranteeDevice; technicianId: string };

type DeviceEnd = 'open' | 'repaired' | 'review_quote' | 'review_cancel' | 'retain' | 'unreasonable' | 'free';

/** Onsite stops the customer may answer for: a manager decides. Any other stop is ours or the device's, so the money goes back. */
const ABSENT_STOP_REASONS: string[] = [TechnicianReportReasonCode.CUSTOMER_ABSENT, TechnicianReportReasonCode.CUSTOMER_UNREACHABLE];
const REVIEW_STOP_REASONS: string[] = [...ABSENT_STOP_REASONS, TechnicianReportReasonCode.AMBIGUOUS];

/** Whether cancelling now, as this actor, is a customer cancel after the technician set out. */
export function customerCancelledAfterDeparture(input: { actor: string | null; reason: string | null; state: string | null; technicianId: string | null }): boolean {
  const forCustomer = input.actor === CancelActor.CUSTOMER
    || ([CancelActor.SERVICE_MANAGER, CancelActor.ADMIN] as string[]).includes(String(input.actor)) && String(input.reason ?? '').startsWith(ON_BEHALF_OF_CUSTOMER_PREFIX);
  return forCustomer && !!input.technicianId && !SYSTEM_CANCEL_REASONS.includes(String(input.reason))
    && ([ServiceOrderStatus.EN_ROUTE, ServiceOrderStatus.UNDER_REPAIR] as string[]).includes(String(input.state));
}

function deviceEnd(d: GuaranteeDevice): DeviceEnd {
  if (!d.orderId) {
    if (d.bookingStatus === BookingStatus.CANCELLED) return 'free';
    // Closed for want of a technician can still be dispatched again until its window is over.
    return d.bookingStatus === BookingStatus.CLOSED && d.windowOver ? 'free' : 'open';
  }
  if (d.orderStatus === ServiceOrderStatus.COMPLETED || d.paid) return 'repaired';
  // A quotation of an earlier technician says nothing about the one who held the order when it ended.
  const endedBy = d.cancelTechnicianId ?? d.stopTechnicianId;
  const sameTechnician = !endedBy || !d.quotationTechnicianId || d.quotationTechnicianId === endedBy;
  // The customer had already disputed the quote: the same case decides, not a second one.
  const review = d.disputeStatus === 'OPEN' && d.quotationTechnicianId && sameTechnician ? 'review_quote' : 'review_cancel';
  // Closed by the manager's conclusion, whoever pressed what before.
  const unreasonable = d.disputeStatus === 'UNREASONABLE' && sameTechnician;
  if (d.orderStatus !== ServiceOrderStatus.CANCELLED) {
    if (d.stopReason) return unreasonable ? 'unreasonable' : REVIEW_STOP_REASONS.includes(d.stopReason) ? review : 'free';
    // The technician gave the order back and nobody took it before the window ended.
    return d.bookingStatus === BookingStatus.CLOSED && !d.activeTechnicianId && d.windowOver ? 'free' : 'open';
  }
  if (unreasonable) return 'unreasonable';
  if (d.cancelActor === CancelActor.CUSTOMER && d.cancelReason === QUOTE_REJECTED_REASON && d.quotationId && d.quotationTechnicianId) {
    return d.disputeStatus === 'REASONABLE' ? 'retain' : 'review_quote';
  }
  if (customerCancelledAfterDeparture({ actor: d.cancelActor, reason: d.cancelReason, state: d.stateAtCancel, technicianId: d.cancelTechnicianId })) return review;
  return 'free';
}

/**
 * What the state of every device says about the guarantee. Kept only when a manager said so; anything unclear goes
 * back to the customer or waits for a manager, never the other way round.
 */
export function decideGuaranteeEnding(devices: GuaranteeDevice[]): GuaranteeEnding {
  const ends = devices.map(device => ({ device, end: deviceEnd(device) }));
  if (!ends.length || ends.some(e => e.end === 'open')) return { kind: 'OPEN' };
  // The payment applies the guarantee; what is still held here was not used by it (a voucher-funded payment).
  if (ends.some(e => e.end === 'repaired')) return { kind: 'RELEASE', reasonText: 'Khoản đảm bảo không được dùng cho hóa đơn này.' };
  if (ends.some(e => e.end === 'unreasonable')) return { kind: 'RELEASE', reasonText: 'Quản lý dịch vụ kết luận báo giá không hợp lý.' };
  const quote = ends.find(e => e.end === 'review_quote');
  if (quote) return { kind: 'REVIEW', by: 'quote', device: quote.device, technicianId: quote.device.quotationTechnicianId! };
  const cancelled = ends.find(e => e.end === 'review_cancel');
  if (cancelled) return { kind: 'REVIEW', by: 'cancellation', device: cancelled.device,
    technicianId: (cancelled.device.cancelTechnicianId ?? cancelled.device.stopTechnicianId)! };
  const kept = ends.find(e => e.end === 'retain');
  if (kept) return { kind: 'RETAIN', device: kept.device, technicianId: kept.device.quotationTechnicianId! };
  return { kind: 'RELEASE', reasonText: 'Yêu cầu sửa chữa đã kết thúc mà không phát sinh khoản cần giữ.' };
}

async function loadDevices(manager: EntityManager, scope: ScopeBooking): Promise<GuaranteeDevice[]> {
  return manager.query(
    `SELECT b.id AS "bookingId", b.status::text AS "bookingStatus",
            (COALESCE(b.preferred_end_at, b.created_at + interval '1 day') < now()) AS "windowOver",
            so.id AS "orderId", so.code AS "orderCode", so.status::text AS "orderStatus",
            (lower(COALESCE(so.payment_status::text, '')) = 'paid') AS paid,
            (SELECT ta.technician_id FROM technician_assignments ta WHERE ta.service_order_id = so.id AND ta.is_active = true LIMIT 1) AS "activeTechnicianId",
            c.actor::text AS "cancelActor", c.reason AS "cancelReason", c.state_at_cancel AS "stateAtCancel", held.technician_id AS "cancelTechnicianId",
            q.id AS "quotationId", q.status::text AS "quotationStatus", q.technician_id AS "quotationTechnicianId",
            d.status AS "disputeStatus", d.support_case_id AS "disputeCaseId", stop.reason AS "stopReason", stop.technician_id AS "stopTechnicianId"
       FROM bookings b
       LEFT JOIN visit_group_items vi ON vi.booking_id = b.id
       LEFT JOIN service_orders so ON so.booking_id = b.id
       LEFT JOIN LATERAL (SELECT x.* FROM cancellations x WHERE x.service_order_id = so.id ORDER BY x.created_at DESC, x.id DESC LIMIT 1) c ON true
       LEFT JOIN technician_assignments held ON held.id = c.technician_assignment_id
       LEFT JOIN LATERAL (SELECT x.* FROM quotations x WHERE x.service_order_id = so.id AND x.status::text = ANY($2::text[])
                           ORDER BY x.version DESC, x.created_at DESC LIMIT 1) q ON true
       LEFT JOIN quote_disputes d ON d.quotation_id = q.id
       LEFT JOIN LATERAL (SELECT s.actor_user_id AS technician_id, COALESCE((SELECT r."after"->'request'->>'reasonCode' FROM audit_logs r
                             WHERE r.resource_type = 'service_order' AND r.resource_id = so.id::text AND r.action = $5 ORDER BY r.created_at DESC LIMIT 1), 'unknown') AS reason
                            FROM audit_logs s WHERE s.resource_type = 'service_order' AND s.resource_id = so.id::text AND s.action = $4 ORDER BY s.created_at DESC LIMIT 1) stop ON true
      WHERE CASE WHEN $3::boolean THEN b.visit_group_id = $1::uuid ELSE b.id = $1::uuid END
      ORDER BY vi.sequence NULLS LAST, b.id`,
    [scope.visitGroupId ?? scope.id, [QuotationStatus.SENT, QuotationStatus.REJECTED, QuotationStatus.SUPERSEDED], !!scope.visitGroupId,
      ONSITE_STOP_ACTION, ONSITE_INTERRUPTION_ACTION],
  );
}

/**
 * What the other quotations of the same request say while the guarantee waits for a manager: one found unreasonable
 * gives the money back whichever case was concluded first; one still disputed must be concluded before anything is kept.
 */
export async function otherQuoteFinding(manager: EntityManager, booking: ScopeBooking, supportCaseId: string): Promise<
  { kind: 'UNREASONABLE' } | { kind: 'DISPUTED'; supportCaseId: string; technicianId: string } | null> {
  const ends = (await loadDevices(manager, booking)).map(device => ({ device, end: deviceEnd(device) }));
  if (ends.some(e => e.end === 'unreasonable')) return { kind: 'UNREASONABLE' };
  const next = ends.find(e => e.end === 'review_quote' && e.device.disputeStatus === 'OPEN' && e.device.disputeCaseId !== supportCaseId);
  return next ? { kind: 'DISPUTED', supportCaseId: next.device.disputeCaseId!, technicianId: next.device.quotationTechnicianId! } : null;
}

/** A guarantee under review waits for another case of the same visit. */
export async function moveGuaranteeReview(manager: EntityManager, guarantee: BookingGuarantee, to: { supportCaseId: string; technicianId: string }, actor: Actor): Promise<void> {
  const moved = await manager.update(BookingGuarantee, { id: guarantee.id, status: 'REVIEW_PENDING' }, { supportCaseId: to.supportCaseId, technicianId: to.technicianId });
  if (moved.affected !== 1) throw new BusinessException(ErrorCodes.CONFLICT, 'Khoản đảm bảo vừa được xử lý. Vui lòng tải lại.');
  await audit(manager, actor, 'BOOKING_GUARANTEE_REVIEW', guarantee.id, { amountVnd: guarantee.amountVnd, by: 'quote', supportCaseId: to.supportCaseId, fromSupportCaseId: guarantee.supportCaseId });
  Object.assign(guarantee, to);
}

export interface CancelGuaranteeView {
  amountVnd: number;
  outcome: 'RELEASE' | 'REVIEW';
  /** Staff only: the outcome when the cancel is marked as asked for by the customer. */
  outcomeIfOnBehalf?: 'RELEASE' | 'REVIEW';
}

/** What cancelling everything still open would do to the held guarantee, from the rules the cancel itself applies. Read only. */
export async function previewGuaranteeOnCancel(manager: EntityManager, booking: ScopeBooking, role: string): Promise<CancelGuaranteeView | null> {
  const guarantee = await guaranteeOf(manager, booking);
  if (!guarantee || guarantee.status !== 'HELD') return null;
  const devices = await loadDevices(manager, booking);
  const outcome = (cancelReason: string): 'RELEASE' | 'REVIEW' => decideGuaranteeEnding(devices.map(d => {
    if (!d.orderId) return { ...d, bookingStatus: BookingStatus.CANCELLED };
    if (d.orderStatus === ServiceOrderStatus.CANCELLED || d.orderStatus === ServiceOrderStatus.COMPLETED || d.stopReason) return d;
    return { ...d, orderStatus: ServiceOrderStatus.CANCELLED, cancelActor: role, cancelReason, stateAtCancel: d.orderStatus, cancelTechnicianId: d.activeTechnicianId };
  })).kind === 'RELEASE' ? 'RELEASE' : 'REVIEW';
  return { amountVnd: guarantee.amountVnd, outcome: outcome(''), ...(role === Role.CUSTOMER ? {} : { outcomeIfOnBehalf: outcome(ON_BEHALF_OF_CUSTOMER_PREFIX) }) };
}

/**
 * Called at the end of every path that ends a device, in its transaction, after its own writes: nothing happens while
 * any device is still going, or when there is no guarantee. Idempotent, so a path may call it for each device.
 */
export async function settleEndedGuarantee(manager: EntityManager, booking: ScopeBooking | null | undefined, actor: Actor = SYSTEM): Promise<void> {
  const guarantee = await guaranteeOf(manager, booking, true);
  if (!guarantee || guarantee.status !== 'HELD') return;
  // Read after the lock: two devices ending at once see each other here, whichever is second.
  const ending = decideGuaranteeEnding(await loadDevices(manager, booking!));
  if (ending.kind === 'OPEN') return;
  if (ending.kind === 'RELEASE') {
    await releaseGuarantee(manager, guarantee, { reasonText: ending.reasonText, actor });
    return;
  }
  if (ending.kind === 'RETAIN') {
    const dispute = await manager.findOneByOrFail(QuoteDispute, { quotationId: ending.device.quotationId! });
    await retainGuarantee(manager, guarantee, { reasonText: dispute.conclusionText ?? 'Báo giá được kết luận là hợp lý.', technicianId: ending.technicianId,
      supportCaseId: dispute.supportCaseId, actor });
    return;
  }
  const { device } = ending;
  const supportCaseId = ending.by === 'quote'
    ? device.disputeCaseId ?? (await openQuoteDispute(manager, { quotationId: device.quotationId!, serviceOrderId: device.orderId!, bookingId: device.bookingId,
      orderCode: device.orderCode ?? '', customerId: guarantee.customerId, technicianId: ending.technicianId, createdByUserId: guarantee.customerId, declined: true })).supportCaseId
    : (await openReviewCase(manager, { caseType: SupportCaseType.CANCELLATION_REVIEW, bookingId: device.bookingId, serviceOrderId: device.orderId!,
      customerId: guarantee.customerId, technicianId: ending.technicianId, createdByUserId: null, orderCode: device.orderCode ?? '',
      reason: !device.stopReason ? `Khách hủy đơn #${device.orderCode ?? ''} sau khi kỹ thuật viên đã xuất phát, cần xem xét khoản đảm bảo`
        : ABSENT_STOP_REASONS.includes(device.stopReason) ? `Khách vắng mặt hoặc không liên lạc được khi kỹ thuật viên đến, đơn #${device.orderCode ?? ''}, cần xem xét khoản đảm bảo`
          : `Kỹ thuật viên dừng đơn #${device.orderCode ?? ''} tại nhà khách, cần xem xét khoản đảm bảo`,
      description: device.cancelReason })).id;
  await manager.update(BookingGuarantee, { id: guarantee.id, status: 'HELD' }, { status: 'REVIEW_PENDING', supportCaseId, technicianId: ending.technicianId,
    reasonText: 'Quản lý dịch vụ đang xem xét. Tiền chưa bị thu.' });
  await audit(manager, actor, 'BOOKING_GUARANTEE_REVIEW', guarantee.id, { amountVnd: guarantee.amountVnd, by: ending.by, supportCaseId, serviceOrderId: device.orderId });
  const why = ending.by === 'quote' ? 'báo giá chưa được kết luận' : !device.stopReason ? 'đơn bị hủy sau khi kỹ thuật viên đã xuất phát'
    : ABSENT_STOP_REASONS.includes(device.stopReason) ? 'kỹ thuật viên báo không gặp hoặc không liên lạc được với bạn' : 'kỹ thuật viên đã dừng đơn tại nhà bạn';
  await tell(manager, [guarantee.customerId], 'Khoản đảm bảo đang được xem xét',
    `Khoản đảm bảo ${vnd(guarantee.amountVnd)} của đơn #${device.orderCode ?? ''} đang chờ quản lý dịch vụ xem xét vì ${why}. Tiền chưa bị thu.`,
    ending.by === 'quote' ? 'QUOTE_DISPUTE_OPENED' : 'SUPPORT_CASE_OPENED', 'SERVICE_ORDER', device.orderId!);
}

/** A support case in the ordinary queue, with every manager told. */
export async function openReviewCase(manager: EntityManager, input: {
  caseType: SupportCaseType; bookingId: string; serviceOrderId: string; customerId: string; technicianId: string | null; createdByUserId: string | null;
  orderCode: string; reason: string; description?: string | null; evidenceRefs?: string[] | null; respondBy?: Date; noticeTitle?: string;
}): Promise<SupportCase> {
  const supportCase = await manager.save(SupportCase, manager.create(SupportCase, {
    caseType: input.caseType, status: SupportCaseStatus.OPEN, bookingId: input.bookingId, serviceOrderId: input.serviceOrderId, customerId: input.customerId,
    technicianId: input.technicianId, createdByUserId: input.createdByUserId, assignedManagerId: null, reason: input.reason,
    description: input.description?.slice(0, 5000) || null, evidenceRefs: input.evidenceRefs?.length ? input.evidenceRefs : null, resolvedAt: null, isUrgent: false,
    respondBy: input.respondBy ?? new Date(Date.now() + GUARANTEE_REVIEW_RESPOND_HOURS * 3_600_000), holdCompletion: false, workflowVersion: 0,
  }));
  await tell(manager, await activeManagerIds(manager), input.noticeTitle ?? (input.caseType === SupportCaseType.QUOTE_DISPUTE ? 'Tranh chấp báo giá cần xem xét' : 'Khoản đảm bảo cần xem xét'),
    input.reason + '.', input.caseType === SupportCaseType.QUOTE_DISPUTE ? 'QUOTE_DISPUTE_OPENED' : 'SUPPORT_CASE_OPENED', 'SUPPORT_CASE', supportCase.id);
  return supportCase;
}

/** The one dispute of a quotation with its case. The caller has checked there is none. */
export async function openQuoteDispute(manager: EntityManager, input: {
  quotationId: string; serviceOrderId: string; bookingId: string; orderCode: string; customerId: string; technicianId: string; createdByUserId: string;
  declined: boolean; customerReason?: string | null; technicianReason?: string | null; customerRequestId?: string | null; technicianRequestId?: string | null;
  itemIds?: string[]; evidenceRefs?: string[] | null; respondBy?: Date;
}): Promise<QuoteDispute> {
  const [quote] = await manager.query('SELECT decline_reason AS "declineReason" FROM quotations WHERE id = $1', [input.quotationId]) as Array<{ declineReason: string | null }>;
  const customerReason = input.customerReason ?? quote?.declineReason ?? null;
  const supportCase = await openReviewCase(manager, { caseType: SupportCaseType.QUOTE_DISPUTE, bookingId: input.bookingId, serviceOrderId: input.serviceOrderId,
    customerId: input.customerId, technicianId: input.technicianId, createdByUserId: input.createdByUserId, orderCode: input.orderCode,
    reason: input.declined ? `Khách từ chối báo giá đơn #${input.orderCode}` : `Khách báo giá không hợp lý, đơn #${input.orderCode}`,
    description: input.technicianReason ?? customerReason, evidenceRefs: input.evidenceRefs, respondBy: input.respondBy });
  return manager.save(QuoteDispute, manager.create(QuoteDispute, { targetType: 'INITIAL_QUOTATION', quotationId: input.quotationId, serviceOrderId: input.serviceOrderId, supportCaseId: supportCase.id,
    status: 'OPEN', customerReason, technicianReason: input.technicianReason ?? null, customerRequestId: input.customerRequestId ?? null,
    technicianRequestId: input.technicianRequestId ?? null, reportedItemIds: input.itemIds ?? [] }));
}

/**
 * The safety net behind the ending paths: a request that ends without a command (its window passed with no technician),
 * or a voucher-funded payment. Each guarantee in its own transaction, bookings locked first like the commands do.
 * Also reminds the managers once about a review past its time; it never decides one.
 */
export async function sweepGuarantees(dataSource: { query: EntityManager['query']; transaction: <T>(work: (manager: EntityManager) => Promise<T>) => Promise<T> },
  onError: (guaranteeId: string, error: unknown) => void, limit = 50): Promise<void> {
  const rows = await dataSource.query(
    `SELECT g.id, g.booking_id AS "bookingId", g.visit_group_id AS "visitGroupId", g.customer_id AS "customerId" FROM booking_guarantees g
      WHERE g.status = 'HELD' AND NOT EXISTS (
        SELECT 1 FROM bookings b LEFT JOIN service_orders so ON so.booking_id = b.id
         WHERE (b.id = g.booking_id OR b.visit_group_id = g.visit_group_id)
           AND (b.status::text IN ('submitted', 'matching')
             OR (b.status::text = 'closed' AND COALESCE(b.preferred_end_at, b.created_at + interval '1 day') >= now() AND COALESCE(so.status::text, '') <> 'cancelled')
             OR (b.status::text NOT IN ('closed', 'cancelled') AND COALESCE(so.status::text, '') NOT IN ('completed', 'cancelled')
               AND NOT EXISTS (SELECT 1 FROM audit_logs a WHERE a.resource_type = 'service_order' AND a.resource_id = so.id::text AND a.action = $2))))
      ORDER BY g.held_at LIMIT $1`, [limit, ONSITE_STOP_ACTION]) as Array<{ id: string; bookingId: string | null; visitGroupId: string | null; customerId: string }>;
  for (const row of rows) {
    try {
      await dataSource.transaction(async manager => {
        await manager.query('SELECT id FROM users WHERE id = $1 FOR NO KEY UPDATE', [row.customerId]);
        await manager.query('SELECT id FROM bookings WHERE id = $1 OR visit_group_id = $2 ORDER BY id FOR UPDATE', [row.bookingId, row.visitGroupId]);
        await settleEndedGuarantee(manager, { id: (row.bookingId ?? row.visitGroupId)!, visitGroupId: row.visitGroupId });
      });
    } catch (error) {
      onError(row.id, error);
    }
  }
  await dataSource.query(
    `INSERT INTO notifications (user_id, title, message, type, is_read, reference_id, reference_type)
     SELECT u.id, 'Khoản đảm bảo quá hạn xem xét', 'Hồ sơ đơn #' || COALESCE(so.code, '') || ' đang giữ khoản đảm bảo của khách và đã quá hạn xem xét.',
            'GUARANTEE_REVIEW_OVERDUE', false, sc.id, 'SUPPORT_CASE'
       FROM booking_guarantees g JOIN support_cases sc ON sc.id = g.support_case_id
       LEFT JOIN service_orders so ON so.id = sc.service_order_id
       JOIN users u ON CASE WHEN sc.assigned_manager_id IS NOT NULL THEN u.id = sc.assigned_manager_id
                            ELSE u.role::text = 'service_manager' AND u.status::text = 'active' AND u.is_active = true END
      WHERE g.status = 'REVIEW_PENDING' AND sc.respond_by < now()
        AND NOT EXISTS (SELECT 1 FROM notifications n WHERE n.type = 'GUARANTEE_REVIEW_OVERDUE' AND n.reference_id = sc.id)`);
}

/** Handed-over orders and visits whose unpaid invoices come to no more than the guarantee held for them. */
export async function guaranteeCoveredScopes(dataSource: { query: EntityManager['query'] }, limit = 50): Promise<string[]> {
  const rows = await dataSource.query(
    `SELECT COALESCE(g.visit_group_id, so.id) AS "scopeId"
       FROM booking_guarantees g JOIN bookings b ON b.id = g.booking_id OR b.visit_group_id = g.visit_group_id
       JOIN service_orders so ON so.booking_id = b.id JOIN invoices i ON i.service_order_id = so.id
      WHERE g.status = 'HELD' AND i.payment_status::text = 'unpaid' AND so.status::text = 'under_repair' AND so.completion_requested_at IS NOT NULL
      GROUP BY COALESCE(g.visit_group_id, so.id), g.amount_vnd
     HAVING SUM(i.grand_total) <= g.amount_vnd
      LIMIT $1`, [limit]) as Array<{ scopeId: string }>;
  return (Array.isArray(rows) ? rows : []).map(row => row.scopeId);
}

export interface GuaranteeView {
  id: string;
  status: GuaranteeStatus;
  amountVnd: number;
  appliedVnd: number;
  releasedVnd: number;
  retainedVnd: number;
  technicianShareVnd?: number;
  platformShareVnd?: number;
  /** Bug 470 (PO 30/12/2026), staff only, while still held: what keeping it would pay, from the share agreed at booking. */
  retainSplit?: { technicianShareBps: number; technicianShareVnd: number; platformShareVnd: number } | null;
  heldAt: Date;
  settledAt: Date | null;
  reasonText: string | null;
  supportCaseId: string | null;
}

/** The guarantee of each of these bookings, keyed by booking id; bookings without one are left out. */
export async function guaranteesOf(manager: EntityManager, bookings: ScopeBooking[]): Promise<Map<string, BookingGuarantee>> {
  if (!bookings.length) return new Map();
  const visits = [...new Set(bookings.map(b => b.visitGroupId).filter((id): id is string => !!id))];
  const found = await manager.find(BookingGuarantee, { where: [{ bookingId: In(bookings.map(b => b.id)) }, ...(visits.length ? [{ visitGroupId: In(visits) }] : [])] });
  const rows = (Array.isArray(found) ? found : []).filter(isGuarantee);
  return new Map(bookings.flatMap((b): Array<[string, BookingGuarantee]> => {
    const row = rows.find(g => (b.visitGroupId ? g.visitGroupId === b.visitGroupId : g.bookingId === b.id));
    return row ? [[b.id, row]] : [];
  }));
}

/** The shares are for staff only. */
export function guaranteeView(g: BookingGuarantee | null, staff: boolean): GuaranteeView | null {
  if (!g) return null;
  // Under review the staff see what keeping it would pay, before deciding.
  const shares = g.status === 'RETAINED' ? { technicianShareVnd: g.technicianShareVnd, platformShareVnd: g.platformShareVnd }
    : g.status === 'REVIEW_PENDING' ? splitRetained(g.amountVnd, g.technicianShareBps) : { technicianShareVnd: 0, platformShareVnd: 0 };
  const live = g.status === 'HELD' || g.status === 'REVIEW_PENDING';
  const retainSplit = live ? { technicianShareBps: g.technicianShareBps, ...splitRetained(g.amountVnd, g.technicianShareBps) } : null;
  return { id: g.id, status: g.status, amountVnd: g.amountVnd, appliedVnd: g.appliedVnd, releasedVnd: g.releasedVnd, retainedVnd: g.retainedVnd,
    ...(staff ? { ...shares, retainSplit } : {}), heldAt: g.heldAt, settledAt: g.settledAt ?? null, reasonText: g.reasonText ?? null, supportCaseId: g.supportCaseId ?? null };
}

/** Both fields are absent while the feature is off and nothing is held: the technician's screens stay as they were. */
export interface TechnicianGuarantee { guaranteeStatus?: 'NONE' | 'HELD' | 'UNKNOWN'; guaranteeAmountVnd?: number }
export const UNKNOWN_GUARANTEE: TechnicianGuarantee = { guaranteeStatus: 'UNKNOWN' };

/** What a technician may know, keyed by booking id: held or not. A failed read says UNKNOWN, never NONE; see TechnicianGuarantee for "off". */
export async function technicianGuarantees(manager: EntityManager, bookings: ScopeBooking[]): Promise<Map<string, TechnicianGuarantee>> {
  const unique = [...new Map(bookings.filter(b => !!b?.id).map(b => [b.id, b])).values()];
  if (!unique.length) return new Map();
  try {
    const rows: Array<{ bookingId: string | null; visitGroupId: string | null; amountVnd: number | string }> = await manager.query(
      `SELECT booking_id AS "bookingId", visit_group_id AS "visitGroupId", amount_vnd AS "amountVnd" FROM booking_guarantees
        WHERE status IN ('HELD', 'REVIEW_PENDING') AND (booking_id = ANY($1::uuid[]) OR visit_group_id = ANY($2::uuid[]))`,
      [unique.map(b => b.id), unique.map(b => b.visitGroupId).filter((id): id is string => !!id)]);
    if (!Array.isArray(rows)) return new Map(unique.map(b => [b.id, UNKNOWN_GUARANTEE]));
    const heldFor = (b: ScopeBooking) => rows.find(r => (b.visitGroupId ? r.visitGroupId === b.visitGroupId : r.bookingId === b.id));
    // Read from the table, not the config cache, so the flag and the rows are of one moment.
    const flag: Array<{ value: string }> = unique.every(heldFor) ? [] : await manager.query('SELECT value FROM system_configs WHERE key = $1', [GUARANTEE_ENABLED_KEY]);
    const none: TechnicianGuarantee = flag[0]?.value === 'true' ? { guaranteeStatus: 'NONE' } : {};
    return new Map(unique.map((b): [string, TechnicianGuarantee] => {
      const row = heldFor(b);
      return [b.id, row ? { guaranteeStatus: 'HELD', guaranteeAmountVnd: Number(row.amountVnd) } : none];
    }));
  } catch {
    return new Map(unique.map(b => [b.id, UNKNOWN_GUARANTEE]));
  }
}
