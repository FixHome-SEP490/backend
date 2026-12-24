import {
  ConflictException, ForbiddenException, HttpException, Injectable, Logger, NotFoundException, Optional, ServiceUnavailableException,
} from '@nestjs/common';
import { createHash } from 'crypto';
import { DataSource, In, QueryFailedError, type EntityManager } from 'typeorm';
import { BusinessException } from '../../common/exceptions/business.exception';
import { ErrorCodes } from '../../shared/constants';
import { PaymentStatus, Role, SupportCaseStatus, SupportCaseType } from '../../shared/enums';
import { AuditLogService } from '../audit-log/audit-log.service';
import { CustomerWalletService } from '../customer-wallet/customer-wallet.service';
import { hasFreshAdminPermissions, hasFreshServiceManagerPermissions } from '../rbac/fresh-account-permissions';
import { Invoice } from '../service-orders/entities/invoice.entity';
import { User } from '../users/entities/user.entity';
import { SupportCase, SupportCaseRefundProposal } from './entities';
import { assertGenericRebookClosureAllowed } from './rebook-closure';
import { assertNoSafetyPauseOnCase } from './safety-pause';
import { NEW_REFUND_CASE_TYPES } from './support-case-policy';
import { SupportCasesService, type SupportCaseActor } from './support-cases.service';
import type {
  DecideRefundProposalDto, ProposeRefundDto, QueryRefundProposalQueueDto, RejectRefundProposalDto,
} from './dto/refund-proposal.dto';

/** C10: a proposal nobody decides within 72 hours expires (lazily, under the case lock). */
export const REFUND_PROPOSAL_TTL_MS = 72 * 60 * 60 * 1000;
const PROPOSE_CODES = ['refund:propose', 'support:resolve', 'support:read_all', 'invoice:read_related'];
/** C7: the approver sees the reconciliation too. */
const APPROVE_CODES = ['refund:approve', 'support:read_all', 'order:read_related', 'invoice:read_related'];
/** C3: failures a retry can clear; the proposal stays PENDING. */
const TRANSIENT_SQLSTATES = new Set(['40P01', '40001', '55P03']);

type Outcome = { kind: 'ok'; receipt: RefundReceipt; replayed: boolean; notify?: () => Promise<void> }
  | { kind: 'failed'; failureCode: string; message: string }
  | { kind: 'expired' };

export type RefundReceipt = {
  kind: 'REFUND_PROPOSED' | 'REFUND_EXECUTED' | 'REFUND_REJECTED' | 'REFUND_WITHDRAWN';
  commandId: string;
  proposalId: string;
  caseId: string;
  status: string;
  amountVnd: number;
  grossRefundVnd: number | null;
  customerWalletTransactionId: string | null;
  caseWorkflowVersion: number;
  at: string;
};

const fingerprint = (value: Record<string, unknown>) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const sqlState = (error: unknown) => (error as { driverError?: { code?: string } })?.driverError?.code ?? (error as { code?: string })?.code;

/**
 * D3 (SM UAT closure 23/12/2026, DECISIONS_R4 C1–C10): wallet refunds on a support case need two people.
 * A service manager proposes (no money moves). PO 24/12/2026 (replaces C8): an ADMIN holding `refund:approve`, neither
 * the proposer nor the case owner, approves, which runs the existing refund in the same transaction, or rejects.
 * Lock order everywhere (C4): users / user_scopes (or the admin grants) FOR SHARE → support_cases FOR UPDATE → proposal FOR UPDATE → plain reads.
 * Nothing here locks invoices, orders or bookings; the refund it calls takes the invoice lock as it always did.
 */
@Injectable()
export class RefundProposalService {
  private readonly logger = new Logger(RefundProposalService.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly supportCases: SupportCasesService,
    private readonly auditLogService: AuditLogService,
    @Optional() private readonly customerWalletService?: CustomerWalletService,
  ) {}

  /** A3: the proposer's own permissions, read fresh inside the transaction; the shared row locks hold off a revoke. */
  private async assertMayPropose(tx: EntityManager, actor: SupportCaseActor): Promise<void> {
    if (actor.role !== Role.SERVICE_MANAGER || !await hasFreshServiceManagerPermissions(tx, actor.id, PROPOSE_CODES)) {
      throw new BusinessException(ErrorCodes.RBAC_FORBIDDEN, 'Tài khoản chưa có quyền đề xuất hoàn tiền.');
    }
  }

  /** PO 24/12/2026: an active admin with the codes, read fresh the same way. A manager is refused, old setting or not. */
  private async assertMayDecide(tx: EntityManager, actor: SupportCaseActor): Promise<void> {
    if (actor.role !== Role.ADMIN || !await hasFreshAdminPermissions(tx, actor.id, APPROVE_CODES)) {
      throw new BusinessException(ErrorCodes.RBAC_FORBIDDEN, 'Chỉ Admin có quyền duyệt hoàn tiền mới duyệt hoặc từ chối đề xuất.');
    }
  }

  private async lockCase(tx: EntityManager, caseId: string): Promise<SupportCase> {
    const supportCase = await tx.findOne(SupportCase, { where: { id: caseId }, lock: { mode: 'pessimistic_write' } });
    if (!supportCase) throw new NotFoundException(`Support case ${caseId} not found`);
    return supportCase;
  }

  private async lockProposal(tx: EntityManager, caseId: string, proposalId: string): Promise<SupportCaseRefundProposal> {
    const proposal = await tx.findOne(SupportCaseRefundProposal, { where: { id: proposalId, caseId }, lock: { mode: 'pessimistic_write' } });
    if (!proposal) throw new NotFoundException('Không tìm thấy đề xuất hoàn tiền.');
    return proposal;
  }

  /** The funded probe of the generic refund (catalog first: a missing table must not poison the transaction). */
  private async isFunded(tx: EntityManager, invoiceId: string): Promise<boolean> {
    const table = await tx.query(`SELECT to_regclass('public.voucher_payment_links') AS rel`);
    if (!table?.[0]?.rel) return false;
    const links: unknown[] = await tx.query('SELECT id FROM public.voucher_payment_links WHERE allocation_snapshot @> $1::jsonb LIMIT 2',
      [JSON.stringify([{ invoiceId }])]);
    if (links.length > 1) throw new ConflictException('Voucher refund source is ambiguous.');
    return links.length === 1;
  }

  private receipt(kind: RefundReceipt['kind'], commandId: string, proposal: SupportCaseRefundProposal, version: number): RefundReceipt {
    return {
      kind, commandId, proposalId: proposal.id, caseId: proposal.caseId, status: proposal.status, amountVnd: proposal.amountVnd,
      grossRefundVnd: proposal.grossRefundVnd, customerWalletTransactionId: proposal.customerWalletTransactionId ?? null,
      caseWorkflowVersion: version, at: (proposal.decidedAt ?? proposal.proposedAt ?? new Date()).toISOString(),
    };
  }

  /** Expired under the case lock (C4). True when the proposal was pending and is past its deadline. */
  private async expireIfDue(tx: EntityManager, proposal: SupportCaseRefundProposal): Promise<boolean> {
    if (proposal.status !== 'PENDING' || proposal.expiresAt.getTime() > Date.now()) return false;
    await tx.update(SupportCaseRefundProposal, { id: proposal.id, status: 'PENDING' }, { status: 'EXPIRED', decidedAt: new Date() });
    return true;
  }

  async propose(caseId: string, dto: ProposeRefundDto, actor: SupportCaseActor): Promise<{ receipt: RefundReceipt; replayed: boolean }> {
    const reason = dto.reason.trim();
    const fp = fingerprint({ caseId, actor: actor.id, amount: dto.amount, gross: dto.grossRefundVnd ?? null, liable: dto.liableParty,
      reason, refs: dto.evidenceRefs ?? null, version: dto.expectedVersion });
    const outcome = await this.run(async (tx) => {
      await this.assertMayPropose(tx, actor);
      const supportCase = await this.lockCase(tx, caseId);
      const prior = await tx.findOne(SupportCaseRefundProposal, { where: { proposeCommandId: dto.commandId } });
      if (prior) {
        if (prior.proposeFingerprint !== fp || prior.proposedBy !== actor.id) {
          throw new BusinessException(ErrorCodes.SUPPORT_COMMAND_REUSED, 'Mã lệnh đã được dùng cho một đề xuất khác.');
        }
        return { kind: 'ok', receipt: this.receipt('REFUND_PROPOSED', dto.commandId, prior, prior.caseWorkflowVersion), replayed: true };
      }
      if (supportCase.assignedManagerId !== actor.id) {
        throw new BusinessException(ErrorCodes.SUPPORT_CASE_NOT_OWNER, 'Chỉ quản lý đang phụ trách hồ sơ mới đề xuất hoàn tiền.');
      }
      if (supportCase.status !== SupportCaseStatus.OPEN && supportCase.status !== SupportCaseStatus.IN_REVIEW) {
        throw new ConflictException('Support case is already terminal');
      }
      if (supportCase.workflowVersion !== dto.expectedVersion) {
        throw new BusinessException(ErrorCodes.SUPPORT_CASE_VERSION_CHANGED, 'Hồ sơ đã thay đổi. Vui lòng tải lại trước khi đề xuất.');
      }
      if (!(NEW_REFUND_CASE_TYPES as readonly SupportCaseType[]).includes(supportCase.caseType) || supportCase.caseScope
        || supportCase.reasonClass || supportCase.interruptionCommandId || !supportCase.customerId || !supportCase.serviceOrderId) {
        throw new BusinessException(ErrorCodes.SUPPORT_ACTION_UNAVAILABLE, 'Hồ sơ này không hoàn tiền vào ví được.');
      }
      await assertGenericRebookClosureAllowed(tx, caseId);
      await assertNoSafetyPauseOnCase(tx, caseId);
      await tx.query(`UPDATE support_case_refund_proposals SET status = 'EXPIRED', decided_at = now(), updated_at = now()
        WHERE case_id = $1 AND status = 'PENDING' AND expires_at <= now()`, [caseId]);
      const live = await tx.count(SupportCaseRefundProposal, { where: { caseId, status: 'PENDING' } });
      const executed = await tx.count(SupportCaseRefundProposal, { where: { caseId, status: 'EXECUTED' } });
      if (live || executed) {
        throw new BusinessException(ErrorCodes.SUPPORT_ACTION_UNAVAILABLE,
          live ? 'Hồ sơ đã có một đề xuất hoàn tiền đang chờ duyệt.' : 'Hồ sơ đã được hoàn tiền; lần hoàn khác cần hồ sơ mới.');
      }
      // Read without a lock (C4): the authoritative cap runs again under the invoice lock when the refund executes.
      const invoice = await tx.findOne(Invoice, { where: { serviceOrderId: supportCase.serviceOrderId } });
      if (!invoice || invoice.paymentStatus !== PaymentStatus.PAID) {
        throw new BusinessException(ErrorCodes.SUPPORT_ACTION_UNAVAILABLE, 'Đơn chưa thanh toán nên không có tiền để hoàn.');
      }
      const funded = await this.isFunded(tx, invoice.id);
      if (funded !== (dto.grossRefundVnd !== undefined)) {
        throw new BusinessException(ErrorCodes.VALIDATION_FAILED, funded
          ? 'Hoá đơn có voucher: cần nhập số tiền gốc được hoàn (grossRefundVnd).' : 'Hoá đơn không có voucher: không gửi grossRefundVnd.');
      }
      if (!funded && dto.amount <= 0) throw new BusinessException(ErrorCodes.VALIDATION_FAILED, 'Nhập số tiền hoàn lớn hơn 0.');
      const grandTotal = Number(invoice.grandTotal);
      const already = this.customerWalletService ? await this.customerWalletService.refundedForOrder(tx, supportCase.serviceOrderId) : 0;
      if (!funded) {
        const [pending] = await tx.query(`SELECT COALESCE(SUM(amount_vnd), 0)::text AS total FROM support_case_refund_proposals
          WHERE service_order_id = $1 AND status = 'PENDING' AND expires_at > now()`, [supportCase.serviceOrderId]);
        const remaining = grandTotal - already - Number(pending?.total ?? 0);
        if (dto.amount > remaining) {
          throw new BusinessException(ErrorCodes.VALIDATION_FAILED,
            `Số tiền hoàn vượt phần còn hoàn được (${Math.max(remaining, 0).toLocaleString('vi-VN')} ₫).`);
        }
      }
      const version = supportCase.workflowVersion + 1;
      await tx.update(SupportCase, { id: caseId }, { workflowVersion: version });
      const proposal = await tx.save(SupportCaseRefundProposal, tx.create(SupportCaseRefundProposal, {
        caseId, serviceOrderId: supportCase.serviceOrderId, invoiceId: invoice.id, customerId: supportCase.customerId, status: 'PENDING',
        amountVnd: dto.amount, grossRefundVnd: dto.grossRefundVnd ?? null, funded, liableParty: dto.liableParty, reason,
        evidenceRefs: dto.evidenceRefs ?? null, invoiceGrandTotalVnd: grandTotal, refundedBeforeVnd: already, caseWorkflowVersion: version,
        proposedBy: actor.id, proposedAt: new Date(), proposeCommandId: dto.commandId, proposeFingerprint: fp,
        expiresAt: new Date(Date.now() + REFUND_PROPOSAL_TTL_MS),
      }));
      await this.auditLogService.logWithManagerStrict(tx, {
        actorUserId: actor.id, actorRole: actor.role, action: 'SUPPORT_REFUND_PROPOSED', resourceType: 'SUPPORT_CASE', resourceId: caseId,
        after: { proposalId: proposal.id, commandId: dto.commandId, amountVnd: dto.amount, grossRefundVnd: dto.grossRefundVnd ?? null,
          funded, liableParty: dto.liableParty, workflowVersion: version },
      });
      return { kind: 'ok', receipt: this.receipt('REFUND_PROPOSED', dto.commandId, proposal, version), replayed: false,
        notify: () => this.supportCases.notifyRefundProposed(caseId, proposal.amountVnd) };
    });
    return this.finish(outcome);
  }

  async withdraw(caseId: string, proposalId: string, dto: DecideRefundProposalDto, actor: SupportCaseActor) {
    return this.finish(await this.run(async (tx) => {
      const supportCase = await this.lockCase(tx, caseId);
      const proposal = await this.lockProposal(tx, caseId, proposalId);
      const replay = this.replayDecision(proposal, dto.commandId, fingerprint({ op: 'withdraw', actor: actor.id }), 'REFUND_WITHDRAWN', supportCase);
      if (replay) return replay;
      if (proposal.proposedBy !== actor.id) throw new ForbiddenException('Chỉ người đề xuất mới rút được đề xuất.');
      if (await this.expireIfDue(tx, proposal)) return { kind: 'expired' };
      if (proposal.status !== 'PENDING') throw new BusinessException(ErrorCodes.SUPPORT_ACTION_UNAVAILABLE, 'Đề xuất không còn chờ duyệt.');
      await this.decide(tx, proposal, 'WITHDRAWN', actor, dto.commandId, fingerprint({ op: 'withdraw', actor: actor.id }), null);
      await this.auditLogService.logWithManagerStrict(tx, {
        actorUserId: actor.id, actorRole: actor.role, action: 'SUPPORT_REFUND_PROPOSAL_WITHDRAWN', resourceType: 'SUPPORT_CASE',
        resourceId: caseId, after: { proposalId, commandId: dto.commandId },
      });
      return { kind: 'ok', receipt: this.receipt('REFUND_WITHDRAWN', dto.commandId, proposal, supportCase.workflowVersion), replayed: false };
    }));
  }

  async reject(caseId: string, proposalId: string, dto: RejectRefundProposalDto, actor: SupportCaseActor) {
    const note = dto.note.trim();
    const fp = fingerprint({ op: 'reject', actor: actor.id, note });
    return this.finish(await this.run(async (tx) => {
      await this.assertMayDecide(tx, actor);
      const supportCase = await this.lockCase(tx, caseId);
      const proposal = await this.lockProposal(tx, caseId, proposalId);
      const replay = this.replayDecision(proposal, dto.commandId, fp, 'REFUND_REJECTED', supportCase);
      if (replay) return replay;
      this.assertFourEyes(proposal, supportCase, actor);
      if (await this.expireIfDue(tx, proposal)) return { kind: 'expired' };
      if (proposal.status !== 'PENDING') throw new BusinessException(ErrorCodes.SUPPORT_ACTION_UNAVAILABLE, 'Đề xuất không còn chờ duyệt.');
      await this.decide(tx, proposal, 'REJECTED', actor, dto.commandId, fp, note);
      await this.auditLogService.logWithManagerStrict(tx, {
        actorUserId: actor.id, actorRole: actor.role, action: 'SUPPORT_REFUND_PROPOSAL_REJECTED', resourceType: 'SUPPORT_CASE',
        resourceId: caseId, after: { proposalId, commandId: dto.commandId, proposedBy: proposal.proposedBy },
      });
      return { kind: 'ok', receipt: this.receipt('REFUND_REJECTED', dto.commandId, proposal, supportCase.workflowVersion), replayed: false };
    }));
  }

  /**
   * C2/C3: approval runs the refund in the same transaction. A refusal by the refund rules rolls back to a savepoint,
   * marks the proposal FAILED in this transaction and answers 409 REFUND_EXECUTION_FAILED. A lock timeout, deadlock or
   * serialization failure answers 503 and leaves the proposal PENDING for a retry with the same commandId.
   */
  async approve(caseId: string, proposalId: string, dto: DecideRefundProposalDto, actor: SupportCaseActor) {
    const fp = fingerprint({ op: 'approve', actor: actor.id });
    return this.finish(await this.run(async (tx) => {
      await this.assertMayDecide(tx, actor);
      const supportCase = await this.lockCase(tx, caseId);
      const proposal = await this.lockProposal(tx, caseId, proposalId);
      const replay = this.replayDecision(proposal, dto.commandId, fp, 'REFUND_EXECUTED', supportCase);
      if (replay) return replay;
      this.assertFourEyes(proposal, supportCase, actor);
      if (await this.expireIfDue(tx, proposal)) return { kind: 'expired' };
      if (proposal.status !== 'PENDING') throw new BusinessException(ErrorCodes.SUPPORT_ACTION_UNAVAILABLE, 'Đề xuất không còn chờ duyệt.');
      // C6: the proposal was checked against this case version, invoice and refunds; any change means propose again.
      const invoice = await tx.findOne(Invoice, { where: { id: proposal.invoiceId } });
      const already = this.customerWalletService ? await this.customerWalletService.refundedForOrder(tx, proposal.serviceOrderId) : 0;
      if (supportCase.workflowVersion !== proposal.caseWorkflowVersion || !invoice || Number(invoice.grandTotal) !== proposal.invoiceGrandTotalVnd
        || already !== proposal.refundedBeforeVnd) {
        throw new BusinessException(ErrorCodes.REFUND_PROPOSAL_STALE, 'Hồ sơ hoặc hoá đơn đã thay đổi sau khi đề xuất. Vui lòng đề xuất lại.');
      }
      await tx.query('SAVEPOINT refund_execution');
      let executed: Awaited<ReturnType<SupportCasesService['executeApprovedRefund']>>;
      try {
        executed = await this.supportCases.executeApprovedRefund(tx, supportCase, proposal, actor);
      } catch (error) {
        if (!(error instanceof HttpException) || error.getStatus() >= 500) throw error;
        await tx.query('ROLLBACK TO SAVEPOINT refund_execution');
        const failureCode = ((error.getResponse() as { code?: string })?.code ?? `HTTP_${error.getStatus()}`).slice(0, 64);
        await this.decide(tx, proposal, 'FAILED', actor, dto.commandId, fp, null, failureCode);
        await this.auditLogService.logWithManagerStrict(tx, {
          actorUserId: actor.id, actorRole: actor.role, action: 'SUPPORT_REFUND_PROPOSAL_FAILED', resourceType: 'SUPPORT_CASE',
          resourceId: caseId, after: { proposalId, commandId: dto.commandId, failureCode },
        });
        return { kind: 'failed', failureCode, message: error.message };
      }
      await tx.query('RELEASE SAVEPOINT refund_execution');
      const [wallet] = proposal.funded ? [] : await tx.query(
        `SELECT id FROM customer_wallet_transactions WHERE idempotency_key = $1`, [`REFUND:CASE_${caseId}`]);
      proposal.customerWalletTransactionId = (wallet as { id?: string } | undefined)?.id ?? null;
      await this.decide(tx, proposal, 'EXECUTED', actor, dto.commandId, fp, null);
      await this.auditLogService.logWithManagerStrict(tx, {
        actorUserId: actor.id, actorRole: actor.role, action: 'SUPPORT_REFUND_PROPOSAL_EXECUTED', resourceType: 'SUPPORT_CASE',
        resourceId: caseId, after: { proposalId, commandId: dto.commandId, proposedBy: proposal.proposedBy,
          customerWalletTransactionId: proposal.customerWalletTransactionId, amountVnd: executed.refund.amount },
      });
      return {
        kind: 'ok', replayed: false,
        receipt: this.receipt('REFUND_EXECUTED', dto.commandId, proposal, executed.resolvedCase.workflowVersion),
        notify: () => this.supportCases.notifyRefundExecuted(executed.resolvedCase, executed.refund),
      };
    }));
  }

  /** C5: never the proposer, never the owner of the case (an admin who was the manager on it before). */
  private assertFourEyes(proposal: SupportCaseRefundProposal, supportCase: SupportCase, actor: SupportCaseActor): void {
    if (proposal.proposedBy === actor.id || supportCase.assignedManagerId === actor.id) {
      throw new BusinessException(ErrorCodes.RBAC_FORBIDDEN, 'Người đề xuất hoặc quản lý phụ trách hồ sơ không tự duyệt đề xuất của mình.');
    }
  }

  private replayDecision(proposal: SupportCaseRefundProposal, commandId: string, fp: string, kind: RefundReceipt['kind'],
    supportCase: SupportCase): Outcome | null {
    if (proposal.decisionCommandId !== commandId) return null;
    if (proposal.decisionFingerprint !== fp) {
      throw new BusinessException(ErrorCodes.SUPPORT_COMMAND_REUSED, 'Mã lệnh đã được dùng cho một quyết định khác.');
    }
    if (proposal.status === 'FAILED') {
      return { kind: 'failed', failureCode: proposal.failureCode ?? 'FAILED', message: 'Hoàn tiền không thực hiện được.' };
    }
    return { kind: 'ok', receipt: this.receipt(kind, commandId, proposal, supportCase.workflowVersion), replayed: true };
  }

  private async decide(tx: EntityManager, proposal: SupportCaseRefundProposal, status: SupportCaseRefundProposal['status'],
    actor: SupportCaseActor, commandId: string, fp: string, note: string | null, failureCode: string | null = null): Promise<void> {
    Object.assign(proposal, { status, decidedBy: actor.id, decidedAt: new Date(), decisionCommandId: commandId, decisionFingerprint: fp,
      decisionNote: note, failureCode });
    const result = await tx.update(SupportCaseRefundProposal, { id: proposal.id, status: 'PENDING' }, {
      status, decidedBy: actor.id, decidedAt: proposal.decidedAt, decisionCommandId: commandId, decisionFingerprint: fp, decisionNote: note,
      failureCode, customerWalletTransactionId: proposal.customerWalletTransactionId ?? null,
    });
    if (result.affected !== 1) throw new BusinessException(ErrorCodes.SUPPORT_ACTION_UNAVAILABLE, 'Đề xuất không còn chờ duyệt.');
  }

  /** One transaction; a decision command id already used on another proposal is 409, a retryable lock error 503. */
  private async run(work: (tx: EntityManager) => Promise<Outcome>): Promise<Outcome> {
    try {
      return await this.dataSource.transaction(work);
    } catch (error) {
      if (error instanceof QueryFailedError && TRANSIENT_SQLSTATES.has(String(sqlState(error)))) {
        throw new ServiceUnavailableException('Hệ thống đang bận, vui lòng thử lại với cùng mã lệnh.');
      }
      const constraint = (error as { driverError?: { constraint?: string } })?.driverError?.constraint;
      if (sqlState(error) === '23505' && (constraint === 'uq_support_case_refund_proposals_decision'
        || constraint === 'uq_support_case_refund_proposals_propose')) {
        throw new BusinessException(ErrorCodes.SUPPORT_COMMAND_REUSED, 'Mã lệnh đã được dùng cho một thao tác khác.');
      }
      if (sqlState(error) === '23505' && constraint === 'uq_support_case_refund_proposals_pending') {
        throw new BusinessException(ErrorCodes.SUPPORT_ACTION_UNAVAILABLE, 'Hồ sơ đã có một đề xuất hoàn tiền đang chờ duyệt.');
      }
      throw error;
    }
  }

  private async finish(outcome: Outcome): Promise<{ receipt: RefundReceipt; replayed: boolean }> {
    if (outcome.kind === 'expired') throw new BusinessException(ErrorCodes.SUPPORT_ACTION_UNAVAILABLE, 'Đề xuất đã hết hạn (72 giờ). Vui lòng đề xuất lại.');
    if (outcome.kind === 'failed') {
      throw new BusinessException(ErrorCodes.REFUND_EXECUTION_FAILED, `Hoàn tiền không thực hiện được (${outcome.failureCode}). Đề xuất đã chuyển sang FAILED.`);
    }
    if (outcome.notify) await outcome.notify().catch((error: Error) => this.logger.warn(`Refund notification failed: ${error.message}`));
    return { receipt: outcome.receipt, replayed: outcome.replayed };
  }

  /** The proposals of one case, newest first, with what the reader may do (approve/reject from a fresh permission read). */
  async listForCase(caseId: string, actor: SupportCaseActor) {
    const supportCase = await this.dataSource.manager.findOne(SupportCase, { where: { id: caseId }, select: ['id', 'assignedManagerId'] });
    if (!supportCase) throw new NotFoundException(`Support case ${caseId} not found`);
    const rows = await this.dataSource.manager.find(SupportCaseRefundProposal, { where: { caseId }, order: { proposedAt: 'DESC' } });
    const approver = actor.role === Role.ADMIN && rows.some((row) => row.status === 'PENDING')
      && await this.dataSource.transaction((tx) => hasFreshAdminPermissions(tx, actor.id, APPROVE_CODES));
    const names = await this.displayNames(rows);
    return rows.map((row) => this.view(row, supportCase.assignedManagerId ?? null, actor, approver, names));
  }

  /**
   * What the propose form needs before the first proposal: whether the invoice is voucher-funded (then grossRefundVnd is
   * required and amount may be 0) and how much is still refundable. Read only; propose re-checks everything under its locks.
   */
  async refundContext(caseId: string) {
    const manager = this.dataSource.manager;
    const supportCase = await manager.findOne(SupportCase, { where: { id: caseId } });
    if (!supportCase) throw new NotFoundException(`Support case ${caseId} not found`);
    const invoice = supportCase.serviceOrderId
      ? await manager.findOne(Invoice, { where: { serviceOrderId: supportCase.serviceOrderId } }) : null;
    if (!invoice) {
      return { caseId, invoiceId: null, invoicePaid: false, hasVoucher: false, invoiceGrandTotalVnd: null, refundedBeforeVnd: null,
        pendingProposedVnd: null, remainingRefundableVnd: null, grossRefund: null };
    }
    const hasVoucher = await this.isFunded(manager, invoice.id);
    const grandTotal = Number(invoice.grandTotal);
    const already = this.customerWalletService ? await this.customerWalletService.refundedForOrder(manager, invoice.serviceOrderId) : 0;
    const [pending] = await manager.query(`SELECT COALESCE(SUM(amount_vnd), 0)::text AS total FROM support_case_refund_proposals
      WHERE service_order_id = $1 AND status = 'PENDING' AND expires_at > now()`, [invoice.serviceOrderId]);
    const pendingVnd = Number(pending?.total ?? 0);
    return {
      caseId, invoiceId: invoice.id, invoicePaid: invoice.paymentStatus === PaymentStatus.PAID, hasVoucher,
      invoiceGrandTotalVnd: grandTotal, refundedBeforeVnd: already, pendingProposedVnd: pendingVnd,
      remainingRefundableVnd: hasVoucher ? null : Math.max(grandTotal - already - pendingVnd, 0),
      grossRefund: hasVoucher ? await this.grossLimit(manager, invoice.id) : null,
    };
  }

  /** The frozen per-invoice voucher allocation: original gross, gross already reversed, and what is left. */
  private async grossLimit(manager: EntityManager, invoiceId: string) {
    const [link] = await manager.query('SELECT allocation_snapshot AS allocation FROM public.voucher_payment_links WHERE allocation_snapshot @> $1::jsonb LIMIT 1',
      [JSON.stringify([{ invoiceId }])]);
    const row = Array.isArray(link?.allocation)
      ? (link.allocation as Array<{ invoiceId?: string; originalGrossVnd?: number }>).find((item) => item.invoiceId === invoiceId) : undefined;
    const original = Number(row?.originalGrossVnd);
    if (!Number.isSafeInteger(original) || original <= 0) return null;
    const table = await manager.query(`SELECT to_regclass('public.voucher_funding_entries') AS rel`);
    let reversed = 0;
    if (table?.[0]?.rel) {
      const [sum] = await manager.query(`SELECT COALESCE(SUM(amount_vnd), 0)::text AS total FROM public.voucher_funding_entries
        WHERE invoice_id = $1 AND kind IN ('CUSTOMER_REFUND', 'SUBSIDY_REVERSAL')`, [invoiceId]);
      reversed = Number(sum?.total ?? 0);
    }
    return { originalGrossVnd: original, refundedGrossVnd: reversed, maxGrossRefundVnd: Math.max(original - reversed, 0) };
  }

  /** Display names only (C7/D6): never phone numbers or email addresses. */
  private async displayNames(rows: SupportCaseRefundProposal[]): Promise<Map<string, string | null>> {
    const ids = [...new Set(rows.flatMap((row) => [row.proposedBy, row.decidedBy]).filter((id): id is string => !!id))];
    if (!ids.length) return new Map();
    const users = await this.dataSource.manager.find(User, { where: { id: In(ids) }, select: ['id', 'fullName'] });
    return new Map(users.map((user) => [user.id, user.fullName ?? null]));
  }

  /** The admin approval queue, pending and still in time, oldest first; the reader's own proposals are listed but not decidable. */
  async queue(query: QueryRefundProposalQueueDto, actor: SupportCaseActor) {
    const page = query.page ?? 1;
    const limit = Math.min(query.limit ?? 20, 50);
    const qb = this.dataSource.manager.createQueryBuilder(SupportCaseRefundProposal, 'p')
      .innerJoin(SupportCase, 'c', 'c.id = p.case_id')
      .addSelect('c.assigned_manager_id', 'assigned_manager_id')
      .where(`p.status = 'PENDING' AND p.expires_at > now()`)
      .orderBy('p.proposed_at', 'ASC').addOrderBy('p.id', 'ASC')
      .offset((page - 1) * limit).limit(limit);
    const [{ entities, raw }, total] = await Promise.all([qb.getRawAndEntities(), qb.getCount()]);
    const names = await this.displayNames(entities);
    return {
      data: entities.map((row, i) => this.view(row, (raw[i] as { assigned_manager_id?: string })?.assigned_manager_id ?? null, actor, actor.role === Role.ADMIN, names)),
      meta: { page, limit, total, totalPages: Math.ceil(total / limit) },
    };
  }

  private view(row: SupportCaseRefundProposal, owner: string | null, actor: SupportCaseActor, approver: boolean,
    names: Map<string, string | null> = new Map()) {
    const live = row.status === 'PENDING' && row.expiresAt.getTime() > Date.now();
    const canDecide = live && row.proposedBy !== actor.id && owner !== actor.id && approver;
    return {
      id: row.id, caseId: row.caseId, serviceOrderId: row.serviceOrderId, invoiceId: row.invoiceId,
      status: live || row.status !== 'PENDING' ? row.status : 'EXPIRED',
      amountVnd: row.amountVnd, grossRefundVnd: row.grossRefundVnd, funded: row.funded, liableParty: row.liableParty, reason: row.reason,
      evidenceRefs: row.evidenceRefs ?? [], invoiceGrandTotalVnd: row.invoiceGrandTotalVnd, refundedBeforeVnd: row.refundedBeforeVnd,
      remainingRefundableVnd: Math.max(row.invoiceGrandTotalVnd - row.refundedBeforeVnd, 0),
      proposedBy: row.proposedBy, proposedByName: names.get(row.proposedBy) ?? null, proposedAt: row.proposedAt, expiresAt: row.expiresAt,
      decidedBy: row.decidedBy, decidedByName: row.decidedBy ? names.get(row.decidedBy) ?? null : null, decidedAt: row.decidedAt, decisionNote: row.decisionNote, failureCode: row.failureCode,
      customerWalletTransactionId: row.customerWalletTransactionId,
      capabilities: { canWithdraw: live && row.proposedBy === actor.id, canApprove: canDecide, canReject: canDecide },
    };
  }
}
