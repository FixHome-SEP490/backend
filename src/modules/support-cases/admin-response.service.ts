import { createHash } from 'crypto';
import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { DataSource, type EntityManager } from 'typeorm';
import { BusinessException } from '../../common/exceptions/business.exception';
import { ErrorCodes } from '../../shared/constants';
import { Role, SupportCaseStatus } from '../../shared/enums';
import { AuditLog } from '../audit-log/entities/audit-log.entity';
import { AuditLogService } from '../audit-log/audit-log.service';
import { NotificationsService } from '../notifications/notifications.service';
import { RbacService } from '../rbac/rbac.service';
import { User } from '../users/entities/user.entity';
import { SupportCase } from './entities/support-case.entity';
import { ADMIN_RESPONSE_CONCLUSIONS, SupportCaseAdminResponse, type AdminResponseConclusion } from './entities/support-case-admin-response.entity';

type Actor = { id: string; role: string };
export type AdminResponseCommand = { commandId: string; expectedVersion: number; conclusion: AdminResponseConclusion; note: string };
export type AdminResponseReceipt = { commandId: string; kind: 'ADMIN_RESPONDED'; caseId: string; outcome: 'RESPONDED';
  caseVersion: number; at: string; responseId: string };

/** The case code while an admin answer waits for the service manager; the case stays open and owned. */
export const ADMIN_RESPONDED_CODE = 'admin_responded';
const ESCALATE_ACTION = 'SUPPORT_CASE_ESCALATE_ADMIN';
const fingerprintOf = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const fail = (code: keyof typeof ErrorCodes, message: string): never => { throw new BusinessException(ErrorCodes[code], message); };

/**
 * D02 (docs/SM-R2-HOP-DONG-GIAI-DOAN-2.md §2): an admin with support:admin_respond answers the latest escalation of a
 * case once. Only the case's resolutionCode (escalate_admin → admin_responded) and workflowVersion change: owner,
 * status, order, safety pause and money stay as they are, and the case is never closed here. The service manager who
 * owns the case closes it with the command for its type, or escalates again (a new escalation takes a new answer).
 */
@Injectable()
export class AdminResponseService {
  private readonly logger = new Logger(AdminResponseService.name);

  constructor(private readonly dataSource: DataSource, private readonly auditLogService: AuditLogService,
    private readonly moduleRef: ModuleRef) {}

  private async assertAdmin(actor: Actor): Promise<void> {
    const rbac = this.moduleRef.get(RbacService, { strict: false });
    const allowed = actor?.role === Role.ADMIN && !!actor.id && await rbac.hasPermission(actor.role, 'support:admin_respond', actor.id);
    if (!allowed) throw new ForbiddenException('Admin support:admin_respond required');
  }

  private receipt(commandId: string, caseId: string, version: number, response: SupportCaseAdminResponse): AdminResponseReceipt {
    return { commandId, kind: 'ADMIN_RESPONDED', caseId, outcome: 'RESPONDED', caseVersion: version,
      at: response.createdAt.toISOString(), responseId: response.id };
  }

  async respond(caseId: string, dto: AdminResponseCommand, actor: Actor): Promise<{ receipt: AdminResponseReceipt; replayed: boolean }> {
    await this.assertAdmin(actor);
    const note = dto.note.trim();
    if (note.length < 10 || note.length > 2000) throw new BadRequestException('Ghi chú cần từ 10 đến 2000 ký tự.');
    if (!(ADMIN_RESPONSE_CONCLUSIONS as readonly string[]).includes(dto.conclusion)) throw new BadRequestException('Kết luận không hợp lệ.');
    const fingerprint = fingerprintOf({ kind: 'admin_response', caseId, conclusion: dto.conclusion, note });
    let notifyManagerId: string | null = null;
    const result = await this.dataSource.transaction(async manager => {
      const supportCase = await manager.findOne(SupportCase, { where: { id: caseId }, lock: { mode: 'pessimistic_write' } });
      if (!supportCase) throw new NotFoundException('Support case not found');
      const prior = await manager.findOneBy(SupportCaseAdminResponse, { commandId: dto.commandId });
      if (prior) {
        if (prior.caseId !== caseId || prior.adminId !== actor.id || prior.commandFingerprint !== fingerprint) {
          fail('SUPPORT_COMMAND_REUSED', 'Mã lệnh đã được dùng cho một thao tác khác.');
        }
        return { replayed: true, receipt: this.receipt(dto.commandId, caseId, supportCase.workflowVersion ?? 0, prior) };
      }
      if ((supportCase.workflowVersion ?? 0) !== dto.expectedVersion) {
        fail('SUPPORT_CASE_VERSION_CHANGED', 'Hồ sơ vừa được cập nhật. Xem lại trước khi trả lời.');
      }
      if (supportCase.status !== SupportCaseStatus.IN_REVIEW || supportCase.resolutionCode !== 'escalate_admin') {
        fail('SUPPORT_ACTION_UNAVAILABLE', 'Hồ sơ không còn chờ quản trị viên trả lời. Vui lòng tải lại.');
      }
      // The escalation being answered: the latest one recorded for this case.
      const escalation = await manager.findOne(AuditLog, {
        where: { resourceType: 'support_case', resourceId: caseId, action: ESCALATE_ACTION }, order: { createdAt: 'DESC' },
      });
      if (!escalation || await manager.count(SupportCaseAdminResponse, { where: { escalationAuditId: escalation.id } })) {
        fail('SUPPORT_ACTION_UNAVAILABLE', 'Lượt chuyển này đã có trả lời. Vui lòng tải lại.');
      }
      const response = await manager.save(SupportCaseAdminResponse, manager.create(SupportCaseAdminResponse, {
        caseId, escalationAuditId: escalation!.id, adminId: actor.id, conclusion: dto.conclusion, note,
        commandId: dto.commandId, commandFingerprint: fingerprint,
      }));
      const version = (supportCase.workflowVersion ?? 0) + 1;
      // Code and version only: owner, status, order, pause and money stay as recorded.
      const updated = await manager.update(SupportCase, { id: caseId, workflowVersion: dto.expectedVersion },
        { resolutionCode: ADMIN_RESPONDED_CODE, workflowVersion: version });
      if (updated.affected !== 1) fail('SUPPORT_CASE_VERSION_CHANGED', 'Hồ sơ vừa được cập nhật. Xem lại trước khi trả lời.');
      await this.auditLogService.logWithManagerStrict(manager, { actorUserId: actor.id, actorRole: actor.role,
        action: 'SUPPORT_CASE_ADMIN_RESPONDED', resourceType: 'support_case', resourceId: caseId,
        before: { resolutionCode: supportCase.resolutionCode, workflowVersion: supportCase.workflowVersion },
        after: { responseId: response.id, commandId: dto.commandId, escalationAuditId: escalation!.id, conclusion: dto.conclusion,
          resolutionCode: ADMIN_RESPONDED_CODE, workflowVersion: version } });
      notifyManagerId = supportCase.assignedManagerId ?? null;
      return { replayed: false, receipt: this.receipt(dto.commandId, caseId, version, response) };
    });
    if (notifyManagerId) {
      try {
        await this.moduleRef.get(NotificationsService, { strict: false }).createNotification({
          userId: notifyManagerId, title: 'Quản trị viên đã trả lời hồ sơ',
          message: 'Quản trị viên đã trả lời hồ sơ hỗ trợ bạn chuyển. Xem kết luận và chốt hồ sơ.',
          type: 'SUPPORT_CASE_ADMIN_RESPONDED', referenceId: caseId, referenceType: 'SUPPORT_CASE',
        });
      } catch {
        this.logger.warn('Support case admin response notification failed');
      }
    }
    return result;
  }

  /** Workbench (§2 Đọc): the latest answer, and ADMIN_RESPONDED as the next step while it waits for the owner. */
  async workbenchView(manager: EntityManager, item: SupportCase, actor: Actor) {
    const latest = await manager.findOne(SupportCaseAdminResponse, { where: { caseId: item.id }, order: { createdAt: 'DESC' } });
    const admin = latest ? await manager.findOne(User, { where: { id: latest.adminId }, select: { id: true, fullName: true } }) : null;
    const waiting = !!latest && item.status === SupportCaseStatus.IN_REVIEW && item.resolutionCode === ADMIN_RESPONDED_CODE
      && actor.role === Role.SERVICE_MANAGER && item.assignedManagerId === actor.id;
    return {
      adminResponse: latest ? { conclusion: latest.conclusion, note: latest.note, respondedAt: latest.createdAt.toISOString(),
        adminName: admin?.fullName ?? null } : null,
      ...(waiting ? { nextAction: 'ADMIN_RESPONDED' as const,
        reason: 'Quản trị viên đã trả lời. Xem kết luận, rồi đóng hồ sơ bằng lệnh đúng loại hoặc chuyển xem xét lại.', canEscalate: true } : {}),
    };
  }
}
