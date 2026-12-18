import { createHash } from 'crypto';
import { ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { DataSource, IsNull, type EntityManager } from 'typeorm';
import { BusinessException } from '../../common/exceptions/business.exception';
import { ErrorCodes } from '../../shared/constants';
import { Role, ServiceOrderStatus, SupportCaseStatus } from '../../shared/enums';
import { AuditLogService } from '../audit-log/audit-log.service';
import { RbacService } from '../rbac/rbac.service';
import { ServiceOrder } from '../service-orders/entities/service-order.entity';
import { User } from '../users/entities/user.entity';
import { SupportCase } from './entities/support-case.entity';
import { SupportCaseSafetyPause } from './entities/support-case-safety-pause.entity';

type Actor = { id: string; role: string };
export type SafetyPauseCommand = { commandId: string; expectedVersion: number; reason: string };
export type SafetyReceipt = { commandId: string; kind: 'SAFETY_PAUSED' | 'SAFETY_RELEASED'; caseId: string; outcome: 'PAUSED' | 'RELEASED';
  caseVersion: number; at: string; pauseId: string };

const fingerprintOf = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const fail = (code: keyof typeof ErrorCodes, message: string): never => { throw new BusinessException(ErrorCodes[code], message); };
const isOpen = (item: Pick<SupportCase, 'status'>) => [SupportCaseStatus.OPEN, SupportCaseStatus.IN_REVIEW].includes(item.status);
/** The order is past the point a pause can hold anything: closed, or already done. */
const orderFinished = (order: Pick<ServiceOrder, 'status' | 'completedAt'>) =>
  [ServiceOrderStatus.COMPLETED, ServiceOrderStatus.CANCELLED].includes(order.status) || !!order.completedAt;

/**
 * D01 (docs/SM-R2-HOP-DONG-GIAI-DOAN-2.md §3): the case owner holds or releases the completion of the case's order for
 * safety. Order, then case, locked in the same order as the completion paths, so a completion that won first makes the
 * pause UNAVAILABLE and a pause that won first makes every completion path (isSafetyPaused) hold. Never cancels,
 * reassigns, rebooks, touches payment, money or penalties, and never resumes by itself.
 */
@Injectable()
export class SafetyPauseService {
  constructor(private readonly dataSource: DataSource, private readonly auditLogService: AuditLogService,
    private readonly moduleRef: ModuleRef) {}

  private async assertManager(actor: Actor): Promise<void> {
    const rbac = this.moduleRef.get(RbacService, { strict: false });
    const [write, read] = actor?.role === Role.SERVICE_MANAGER && actor.id ? await Promise.all([
      rbac.hasPermission(actor.role, 'support:resolve', actor.id), rbac.hasPermission(actor.role, 'support:read_all', actor.id),
    ]) : [false, false];
    if (!write || !read) throw new ForbiddenException('Service manager case read and write required');
  }

  /** Order first, then case: the lock order of the completion paths. */
  private async lock(manager: EntityManager, caseId: string) {
    const reference = await manager.findOneBy(SupportCase, { id: caseId });
    if (!reference) throw new NotFoundException('Support case not found');
    const order = reference.serviceOrderId
      ? await manager.findOne(ServiceOrder, { where: { id: reference.serviceOrderId }, lock: { mode: 'pessimistic_write' } }) : null;
    const supportCase = await manager.findOne(SupportCase, { where: { id: caseId }, lock: { mode: 'pessimistic_write' } });
    if (!supportCase) throw new NotFoundException('Support case not found');
    return { order: order && supportCase.serviceOrderId === order.id ? order : null, supportCase };
  }

  private assertOwner(item: SupportCase, actor: Actor, expectedVersion: number): void {
    if (item.assignedManagerId !== actor.id) fail('SUPPORT_CASE_NOT_OWNER', 'Bạn không còn phụ trách hồ sơ này.');
    if ((item.workflowVersion ?? 0) !== expectedVersion) fail('SUPPORT_CASE_VERSION_CHANGED', 'Hồ sơ vừa được cập nhật. Xem lại trước khi tiếp tục.');
  }

  private receipt(kind: SafetyReceipt['kind'], commandId: string, caseId: string, version: number, pause: SupportCaseSafetyPause, at: Date): SafetyReceipt {
    return { commandId, kind, caseId, outcome: kind === 'SAFETY_PAUSED' ? 'PAUSED' : 'RELEASED', caseVersion: version, at: at.toISOString(), pauseId: pause.id };
  }

  async pause(caseId: string, dto: SafetyPauseCommand, actor: Actor): Promise<{ receipt: SafetyReceipt; replayed: boolean }> {
    await this.assertManager(actor);
    const reason = dto.reason.trim();
    const fingerprint = fingerprintOf({ kind: 'pause', caseId, reason });
    return this.dataSource.transaction(async manager => {
      const { order, supportCase } = await this.lock(manager, caseId);
      const prior = await manager.findOneBy(SupportCaseSafetyPause, { pauseCommandId: dto.commandId });
      if (prior) {
        if (prior.caseId !== caseId || prior.pausedBy !== actor.id || prior.pauseFingerprint !== fingerprint) {
          fail('SUPPORT_COMMAND_REUSED', 'Mã lệnh đã được dùng cho một thao tác khác.');
        }
        return { replayed: true, receipt: this.receipt('SAFETY_PAUSED', dto.commandId, caseId, supportCase.workflowVersion ?? 0, prior, prior.pausedAt) };
      }
      this.assertOwner(supportCase, actor, dto.expectedVersion);
      // A completion that won the order lock first leaves nothing to pause: say so, never "paused".
      if (!isOpen(supportCase) || !order || orderFinished(order)
        || await manager.count(SupportCaseSafetyPause, { where: { serviceOrderId: order.id, releasedAt: IsNull() } })) {
        fail('SUPPORT_ACTION_UNAVAILABLE', 'Đơn không còn tạm dừng an toàn được (đã hoàn tất, đã hủy hoặc đang tạm dừng). Vui lòng tải lại.');
      }
      const now = new Date();
      const pause = await manager.save(SupportCaseSafetyPause, manager.create(SupportCaseSafetyPause, {
        caseId, serviceOrderId: order!.id, reason, pausedBy: actor.id, pausedAt: now, pauseCommandId: dto.commandId, pauseFingerprint: fingerprint,
        releasedBy: null, releasedAt: null, releaseReason: null, releaseCommandId: null, releaseFingerprint: null,
      }));
      const version = (supportCase.workflowVersion ?? 0) + 1;
      await manager.update(SupportCase, caseId, { workflowVersion: version });
      await this.auditLogService.logWithManagerStrict(manager, { actorUserId: actor.id, actorRole: actor.role,
        action: 'SUPPORT_SAFETY_PAUSED', resourceType: 'support_case', resourceId: caseId,
        before: { orderStatus: order!.status }, after: { pauseId: pause.id, commandId: dto.commandId, serviceOrderId: order!.id, workflowVersion: version } });
      return { replayed: false, receipt: this.receipt('SAFETY_PAUSED', dto.commandId, caseId, version, pause, now) };
    });
  }

  async release(caseId: string, dto: SafetyPauseCommand, actor: Actor): Promise<{ receipt: SafetyReceipt; replayed: boolean }> {
    await this.assertManager(actor);
    const reason = dto.reason.trim();
    const fingerprint = fingerprintOf({ kind: 'release', caseId, reason });
    return this.dataSource.transaction(async manager => {
      const { supportCase } = await this.lock(manager, caseId);
      const prior = await manager.findOneBy(SupportCaseSafetyPause, { releaseCommandId: dto.commandId });
      if (prior) {
        if (prior.caseId !== caseId || prior.releasedBy !== actor.id || prior.releaseFingerprint !== fingerprint) {
          fail('SUPPORT_COMMAND_REUSED', 'Mã lệnh đã được dùng cho một thao tác khác.');
        }
        return { replayed: true, receipt: this.receipt('SAFETY_RELEASED', dto.commandId, caseId, supportCase.workflowVersion ?? 0, prior, prior.releasedAt!) };
      }
      if (await manager.findOneBy(SupportCaseSafetyPause, { pauseCommandId: dto.commandId })) fail('SUPPORT_COMMAND_REUSED', 'Mã lệnh đã được dùng cho một thao tác khác.');
      this.assertOwner(supportCase, actor, dto.expectedVersion);
      const pause = await manager.findOne(SupportCaseSafetyPause, { where: { caseId, releasedAt: IsNull() }, lock: { mode: 'pessimistic_write' } });
      if (!pause || !isOpen(supportCase)) fail('SUPPORT_ACTION_UNAVAILABLE', 'Hồ sơ không có tạm dừng an toàn đang hiệu lực. Vui lòng tải lại.');
      const now = new Date();
      const next = { releasedBy: actor.id, releasedAt: now, releaseReason: reason, releaseCommandId: dto.commandId, releaseFingerprint: fingerprint };
      await manager.update(SupportCaseSafetyPause, pause!.id, next);
      const version = (supportCase.workflowVersion ?? 0) + 1;
      await manager.update(SupportCase, caseId, { workflowVersion: version });
      await this.auditLogService.logWithManagerStrict(manager, { actorUserId: actor.id, actorRole: actor.role,
        action: 'SUPPORT_SAFETY_RELEASED', resourceType: 'support_case', resourceId: caseId,
        after: { pauseId: pause!.id, commandId: dto.commandId, workflowVersion: version } });
      // Releasing completes nothing here: a paid order is picked up by the paid-order sweep or the manager's retry.
      return { replayed: false, receipt: this.receipt('SAFETY_RELEASED', dto.commandId, caseId, version, { ...pause!, ...next }, now) };
    });
  }

  /** Workbench (§3 Đọc): the pause in force and the two capabilities, from the same conditions as the commands. */
  async workbenchView(manager: EntityManager, item: SupportCase, actor: Actor, canResolve: boolean) {
    const active = await manager.findOne(SupportCaseSafetyPause, { where: { caseId: item.id, releasedAt: IsNull() } });
    const owner = canResolve && actor.role === Role.SERVICE_MANAGER && item.assignedManagerId === actor.id && isOpen(item);
    let canSafetyPause = false;
    if (owner && !active && item.serviceOrderId) {
      const order = await manager.findOneBy(ServiceOrder, { id: item.serviceOrderId });
      canSafetyPause = !!order && !orderFinished(order)
        && !await manager.count(SupportCaseSafetyPause, { where: { serviceOrderId: order.id, releasedAt: IsNull() } });
    }
    const pausedBy = active ? await manager.findOne(User, { where: { id: active.pausedBy }, select: { id: true, fullName: true } }) : null;
    return {
      safetyPause: active ? { id: active.id, pausedAt: active.pausedAt.toISOString(), reason: active.reason, pausedByName: pausedBy?.fullName ?? null } : null,
      canSafetyPause,
      canReleaseSafetyPause: owner && !!active,
    };
  }
}
