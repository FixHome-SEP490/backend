import { createHash } from 'crypto';
import { ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { DataSource, type EntityManager } from 'typeorm';
import { BusinessException } from '../../common/exceptions/business.exception';
import { ErrorCodes } from '../../shared/constants';
import { CancelActor, Role, ServiceOrderStatus, SupportCaseStatus } from '../../shared/enums';
import { AuditLogService } from '../audit-log/audit-log.service';
import { AuditLog } from '../audit-log/entities/audit-log.entity';
import { Booking } from '../bookings/entities/booking.entity';
import { Notification } from '../notifications/entities/notification.entity';
import { RbacService } from '../rbac/rbac.service';
import { OrderStatusHistory } from '../service-orders/entities/order-status-history.entity';
import { ServiceOrder } from '../service-orders/entities/service-order.entity';
import { TechnicianAssignment } from '../service-orders/entities/technician-assignment.entity';
import { ServiceOrderStateMachine } from '../service-orders/service-order-state-machine';
import { SupportCase } from '../support-cases/entities/support-case.entity';
import { SupportCaseRebookProposal } from '../support-cases/entities/support-case-rebook-proposal.entity';
import { assertNoSafetyPauseOnCase, isSafetyPaused } from '../support-cases/safety-pause';
import { rebookClosureOutcome } from '../support-cases/rebook-closure';
import { lockGuaranteeCustomer } from '../booking-guarantee/booking-guarantee';
import { closeOrderForRebook, SUPPORT_REBOOK_CONSENT_REASON } from './close-for-rebook';
import { TechnicianAssignmentService } from './technician-assignment.service';

type Actor = { id: string; role: string };
export type RebookReceiptKind = 'REBOOK_PROPOSED' | 'REBOOK_WITHDRAWN' | 'REBOOK_ACCEPTED' | 'REBOOK_DECLINED' | 'REBOOK_CASE_CLOSED';
export type RebookReceipt = {
  commandId: string; kind: RebookReceiptKind; caseId: string; outcome: string; caseVersion: number; at: string;
  proposalId: string | null; proposalVersion: number | null; rebookBookingId?: string | null;
};
export type RebookCommandResult = { receipt: RebookReceipt; replayed: boolean };

export const REBOOK_CLOSE_OUTCOMES = ['REBOOKED', 'NOT_REBOOKED'] as const;
export type RebookCloseOutcome = (typeof REBOOK_CLOSE_OUTCOMES)[number];
export const REBOOK_CLOSED_CODES: Record<RebookCloseOutcome, string> = { REBOOKED: 'rebooked_after_consent', NOT_REBOOKED: 'rebook_not_completed' };
const CLOSE_ACTION = 'SUPPORT_REBOOK_CASE_CLOSED';

const fingerprintOf = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const fail = (code: keyof typeof ErrorCodes, message: string): never => { throw new BusinessException(ErrorCodes[code], message); };
const unavailable = (message = 'Hồ sơ hoặc đơn không còn đủ điều kiện cho thao tác này. Vui lòng tải lại.') => fail('SUPPORT_ACTION_UNAVAILABLE', message);
const stale = () => fail('SUPPORT_CASE_VERSION_CHANGED', 'Hồ sơ vừa được cập nhật. Xem lại trước khi tiếp tục.');
const reused = () => fail('SUPPORT_COMMAND_REUSED', 'Mã lệnh đã được dùng cho một thao tác khác.');
const notFound = () => { throw new NotFoundException('Support case not found'); };
const isOpen = (item: SupportCase) => [SupportCaseStatus.OPEN, SupportCaseStatus.IN_REVIEW].includes(item.status);
const caseVersion = (item: SupportCase) => item.workflowVersion ?? 0;

/**
 * B01/B03 (SM R2): the manager proposes a rebook, the customer accepts or declines it, and only an acceptance changes
 * the order, in one transaction and with the very conditions and writes of the legacy CLOSE_FOR_REBOOK. The case stays
 * open and owned until the manager closes it. Every command carries a commandId and returns a stable receipt; a stale
 * version or a changed order writes nothing and is never replayed by the server.
 */
@Injectable()
export class RebookProposalService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly auditLogService: AuditLogService,
    private readonly assignments: TechnicianAssignmentService,
    private readonly moduleRef: ModuleRef,
  ) {}

  private async assertManager(actor: Actor): Promise<void> {
    const rbac = this.moduleRef.get(RbacService, { strict: false });
    const [write, read] = actor?.role === Role.SERVICE_MANAGER && actor.id ? await Promise.all([
      rbac.hasPermission(actor.role, 'support:resolve', actor.id), rbac.hasPermission(actor.role, 'support:read_all', actor.id),
    ]) : [false, false];
    if (!write || !read) throw new ForbiddenException('Service manager case read and write required');
  }

  /** Booking, then order, then case: the lock order of every order and case command. */
  private async lockCaseChain(manager: EntityManager, caseId: string) {
    const reference = await manager.findOneBy(SupportCase, { id: caseId });
    if (!reference?.serviceOrderId) return notFound();
    const orderReference = await manager.findOneBy(ServiceOrder, { id: reference.serviceOrderId });
    if (!orderReference) return unavailable();
    const booking = await manager.findOne(Booking, { where: { id: orderReference.bookingId }, lock: { mode: 'pessimistic_write' } });
    const order = await manager.findOne(ServiceOrder, { where: { id: orderReference.id }, lock: { mode: 'pessimistic_write' } });
    const supportCase = await manager.findOne(SupportCase, { where: { id: caseId }, lock: { mode: 'pessimistic_write' } });
    if (!booking || !order || !supportCase || supportCase.serviceOrderId !== order.id || order.bookingId !== booking.id
      || (supportCase.bookingId != null && supportCase.bookingId !== booking.id) || supportCase.customerId !== booking.customerId) {
      return unavailable();
    }
    return { booking, order, supportCase };
  }

  private assertOwner(item: SupportCase, actor: Actor, expectedVersion: number): void {
    if (item.assignedManagerId !== actor.id) fail('SUPPORT_CASE_NOT_OWNER', 'Bạn không còn phụ trách hồ sơ này.');
    if (caseVersion(item) !== expectedVersion) stale();
  }

  /**
   * The legacy CLOSE_FOR_REBOOK conditions, with the case's technician or, for a case opened before anyone held the
   * order, the technician holding it now. Null when not allowed. Commands read it under their locks (`lock`); the
   * workbench capability reads the same function without locks, so the button and the command never disagree.
   */
  private async eligibility(manager: EntityManager, supportCase: SupportCase, booking: Booking, order: ServiceOrder,
    expectedTechnicianId: string | undefined, lock: boolean) {
    if (booking.visitGroupId || await isSafetyPaused(manager, order.id)) return null;
    const assignment = await manager.findOne(TechnicianAssignment, { where: { serviceOrderId: order.id, isActive: true },
      ...(lock ? { lock: { mode: 'pessimistic_write' as const } } : {}) });
    if (!assignment) return null;
    const technicianId = supportCase.technicianId ?? assignment.technicianId;
    if (assignment.technicianId !== technicianId || (expectedTechnicianId && technicianId !== expectedTechnicianId)) return null;
    const options = await this.assignments.interruptionOptions(manager, { ...supportCase, technicianId } as SupportCase, booking, order, true);
    if (!options.actions.CLOSE_FOR_REBOOK.allowed
      || !ServiceOrderStateMachine.canTransition(order.status, ServiceOrderStatus.CANCELLED, Role.SERVICE_MANAGER)) return null;
    return { assignment, technicianId };
  }

  private async closeAllowed(manager: EntityManager, supportCase: SupportCase, booking: Booking, order: ServiceOrder, expectedTechnicianId?: string) {
    if (booking.visitGroupId) return unavailable('Lượt sửa nhiều thiết bị không dùng phương án đặt lại ở bước này.');
    return await this.eligibility(manager, supportCase, booking, order, expectedTechnicianId, true) ?? unavailable();
  }

  /**
   * Workbench (contract §1.2 Đọc): the proposal in force or the last one, the linked new order, the three capabilities
   * and, for the owner of an open case with a proposal, the next action. Reads only.
   */
  async workbenchView(manager: EntityManager, supportCase: SupportCase, actor: Actor, canResolve: boolean) {
    const latest = await manager.findOne(SupportCaseRebookProposal, { where: { caseId: supportCase.id }, order: { proposedAt: 'DESC' } });
    const owner = canResolve && actor.role === Role.SERVICE_MANAGER && supportCase.assignedManagerId === actor.id
      && supportCase.status === SupportCaseStatus.IN_REVIEW && supportCase.resolutionCode !== 'escalate_admin';
    const inForce = latest && latest.status !== 'INVALIDATED' ? latest : null;
    let canProposeRebook = false;
    if (owner && !inForce && supportCase.serviceOrderId) {
      const order = await manager.findOneBy(ServiceOrder, { id: supportCase.serviceOrderId });
      const booking = order && await manager.findOneBy(Booking, { id: order.bookingId });
      canProposeRebook = !!order && !!booking && booking.customerId === supportCase.customerId
        && (supportCase.bookingId == null || supportCase.bookingId === booking.id)
        && !!await this.eligibility(manager, supportCase, booking, order, undefined, false);
    }
    const canWithdrawProposal = owner && inForce?.status === 'PENDING';
    const canCloseRebook = owner && !!rebookClosureOutcome(inForce?.status, supportCase.rebookServiceOrderId)
      && (!supportCase.serviceOrderId || !await isSafetyPaused(manager, supportCase.serviceOrderId));
    const nextAction = !owner || !inForce ? null
      : inForce.status === 'PENDING' ? 'WAIT_CUSTOMER_DECISION'
        : inForce.status === 'DECLINED' ? 'CONTACT_AFTER_DECLINE'
          : supportCase.rebookServiceOrderId ? 'CONFIRM_AND_CLOSE' : 'FOLLOW_UP_REBOOK';
    const reasons: Record<string, string> = {
      WAIT_CUSTOMER_DECISION: 'Đã gửi phương án. Chờ khách xác nhận; đơn hiện tại chưa thay đổi.',
      CONTACT_AFTER_DECLINE: 'Khách chưa đồng ý phương án. Liên hệ lại khách trước khi quyết định tiếp.',
      FOLLOW_UP_REBOOK: 'Khách đã đồng ý và đơn cũ đã dừng. Theo dõi khách đặt lại và kỹ thuật viên nhận lịch mới.',
      CONFIRM_AND_CLOSE: 'Đã có đơn mới cho lịch hẹn đặt lại. Xác nhận và đóng hồ sơ.',
    };
    return {
      rebookProposal: latest ? { id: latest.id, status: latest.status, version: latest.version, proposedAt: latest.proposedAt,
        decidedAt: latest.decidedAt ?? null, invalidatedReason: latest.invalidatedReason ?? null, declineNote: latest.declineNote ?? null } : null,
      rebookServiceOrderId: supportCase.rebookServiceOrderId ?? null,
      canProposeRebook, canWithdrawProposal, canCloseRebook,
      ...(nextAction ? { nextAction, reason: reasons[nextAction], canEscalate: false } : {}),
    };
  }

  /**
   * A01: the customer's canAccept, from the same conditions accept checks under its locks, read here without locks.
   * Returns the ids of the PENDING proposals the customer may accept now (safety pause, hold-free eligibility, owner
   * and order binding). The command still checks everything again; decline stays independent of this.
   */
  async acceptableProposalIds(manager: EntityManager, items: Array<{ supportCase: SupportCase; proposal: SupportCaseRebookProposal }>): Promise<Set<string>> {
    const ids = new Set<string>();
    for (const { supportCase, proposal } of items) {
      if (proposal.status !== 'PENDING' || supportCase.status !== SupportCaseStatus.IN_REVIEW || !supportCase.serviceOrderId
        || supportCase.assignedManagerId !== proposal.proposedBy || proposal.serviceOrderId !== supportCase.serviceOrderId) continue;
      const order = await manager.findOneBy(ServiceOrder, { id: supportCase.serviceOrderId });
      const booking = order && await manager.findOneBy(Booking, { id: order.bookingId });
      if (!order || !booking || booking.visitGroupId || proposal.bookingId !== booking.id || booking.customerId !== supportCase.customerId
        || proposal.customerId !== supportCase.customerId || (supportCase.bookingId != null && supportCase.bookingId !== booking.id)) continue;
      if (await this.eligibility(manager, supportCase, booking, order, proposal.previousTechnicianId, false)) ids.add(proposal.id);
    }
    return ids;
  }

  private receipt(kind: RebookReceiptKind, commandId: string, item: SupportCase, version: number, proposal: SupportCaseRebookProposal | null,
    at: Date, extra: Partial<RebookReceipt> = {}): RebookReceipt {
    return { commandId, kind, caseId: item.id, outcome: proposal?.status ?? item.status, caseVersion: version, at: at.toISOString(),
      proposalId: proposal?.id ?? null, proposalVersion: proposal?.version ?? null, ...extra };
  }

  async propose(caseId: string, dto: { commandId: string; expectedVersion: number; publicReason: string }, actor: Actor): Promise<RebookCommandResult> {
    await this.assertManager(actor);
    const publicReason = dto.publicReason.trim();
    const fingerprint = fingerprintOf({ kind: 'propose', caseId, publicReason });
    const replay = async (manager: EntityManager): Promise<RebookCommandResult | null> => {
      const prior = await manager.findOneBy(SupportCaseRebookProposal, { proposeCommandId: dto.commandId });
      if (!prior) return null;
      if (prior.caseId !== caseId || prior.proposedBy !== actor.id || prior.proposeFingerprint !== fingerprint) reused();
      const item = await manager.findOneBy(SupportCase, { id: caseId });
      return { replayed: true, receipt: this.receipt('REBOOK_PROPOSED', dto.commandId, item!, caseVersion(item!),
        { ...prior, status: 'PENDING', version: 1 } as SupportCaseRebookProposal, prior.proposedAt) };
    };
    const first = await replay(this.dataSource.manager);
    if (first) return first;
    return this.dataSource.transaction(async manager => {
      const { booking, order, supportCase } = await this.lockCaseChain(manager, caseId);
      const again = await replay(manager);
      if (again) return again;
      this.assertOwner(supportCase, actor, dto.expectedVersion);
      if (supportCase.status !== SupportCaseStatus.IN_REVIEW || supportCase.resolutionCode === 'escalate_admin') unavailable();
      const live = await manager.find(SupportCaseRebookProposal, { where: [
        { caseId, status: 'PENDING' }, { caseId, status: 'ACCEPTED' }] });
      if (live.length) unavailable('Hồ sơ đã có phương án đang chờ hoặc đã được khách đồng ý.');
      const { technicianId } = await this.closeAllowed(manager, supportCase, booking, order);
      const now = new Date();
      const proposal = await manager.save(SupportCaseRebookProposal, manager.create(SupportCaseRebookProposal, {
        caseId, serviceOrderId: order.id, bookingId: booking.id, customerId: booking.customerId, previousTechnicianId: technicianId,
        status: 'PENDING', version: 1, publicReason, proposedBy: actor.id, proposedAt: now,
        proposeCommandId: dto.commandId, proposeFingerprint: fingerprint,
        decidedBy: null, decidedAt: null, decisionCommandId: null, decisionFingerprint: null, declineNote: null, invalidatedReason: null,
      }));
      const version = caseVersion(supportCase) + 1;
      await manager.update(SupportCase, caseId, { workflowVersion: version });
      await this.auditLogService.logWithManagerStrict(manager, { actorUserId: actor.id, actorRole: actor.role,
        action: 'SUPPORT_REBOOK_PROPOSED', resourceType: 'support_case', resourceId: caseId,
        after: { proposalId: proposal.id, commandId: dto.commandId, serviceOrderId: order.id, previousTechnicianId: technicianId, workflowVersion: version } });
      // Committed with the proposal; never carries its text.
      await manager.insert(Notification, { userId: booking.customerId, title: 'FixHome gửi phương án cho yêu cầu hỗ trợ',
        message: `Hồ sơ hỗ trợ của đơn #${order.code} có phương án cần bạn xác nhận. Đơn hiện tại chưa thay đổi.`,
        type: 'SUPPORT_REBOOK_PROPOSED', referenceType: 'SUPPORT_CASE', referenceId: caseId, isRead: false });
      return { replayed: false, receipt: this.receipt('REBOOK_PROPOSED', dto.commandId, supportCase, version, proposal, now) };
    });
  }

  async withdraw(caseId: string, proposalId: string, dto: { commandId: string; expectedVersion: number }, actor: Actor): Promise<RebookCommandResult> {
    await this.assertManager(actor);
    const fingerprint = fingerprintOf({ kind: 'withdraw', caseId, proposalId });
    return this.dataSource.transaction(async manager => {
      const supportCase = await manager.findOne(SupportCase, { where: { id: caseId }, lock: { mode: 'pessimistic_write' } });
      if (!supportCase) return notFound();
      const proposal = await manager.findOne(SupportCaseRebookProposal, { where: { id: proposalId, caseId }, lock: { mode: 'pessimistic_write' } });
      if (!proposal) return notFound();
      if (proposal.decisionCommandId === dto.commandId) {
        if (proposal.decisionFingerprint !== fingerprint || proposal.decidedBy !== actor.id) reused();
        return { replayed: true, receipt: this.receipt('REBOOK_WITHDRAWN', dto.commandId, supportCase, caseVersion(supportCase), proposal, proposal.decidedAt!) };
      }
      if (await manager.findOneBy(SupportCaseRebookProposal, { decisionCommandId: dto.commandId })) reused();
      this.assertOwner(supportCase, actor, dto.expectedVersion);
      if (proposal.status !== 'PENDING' || !isOpen(supportCase)) unavailable();
      const now = new Date();
      const next = { status: 'INVALIDATED' as const, invalidatedReason: 'MANAGER_WITHDREW' as const, version: proposal.version + 1,
        decidedBy: actor.id, decidedAt: now, decisionCommandId: dto.commandId, decisionFingerprint: fingerprint };
      await manager.update(SupportCaseRebookProposal, proposal.id, next);
      const version = caseVersion(supportCase) + 1;
      await manager.update(SupportCase, caseId, { workflowVersion: version });
      await this.auditLogService.logWithManagerStrict(manager, { actorUserId: actor.id, actorRole: actor.role,
        action: 'SUPPORT_REBOOK_PROPOSAL_WITHDRAWN', resourceType: 'support_case', resourceId: caseId,
        after: { proposalId, commandId: dto.commandId, workflowVersion: version } });
      await manager.insert(Notification, { userId: proposal.customerId, title: 'Phương án hỗ trợ đã được rút lại',
        message: 'FixHome đã rút lại phương án của hồ sơ hỗ trợ. Đơn hiện tại không thay đổi.',
        type: 'SUPPORT_REBOOK_WITHDRAWN', referenceType: 'SUPPORT_CASE', referenceId: caseId, isRead: false });
      return { replayed: false, receipt: this.receipt('REBOOK_WITHDRAWN', dto.commandId, supportCase, version, { ...proposal, ...next }, now) };
    });
  }

  /** A customer's earlier decision with this command id, or a conflict when it was used for something else. */
  private async decisionReplay(manager: EntityManager, kind: 'REBOOK_ACCEPTED' | 'REBOOK_DECLINED', caseId: string, proposalId: string,
    commandId: string, fingerprint: string, actor: Actor): Promise<RebookCommandResult | null> {
    const prior = await manager.findOneBy(SupportCaseRebookProposal, { decisionCommandId: commandId });
    if (!prior) return null;
    if (prior.id !== proposalId || prior.caseId !== caseId || prior.decidedBy !== actor.id || prior.decisionFingerprint !== fingerprint) reused();
    const item = await manager.findOneBy(SupportCase, { id: caseId });
    return { replayed: true, receipt: this.receipt(kind, commandId, item!, caseVersion(item!), prior, prior.decidedAt!,
      kind === 'REBOOK_ACCEPTED' ? { rebookBookingId: prior.bookingId } : {}) };
  }

  async accept(caseId: string, proposalId: string, dto: { commandId: string; expectedVersion: number }, actor: Actor): Promise<RebookCommandResult> {
    if (actor?.role !== Role.CUSTOMER) throw new ForbiddenException('Customer role required');
    const fingerprint = fingerprintOf({ kind: 'accept', caseId, proposalId });
    const first = await this.decisionReplay(this.dataSource.manager, 'REBOOK_ACCEPTED', caseId, proposalId, dto.commandId, fingerprint, actor);
    if (first) return first;
    return this.dataSource.transaction(async manager => {
      const reference = await manager.findOneBy(SupportCase, { id: caseId });
      if (!reference || reference.customerId !== actor.id) return notFound();
      await lockGuaranteeCustomer(manager, { serviceOrderId: reference.serviceOrderId ?? undefined });
      const { booking, order, supportCase } = await this.lockCaseChain(manager, caseId);
      const proposal = await manager.findOne(SupportCaseRebookProposal, { where: { id: proposalId, caseId }, lock: { mode: 'pessimistic_write' } });
      if (!proposal || supportCase.customerId !== actor.id || booking.customerId !== actor.id) return notFound();
      const again = await this.decisionReplay(manager, 'REBOOK_ACCEPTED', caseId, proposalId, dto.commandId, fingerprint, actor);
      if (again) return again;
      if (await manager.findOneBy(SupportCaseRebookProposal, { decisionCommandId: dto.commandId })) reused();
      if (proposal.status !== 'PENDING') unavailable('Phương án không còn chờ xác nhận. Vui lòng tải lại.');
      if (proposal.version !== dto.expectedVersion) stale();
      if (supportCase.status !== SupportCaseStatus.IN_REVIEW || supportCase.assignedManagerId !== proposal.proposedBy
        || proposal.serviceOrderId !== order.id || proposal.bookingId !== booking.id || proposal.customerId !== actor.id) unavailable();
      const { assignment } = await this.closeAllowed(manager, supportCase, booking, order, proposal.previousTechnicianId);
      const now = new Date();
      // The legacy writes, unchanged; the customer is the one who cancels, with a fixed reason so counts can leave it out.
      await closeOrderForRebook(manager, { order, booking, assignmentId: assignment.id, now, unassignReason: SUPPORT_REBOOK_CONSENT_REASON,
        cancellation: { actor: CancelActor.CUSTOMER, actorUserId: actor.id, reason: SUPPORT_REBOOK_CONSENT_REASON } });
      await manager.insert(OrderStatusHistory, { serviceOrderId: order.id, fromStatus: order.status, toStatus: ServiceOrderStatus.CANCELLED,
        actorUserId: actor.id, actorRole: actor.role, reason: SUPPORT_REBOOK_CONSENT_REASON });
      const next = { status: 'ACCEPTED' as const, version: proposal.version + 1, decidedBy: actor.id, decidedAt: now,
        decisionCommandId: dto.commandId, decisionFingerprint: fingerprint };
      await manager.update(SupportCaseRebookProposal, proposal.id, next);
      // The case stays open and owned; its resolutionCode is untouched, so the legacy rebook path never sees it.
      const version = caseVersion(supportCase) + 1;
      await manager.update(SupportCase, caseId, { workflowVersion: version });
      await this.auditLogService.logWithManagerStrict(manager, { actorUserId: actor.id, actorRole: actor.role,
        action: 'SUPPORT_REBOOK_PROPOSAL_ACCEPTED', resourceType: 'support_case', resourceId: caseId,
        before: { orderStatus: order.status, proposalStatus: 'PENDING' },
        after: { proposalId, commandId: dto.commandId, orderId: order.id, previousTechnicianId: proposal.previousTechnicianId,
          assignmentId: assignment.id, workflowVersion: version } });
      await manager.insert(Notification, [
        ...(supportCase.assignedManagerId ? [{ userId: supportCase.assignedManagerId, title: 'Khách đã đồng ý phương án',
          message: `Khách đã đồng ý phương án của hồ sơ hỗ trợ đơn #${order.code}. Theo dõi khách đặt lại.`,
          type: 'SUPPORT_REBOOK_ACCEPTED', referenceType: 'SUPPORT_CASE', referenceId: caseId, isRead: false }] : []),
        { userId: proposal.previousTechnicianId, title: 'Công việc đã dừng',
          message: `Công việc của đơn #${order.code} đã dừng theo xác nhận của khách.`,
          type: 'SUPPORT_REBOOK_ACCEPTED', referenceType: 'SUPPORT_CASE', referenceId: caseId, isRead: false },
      ]);
      return { replayed: false, receipt: this.receipt('REBOOK_ACCEPTED', dto.commandId, supportCase, version, { ...proposal, ...next }, now,
        { rebookBookingId: booking.id }) };
    });
  }

  async decline(caseId: string, proposalId: string, dto: { commandId: string; expectedVersion: number; note?: string | null }, actor: Actor): Promise<RebookCommandResult> {
    if (actor?.role !== Role.CUSTOMER) throw new ForbiddenException('Customer role required');
    const note = dto.note?.trim() || null;
    const fingerprint = fingerprintOf({ kind: 'decline', caseId, proposalId, note });
    const first = await this.decisionReplay(this.dataSource.manager, 'REBOOK_DECLINED', caseId, proposalId, dto.commandId, fingerprint, actor);
    if (first) return first;
    return this.dataSource.transaction(async manager => {
      const supportCase = await manager.findOne(SupportCase, { where: { id: caseId }, lock: { mode: 'pessimistic_write' } });
      if (!supportCase || supportCase.customerId !== actor.id) return notFound();
      const proposal = await manager.findOne(SupportCaseRebookProposal, { where: { id: proposalId, caseId }, lock: { mode: 'pessimistic_write' } });
      if (!proposal || proposal.customerId !== actor.id) return notFound();
      const again = await this.decisionReplay(manager, 'REBOOK_DECLINED', caseId, proposalId, dto.commandId, fingerprint, actor);
      if (again) return again;
      if (await manager.findOneBy(SupportCaseRebookProposal, { decisionCommandId: dto.commandId })) reused();
      if (proposal.status !== 'PENDING' || !isOpen(supportCase)) unavailable('Phương án không còn chờ xác nhận. Vui lòng tải lại.');
      if (proposal.version !== dto.expectedVersion) stale();
      const now = new Date();
      // Declining changes nothing on the order, its technician, schedule or money, and opens no rebook source.
      const next = { status: 'DECLINED' as const, version: proposal.version + 1, decidedBy: actor.id, decidedAt: now,
        decisionCommandId: dto.commandId, decisionFingerprint: fingerprint, declineNote: note };
      await manager.update(SupportCaseRebookProposal, proposal.id, next);
      const version = caseVersion(supportCase) + 1;
      await manager.update(SupportCase, caseId, { workflowVersion: version });
      await this.auditLogService.logWithManagerStrict(manager, { actorUserId: actor.id, actorRole: actor.role,
        action: 'SUPPORT_REBOOK_PROPOSAL_DECLINED', resourceType: 'support_case', resourceId: caseId,
        after: { proposalId, commandId: dto.commandId, workflowVersion: version } });
      if (supportCase.assignedManagerId) {
        await manager.insert(Notification, { userId: supportCase.assignedManagerId, title: 'Khách chưa đồng ý phương án',
          message: 'Khách đã từ chối phương án của hồ sơ hỗ trợ. Liên hệ lại khách.',
          type: 'SUPPORT_REBOOK_DECLINED', referenceType: 'SUPPORT_CASE', referenceId: caseId, isRead: false });
      }
      return { replayed: false, receipt: this.receipt('REBOOK_DECLINED', dto.commandId, supportCase, version, { ...proposal, ...next }, now) };
    });
  }

  async closeRebook(caseId: string, dto: { commandId: string; expectedVersion: number; outcome: RebookCloseOutcome; publicNote: string },
    actor: Actor): Promise<RebookCommandResult> {
    await this.assertManager(actor);
    const publicNote = dto.publicNote.trim();
    const fingerprint = fingerprintOf({ kind: 'close', caseId, outcome: dto.outcome, publicNote });
    return this.dataSource.transaction(async manager => {
      const supportCase = await manager.findOne(SupportCase, { where: { id: caseId }, lock: { mode: 'pessimistic_write' } });
      if (!supportCase) return notFound();
      const prior = await manager.findOne(AuditLog, { where: { action: CLOSE_ACTION, resourceType: 'support_case', resourceId: caseId } });
      if (prior) {
        const after = (prior.after ?? {}) as { commandId?: string; fingerprint?: string; workflowVersion?: number };
        if (after.commandId !== dto.commandId || after.fingerprint !== fingerprint || prior.actorUserId !== actor.id) {
          return after.commandId === dto.commandId ? reused() : unavailable('Hồ sơ đã đóng.');
        }
        return { replayed: true, receipt: this.receipt('REBOOK_CASE_CLOSED', dto.commandId, supportCase, after.workflowVersion ?? caseVersion(supportCase),
          null, prior.createdAt) };
      }
      this.assertOwner(supportCase, actor, dto.expectedVersion);
      if (supportCase.status !== SupportCaseStatus.IN_REVIEW) unavailable();
      await assertNoSafetyPauseOnCase(manager, caseId);
      if (supportCase.serviceOrderId && await isSafetyPaused(manager, supportCase.serviceOrderId)) unavailable('Đơn đang tạm giữ bước hoàn tất vì an toàn.');
      const proposals = await manager.find(SupportCaseRebookProposal, { where: { caseId }, lock: { mode: 'pessimistic_write' } });
      const live = proposals.filter(item => item.status !== 'INVALIDATED');
      const latest = live.sort((a, b) => b.proposedAt.getTime() - a.proposedAt.getTime())[0];
      if (live.some(item => item.status === 'PENDING')
        || (live.some(item => item.status === 'ACCEPTED') && dto.outcome !== 'REBOOKED')
        || rebookClosureOutcome(latest?.status, supportCase.rebookServiceOrderId) !== dto.outcome) {
        unavailable('Chưa đủ điều kiện chốt kết quả đặt lại. Vui lòng theo dõi phản hồi khách và đơn mới.');
      }
      const now = new Date();
      const version = caseVersion(supportCase) + 1;
      const resolutionCode = REBOOK_CLOSED_CODES[dto.outcome];
      // Its own close: the generic resolve has money branches this case must never reach.
      await manager.update(SupportCase, caseId, { status: SupportCaseStatus.RESOLVED, resolutionCode, resolutionReason: publicNote,
        resolvedAt: now, workflowVersion: version });
      await this.auditLogService.logWithManagerStrict(manager, { actorUserId: actor.id, actorRole: actor.role,
        action: CLOSE_ACTION, resourceType: 'support_case', resourceId: caseId, before: { status: supportCase.status },
        after: { commandId: dto.commandId, fingerprint, outcome: dto.outcome, resolutionCode, workflowVersion: version,
          rebookServiceOrderId: supportCase.rebookServiceOrderId ?? null } });
      const parties = [supportCase.customerId, supportCase.technicianId].filter((id): id is string => !!id);
      await manager.insert(Notification, parties.map(userId => ({ userId, title: 'Hồ sơ hỗ trợ đã đóng',
        message: 'FixHome đã đóng hồ sơ hỗ trợ. Bạn có thể xem kết quả trong hồ sơ.',
        type: 'SUPPORT_REBOOK_CASE_CLOSED', referenceType: 'SUPPORT_CASE', referenceId: caseId, isRead: false })));
      return { replayed: false, receipt: this.receipt('REBOOK_CASE_CLOSED', dto.commandId, { ...supportCase, status: SupportCaseStatus.RESOLVED },
        version, null, now) };
    });
  }
}
