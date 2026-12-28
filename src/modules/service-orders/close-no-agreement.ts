import type { EntityManager } from 'typeorm';
import { BusinessException } from '../../common/exceptions/business.exception';
import { ErrorCodes } from '../../shared/constants';
import { CancelActor, CompensationStatus, ServiceOrderStatus } from '../../shared/enums';
import { closeBookingForCancelledOrder } from './close-cancelled-booking';
import { Cancellation } from './entities/cancellation.entity';
import { OrderStatusHistory } from './entities/order-status-history.entity';
import { ServiceOrder } from './entities/service-order.entity';
import { TechnicianAssignment } from './entities/technician-assignment.entity';
import { ServiceOrderStateMachine } from './service-order-state-machine';

/**
 * Closes an order whose quotation led to no agreement: refused by the customer, or found unreasonable by a manager.
 * Nobody is charged or penalised and the technician is free at once. The caller holds the booking and order rows and
 * writes the audit.
 */
export async function closeOrderNoAgreement(manager: EntityManager, order: ServiceOrder, actor: { id: string; role: string }, cancelActor: CancelActor, reason: string): Promise<void> {
  if (!ServiceOrderStateMachine.canTransition(order.status, ServiceOrderStatus.CANCELLED)) throw new BusinessException(ErrorCodes.ORDER_INVALID_TRANSITION, 'Cannot close order');
  await manager.update(ServiceOrder, order.id, { status: ServiceOrderStatus.CANCELLED, cancelledAt: new Date() });
  await manager.insert(OrderStatusHistory, { serviceOrderId: order.id, fromStatus: order.status, toStatus: ServiceOrderStatus.CANCELLED, actorUserId: actor.id, actorRole: actor.role, reason });
  // L02 review: the assignment ended here is read before it is deactivated and recorded with the cancellation.
  const held = await manager.findOneBy(TechnicianAssignment, { serviceOrderId: order.id, isActive: true });
  await manager.insert(Cancellation, { serviceOrderId: order.id, actor: cancelActor, actorUserId: actor.id, reason,
    technicianAssignmentId: held?.id ?? null, assignmentRecorded: true,
    stateAtCancel: order.status, strikeApplied: false, compensationStatus: CompensationStatus.NOT_ELIGIBLE });
  await manager.update(TechnicianAssignment, { serviceOrderId: order.id, isActive: true }, { isActive: false, unassignedAt: new Date(), unassignReason: reason });
  await closeBookingForCancelledOrder(manager, order.bookingId);
}
