import { createHash } from 'crypto';
import { EntityManager } from 'typeorm';
import { BusinessException } from '../../common/exceptions/business.exception';
import { ErrorCodes } from '../../shared/constants';
import { BookingStatus, Role, ServiceOrderStatus } from '../../shared/enums';
import { Booking } from '../bookings/entities/booking.entity';
import { VisitGroup } from '../visit-groups/entities/visit-group.entity';
import { VisitGroupItem } from '../visit-groups/entities/visit-group-item.entity';
import type { ReputationService, ViolationTerms } from '../reputation/reputation.service';
import type { ReputationPenalty } from '../reputation/reputation-rules';
import { findArrival } from './arrival-evidence';
import { ServiceOrder } from './entities/service-order.entity';
import { TechnicianAssignment } from './entities/technician-assignment.entity';
import { hasOnsiteInterruption } from './onsite-interruption';
import { checkOverrunRelease } from './overrun-release';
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
  | 'VISIT_ALREADY_CANCELLED';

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
  /** The customer can instead answer the delay notice with "hủy không phí" (a separate command, no points). */
  available: boolean;
}

export interface CancelPreviewRow {
  orderId: string;
  status: ServiceOrderStatus;
  activeAssignmentId: string | null;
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
    v: 1, scope: preview.scope, orderId: preview.orderId, visitGroupId: preview.visitGroupId, actorRole: preview.actorRole,
    allowed: preview.allowed, blockedReason: preview.blockedReason, status: preview.status, technicianHolds: preview.technicianHolds,
    ordersAffected: preview.ordersAffected,
    orders: [...preview.orders].sort((a, b) => a.orderId.localeCompare(b.orderId)).map(r => [r.orderId, r.status, r.activeAssignmentId]),
    penalty: [preview.penalty.penaltyKnown, preview.penalty.applies, preview.penalty.subject, preview.penalty.rule, preview.penalty.configuredPoints,
      preview.penalty.pointsBefore, preview.penalty.delta, preview.penalty.pointsAfter, preview.penalty.consequence],
    waivers: preview.waivers.map(w => [w.code, w.available]),
    priorityBoostIfOnBehalf: preview.priorityBoostIfOnBehalf,
    snapshot: preview.snapshot,
  };
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

function finish(body: Omit<CancelPreview, 'previewToken' | 'computedAt'>): CancelPreview {
  return { ...body, previewToken: cancelPreviewToken(body), computedAt: new Date().toISOString() };
}

/** Refuse a confirm whose preview no longer matches the locked state; nothing has been written yet. The client previews again. */
export function assertCancelPreviewFresh(previewToken: string | undefined, fresh: CancelPreview): void {
  if (previewToken === undefined || previewToken === fresh.previewToken) return;
  throw new BusinessException(ErrorCodes.CANCEL_PREVIEW_STALE, 'Thông tin hủy đơn đã thay đổi. Vui lòng xem lại số điểm và trạng thái trước khi xác nhận.');
}

/** Whether the customer could answer the current technician's delay notice with a free cancel instead (decideDelay's rules). */
async function delayWaiver(manager: EntityManager, order: ServiceOrder, assignment: TechnicianAssignment | null, windowMinutes: number): Promise<boolean> {
  if (!order.delayNoticedAt || order.delayDecision || !assignment || noticePredates(order, assignment)) return false;
  const check = await checkOverrunRelease(manager, order, assignment.technicianId, windowMinutes);
  return !(check.block === 'NOT_ASSIGNED' || check.block === 'ORDER_NOT_WAITING' || check.block === 'ALREADY_ARRIVED');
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
  const arrived = active ? Boolean(await findArrival(manager, order.id, active)) : false;
  // A technician before arrival withdraws (order kept for a replacement); everybody else moves the order to cancelled,
  // and that transition refuses a recorded on-site interruption whatever the status.
  const withdrawal = technician && [ServiceOrderStatus.ACCEPTED, ServiceOrderStatus.EN_ROUTE].includes(order.status);
  const onsiteChecked = !withdrawal || order.status === ServiceOrderStatus.EN_ROUTE;
  const onsite = onsiteChecked && order.status !== ServiceOrderStatus.CANCELLED ? await hasOnsiteInterruption(manager, order.id) : false;
  // Same order of refusals as cancel -> cancelLocked -> commitTransition.
  let blockedReason: CancelBlockedReason | null = null;
  if (booking.visitGroupId) blockedReason = 'VISIT_GROUP_USE_VISIT_CANCEL';
  else if (technician && onsite && [ServiceOrderStatus.EN_ROUTE, ServiceOrderStatus.UNDER_REPAIR].includes(order.status)) blockedReason = 'ONSITE_INTERRUPTION';
  else if (order.status === ServiceOrderStatus.CANCELLED) blockedReason = 'ALREADY_CANCELLED';
  else if (staff && order.status === ServiceOrderStatus.UNDER_REPAIR) blockedReason = 'STAFF_UNDER_REPAIR_USE_RESOLVE';
  else if (technician && arrived) blockedReason = 'TECHNICIAN_ARRIVED';
  else if (customer && order.status === ServiceOrderStatus.UNDER_REPAIR) blockedReason = 'CUSTOMER_UNDER_REPAIR';
  else if (!withdrawal && onsite) blockedReason = 'ONSITE_INTERRUPTION';
  else if (!withdrawal && !ServiceOrderStateMachine.canTransition(order.status, ServiceOrderStatus.CANCELLED)) blockedReason = 'STATE_NOT_CANCELLABLE';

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
    waivers: customer ? [{ code: 'DELAY_NOTICE_CANCEL', available: await delayWaiver(manager, order, holder, deps.delayWindowMinutes) }] : [],
    priorityBoostIfOnBehalf: staff ? arrived : null,
    snapshot: staff ? { expectedStatus: order.status, expectedAssignmentId: active?.id ?? null } : null,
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
    priorityBoostIfOnBehalf: null, snapshot: null };
  if (!rows.length) {
    let blockedReason: CancelBlockedReason | null = null;
    if (group.status === 'cancelled') blockedReason = 'VISIT_ALREADY_CANCELLED';
    else if (children.some(b => ![BookingStatus.SUBMITTED, BookingStatus.MATCHING, BookingStatus.CLOSED, BookingStatus.CANCELLED].includes(b.status))) blockedReason = 'STATE_NOT_CANCELLABLE';
    return finish({ ...base, allowed: blockedReason === null, blockedReason, technicianHolds: false, ordersAffected: 0, penalty: noPoints('NO_TECHNICIAN_YET'), waivers: [] });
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
  return finish({ ...base, allowed: blockedReason === null, blockedReason, technicianHolds, ordersAffected: blockedReason === null ? rows.length : 0, penalty, waivers: [] });
}
