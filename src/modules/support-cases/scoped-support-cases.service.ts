import { BadRequestException, ForbiddenException, Injectable, Logger, Optional } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { createHash } from 'crypto';
import { DataSource, In, type EntityManager } from 'typeorm';
import { BusinessException } from '../../common/exceptions/business.exception';
import { ErrorCodes } from '../../shared/constants';
import { Role, ServiceOrderStatus, SupportCaseStatus, SupportCaseType } from '../../shared/enums';
import { AuditLogService } from '../audit-log/audit-log.service';
import { NotificationsService } from '../notifications/notifications.service';
import { RbacService } from '../rbac/rbac.service';
import { ServiceOrder } from '../service-orders/entities/service-order.entity';
import { TechnicianAssignment } from '../service-orders/entities/technician-assignment.entity';
import { CASE_TARGET_SQL } from './case-target';
import { unreadAfterCursor } from './chat/read-cursor';
import type { SupportChatChannel } from './entities/support-case-message.entity';
import { SupportCase, SupportCaseMessage } from './entities';
import type { CreateGeneralSupportCaseDto, CreateHistoricalAppealDto, QueryMySupportThreadsDto } from './dto/scoped-support-case.dto';
import { OPEN_CASE_STATUSES } from './follow-up';
import { SUPPORT_CASE_MAX_OPEN_GENERAL_PER_ACTOR, scopeView, type SupportCaseScope } from './support-case-scope';

type Actor = { id: string; role: string };
export type ScopedCaseOutcome = { caseId: string; firstMessageId: string | null; replayed: boolean; reused: boolean };

const REQUEST_ID_INDEX = 'uq_support_cases_request_id';
const OPEN_APPEAL_INDEX = 'uq_support_cases_open_historical_appeal';
/** E4: advisory lock namespace of the open general case cap (two-int form, apart from the one-key dev-release locks). */
const GENERAL_CAP_LOCK_NAMESPACE = 1799200;
const REUSED = 'Mã yêu cầu đã được dùng cho một yêu cầu khác. Vui lòng mở lại biểu mẫu.';
const PREVIEW_LENGTH = 120;

const fingerprint = (value: Record<string, unknown>) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function uniqueViolation(error: unknown): string | null {
  const driver = (error as { driverError?: { code?: string; constraint?: string } })?.driverError;
  return driver?.code === '23505' ? driver.constraint ?? '' : null;
}

/**
 * N01 + L03 (SM UAT closure 23/12/2026, DECISIONS_R4 E): the two support cases with no order flow of their own.
 * - General (N01): a customer or technician asks for help with no order. Never moves an order or money.
 * - Historical appeal (L03): a technician who no longer holds a cancelled order asks for its cancellation to be reviewed.
 *   Only the technician and service managers see it; no customer party, no booking.
 * Both write the case and its first chat message in one transaction, so the SM inbox shows the thread at once.
 */
@Injectable()
export class ScopedSupportCasesService {
  private readonly logger = new Logger(ScopedSupportCasesService.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly auditLogService: AuditLogService,
    private readonly moduleRef: ModuleRef,
    @Optional() private readonly notificationsService?: NotificationsService,
  ) {}

  async openGeneral(dto: CreateGeneralSupportCaseDto, actor: Actor): Promise<ScopedCaseOutcome> {
    if (actor.role !== Role.CUSTOMER && actor.role !== Role.TECHNICIAN) throw new ForbiddenException('Customer or technician role required');
    // D10: "Đặt dịch vụ" is a customer group only; a technician gets 400 before anything is written or replayed.
    if (actor.role === Role.TECHNICIAN && dto.category === 'booking_help') {
      throw new BadRequestException('Nhóm "Đặt dịch vụ" chỉ dành cho khách hàng.');
    }
    const message = dto.message.trim();
    const fp = fingerprint({ kind: 'general', actorId: actor.id, role: actor.role, category: dto.category, message });
    const outcome = await this.create('general', dto.requestId, fp, actor, async (tx) => {
      // E4: one general create at a time per account, so the cap below cannot be passed by a race.
      await tx.query('SELECT pg_advisory_xact_lock($1::int, hashtext($2::text))', [GENERAL_CAP_LOCK_NAMESPACE, actor.id]);
      const open = await tx.count(SupportCase, { where: { createdByUserId: actor.id, caseScope: 'general', status: In(OPEN_CASE_STATUSES) } });
      if (open >= SUPPORT_CASE_MAX_OPEN_GENERAL_PER_ACTOR) {
        throw new BusinessException(ErrorCodes.SUPPORT_OPEN_CASE_LIMIT,
          `Bạn đang có ${SUPPORT_CASE_MAX_OPEN_GENERAL_PER_ACTOR} yêu cầu hỗ trợ chưa xử lý xong. Vui lòng chờ FixHome phản hồi.`);
      }
      return {
        fields: {
          caseType: SupportCaseType.OTHER, caseScope: 'general', supportCategory: dto.category, reason: message,
          customerId: actor.role === Role.CUSTOMER ? actor.id : null,
          technicianId: actor.role === Role.TECHNICIAN ? actor.id : null,
          bookingId: null, serviceOrderId: null,
        },
        channel: actor.role === Role.CUSTOMER ? 'customer' : 'technician',
        content: message,
        audit: { action: 'SUPPORT_CASE_GENERAL_OPENED', after: { scope: 'general', category: dto.category } },
      };
    });
    if (!outcome.replayed && !outcome.reused) {
      await this.notifyQueue(outcome.caseId, 'Có yêu cầu hỗ trợ chung', 'Có yêu cầu hỗ trợ chung mới đang chờ tiếp nhận.');
    }
    return outcome;
  }

  async openHistoricalAppeal(dto: CreateHistoricalAppealDto, actor: Actor): Promise<ScopedCaseOutcome> {
    if (actor.role !== Role.TECHNICIAN) throw new ForbiddenException('Technician role required');
    const reason = dto.reason.trim();
    const serviceOrderId = dto.serviceOrderId.toLowerCase();
    const photos = dto.evidenceRefs ?? [];
    // Without photos the fingerprint is the one written before photos existed, so those requests still replay.
    const fp = fingerprint({ kind: 'historical_appeal', actorId: actor.id, serviceOrderId, reason, ...(photos.length ? { evidenceRefs: photos } : {}) });
    let outcome: ScopedCaseOutcome;
    try {
      outcome = await this.create('historical_appeal', dto.requestId, fp, actor, async (tx) => {
        const order = await tx.findOne(ServiceOrder, { where: { id: serviceOrderId }, select: ['id', 'status'] });
        const assignments = order ? await tx.find(TechnicianAssignment, {
          where: { serviceOrderId, technicianId: actor.id }, select: ['id', 'isActive', 'assignedAt'], order: { assignedAt: 'DESC', id: 'DESC' },
        }) : [];
        // Missing order and an order this technician never held answer the same, so ids cannot be probed.
        if (!order || !assignments.length) throw new BusinessException(ErrorCodes.OWNERSHIP_DENIED, 'Không tìm thấy đơn.');
        if (order.status !== ServiceOrderStatus.CANCELLED || assignments.some((item) => item.isActive)) {
          throw new BusinessException(ErrorCodes.SUPPORT_ACTION_UNAVAILABLE,
            'Chỉ gửi khiếu nại sau hủy cho đơn đã hủy mà bạn không còn phụ trách. Đơn đang phụ trách dùng mục báo sự cố của đơn.');
        }
        const open = await tx.findOne(SupportCase, { where: { serviceOrderId, technicianId: actor.id, caseScope: 'historical_appeal',
          status: In(OPEN_CASE_STATUSES) }, select: ['id'] });
        if (open) return { reuse: open.id };
        return {
          fields: {
            caseType: SupportCaseType.CANCELLATION_REVIEW, caseScope: 'historical_appeal', supportCategory: null, reason,
            customerId: null, technicianId: actor.id, bookingId: null, serviceOrderId, evidenceRefs: photos.length ? [...photos] : null,
          },
          channel: 'technician',
          content: reason,
          audit: { action: 'SUPPORT_HISTORICAL_APPEAL_OPENED', after: { scope: 'historical_appeal', serviceOrderId, assignmentId: assignments[0].id, photoCount: photos.length } },
        };
      });
    } catch (error) {
      // Another request of this technician opened the appeal first: answer with that one.
      if (uniqueViolation(error) !== OPEN_APPEAL_INDEX) throw error;
      const stored = await this.dataSource.manager.findOne(SupportCase, { where: { serviceOrderId, technicianId: actor.id,
        caseScope: 'historical_appeal', status: In(OPEN_CASE_STATUSES) }, select: ['id'] });
      if (!stored) throw error;
      outcome = { caseId: stored.id, firstMessageId: null, replayed: false, reused: true };
    }
    if (!outcome.replayed && !outcome.reused) {
      await this.notifyQueue(outcome.caseId, 'Có khiếu nại sau hủy', 'Một thợ đã gửi khiếu nại về một đơn đã hủy, đang chờ tiếp nhận.');
    }
    return outcome;
  }

  /**
   * E5: the stored case of this request id, or 409 when the id was used by another account, scope or content.
   * Cases written before the fingerprint existed have no scope, so they never match a scoped request.
   */
  private async replayOf(manager: EntityManager, scope: SupportCaseScope, requestId: string, fp: string, actor: Actor) {
    const prior = await manager.findOne(SupportCase, { where: { requestId }, select: ['id', 'createdByUserId', 'caseScope', 'requestFingerprint'] });
    if (!prior) return null;
    if (prior.createdByUserId !== actor.id || prior.caseScope !== scope || prior.requestFingerprint !== fp) {
      throw new BusinessException(ErrorCodes.SUPPORT_COMMAND_REUSED, REUSED);
    }
    const first = await manager.findOne(SupportCaseMessage, { where: { caseId: prior.id, clientMessageId: requestId }, select: ['id'] });
    return { caseId: prior.id, firstMessageId: first?.id ?? null, replayed: true, reused: false };
  }

  private async create(
    scope: SupportCaseScope, requestId: string, fp: string, actor: Actor,
    plan: (tx: EntityManager) => Promise<{ reuse: string } | {
      fields: Partial<SupportCase>; channel: SupportChatChannel; content: string; audit: { action: string; after: Record<string, unknown> };
    }>,
  ): Promise<ScopedCaseOutcome> {
    const early = await this.replayOf(this.dataSource.manager, scope, requestId, fp, actor);
    if (early) return early;
    try {
      return await this.dataSource.transaction(async (tx) => {
        const again = await this.replayOf(tx, scope, requestId, fp, actor);
        if (again) return again;
        const planned = await plan(tx);
        if ('reuse' in planned) return { caseId: planned.reuse, firstMessageId: null, replayed: false, reused: true };
        const saved = await tx.save(SupportCase, tx.create(SupportCase, {
          evidenceRefs: null, ...planned.fields, status: SupportCaseStatus.OPEN, description: null, createdByUserId: actor.id, assignedManagerId: null,
          parentCaseId: null, requestId, requestFingerprint: fp, resolutionCode: null, resolutionReason: null,
          resolvedAt: null, isUrgent: false, respondBy: null,
        }));
        const message = await tx.save(SupportCaseMessage, tx.create(SupportCaseMessage, {
          caseId: saved.id, channel: planned.channel, senderId: actor.id, senderRole: planned.channel, content: planned.content,
          clientMessageId: requestId,
        }));
        // No message text in the audit: the chat keeps it.
        await this.auditLogService.logWithManagerStrict(tx, {
          actorUserId: actor.id, actorRole: actor.role, action: planned.audit.action, resourceType: 'SUPPORT_CASE', resourceId: saved.id,
          after: { requestId, firstMessageId: message.id, ...planned.audit.after },
        });
        return { caseId: saved.id, firstMessageId: message.id, replayed: false, reused: false };
      });
    } catch (error) {
      // E5: only a race on this request id is a replay; any other unique violation is the caller's to handle.
      if (uniqueViolation(error) !== REQUEST_ID_INDEX) throw error;
      const stored = await this.replayOf(this.dataSource.manager, scope, requestId, fp, actor);
      if (!stored) throw error;
      return stored;
    }
  }

  /** E8: stored notifications go only to active service managers who can read the queue; admins get the realtime push as before. */
  private async notifyQueue(caseId: string, title: string, message: string): Promise<void> {
    if (!this.notificationsService) return;
    try {
      const managers: { id: string; role: string }[] = await this.dataSource.query(
        `SELECT id, role::text AS role FROM users WHERE role = 'service_manager' AND status = 'active' AND is_active = true`);
      const rbac = this.moduleRef.get(RbacService, { strict: false });
      const readers: string[] = [];
      for (const user of managers) {
        if (await rbac.hasPermission(user.role, 'support:read_all', user.id)) readers.push(user.id);
      }
      if (!readers.length) return;
      await this.notificationsService.createManyNotifications(readers.map((userId) => ({
        userId, title, message, type: 'SUPPORT_CASE_OPENED', referenceId: caseId, referenceType: 'SUPPORT_CASE',
      })));
    } catch (error) {
      this.logger.warn(`Support case notification failed: ${(error as Error).message}`);
    }
  }

  /**
   * E6: the reader's own threads (one per case, on the reader's side), newest activity first. Unread counts the
   * manager's messages after the reader's own cursor. Technician delay reports stay internal.
   */
  async myThreads(actor: Actor, query: QueryMySupportThreadsDto) {
    if (actor.role !== Role.CUSTOMER && actor.role !== Role.TECHNICIAN) throw new ForbiddenException('Customer or technician role required');
    const channel: SupportChatChannel = actor.role === Role.CUSTOMER ? 'customer' : 'technician';
    const owner = channel === 'customer' ? 'c.customer_id' : 'c.technician_id';
    const page = query.page ?? 1;
    const limit = Math.min(query.limit ?? 20, 50);
    const params: unknown[] = [actor.id, channel];
    const where = [`${owner} = $1`, `c.case_type::text <> 'technician_delay'`];
    if (query.scope === 'GENERAL') where.push(`c.case_scope = 'general'`);
    else if (query.scope === 'HISTORICAL_APPEAL') where.push(`c.case_scope = 'historical_appeal'`);
    else if (query.scope === 'ORDER') where.push('c.case_scope IS NULL');
    const from = `FROM support_cases c
      LEFT JOIN LATERAL (
        SELECT m.id, left(m.content, ${PREVIEW_LENGTH}) AS preview, m.created_at, m.sender_role, m.sender_id
          FROM support_case_messages m WHERE m.case_id = c.id AND m.channel = $2
         ORDER BY m.created_at DESC, m.id DESC LIMIT 1) lm ON true
      LEFT JOIN support_case_chat_reads r ON r.case_id = c.id AND r.channel = $2 AND r.user_id = $1
      CROSS JOIN LATERAL (
        SELECT count(*)::int AS n FROM support_case_messages u
         WHERE u.case_id = c.id AND u.channel = $2 AND u.sender_role = 'manager' AND ${unreadAfterCursor('u', 'r')}) un
      LEFT JOIN service_orders o ON o.id = c.service_order_id
      WHERE ${where.join(' AND ')}`;
    const rows: Record<string, unknown>[] = await this.dataSource.query(
      `SELECT c.id::text AS "caseId", c.case_type::text AS "caseType", c.case_scope AS "caseScope", c.support_category AS category,
          c.status::text AS "caseStatus", c.service_order_id::text AS "serviceOrderId", o.code AS "orderCode",
          c.booking_id::text AS "bookingId", lm.id::text AS "lastId", lm.preview, lm.created_at AS "lastAt", lm.sender_role AS "lastRole",
          lm.sender_id::text AS "lastSender", un.n AS unread, COALESCE(lm.created_at, c.created_at) AS "activityAt",
          (${CASE_TARGET_SQL}) AS target
        ${from} ORDER BY COALESCE(lm.created_at, c.created_at) DESC, c.id DESC LIMIT ${limit} OFFSET ${(page - 1) * limit}`, params);
    const [totals] = await this.dataSource.query(
      `SELECT count(*)::int AS total, count(*) FILTER (WHERE un.n > 0)::int AS "unreadThreads" ${from}`, params);
    const managerSide = (role: unknown) => role === 'manager';
    return {
      data: rows.map((row) => ({
        caseId: row.caseId, caseType: row.caseType, scope: scopeView(row.caseScope as string | null), category: row.category ?? null,
        target: row.target ?? null, caseStatus: row.caseStatus, channel,
        context: { serviceOrderId: row.serviceOrderId ?? null, orderCode: row.orderCode ?? null, bookingId: row.bookingId ?? null },
        lastMessage: row.lastId ? {
          id: row.lastId, preview: row.preview, createdAt: row.lastAt, senderRole: row.lastRole,
          mine: !managerSide(row.lastRole) && row.lastSender === actor.id,
        } : null,
        unreadCount: Number(row.unread) || 0,
        activityAt: row.activityAt,
      })),
      meta: {
        page, limit, total: Number(totals?.total) || 0, totalPages: Math.ceil((Number(totals?.total) || 0) / limit),
        unreadThreads: Number(totals?.unreadThreads) || 0,
      },
    };
  }

}
