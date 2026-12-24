import type { EntityManager } from 'typeorm';
import { AdditionalCostStatus, CancelActor, CompensationStatus, ServiceOrderStatus } from '../../shared/enums';
import { ConflictException } from '@nestjs/common';
import { ServiceOrder } from '../service-orders/entities/service-order.entity';
import { AdditionalCostRequest } from '../service-orders/entities/additional-cost-request.entity';
import { Cancellation } from '../service-orders/entities/cancellation.entity';
import { TechnicianAssignment } from '../service-orders/entities/technician-assignment.entity';
import { VisitGroupItem } from '../visit-groups/entities/visit-group-item.entity';
import type { Booking } from '../bookings/entities/booking.entity';
import { settleEndedGuarantee } from '../booking-guarantee/booking-guarantee';
import { closeBookingForCancelledOrder } from '../service-orders/close-cancelled-booking';

/** B01: the fixed Cancellation reason of a customer-consented rebook, so counts and Priority Boost can leave it out. */
export { SUPPORT_REBOOK_CONSENT_REASON } from '../service-orders/cancel-reasons';

/**
 * The writes of closing an interrupted order for a new booking, shared by the manager's legacy CLOSE_FOR_REBOOK and
 * the customer-consented rebook (B01). Writes only, in the legacy order: every check (fees, deposit, vouchers,
 * invoice, payment, quotes, state machine) stays with the caller, under its locks. The booking guarantee goes back
 * here, once: the new booking starts without one. The caller locks the customer first (lockGuaranteeCustomer).
 */
export async function closeOrderForRebook(manager: EntityManager, input: {
  order: Pick<ServiceOrder, 'id' | 'status'>; booking: Pick<Booking, 'id' | 'visitGroupId'>; assignmentId: string; now: Date;
  unassignReason: string; cancellation: { actor: CancelActor; actorUserId: string; reason: string };
}): Promise<void> {
  const { order, booking, now } = input;
  await manager.update(ServiceOrder, order.id, { status: ServiceOrderStatus.CANCELLED, laborTotal: 0, partsTotal: 0, grandTotal: 0 });
  await manager.update(AdditionalCostRequest, { serviceOrderId: order.id, status: AdditionalCostStatus.PENDING_APPROVAL },
    { status: AdditionalCostStatus.CANCELLED, decidedAt: now });
  await closeBookingForCancelledOrder(manager, booking.id);
  // L02 review: the assignment this close ends is recorded, so the history never reads a new row as legacy data.
  await manager.save(Cancellation, manager.create(Cancellation, { serviceOrderId: order.id,
    actor: input.cancellation.actor, actorUserId: input.cancellation.actorUserId, reason: input.cancellation.reason,
    technicianAssignmentId: input.assignmentId, assignmentRecorded: true,
    stateAtCancel: order.status, strikeApplied: false, compensationStatus: CompensationStatus.NOT_ELIGIBLE }));
  await manager.update(TechnicianAssignment, input.assignmentId, { isActive: false, unassignedAt: now, unassignReason: input.unassignReason });
  if (booking.visitGroupId) {
    const outcome = await manager.update(VisitGroupItem, { groupId: booking.visitGroupId, bookingId: booking.id, outcome: null },
      { outcome: 'interrupted', outcomeReason: input.unassignReason, outcomeAt: now });
    if (outcome.affected !== 1) throw new ConflictException('VisitGroup child outcome changed');
  }
  await settleEndedGuarantee(manager, booking, { id: input.cancellation.actorUserId, role: input.cancellation.actor });
}
