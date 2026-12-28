import { Injectable } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import { BusinessException } from '../../common/exceptions/business.exception';
import { ErrorCodes } from '../../shared/constants/error-codes';
import { AccountStatus } from '../../shared/enums';
import { BOOKING_SLOTS, resolveBookingWindow, vnDate, type BookingSlot } from '../bookings/booking-slots';
import { Booking } from '../bookings/entities/booking.entity';
import { loadEligibilityPreload, technicianEligibility } from '../bookings/technician-eligibility';
import { User } from '../users/entities/user.entity';
import { TechnicianAssignment } from './entities/technician-assignment.entity';
import { ServiceOrder } from './entities/service-order.entity';
import { WarrantyClaim } from './entities/warranty-claim.entity';
import { authorizeOrder, type OrderActor } from './order-access';

export interface WarrantySession {
  date: string;
  slot: BookingSlot;
  label: string;
  available: boolean;
  reason: string | null;
}

const REASONS: Record<string, string> = {
  'Session already booked': 'Thợ đã có lịch buổi này',
  'Technician has time off': 'Thợ nghỉ buổi này',
  'Outside working schedule': 'Thợ không làm buổi này',
  'Assignment schedule conflict': 'Thợ đã có lịch buổi này',
};

/**
 * The warranty visit calendar (PO 29/11/2026): the customer picks a session of the technician who did the job,
 * from the same free/busy rules as a booking. A claim holds its session until it ends (see heldWarranty in
 * technician-eligibility.ts), so a booking or another claim cannot take it.
 */
@Injectable()
export class WarrantySlotsService {
  constructor(private readonly dataSource: DataSource) {}

  /** The technician who did the job, when still active; null means a manager assigns the claim. */
  async originalTechnicianId(manager: EntityManager, orderId: string): Promise<string | null> {
    const assignment = await manager.getRepository(TechnicianAssignment).findOne({ where: { serviceOrderId: orderId }, order: { assignedAt: 'DESC' } });
    if (!assignment?.technicianId) return null;
    const user = await manager.getRepository(User).findOne({ where: { id: assignment.technicianId, status: AccountStatus.ACTIVE, isActive: true }, select: ['id'] });
    return user?.id ?? null;
  }

  private async probeOf(manager: EntityManager, orderId: string, date: string, slot: BookingSlot, now: Date): Promise<Booking> {
    const order = await manager.findOneByOrFail(ServiceOrder, { id: orderId });
    const booking = await manager.findOneByOrFail(Booking, { id: order.bookingId });
    const window = resolveBookingWindow({ mode: 'scheduled', date, slot }, now, 0);
    if ('error' in window) throw new BusinessException(ErrorCodes.VALIDATION_FAILED, window.error);
    return Object.assign(Object.create(Booking.prototype) as Booking, booking, { bookingMode: 'scheduled', slot, preferredStartAt: window.start, preferredEndAt: window.end });
  }

  async availableSessions(orderId: string, customer: OrderActor, days: number, excludeClaimId?: string): Promise<{ technicianId: string | null; sessions: WarrantySession[] }> {
    const manager = this.dataSource.manager;
    await authorizeOrder(manager, orderId, customer, 'customer');
    // Re-picking a session of a claim: the calendar is the one of whoever holds the claim now (it may have been handed over).
    const held = excludeClaimId
      ? await manager.findOne(WarrantyClaim, { where: { id: excludeClaimId, serviceOrderId: orderId }, select: { id: true, technicianId: true } })
      : null;
    const technicianId = held?.technicianId ?? await this.originalTechnicianId(manager, orderId);
    const now = Date.now();
    const today = vnDate(new Date(now));
    const dayCount = Math.min(Math.max(days, 1), 30);
    const preload = technicianId
      ? await loadEligibilityPreload(manager, technicianId, { start: new Date(now), end: new Date(Date.parse(today + 'T00:00:00Z') + (dayCount + 1) * 86_400_000) }, undefined, undefined, excludeClaimId)
      : undefined;
    const sessions: WarrantySession[] = [];
    for (let i = 0; i < dayCount; i++) {
      const date = vnDate(new Date(Date.parse(today + 'T00:00:00Z') + i * 86_400_000));
      for (const slot of Object.keys(BOOKING_SLOTS) as BookingSlot[]) {
        if ('error' in resolveBookingWindow({ mode: 'scheduled', date, slot }, new Date(now), 0)) continue;
        let available = true;
        let reason: string | null = null;
        if (technicianId) {
          const probe = await this.probeOf(manager, orderId, date, slot, new Date(now));
          const verdict = await technicianEligibility(manager, technicianId, probe, undefined, { keepingExistingOrder: true, preload, excludeWarrantyClaimId: excludeClaimId });
          available = verdict.eligible;
          reason = verdict.eligible ? null : REASONS[verdict.reason ?? ''] ?? 'Thợ không nhận buổi này';
        }
        sessions.push({ date, slot, label: BOOKING_SLOTS[slot].label, available, reason });
      }
    }
    return { technicianId, sessions };
  }

  /** Inside the caller's transaction: lock the technician, then ask the same question as the calendar. */
  async reserve(manager: EntityManager, orderId: string, technicianId: string | null, date: string, slot: BookingSlot, excludeClaimId?: string): Promise<void> {
    const probe = await this.probeOf(manager, orderId, date, slot, new Date());
    if (!technicianId) return;
    await manager.getRepository(User).findOne({ where: { id: technicianId }, lock: { mode: 'pessimistic_write' }, select: ['id'] });
    const verdict = await technicianEligibility(manager, technicianId, probe, undefined, { keepingExistingOrder: true, excludeWarrantyClaimId: excludeClaimId });
    if (!verdict.eligible) {
      throw new BusinessException(ErrorCodes.TECHNICIAN_NOT_ELIGIBLE, REASONS[verdict.reason ?? ''] ?? 'Thợ không nhận buổi này, vui lòng chọn buổi khác.');
    }
  }
}
