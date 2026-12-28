import { createHash } from 'crypto';
import { EntityManager } from 'typeorm';
import { BusinessException } from '../../common/exceptions/business.exception';
import { ErrorCodes } from '../../shared/constants';
import { BookingStatus, PaymentStatus, Role, ServiceOrderStatus } from '../../shared/enums';
import { Booking } from '../bookings/entities/booking.entity';
import { type CancelGuaranteeView, previewGuaranteeOnCancel, visitScope } from '../booking-guarantee/booking-guarantee';
import { VisitGroup } from '../visit-groups/entities/visit-group.entity';
import { VisitGroupItem } from '../visit-groups/entities/visit-group-item.entity';
import type { ReputationService, ViolationTerms } from '../reputation/reputation.service';
import type { ReputationPenalty } from '../reputation/reputation-rules';
import { findArrival } from './arrival-evidence';
import { ServiceOrder } from './entities/service-order.entity';
import { TechnicianAssignment } from './entities/technician-assignment.entity';
import { hasOnsiteInterruption } from './onsite-interruption';
import { checkOverrunRelease } from './overrun-release';
import { INSPECTION_FEE_LINE_LABEL, readInspectionFeeTerms } from '../finance/inspection-fee-terms';
import { ServiceOrderStateMachine } from './service-order-state-machine';

/**
 * L02 (SM UAT closure 23/12/2026): what a cancellation would do, from the same rules the cancel command applies.
 * The preview reads only (no locks, no writes). Its token is a hash of everything it shows, so a confirm carrying
 * the token is refused when anything shown has changed (state, technician, points, configured penalty).
 * Rules are mirrored, not changed: a customer loses points whenever they cancel an order that is not cancelled yet,
 * even while it waits for a replacement technician (PO question, see report).
 */
export type CancelActor = { id: string; role: string };

export type CancelBlockedReason =
  | 'ALREADY_CANCELLED'
  | 'VISIT_GROUP_USE_VISIT_CANCEL'
  | 'STAFF_UNDER_REPAIR_USE_RESOLVE'
  | 'CUSTOMER_UNDER_REPAIR'
  | 'TECHNICIAN_ARRIVED'
  | 'ONSITE_INTERRUPTION'
  | 'STATE_NOT_CANCELLABLE'
  | 'VISIT_ALREADY_CANCELLED'
  /** Staff: more than one active assignment; the staff cancel refuses it whatever snapshot is sent. */
  | 'MULTIPLE_ACTIVE_ASSIGNMENTS'
  /** Technician withdrawal on a paid order: closed only by a manager if no replacement is found, which the preview cannot know. */
  | 'MANAGER_REVIEW_REQUIRED';

export type CancelPenaltyRule =
  | 'CUSTOMER_CANCEL_HELD_ORDER'
  | 'CUSTOMER_CANCEL_WAITING_REPLACEMENT'
  | 'TECHNICIAN_WITHDRAWAL'
  | 'TECHNICIAN_REPLACEMENT_REPORTED'
  | 'STAFF_CANCEL_NO_POINTS'
  | 'NO_TECHNICIAN_YET'
  | 'NO_POINTS';

export type CancelConsequence =
  | { kind: 'none' }
  | { kind: 'suspend'; hours: number; label: string; target: 'booking' | 'jobs' }
  | { kind: 'lock' };

export interface CancelPenaltyView {
  /** False when the points could not be computed (reputation not available): the client must not show 0. */
  penaltyKnown: boolean;
  applies: boolean;
  subject: 'customer' | 'technician' | null;
  rule: CancelPenaltyRule;
  configuredPoints: number | null;
  pointsBefore: number | null;
  delta: number | null;
  pointsAfter: number | null;
  consequence: CancelConsequence | null;
}

export interface CancelWaiverView {
  code: 'DELAY_NOTICE_CANCEL';
  /**
   * The customer can instead answer the delay notice with "hủy không phí" (decide-delay, a separate command, no points).
   * For a visit that answer cancels every device together.
   */
  available: boolean;
  /** The order whose delay notice to answer (decide-delay on this order); null when not available. */
  orderId: string | null;
}

export interface CancelPreviewRow {
  orderId: string;
  status: ServiceOrderStatus;
  /** Staff only (as on the order read); null for the customer and the technician. The token still covers it. */
  activeAssignmentId: string | null;
}

/**
 * Present only when the booking froze inspection-fee terms (policy ON at booking time). A cancel never charges the fee:
 * it is issued only when the customer refuses the official quotation after a valid check-in (inspectionFeeBasis).
 */
export interface CancelInspectionFeeView {
  label: string;
  agreedAmountVnd: number;
  policyVersion: string;
  /** Always 0 for a cancel. */
  amountVnd: 0;
  appliesOnCancel: false;
  appliesWhen: 'QUOTATION_REFUSED_AFTER_CHECK_IN';
}

export function cancelInspectionFeeView(terms: unknown): CancelInspectionFeeView | null {
  const t = readInspectionFeeTerms(terms);
  if (!t) return null;
  return { label: INSPECTION_FEE_LINE_LABEL, agreedAmountVnd: t.amountVnd, policyVersion: t.policyVersion, amountVnd: 0,
    appliesOnCancel: false, appliesWhen: 'QUOTATION_REFUSED_AFTER_CHECK_IN' };
}

export interface CancelPreview {
  scope: 'order' | 'visit_group';
  orderId: string | null;
  visitGroupId: string | null;
  actorRole: string;
  allowed: boolean;
  blockedReason: CancelBlockedReason | null;
  status: ServiceOrderStatus | null;
  technicianHolds: boolean;
  ordersAffected: number;
  orders: CancelPreviewRow[];
  penalty: CancelPenaltyView;
  waivers: CancelWaiverView[];
  /** Staff only: cancelling on the customer's behalf after check-in makes the cancellation eligible for a Priority Boost. */
  priorityBoostIfOnBehalf: boolean | null;
  /** Staff only: the values the staff cancel command requires (expectedStatus / expectedAssignmentId). */
  snapshot: { expectedStatus: ServiceOrderStatus; expectedAssignmentId: string | null } | null;
  /** Omitted (not null) when the booking has no inspection-fee terms, so existing clients see the same shape. */
  inspectionFee?: CancelInspectionFeeView;
  /** The booking guarantee this cancel would settle; null when none is held, the cancel is refused, or a technician asks. */
  guarantee: CancelGuaranteeView | null;
  previewToken: string;
  computedAt: string;
}

export interface CancelPreviewDeps {
  reputation?: Pick<ReputationService, 'previewViolation'> | null;
  /** Null when reputation is not available: penaltyKnown is then false, never 0. */
  terms: ViolationTerms | null;
  delayWindowMinutes: number;
}

const STAFF = [Role.SERVICE_MANAGER, Role.ADMIN] as string[];

/** A delay notice speaks for the technician who sent it, not for whoever took the order afterwards. */
export const noticePredates = (order: Pick<ServiceOrder, 'delayNoticedAt'>, assignment: Pick<TechnicianAssignment, 'assignedAt'> | null): boolean =>
  !!order.delayNoticedAt && !!assignment?.assignedAt && new Date(order.delayNoticedAt) < new Date(assignment.assignedAt);

function consequenceOf(penalty: ReputationPenalty, role: Role): CancelConsequence {
  if (penalty.kind === 'suspend') return { kind: 'suspend', hours: penalty.hours, label: penalty.label, target: role === Role.CUSTOMER ? 'booking' : 'jobs' };
  return penalty.kind === 'lock' ? { kind: 'lock' } : { kind: 'none' };
}

function noPoints(rule: CancelPenaltyRule, subject: CancelPenaltyView['subject'] = null): CancelPenaltyView {
  return { penaltyKnown: true, applies: false, subject, rule, configuredPoints: null, pointsBefore: null, delta: null, pointsAfter: null, consequence: null };
}

/** The deduction `penalize` would make for this user now; unknown (never 0) when it cannot be computed. */
async function pointsView(manager: EntityManager, deps: CancelPreviewDeps, userId: string, role: Role, serviceOrderId: string, rule: CancelPenaltyRule): Promise<CancelPenaltyView> {
  const subject = role === Role.CUSTOMER ? 'customer' : 'technician';
  const unknown: CancelPenaltyView = { penaltyKnown: false, applies: true, subject, rule, configuredPoints: null, pointsBefore: null, delta: null, pointsAfter: null, consequence: null };
  if (!deps.reputation || !deps.terms) return unknown;
  const preview = await deps.reputation.previewViolation(manager, { userId, role, serviceOrderId }, deps.terms);
  if (!preview) return unknown;
  if (!preview.applies || !preview.outcome) return noPoints('TECHNICIAN_REPLACEMENT_REPORTED', subject);
  const o = preview.outcome;
  return { penaltyKnown: true, applies: true, subject, rule, configuredPoints: o.cost, pointsBefore: o.pointsBefore, delta: o.delta, pointsAfter: o.pointsAfter, consequence: consequenceOf(o.penalty, role) };
}

/** sha256 of every value the preview shows (no timestamp), the stale-confirm guard. */
export function cancelPreviewToken(preview: Omit<CancelPreview, 'previewToken' | 'computedAt'>): string {
  const canonical = {
    v: 2, scope: preview.scope, orderId: preview.orderId, visitGroupId: preview.visitGroupId, actorRole: preview.actorRole,
    allowed: preview.allowed, blockedReason: preview.blockedReason, status: preview.status, technicianHolds: preview.technicianHolds,
    ordersAffected: preview.ordersAffected,
    orders: [...preview.orders].sort((a, b) => a.orderId.localeCompare(b.orderId)).map(r => [r.orderId, r.status, r.activeAssignmentId]),
    penalty: [preview.penalty.penaltyKnown, preview.penalty.applies, preview.penalty.subject, preview.penalty.rule, preview.penalty.configuredPoints,
      preview.penalty.pointsBefore, preview.penalty.delta, preview.penalty.pointsAfter, preview.penalty.consequence],
    waivers: preview.waivers.map(w => [w.code, w.available, w.orderId]),
    priorityBoostIfOnBehalf: preview.priorityBoostIfOnBehalf,
    snapshot: preview.snapshot,
    ...(preview.inspectionFee ? { inspectionFee: [preview.inspectionFee.agreedAmountVnd, preview.inspectionFee.policyVersion] } : {}),
    ...(preview.guarantee ? { guarantee: [preview.guarantee.amountVnd, preview.guarantee.outcome, preview.guarantee.outcomeIfOnBehalf ?? null] } : {}),
  };
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

function feeField(terms: unknown): { inspectionFee?: CancelInspectionFeeView } {
  const view = cancelInspectionFeeView(terms);
  return view ? { inspectionFee: view } : {};
}

function finish(body: Omit<CancelPreview, 'previewToken' | 'computedAt'>): CancelPreview {
  const previewToken = cancelPreviewToken(body);
  // Which assignment holds the order is staff information (the order read shows it to staff only).
  const orders = STAFF.includes(body.actorRole) ? body.orders : body.orders.map(row => ({ ...row, activeAssignmentId: null }));
  return { ...body, orders, previewToken, computedAt: new Date().toISOString() };
}

/** Refuse a confirm whose preview no longer matches the locked state; nothing has been written yet. The client previews again. */
export function assertCancelPreviewFresh(previewToken: string | undefined, fresh: CancelPreview): void {
  if (previewToken === undefined) return;
  if (previewToken !== fresh.previewToken) {
    throw new BusinessException(ErrorCodes.CANCEL_PREVIEW_STALE, 'Thông tin hủy đơn đã thay đổi. Vui lòng xem lại số điểm và trạng thái trước khi xác nhận.');
  }
  // Review L02-1: a confirm is only for what the preview allowed. A refused preview (MANAGER_REVIEW_REQUIRED and the rest)
  // is never carried out by sending its token anyway; a repeated confirm of something already cancelled keeps its usual answer.
  if (!fresh.allowed && !REPLAYABLE_BLOCKS.has(fresh.blockedReason as CancelBlockedReason)) {
    throw new BusinessException(ErrorCodes.CANCEL_PREVIEW_STALE, 'Không thể huỷ theo thông tin vừa xem. Vui lòng xem lại lý do và liên hệ quản lý dịch vụ nếu cần.');
  }
}

/**
 * Blocks a repeated confirm may meet: the cancel it confirms already happened. Only a backstop: today every caller
 * returns early for an order or visit that is already cancelled, so production never reaches this check with them.
 */
const REPLAYABLE_BLOCKS = new Set<CancelBlockedReason>(['ALREADY_CANCELLED', 'VISIT_ALREADY_CANCELLED']);

async function orderWaiver(manager: EntityManager, order: ServiceOrder, holder: TechnicianAssignment | null, blockedReason: CancelBlockedReason | null, windowMinutes: number): Promise<CancelWaiverView> {
  // decide-delay "cancel" ends in the same cancellation, so it is refused whenever the cancel itself is.
  const available = blockedReason === null && await delayWaiver(manager, order, holder, windowMinutes);
  return { code: 'DELAY_NOTICE_CANCEL', available, orderId: available ? order.id : null };
}

/** Whether the customer could answer the current technician's delay notice with a free cancel instead (decideDelay's rules). */
async function delayWaiver(manager: EntityManager, order: ServiceOrder, assignment: TechnicianAssignment | null, windowMinutes: number): Promise<boolean> {
  if (!order.delayNoticedAt || order.delayDecision || !assignment || noticePredates(order, assignment)) return false;
  const check = await checkOverrunRelease(manager, order, assignment.technicianId, windowMinutes);
  return !(check.block === 'NOT_ASSIGNED' || check.block === 'ORDER_NOT_WAITING' || check.block === 'ALREADY_ARRIVED');
}

/**
 * cancelDelayedVisit's rules: one order of the visit whose current technician's delay notice is still unanswered, and
 * every open order still waiting for its technician. Returns that order, or null.
 */
async function visitDelayWaiver(manager: EntityManager, rows: Array<{ order: ServiceOrder; holder: TechnicianAssignment | null }>, windowMinutes: number): Promise<string | null> {
  const reported = rows.find(({ order, holder }) => !!order.delayNoticedAt && !order.delayDecision && !!holder && !noticePredates(order, holder));
  if (!reported) return null;
  for (const { order, holder } of rows) {
    if (!holder) return null;
    const check = await checkOverrunRelease(manager, order, holder.technicianId, windowMinutes);
    if (check.block === 'NOT_ASSIGNED' || check.block === 'ORDER_NOT_WAITING' || check.block === 'ALREADY_ARRIVED') return null;
  }
  return reported.order.id;
}

/** One order, as `cancel` and `cancelLocked` would treat it for this actor. The caller has authorized the actor on the order. */
export async function previewOrderCancel(manager: EntityManager, order: ServiceOrder, booking: Booking, actor: CancelActor, deps: CancelPreviewDeps): Promise<CancelPreview> {
  const staff = STAFF.includes(actor.role);
  const customer = actor.role === Role.CUSTOMER;
  const technician = actor.role === Role.TECHNICIAN;
  const active = technician
    ? await manager.findOneBy(TechnicianAssignment, { serviceOrderId: order.id, technicianId: actor.id, isActive: true })
    : await manager.findOneBy(TechnicianAssignment, { serviceOrderId: order.id, isActive: true });
  const holder = technician ? await manager.findOneBy(TechnicianAssignment, { serviceOrderId: order.id, isActive: true }) : active;
  // assertCancelSnapshot refuses a staff cancel while more than one assignment is active.
  const activeCount = staff ? (await manager.find(TechnicianAssignment, { where: { serviceOrderId: order.id, isActive: true } })).length : 0;
  const arrived = active ? Boolean(await findArrival(manager, order.id, active)) : false;
  // A technician before arrival withdraws (order kept for a replacement); everybody else moves the order to cancelled,
  // and that transition refuses a recorded on-site interruption whatever the status.
  const withdrawal = technician && [ServiceOrderStatus.ACCEPTED, ServiceOrderStatus.EN_ROUTE].includes(order.status);
  const onsiteChecked = !withdrawal || order.status === ServiceOrderStatus.EN_ROUTE;
  const onsite = onsiteChecked && order.status !== ServiceOrderStatus.CANCELLED ? await hasOnsiteInterruption(manager, order.id) : false;
  // Same order of refusals as cancel -> assertCancelSnapshot -> cancelLocked -> commitTransition.
  let blockedReason: CancelBlockedReason | null = null;
  if (booking.visitGroupId) blockedReason = 'VISIT_GROUP_USE_VISIT_CANCEL';
  else if (technician && onsite && [ServiceOrderStatus.EN_ROUTE, ServiceOrderStatus.UNDER_REPAIR].includes(order.status)) blockedReason = 'ONSITE_INTERRUPTION';
  else if (order.status === ServiceOrderStatus.CANCELLED) blockedReason = 'ALREADY_CANCELLED';
  else if (staff && activeCount > 1) blockedReason = 'MULTIPLE_ACTIVE_ASSIGNMENTS';
  else if (staff && order.status === ServiceOrderStatus.UNDER_REPAIR) blockedReason = 'STAFF_UNDER_REPAIR_USE_RESOLVE';
  else if (technician && arrived) blockedReason = 'TECHNICIAN_ARRIVED';
  else if (customer && order.status === ServiceOrderStatus.UNDER_REPAIR) blockedReason = 'CUSTOMER_UNDER_REPAIR';
  else if (!withdrawal && onsite) blockedReason = 'ONSITE_INTERRUPTION';
  else if (!withdrawal && !ServiceOrderStateMachine.canTransition(order.status, ServiceOrderStatus.CANCELLED)) blockedReason = 'STATE_NOT_CANCELLABLE';
  // A withdrawal with no replacement closes the order only when it is unpaid; whether a replacement will be found is
  // decided by the rematch itself, so the preview sends the technician to a manager instead of promising either.
  else if (withdrawal && (order.paymentStatus === PaymentStatus.PAID || !ServiceOrderStateMachine.canTransition(order.status, ServiceOrderStatus.CANCELLED))) blockedReason = 'MANAGER_REVIEW_REQUIRED';

  let penalty: CancelPenaltyView;
  if (blockedReason) penalty = noPoints('NO_POINTS');
  else if (staff) penalty = noPoints('STAFF_CANCEL_NO_POINTS');
  else if (customer) penalty = await pointsView(manager, deps, actor.id, Role.CUSTOMER, order.id, holder ? 'CUSTOMER_CANCEL_HELD_ORDER' : 'CUSTOMER_CANCEL_WAITING_REPLACEMENT');
  else if (withdrawal) penalty = await pointsView(manager, deps, actor.id, Role.TECHNICIAN, order.id, 'TECHNICIAN_WITHDRAWAL');
  else penalty = noPoints('NO_POINTS');

  return finish({
    scope: 'order', orderId: order.id, visitGroupId: booking.visitGroupId ?? null, actorRole: actor.role,
    allowed: blockedReason === null, blockedReason, status: order.status, technicianHolds: Boolean(holder),
    ordersAffected: blockedReason === null ? 1 : 0,
    orders: [{ orderId: order.id, status: order.status, activeAssignmentId: holder?.id ?? null }],
    penalty,
    // An order of a visit is cancelled with its visit, so its waiver is the visit's (previewVisitCancel).
    waivers: customer && !booking.visitGroupId ? [await orderWaiver(manager, order, holder, blockedReason, deps.delayWindowMinutes)] : [],
    priorityBoostIfOnBehalf: staff ? arrived : null,
    snapshot: staff ? { expectedStatus: order.status, expectedAssignmentId: active?.id ?? null } : null,
    ...feeField(booking.inspectionFeeTerms),
    guarantee: blockedReason === null && !technician ? await previewGuaranteeOnCancel(manager, booking, actor.role) : null,
  });
}

/**
 * A customer's whole visit, as VisitGroupsService.cancel would treat it: booking-only cancel while no technician
 * holds it, otherwise every open order by the order rules (other devices first, the lead last) with the points of
 * one cancellation, taken on the lead's order.
 */
export async function previewVisitCancel(manager: EntityManager, groupId: string, actor: CancelActor, deps: CancelPreviewDeps): Promise<CancelPreview> {
  const group = await manager.findOneBy(VisitGroup, { id: groupId });
  if (!group || actor.role !== Role.CUSTOMER || group.customerId !== actor.id) {
    throw new BusinessException(ErrorCodes.OWNERSHIP_DENIED, 'Visit group not found');
  }
  const children = await manager.find(Booking, { where: { visitGroupId: groupId }, order: { id: 'ASC' } });
  const leadItem = await manager.findOne(VisitGroupItem, { where: { groupId }, order: { sequence: 'ASC' } });
  const lead = leadItem ? children.find(b => b.id === leadItem.bookingId) ?? null : null;
  const walk = lead ? [...children.filter(b => b.id !== lead.id && b.status !== BookingStatus.CANCELLED), lead] : [];
  const rows: Array<{ order: ServiceOrder; holder: TechnicianAssignment | null }> = [];
  for (const booking of walk) {
    const order = await manager.findOneBy(ServiceOrder, { bookingId: booking.id });
    if (order && order.status !== ServiceOrderStatus.CANCELLED) {
      rows.push({ order, holder: await manager.findOneBy(TechnicianAssignment, { serviceOrderId: order.id, isActive: true }) });
    }
  }
  const base = { scope: 'visit_group' as const, orderId: null, visitGroupId: groupId, actorRole: actor.role, status: null,
    orders: rows.map(({ order, holder }) => ({ orderId: order.id, status: order.status, activeAssignmentId: holder?.id ?? null })),
    priorityBoostIfOnBehalf: null, snapshot: null, ...feeField(children.find(b => readInspectionFeeTerms(b.inspectionFeeTerms))?.inspectionFeeTerms) };
  if (!rows.length) {
    let blockedReason: CancelBlockedReason | null = null;
    if (group.status === 'cancelled') blockedReason = 'VISIT_ALREADY_CANCELLED';
    else if (children.some(b => ![BookingStatus.SUBMITTED, BookingStatus.MATCHING, BookingStatus.CLOSED, BookingStatus.CANCELLED].includes(b.status))) blockedReason = 'STATE_NOT_CANCELLABLE';
    return finish({ ...base, allowed: blockedReason === null, blockedReason, technicianHolds: false, ordersAffected: 0, penalty: noPoints('NO_TECHNICIAN_YET'), waivers: [],
      guarantee: blockedReason === null ? await previewGuaranteeOnCancel(manager, visitScope(groupId), actor.role) : null });
  }
  // Same order of refusals as cancelVisitLocked: every order is authorized (locked command), then checked, then
  // cancelled one by one through commitTransition.
  const onsite = new Map<string, boolean>();
  for (const { order } of rows) onsite.set(order.id, await hasOnsiteInterruption(manager, order.id));
  let blockedReason: CancelBlockedReason | null = null;
  if (rows.some(({ order }) => onsite.get(order.id) && [ServiceOrderStatus.EN_ROUTE, ServiceOrderStatus.UNDER_REPAIR].includes(order.status))) blockedReason = 'ONSITE_INTERRUPTION';
  else if (rows.some(({ order }) => order.status === ServiceOrderStatus.UNDER_REPAIR)) blockedReason = 'CUSTOMER_UNDER_REPAIR';
  else {
    for (const { order } of rows) {
      if (onsite.get(order.id)) { blockedReason = 'ONSITE_INTERRUPTION'; break; }
      if (!ServiceOrderStateMachine.canTransition(order.status, ServiceOrderStatus.CANCELLED)) { blockedReason = 'STATE_NOT_CANCELLABLE'; break; }
    }
  }
  const technicianHolds = rows.some(row => row.holder);
  // One cancellation's points for the whole visit: cancelVisitLocked marks only the last order (the lead) primary.
  const penalty = blockedReason ? noPoints('NO_POINTS') : await pointsView(manager, deps, actor.id, Role.CUSTOMER, rows[rows.length - 1].order.id,
    technicianHolds ? 'CUSTOMER_CANCEL_HELD_ORDER' : 'CUSTOMER_CANCEL_WAITING_REPLACEMENT');
  // F1 review: the free whole-visit cancel after a delay notice (cancelDelayedVisit), refused whenever the cancel is.
  const waiverOrderId = blockedReason ? null : await visitDelayWaiver(manager, rows, deps.delayWindowMinutes);
  const waivers: CancelWaiverView[] = [{ code: 'DELAY_NOTICE_CANCEL', available: waiverOrderId !== null, orderId: waiverOrderId }];
  return finish({ ...base, allowed: blockedReason === null, blockedReason, technicianHolds, ordersAffected: blockedReason === null ? rows.length : 0, penalty, waivers,
    guarantee: blockedReason === null ? await previewGuaranteeOnCancel(manager, visitScope(groupId), actor.role) : null });
}
