import { ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { In, type EntityManager } from 'typeorm';
import { Booking } from '../bookings/entities/booking.entity';
import { ServiceOrder } from '../service-orders/entities/service-order.entity';
import { TechnicianAssignment } from '../service-orders/entities/technician-assignment.entity';
import type { AuditLogService } from '../audit-log/audit-log.service';
import { Role, SupportCaseStatus } from '../../shared/enums';
import type { OpenCaseFromOrderDto } from './dto/open-case-from-order.dto';
import { SupportCase } from './entities/support-case.entity';
import { SupportCaseIntakeReceipt, type SupportCaseIntakeOutcome } from './entities/support-case-intake-receipt.entity';
import { respondByFor } from './support-case-policy';

export type CaseIntakeReuse = 'request_replay' | 'open_case' | null;
export type CaseIntakeResult = { caseId: string; reusedReason: CaseIntakeReuse };
type Actor = { id: string; role: string };

const REQUEST_ID_INDEX = 'uq_support_cases_request_id';
const RECEIPT_KEY = 'pk_support_case_intake_receipts';
const REUSED_FOR_OTHER = 'Mã yêu cầu đã được dùng cho một hồ sơ khác. Vui lòng mở lại biểu mẫu.';

/**
 * The case this command already reached, or a conflict when the id was used with another intent (manager, order, type
 * or contact source). A01: the receipt covers both outcomes and outlives the case closing; cases opened before receipts
 * existed keep their id on support_cases.request_id, read as they always were (no fingerprint is invented for them).
 */
async function replayOf(manager: EntityManager, dto: OpenCaseFromOrderDto, actor: Actor): Promise<CaseIntakeResult | null> {
  const receipt = await manager.findOneBy(SupportCaseIntakeReceipt, { requestId: dto.requestId });
  if (receipt) {
    if (receipt.actorUserId !== actor.id || receipt.serviceOrderId !== dto.serviceOrderId || receipt.caseType !== dto.caseType
      || receipt.contactSource !== dto.contactSource) throw new ConflictException(REUSED_FOR_OTHER);
    return { caseId: receipt.caseId, reusedReason: 'request_replay' };
  }
  const prior = await manager.findOneBy(SupportCase, { requestId: dto.requestId });
  if (!prior) return null;
  if (prior.createdByUserId !== actor.id || prior.serviceOrderId !== dto.serviceOrderId || prior.caseType !== dto.caseType) {
    throw new ConflictException(REUSED_FOR_OTHER);
  }
  return { caseId: prior.id, reusedReason: 'request_replay' };
}

function isRequestIdRace(error: unknown): boolean {
  const driver = (error as { driverError?: { code?: string; constraint?: string } })?.driverError;
  return driver?.code === '23505' && (driver.constraint === REQUEST_ID_INDEX || driver.constraint === RECEIPT_KEY);
}

/** Written in the same transaction as the case it points to, so a rollback leaves neither. */
async function writeReceipt(
  tx: EntityManager, dto: OpenCaseFromOrderDto, actor: Actor, caseId: string, outcome: SupportCaseIntakeOutcome,
): Promise<void> {
  await tx.insert(SupportCaseIntakeReceipt, {
    requestId: dto.requestId, caseId, actorUserId: actor.id, serviceOrderId: dto.serviceOrderId,
    caseType: dto.caseType, contactSource: dto.contactSource, outcome,
  });
}

/**
 * QD-01: a service manager opens a case from one order, or gets the case already open for the same order and type,
 * whoever opened it. Reads the order and its booking only; never changes the order, booking, assignment or money,
 * and does not take the case: the manager claims it with the existing review command.
 * The booking row lock serializes two managers opening the same order at once (Booking first, as every order command).
 * Every success, new or reused, leaves a receipt so the same request id always answers the same case.
 */
export async function openCaseFromOrder(
  manager: EntityManager, audit: Pick<AuditLogService, 'logWithManagerStrict'>, dto: OpenCaseFromOrderDto, actor: Actor,
): Promise<CaseIntakeResult> {
  if (actor.role !== Role.SERVICE_MANAGER) throw new ForbiddenException('Service Manager role required');
  const replay = await replayOf(manager, dto, actor);
  if (replay) return replay;
  try {
    return await manager.transaction(async tx => {
      const reference = await tx.findOneBy(ServiceOrder, { id: dto.serviceOrderId });
      if (!reference) throw new NotFoundException('Service order not found');
      const booking = await tx.findOne(Booking, { where: { id: reference.bookingId }, lock: { mode: 'pessimistic_write' } });
      if (!booking) throw new NotFoundException('Service order not found');
      const order = await tx.findOneBy(ServiceOrder, { id: dto.serviceOrderId });
      if (!order || order.bookingId !== booking.id) throw new ConflictException('Đơn đã thay đổi. Vui lòng tải lại.');
      // Read again under the lock: a retry may have committed while this one waited.
      const again = await replayOf(tx, dto, actor);
      if (again) return again;
      const open = await tx.findOne(SupportCase, {
        where: { serviceOrderId: order.id, caseType: dto.caseType, status: In([SupportCaseStatus.OPEN, SupportCaseStatus.IN_REVIEW]) },
        order: { createdAt: 'ASC' },
      });
      if (open) {
        await writeReceipt(tx, dto, actor, open.id, 'open_case');
        return { caseId: open.id, reusedReason: 'open_case' as const };
      }
      const assignment = await tx.findOneBy(TechnicianAssignment, { serviceOrderId: order.id, isActive: true });
      const isUrgent = dto.isUrgent === true;
      const created = await tx.save(SupportCase, tx.create(SupportCase, {
        caseType: dto.caseType, status: SupportCaseStatus.OPEN,
        bookingId: booking.id, serviceOrderId: order.id,
        customerId: booking.customerId ?? null, technicianId: assignment?.technicianId ?? null,
        createdByUserId: actor.id, assignedManagerId: null,
        reason: dto.reason.trim(), description: dto.description?.trim() || null,
        resolutionCode: null, resolutionReason: null, evidenceRefs: null, resolvedAt: null,
        isUrgent, respondBy: respondByFor(order.status, isUrgent),
        holdCompletion: false, requestIntent: null, workflowVersion: 0,
        contactSource: dto.contactSource, requestId: dto.requestId,
      }));
      await writeReceipt(tx, dto, actor, created.id, 'created');
      await audit.logWithManagerStrict(tx, {
        actorUserId: actor.id, actorRole: actor.role, action: 'SUPPORT_CASE_OPENED_BY_MANAGER',
        resourceType: 'support_case', resourceId: created.id,
        after: { requestId: dto.requestId, serviceOrderId: order.id, caseType: dto.caseType, contactSource: dto.contactSource,
          isUrgent, orderStatus: order.status },
      });
      return { caseId: created.id, reusedReason: null };
    });
  } catch (error) {
    // Two retries of one command raced past the first read; the loser returns the winner's case.
    if (isRequestIdRace(error)) {
      const winner = await replayOf(manager, dto, actor);
      if (winner) return winner;
    }
    throw error;
  }
}
