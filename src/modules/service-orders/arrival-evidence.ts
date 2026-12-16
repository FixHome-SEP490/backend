import { And, LessThan, MoreThanOrEqual, type EntityManager } from 'typeorm';
import { CheckInResult } from '../../shared/enums';
import { ArrivalCheckIn } from './entities/arrival-check-in.entity';
import type { TechnicianAssignment } from './entities/technician-assignment.entity';

type AssignmentSpan = Pick<TechnicianAssignment, 'technicianId'> & Partial<Pick<TechnicianAssignment, 'assignedAt' | 'unassignedAt'>>;

/**
 * A check-in row names the technician, not the assignment. An order has one active assignment at a
 * time (uq_active_assignment), so [assignedAt, unassignedAt) maps a check-in to exactly one of them:
 * a technician who left and came back does not inherit the arrival of their earlier turn.
 */
export function isArrivalOf(assignment: AssignmentSpan, checkIn: Pick<ArrivalCheckIn, 'technicianId' | 'checkedInAt'>): boolean {
  if (checkIn.technicianId !== assignment.technicianId) return false;
  const at = new Date(checkIn.checkedInAt).getTime();
  return (!assignment.assignedAt || at >= new Date(assignment.assignedAt).getTime())
    && (!assignment.unassignedAt || at < new Date(assignment.unassignedAt).getTime());
}

/** The where clause of the valid check-ins that belong to this assignment of the order. */
export function arrivalWhere(serviceOrderId: string, assignment: AssignmentSpan) {
  const { assignedAt, unassignedAt } = assignment;
  const span = assignedAt && unassignedAt ? And(MoreThanOrEqual(assignedAt), LessThan(unassignedAt))
    : assignedAt ? MoreThanOrEqual(assignedAt) : null;
  return { serviceOrderId, technicianId: assignment.technicianId, result: CheckInResult.VALID, ...(span ? { checkedInAt: span } : {}) };
}

export function findArrival(manager: EntityManager, serviceOrderId: string, assignment: AssignmentSpan): Promise<ArrivalCheckIn | null> {
  return manager.findOneBy(ArrivalCheckIn, arrivalWhere(serviceOrderId, assignment));
}
