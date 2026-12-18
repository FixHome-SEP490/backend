import { createHash } from 'crypto';
import { ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { DataSource, type EntityManager } from 'typeorm';
import { BusinessException } from '../../common/exceptions/business.exception';
import { ErrorCodes } from '../../shared/constants';
import { Role, SupportCaseStatus } from '../../shared/enums';
import { AuditLogService } from '../audit-log/audit-log.service';
import { RbacService } from '../rbac/rbac.service';
import { SupportCase } from './entities/support-case.entity';
import {
  CONTACT_PARTIES, SupportCaseContactAttempt, type ContactOutcome, type ContactParty,
} from './entities/support-case-contact-attempt.entity';

export const CALLBACK_MAX_DAYS = 14;
export const CONTACT_ATTEMPTS_SHOWN = 20;
type Actor = { id: string; role: string };
export type ContactAttemptCommand = { commandId: string; party: ContactParty; outcome: ContactOutcome; callbackAt?: string | null; note?: string | null };
export type ContactReceipt = { commandId: string; kind: 'CONTACT_RECORDED'; caseId: string; outcome: ContactOutcome; caseVersion: number;
  at: string; attemptId: string; recordedAt: string };

const fingerprintOf = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const isOpen = (item: Pick<SupportCase, 'status'>) => [SupportCaseStatus.OPEN, SupportCaseStatus.IN_REVIEW].includes(item.status);

/**
 * When the owner should call back: per party, the latest call decides (a later call of any outcome replaces an
 * earlier callback request); the earliest of those times. Only a reminder: nothing is called or cancelled by it.
 */
export function nextCallback(attempts: Array<Pick<SupportCaseContactAttempt, 'party' | 'outcome' | 'callbackAt' | 'recordedAt'>>,
  open: boolean, now = new Date()) {
  const latest = new Map<ContactParty, (typeof attempts)[number]>();
  for (const attempt of [...attempts].sort((a, b) => b.recordedAt.getTime() - a.recordedAt.getTime())) {
    if (!latest.has(attempt.party)) latest.set(attempt.party, attempt);
  }
  const due = [...latest.values()].filter(a => a.outcome === 'CALLBACK_REQUESTED' && a.callbackAt).map(a => a.callbackAt!.getTime());
  const nextCallbackAt = open && due.length ? new Date(Math.min(...due)) : null;
  return { nextCallbackAt, callbackOverdue: !!nextCallbackAt && nextCallbackAt.getTime() < now.getTime() };
}

/**
 * C05 (docs/SM-R2-HOP-DONG-GIAI-DOAN-2.md §4): the case owner records a call. Append-only and keyed by commandId; no
 * expectedVersion and no workflowVersion bump, so recording a call never pushes anyone else into a 409. Changes no
 * order, case state or assignment.
 */
@Injectable()
export class ContactAttemptsService {
  constructor(private readonly dataSource: DataSource, private readonly auditLogService: AuditLogService,
    private readonly moduleRef: ModuleRef) {}

  async record(caseId: string, dto: ContactAttemptCommand, actor: Actor, now = new Date()): Promise<{ receipt: ContactReceipt; replayed: boolean }> {
    const rbac = this.moduleRef.get(RbacService, { strict: false });
    const [write, read] = actor?.role === Role.SERVICE_MANAGER && actor.id ? await Promise.all([
      rbac.hasPermission(actor.role, 'support:resolve', actor.id), rbac.hasPermission(actor.role, 'support:read_all', actor.id),
    ]) : [false, false];
    if (!write || !read) throw new ForbiddenException('Service manager case read and write required');
    const note = dto.note?.trim() || null;
    const callbackAt = dto.callbackAt ? new Date(dto.callbackAt) : null;
    const fingerprint = fingerprintOf({ kind: 'contact', caseId, party: dto.party, outcome: dto.outcome,
      callbackAt: callbackAt?.toISOString() ?? null, note });
    return this.dataSource.transaction(async manager => {
      // FOR SHARE: a close or hand-over at the same moment waits for this row or refuses it, never both.
      const supportCase = await manager.findOne(SupportCase, { where: { id: caseId }, lock: { mode: 'pessimistic_read' } });
      if (!supportCase) throw new NotFoundException('Support case not found');
      const prior = await manager.findOneBy(SupportCaseContactAttempt, { commandId: dto.commandId });
      if (prior) {
        if (prior.caseId !== caseId || prior.recordedBy !== actor.id || prior.commandFingerprint !== fingerprint) {
          throw new BusinessException(ErrorCodes.SUPPORT_COMMAND_REUSED, 'Mã lệnh đã được dùng cho một thao tác khác.');
        }
        return { replayed: true, receipt: this.receipt(dto.commandId, supportCase, prior) };
      }
      if (supportCase.assignedManagerId !== actor.id) {
        throw new BusinessException(ErrorCodes.SUPPORT_CASE_NOT_OWNER, 'Bạn không còn phụ trách hồ sơ này.');
      }
      if (!isOpen(supportCase) || !CONTACT_PARTIES.includes(dto.party) || (dto.party === 'technician' && !supportCase.technicianId)) {
        throw new BusinessException(ErrorCodes.SUPPORT_ACTION_UNAVAILABLE, 'Hồ sơ không còn ghi được cuộc gọi này. Vui lòng tải lại.');
      }
      this.assertCallback(dto.outcome, callbackAt, now);
      const attempt = await manager.save(SupportCaseContactAttempt, manager.create(SupportCaseContactAttempt, {
        caseId, party: dto.party, outcome: dto.outcome, callbackAt, note, recordedBy: actor.id, recordedAt: now,
        commandId: dto.commandId, commandFingerprint: fingerprint,
      }));
      await this.auditLogService.logWithManagerStrict(manager, { actorUserId: actor.id, actorRole: actor.role,
        action: 'SUPPORT_CONTACT_RECORDED', resourceType: 'support_case', resourceId: caseId,
        after: { attemptId: attempt.id, commandId: dto.commandId, party: dto.party, outcome: dto.outcome,
          callbackAt: callbackAt?.toISOString() ?? null } });
      return { replayed: false, receipt: this.receipt(dto.commandId, supportCase, attempt) };
    });
  }

  private assertCallback(outcome: ContactOutcome, callbackAt: Date | null, now: Date): void {
    const requested = outcome === 'CALLBACK_REQUESTED';
    const limit = now.getTime() + CALLBACK_MAX_DAYS * 24 * 60 * 60 * 1000;
    if (requested !== !!callbackAt || (callbackAt && (Number.isNaN(callbackAt.getTime())
      || callbackAt.getTime() <= now.getTime() || callbackAt.getTime() > limit))) {
      throw new BusinessException(ErrorCodes.VALIDATION_FAILED, requested
        ? `Giờ gọi lại phải ở tương lai và trong vòng ${CALLBACK_MAX_DAYS} ngày.`
        : 'Chỉ hẹn giờ gọi lại khi khách hoặc kỹ thuật viên yêu cầu gọi lại.');
    }
  }

  private receipt(commandId: string, item: SupportCase, attempt: SupportCaseContactAttempt): ContactReceipt {
    return { commandId, kind: 'CONTACT_RECORDED', caseId: item.id, outcome: attempt.outcome, caseVersion: item.workflowVersion ?? 0,
      at: attempt.recordedAt.toISOString(), attemptId: attempt.id, recordedAt: attempt.recordedAt.toISOString() };
  }

  /** Workbench (§4 Đọc): the 20 latest calls and the callback reminder. Staff reads only. */
  async workbenchView(manager: EntityManager, item: SupportCase) {
    const contactAttempts = await manager.find(SupportCaseContactAttempt, {
      where: { caseId: item.id }, order: { recordedAt: 'DESC', id: 'DESC' }, take: CONTACT_ATTEMPTS_SHOWN });
    // The reminder reads the latest call per party, which the 20 shown may not hold for both parties.
    const latestPerParty = (await Promise.all(CONTACT_PARTIES.map(party => manager.findOne(SupportCaseContactAttempt, {
      where: { caseId: item.id, party }, order: { recordedAt: 'DESC', id: 'DESC' } }))))
      .filter((a): a is SupportCaseContactAttempt => !!a);
    const reminder = nextCallback(latestPerParty, isOpen(item));
    return {
      contactAttempts: contactAttempts.map(a => ({ id: a.id, party: a.party, outcome: a.outcome, callbackAt: a.callbackAt?.toISOString() ?? null,
        note: a.note ?? null, recordedBy: a.recordedBy, recordedAt: a.recordedAt.toISOString() })),
      nextCallbackAt: reminder.nextCallbackAt?.toISOString() ?? null,
      callbackOverdue: reminder.callbackOverdue,
    };
  }
}
