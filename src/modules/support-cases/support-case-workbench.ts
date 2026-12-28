import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { isUUID } from 'class-validator';
import type { EntityManager } from 'typeorm';
import { BookingStatus, Role, ServiceOrderStatus, SupportCaseStatus, SupportCaseType } from '../../shared/enums';
import { Booking } from '../bookings/entities/booking.entity';
import { InterruptionRebook, InterruptionRebookSource } from '../bookings/entities/interruption-rebook.entity';
import type { RbacService } from '../rbac/rbac.service';
import { ServiceOrder } from '../service-orders/entities/service-order.entity';
import { TechnicianAssignment } from '../service-orders/entities/technician-assignment.entity';
import { hasOnsiteInterruption, verifiedOnsiteInterruption } from '../service-orders/onsite-interruption';
import { User } from '../users/entities/user.entity';
import { VisitGroup } from '../visit-groups/entities/visit-group.entity';
import { VisitGroupItem } from '../visit-groups/entities/visit-group-item.entity';
import { VISIT_GROUP_DEVICE_LIMIT } from '../visit-groups/visit-group.dto';
import { SupportCase } from './entities/support-case.entity';
import { guaranteeDecisionPending } from './quote-dispute-decision';

type StopState = 'NONE' | 'RECORDED' | 'STOPPED' | 'UNVERIFIED';
type NextAction = 'CLAIM' | 'REVIEW' | 'CONTACT_CUSTOMER' | 'CHECK_REPLACEMENT' | 'ESCALATE'
  | 'ADMIN_REVIEW' | 'TRACK_REBOOK' | 'CLOSED' | 'READ_ONLY';
type Rebook = {
  state: 'NOT_APPLICABLE' | 'AWAITING_CUSTOMER' | 'CONFIRMED' | 'UNAVAILABLE';
  bookingId: string | null;
  visitGroupId: string | null;
  status: BookingStatus | null;
  targetServiceOrderId: string | null;
};

const withoutTarget = (state: Exclude<Rebook['state'], 'CONFIRMED'>): Rebook =>
  ({ state, bookingId: null, visitGroupId: null, status: null, targetServiceOrderId: null });

async function displayName(manager: EntityManager, id: string | null, role: Role) {
  if (!id) return null;
  const row = await manager.findOne(User, { where: { id, role }, select: ['fullName'] });
  return row?.fullName?.trim() || null;
}

// No inference from dates, the old unit, case text, or a different booking by the same customer.
async function rebookProgress(manager: EntityManager, item: SupportCase, source: Booking): Promise<Rebook> {
  const unknown = withoutTarget('UNAVAILABLE');
  if (!item.technicianId || !source.serviceId) return unknown;
  if (source.visitGroupId && !await manager.findOneBy(VisitGroupItem, {
    groupId: source.visitGroupId, bookingId: source.id, outcome: 'interrupted',
  })) return unknown;
  const link = await manager.findOneBy(InterruptionRebookSource, { sourceBookingId: source.id });
  if (!link) {
    const conflict = await manager.findOneBy(InterruptionRebookSource, { sourceCaseId: item.id });
    return conflict ? unknown : withoutTarget('AWAITING_CUSTOMER');
  }
  if (link.sourceCaseId !== item.id || link.previousTechnicianId !== item.technicianId
    || !link.targetBookingId || link.targetBookingId === source.id || !link.rebookId) return unknown;
  const receipt = await manager.findOneBy(InterruptionRebook, {
    id: link.rebookId, customerId: source.customerId, scopeId: source.visitGroupId ?? source.id,
    scopeKind: source.visitGroupId ? 'visit_group' : 'booking',
  });
  if (!receipt || !Number.isInteger(receipt.sourceCount) || receipt.sourceCount < 1
    || receipt.sourceCount > VISIT_GROUP_DEVICE_LIMIT
    || (receipt.sourceCount > 1) !== !!receipt.targetVisitGroupId
    || (receipt.targetVisitGroupId && (!source.visitGroupId || receipt.targetVisitGroupId === source.visitGroupId))
    || await manager.count(InterruptionRebookSource, { where: { rebookId: receipt.id } }) !== receipt.sourceCount) return unknown;
  const target = await manager.findOneBy(Booking, {
    id: link.targetBookingId, customerId: source.customerId, serviceId: source.serviceId,
  });
  if (!target || (target.visitGroupId ?? null) !== receipt.targetVisitGroupId
    || !Object.values(BookingStatus).includes(target.status)) return unknown;
  if (target.visitGroupId) {
    const [group, child] = await Promise.all([
      manager.findOneBy(VisitGroup, { id: target.visitGroupId, customerId: source.customerId }),
      manager.findOneBy(VisitGroupItem, { groupId: target.visitGroupId, bookingId: target.id }),
    ]);
    if (!group || !child) return unknown;
  }
  // Exact child only, never the lead or another item in the visit. Both read scopes checked by the caller.
  let targetServiceOrderId: string | null = null;
  if (target.status === BookingStatus.MATCHED) {
    const orders = await manager.find(ServiceOrder, { where: { bookingId: target.id }, select: ['id', 'status'], take: 2 });
    if (orders.length === 1 && orders[0].id !== item.serviceOrderId
      && Object.values(ServiceOrderStatus).includes(orders[0].status)
      && orders[0].status !== ServiceOrderStatus.CANCELLED) targetServiceOrderId = orders[0].id;
  }
  return { state: 'CONFIRMED', bookingId: target.id, visitGroupId: target.visitGroupId ?? null,
    status: target.status, targetServiceOrderId };
}

// Advice only. This endpoint never grants command rights, releases a hold or changes an order.
function advice(item: SupportCase, managerId: string, resolve: boolean, stop: StopState, rebook: Rebook) {
  const step = (nextAction: NextAction, reason: string, canEscalate = false) => ({ nextAction, reason, canEscalate });
  if ([SupportCaseStatus.RESOLVED, SupportCaseStatus.REJECTED].includes(item.status)) {
    if (rebook.state === 'CONFIRMED') return step('TRACK_REBOOK', 'Khách đã xác nhận lịch hẹn mới. Theo dõi lịch hẹn mới, không mở lại đơn cũ.');
    if (rebook.state === 'AWAITING_CUSTOMER') return step('CLOSED', 'Hồ sơ đã đóng. Chưa ghi nhận khách xác nhận đặt lại.');
    return step('CLOSED', rebook.state === 'UNAVAILABLE' ? 'Hồ sơ đã đóng. Chưa xác minh được liên kết lịch hẹn mới.' : 'Hồ sơ đã đóng.');
  }
  if (item.resolutionCode === 'escalate_admin') return step('ADMIN_REVIEW', 'Đã chuyển quản trị viên xem xét. Chưa đóng hồ sơ.');
  if (!resolve) return step('READ_ONLY', 'Tài khoản chỉ được xem hồ sơ.');
  if (item.caseType === SupportCaseType.TECHNICIAN_DELAY) {
    return step('CONTACT_CUSTOMER', 'Xác nhận lựa chọn của khách. Không quyết định thay khách.');
  }
  if (item.status === SupportCaseStatus.OPEN && !item.assignedManagerId) {
    return step('CLAIM', 'Nhận xử lý để phụ trách hồ sơ, không phải nhận hay đổi kỹ thuật viên cho đơn.');
  }
  if (item.status !== SupportCaseStatus.IN_REVIEW || item.assignedManagerId !== managerId) {
    return step('READ_ONLY', 'Bạn không phụ trách hồ sơ đang xử lý này.');
  }
  if ([SupportCaseType.CASH_MISMATCH, SupportCaseType.CASH_NON_RESPONSE].includes(item.caseType)) {
    return step('REVIEW', 'Đối chiếu thu tiền theo quy trình riêng.');
  }
  if (stop !== 'NONE') {
    return step('ESCALATE', stop === 'STOPPED'
      ? 'Kỹ thuật viên đã dừng việc. Chuyển quản trị viên đối soát nghĩa vụ cũ; giữ nguyên trạng thái đơn và khoản giữ.'
      : 'Chưa xác minh đủ điều kiện kết thúc. Chuyển quản trị viên xem xét, không đổi trạng thái đơn.', true);
  }
  if (item.requestIntent === 'stop_or_replace' || item.caseType === SupportCaseType.TECHNICIAN_REPLACEMENT) {
    return step('CHECK_REPLACEMENT', 'Kiểm tra điều kiện dừng hoặc đổi kỹ thuật viên trên đơn hiện tại trước khi thao tác.', true);
  }
  return step('REVIEW', 'Đối chiếu chứng cứ và kết quả xử lý trước khi quyết định.', true);
}

export async function readCaseWorkbench(
  manager: EntityManager, id: string, actor: { id: string; role: string }, rbac: Pick<RbacService, 'hasPermission'>,
) {
  const permitted = (code: string) => rbac.hasPermission(actor.role, code, actor.id);
  if (actor?.role !== Role.SERVICE_MANAGER || !actor.id || !await permitted('support:read_all')) {
    throw new ForbiddenException('Service manager case read required');
  }
  const item = await manager.findOneBy(SupportCase, { id });
  if (!item) throw new NotFoundException('Support case not found');
  const [resolve, readUsers, readOrders, readBookings] = await Promise.all([
    permitted('support:resolve'), permitted('user:read_all'), permitted('order:read_related'), permitted('booking:read_all'),
  ]);
  const order = readOrders && item.serviceOrderId
    ? await manager.findOneBy(ServiceOrder, { id: item.serviceOrderId }) : null;
  const source = order?.bookingId && item.customerId && (!item.bookingId || order.bookingId === item.bookingId)
    ? await manager.findOneBy(Booking, { id: order.bookingId, customerId: item.customerId }) : null;
  const assigned = order && source && item.technicianId
    ? await manager.findOneBy(TechnicianAssignment, { serviceOrderId: order.id, technicianId: item.technicianId }) : null;
  const [ownerName, customerName, technicianName] = await Promise.all([
    readUsers ? displayName(manager, item.assignedManagerId, Role.SERVICE_MANAGER) : null,
    source ? displayName(manager, source.customerId, Role.CUSTOMER) : null,
    assigned ? displayName(manager, assigned.technicianId, Role.TECHNICIAN) : null,
  ]);

  const isReplacement = item.requestIntent === 'stop_or_replace' || item.caseType === SupportCaseType.TECHNICIAN_REPLACEMENT;
  const resolvedForRebook = item.status === SupportCaseStatus.RESOLVED && item.resolutionCode === 'interrupted_for_rebook';
  let stopState: StopState = 'NONE';
  let rebook = withoutTarget('NOT_APPLICABLE');
  if (!order || !source) {
    if (isReplacement || resolvedForRebook) {
      stopState = 'UNVERIFIED';
      rebook = withoutTarget('UNAVAILABLE');
    }
  } else {
    const onsite = await hasOnsiteInterruption(manager, order.id);
    // Not the stop's own case: it waits for its owner's decision about the money, which an admin cannot make.
    const decidesMoney = onsite && !isReplacement && await guaranteeDecisionPending(manager, item.id);
    if (onsite && !decidesMoney) {
      const proof = await verifiedOnsiteInterruption(manager, order, source);
      stopState = proof?.incident.id !== item.id ? 'UNVERIFIED' : proof.workStopped ? 'STOPPED' : 'RECORDED';
    } else if (!onsite && item.interruptionCommandId && isReplacement && !resolvedForRebook) {
      stopState = 'UNVERIFIED';
    }
    const stoppedSource = (stopState === 'STOPPED' || (stopState === 'RECORDED' && !source.visitGroupId))
      && source.quantity === 1;
    const closedSource = !onsite && resolvedForRebook && !!item.interruptionCommandId
      && order.status === ServiceOrderStatus.CANCELLED && source.status === BookingStatus.CANCELLED;
    if (stopState !== 'NONE' || resolvedForRebook) {
      rebook = readBookings && assigned && (stoppedSource || closedSource)
        ? await rebookProgress(manager, item, source) : withoutTarget('UNAVAILABLE');
    }
  }
  const evidence = Array.isArray(item.evidenceRefs) ? item.evidenceRefs : [];
  const eta = source && order?.status === ServiceOrderStatus.EN_ROUTE && order.etaUpdatedAt
    && order.etaSeconds != null && Number.isFinite(order.etaSeconds) && order.etaSeconds >= 0 ? order : null;
  return {
    caseId: item.id, workflowVersion: item.workflowVersion ?? 0, assignedManagerId: item.assignedManagerId ?? null,
    ownerName, customerName, technicianName, serviceName: source?.serviceNameSnapshot ?? null,
    scheduledAt: source ? order?.scheduledAt?.toISOString() ?? null : null,
    etaSeconds: eta?.etaSeconds ?? null, etaUpdatedAt: eta?.etaUpdatedAt?.toISOString() ?? null,
    evidenceCount: new Set(evidence.filter(ref => isUUID(ref, '4')).map(ref => ref.toLowerCase())).size,
    stopState, verifiedStop: stopState === 'STOPPED', rebook,
    ...advice(item, actor.id, resolve, stopState, rebook),
  };
}
