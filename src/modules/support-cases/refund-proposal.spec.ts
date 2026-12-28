import 'reflect-metadata';
import { describe, expect, it, vi } from 'vitest';
import { BadRequestException } from '@nestjs/common';
import { QueryFailedError } from 'typeorm';
import { PERMISSION_KEY } from '../../common/decorators';
import { ROLES_KEY } from '../../common/decorators/roles.decorator';
import { PaymentStatus, Role, SupportCaseStatus, SupportCaseType } from '../../shared/enums';
import { User } from '../users/entities/user.entity';
import { Invoice } from '../service-orders/entities/invoice.entity';
import { SupportCase, SupportCaseRefundProposal } from './entities';
import { RefundProposalController } from './refund-proposal.controller';
import { REFUND_PROPOSAL_TTL_MS, RefundProposalService } from './refund-proposal.service';
import { SupportCasesService } from './support-cases.service';
import { assertGenericRefundClosureAllowed, assertNotGenericRefund } from './refund-closure';

const PROPOSER = { id: 'sm-propose', role: Role.SERVICE_MANAGER };
const APPROVER = { id: 'admin-approve', role: Role.ADMIN };
/** PO 24/12/2026: a manager who still carries the old refund:approve setting. */
const OLD_APPROVER = { id: 'sm-approve', role: Role.SERVICE_MANAGER };
const CASE = '11111111-1111-4111-8111-111111111111';
const CMD = '22222222-2222-4222-8222-222222222222';
const ADMIN_ROLE = ['refund:approve', 'support:read_all', 'order:read_related', 'invoice:read_related'];
const SM_ROLE = ['support:resolve', 'support:read_all', 'order:read_related', 'invoice:read_related'];

type Row = Record<string, any>;

function harness(options: {
  overrides?: Record<string, Record<string, boolean> | null>;
  adminCodes?: string[];
  adminActive?: boolean;
  proposal?: Row | null;
  refunded?: number;
  execute?: () => Promise<unknown>;
  caseRow?: Row;
  funded?: boolean;
} = {}) {
  const supportCase: Row = {
    id: CASE, caseType: SupportCaseType.WARRANTY_DISPUTE, status: SupportCaseStatus.IN_REVIEW, workflowVersion: 3,
    assignedManagerId: PROPOSER.id, customerId: 'cust-1', serviceOrderId: 'order-1', caseScope: null, reasonClass: null,
    interruptionCommandId: null, ...options.caseRow,
  };
  const invoice = { id: 'inv-1', serviceOrderId: 'order-1', grandTotal: 400000, paymentStatus: PaymentStatus.PAID };
  let proposal: Row | null = options.proposal ?? null;
  const sql: string[] = [];
  const audits: Row[] = [];
  const overrides = options.overrides ?? { [PROPOSER.id]: { 'refund:propose': true }, [OLD_APPROVER.id]: { 'refund:approve': true } };
  const tx: any = {
    query: vi.fn(async (text: string, params: unknown[] = []) => {
      sql.push(text.trim().split(/\s+/).slice(0, 3).join(' '));
      if (text.includes('FROM users')) {
        if (params[0] === APPROVER.id || params[0] === 'admin') return options.adminActive === false ? [] : [{ role: 'admin' }];
        return [{ role: 'service_manager' }];
      }
      if (text.includes('FROM role_permissions')) return (options.adminCodes ?? ADMIN_ROLE).map((code) => ({ code }));
      if (text.includes('FROM user_scopes')) return params[0] as string in overrides ? [{ overrides: overrides[params[0] as string] }] : [];
      if (text.includes('FROM roles')) return SM_ROLE.map((code) => ({ code }));
      if (text.includes('to_regclass')) return [{ rel: options.funded ? 'x' : null }];
      if (text.includes('allocation_snapshot AS allocation')) return [{ allocation: [{ invoiceId: 'inv-1', originalGrossVnd: 400000 }] }];
      if (text.includes('FROM public.voucher_payment_links')) return options.funded ? [{ id: 'link-1' }] : [];
      if (text.includes('voucher_funding_entries')) return [{ total: '100000' }];
      if (text.includes('SUM(amount_vnd)')) return [{ total: '0' }];
      if (text.includes('customer_wallet_transactions')) return [{ id: 'wtx-1' }];
      return [];
    }),
    findOne: vi.fn(async (entity: unknown, { where }: { where: Row }) => {
      if (entity === SupportCase) return { ...supportCase };
      if (entity === Invoice) return invoice;
      if (entity === SupportCaseRefundProposal) {
        if (!proposal) return null;
        if (where.proposeCommandId) return proposal.proposeCommandId === where.proposeCommandId ? { ...proposal } : null;
        return proposal.id === where.id ? { ...proposal } : null;
      }
      return null;
    }),
    count: vi.fn(async () => 0),
    find: vi.fn(async (entity: unknown) => {
      if (entity === SupportCaseRefundProposal) return proposal ? [{ ...proposal }] : [];
      if (entity === User) return [{ id: PROPOSER.id, fullName: 'Quản lý A' }];
      return [];
    }),
    update: vi.fn(async (entity: unknown, where: Row, data: Row) => {
      if (entity === SupportCaseRefundProposal && proposal && proposal.status === where.status) Object.assign(proposal, data);
      if (entity === SupportCase) Object.assign(supportCase, data);
      return { affected: 1 };
    }),
    create: vi.fn((_entity: unknown, data: Row) => ({ ...data })),
    save: vi.fn(async (_entity: unknown, data: Row) => { proposal = { id: 'prop-1', ...data }; return { ...proposal }; }),
  };
  const dataSource: any = { transaction: vi.fn(async (work: (t: unknown) => unknown) => work(tx)), manager: tx };
  const supportCases = {
    executeApprovedRefund: vi.fn(options.execute ?? (async () => ({ resolvedCase: { ...supportCase, workflowVersion: 4 },
      refund: { customerId: 'cust-1', amount: 150000, orderCode: 'FH-1' } }))),
    notifyRefundExecuted: vi.fn(async () => undefined),
    notifyRefundProposed: vi.fn(async () => undefined),
  };
  const audit = { logWithManagerStrict: vi.fn(async (_tx: unknown, entry: Row) => { audits.push(entry); }) };
  const wallet = { refundedForOrder: vi.fn(async () => options.refunded ?? 0) };
  const service = new RefundProposalService(dataSource, supportCases as never, audit as never, wallet as never);
  return { service, tx, sql, audits, supportCases, wallet, supportCase, get proposal() { return proposal; } };
}

const pending = (extra: Row = {}): Row => ({
  id: 'prop-1', caseId: CASE, serviceOrderId: 'order-1', invoiceId: 'inv-1', customerId: 'cust-1', status: 'PENDING', amountVnd: 150000,
  grossRefundVnd: null, funded: false, liableParty: 'platform', reason: 'Bảo hành không khắc phục được', evidenceRefs: null,
  invoiceGrandTotalVnd: 400000, refundedBeforeVnd: 0, caseWorkflowVersion: 3, proposedBy: PROPOSER.id, proposedAt: new Date(),
  proposeCommandId: 'p-cmd', proposeFingerprint: 'x', expiresAt: new Date(Date.now() + REFUND_PROPOSAL_TTL_MS), decidedBy: null,
  decidedAt: null, decisionCommandId: null, decisionFingerprint: null, decisionNote: null, failureCode: null,
  customerWalletTransactionId: null, ...extra,
});
const proposeBody = { commandId: CMD, expectedVersion: 3, amount: 150000, liableParty: 'platform' as const, reason: 'Bảo hành không khắc phục được' };

describe('D3 propose', () => {
  it('records the proposal and bumps the case version without moving money, after the account and case locks', async () => {
    const h = harness();
    const { receipt, replayed } = await h.service.propose(CASE, proposeBody, PROPOSER);
    expect(replayed).toBe(false);
    expect(receipt).toMatchObject({ kind: 'REFUND_PROPOSED', status: 'PENDING', amountVnd: 150000, caseWorkflowVersion: 4 });
    expect(h.proposal).toMatchObject({ refundedBeforeVnd: 0, invoiceGrandTotalVnd: 400000, caseWorkflowVersion: 4, funded: false });
    expect(h.supportCases.executeApprovedRefund).not.toHaveBeenCalled();
    expect(h.audits[0]).toMatchObject({ action: 'SUPPORT_REFUND_PROPOSED' });
    // C4: account rows first (shared), then the case (for update).
    const order = h.tx.query.mock.calls.map((call: string[]) => call[0]).filter((text: string) => /FOR SHARE/.test(text));
    expect(order).toHaveLength(2);
    expect(h.tx.findOne.mock.calls[0][0]).toBe(SupportCase);
    expect(h.tx.findOne.mock.calls[0][1].lock).toEqual({ mode: 'pessimistic_write' });
  });

  it('needs refund:propose on the account itself, the case owner, the seen version, a paid invoice and room under the cap', async () => {
    await expect(harness({ overrides: { [PROPOSER.id]: {} } }).service.propose(CASE, proposeBody, PROPOSER)).rejects.toMatchObject({ status: 403 });
    await expect(harness({ overrides: {} }).service.propose(CASE, proposeBody, PROPOSER)).rejects.toMatchObject({ status: 403 });
    await expect(harness({ caseRow: { assignedManagerId: 'other' } }).service.propose(CASE, proposeBody, PROPOSER)).rejects.toMatchObject({ status: 409 });
    await expect(harness().service.propose(CASE, { ...proposeBody, expectedVersion: 2 }, PROPOSER)).rejects.toMatchObject({ status: 409 });
    await expect(harness({ refunded: 300000 }).service.propose(CASE, proposeBody, PROPOSER)).rejects.toMatchObject({ status: 422 });
    await expect(harness({ caseRow: { caseType: SupportCaseType.QUALITY } }).service.propose(CASE, proposeBody, PROPOSER)).rejects.toMatchObject({ status: 409 });
    await expect(harness({ caseRow: { caseScope: 'general' } }).service.propose(CASE, proposeBody, PROPOSER)).rejects.toMatchObject({ status: 409 });
    // An ordinary invoice takes no gross amount; a zero net is only for a funded one.
    await expect(harness().service.propose(CASE, { ...proposeBody, grossRefundVnd: 1000 }, PROPOSER)).rejects.toMatchObject({ status: 422 });
    await expect(harness().service.propose(CASE, { ...proposeBody, amount: 0 }, PROPOSER)).rejects.toMatchObject({ status: 422 });
  });

  it('replays the same command and refuses the id for another proposal', async () => {
    const h = harness();
    await h.service.propose(CASE, proposeBody, PROPOSER);
    await expect(h.service.propose(CASE, proposeBody, PROPOSER)).resolves.toMatchObject({ replayed: true });
    await expect(h.service.propose(CASE, { ...proposeBody, amount: 100000 }, PROPOSER)).rejects.toMatchObject({ status: 409 });
  });
});

describe('PO 24/12/2026: admins hear about a new proposal', () => {
  it('once, after the transaction, and never on a replay or a refusal; a failed notice leaves the proposal standing', async () => {
    const h = harness();
    let inside = false;
    const run = (h.service as any).dataSource.transaction.getMockImplementation();
    (h.service as any).dataSource.transaction.mockImplementation(async (work: unknown) => { inside = true; try { return await run(work); } finally { inside = false; } });
    h.supportCases.notifyRefundProposed.mockImplementation(async () => { expect(inside).toBe(false); throw new Error('notifications down'); });
    const first = await h.service.propose(CASE, proposeBody, PROPOSER);
    expect(first.receipt.status).toBe('PENDING');
    expect(h.supportCases.notifyRefundProposed.mock.calls).toEqual([[CASE, 150000]]);
    expect((await h.service.propose(CASE, proposeBody, PROPOSER)).replayed).toBe(true);
    expect(h.supportCases.notifyRefundProposed).toHaveBeenCalledTimes(1);
    const refused = harness({ overrides: {} });
    await expect(refused.service.propose(CASE, proposeBody, PROPOSER)).rejects.toMatchObject({ status: 403 });
    expect(refused.supportCases.notifyRefundProposed).not.toHaveBeenCalled();
  });

  it('goes to the admins the database names, on the case, without customer details', async () => {
    const query = vi.fn(async (_sql: string, _params: unknown[]) => [{ id: 'admin-1' }, { id: 'admin-2' }]);
    const createManyNotifications = vi.fn(async (_rows: Row[]) => []);
    const none = {} as never;
    const cases = new SupportCasesService({ manager: { query } } as never, none, none, none, none, none, none, none, { createManyNotifications } as never);
    await cases.notifyRefundProposed(CASE, 150000);
    expect(query.mock.calls[0][0]).toMatch(/is_active = true[\s\S]*'active'[\s\S]*'refund:approve'/);
    expect(query.mock.calls[0][1]).toEqual([Role.ADMIN]);
    const rows = createManyNotifications.mock.calls[0][0];
    expect(rows.map((row) => row.userId)).toEqual(['admin-1', 'admin-2']);
    for (const row of rows) expect(row).toMatchObject({ type: 'SUPPORT_REFUND_PROPOSED', referenceType: 'SUPPORT_CASE', referenceId: CASE });
    expect(rows[0].message).toContain('150.000');
  });
});

describe('D3 approve', () => {
  it('runs the refund in the same transaction, marks EXECUTED with the wallet row and notifies only after commit', async () => {
    const h = harness({ proposal: pending() });
    const { receipt } = await h.service.approve(CASE, 'prop-1', { commandId: CMD }, APPROVER);
    expect(receipt).toMatchObject({ kind: 'REFUND_EXECUTED', status: 'EXECUTED', customerWalletTransactionId: 'wtx-1', caseWorkflowVersion: 4 });
    expect(h.proposal).toMatchObject({ status: 'EXECUTED', decidedBy: APPROVER.id, decisionCommandId: CMD });
    expect(h.sql).toEqual(expect.arrayContaining(['SAVEPOINT refund_execution', 'RELEASE SAVEPOINT refund_execution']));
    expect(h.audits.map((a) => a.action)).toEqual(['SUPPORT_REFUND_PROPOSAL_EXECUTED']);
    expect(h.supportCases.notifyRefundExecuted).toHaveBeenCalledTimes(1);
    // Replay: the same receipt, no second refund.
    await expect(h.service.approve(CASE, 'prop-1', { commandId: CMD }, APPROVER)).resolves.toMatchObject({ replayed: true });
    expect(h.supportCases.executeApprovedRefund).toHaveBeenCalledTimes(1);
  });

  it('C5/C8: the proposer, the case owner, every manager and an admin without refund:approve are refused before anything runs', async () => {
    await expect(harness({ proposal: pending() }).service.approve(CASE, 'prop-1', { commandId: CMD }, PROPOSER)).rejects.toMatchObject({ status: 403 });
    // Four eyes stays for an admin who proposed the refund as a manager before.
    await expect(harness({ proposal: pending({ proposedBy: APPROVER.id }) }).service.approve(CASE, 'prop-1', { commandId: CMD }, APPROVER))
      .rejects.toMatchObject({ status: 403 });
    const owner = harness({ proposal: pending({ proposedBy: 'someone' }), caseRow: { assignedManagerId: APPROVER.id } });
    await expect(owner.service.approve(CASE, 'prop-1', { commandId: CMD }, APPROVER)).rejects.toMatchObject({ status: 403 });
    for (const refused of [{ adminCodes: ADMIN_ROLE.filter((code) => code !== 'refund:approve') }, { adminActive: false }]) {
      const revoked = harness({ proposal: pending(), ...refused });
      await expect(revoked.service.approve(CASE, 'prop-1', { commandId: CMD }, APPROVER)).rejects.toMatchObject({ status: 403 });
      await expect(revoked.service.reject(CASE, 'prop-1', { commandId: CMD, note: 'Chưa đủ bằng chứng' }, APPROVER)).rejects.toMatchObject({ status: 403 });
      expect(revoked.supportCases.executeApprovedRefund).not.toHaveBeenCalled();
      expect(revoked.proposal?.status).toBe('PENDING');
    }
    const old = harness({ proposal: pending() });
    await expect(old.service.approve(CASE, 'prop-1', { commandId: CMD }, OLD_APPROVER)).rejects.toMatchObject({ status: 403 });
    await expect(old.service.reject(CASE, 'prop-1', { commandId: CMD, note: 'Chưa đủ bằng chứng' }, OLD_APPROVER)).rejects.toMatchObject({ status: 403 });
    expect(old.proposal?.status).toBe('PENDING');
    expect(old.supportCases.executeApprovedRefund).not.toHaveBeenCalled();
  });

  it('reads the admin grant fresh, holding the account and the grant rows until commit', async () => {
    const h = harness({ proposal: pending() });
    await h.service.approve(CASE, 'prop-1', { commandId: CMD }, APPROVER);
    const locked = h.tx.query.mock.calls.map((call: string[]) => call[0]).filter((text: string) => /FOR SHARE/.test(text));
    expect(locked[0]).toContain('FROM users');
    expect(locked[1]).toMatch(/FROM role_permissions[\s\S]*FOR SHARE OF rp/);
  });

  it('C6: a changed case version or new refunds on the order is 409 REFUND_PROPOSAL_STALE and the proposal stays pending', async () => {
    const version = harness({ proposal: pending(), caseRow: { workflowVersion: 5 } });
    await expect(version.service.approve(CASE, 'prop-1', { commandId: CMD }, APPROVER))
      .rejects.toMatchObject({ response: expect.objectContaining({ code: 'REFUND_PROPOSAL_STALE' }) });
    const refunded = harness({ proposal: pending(), refunded: 50000 });
    await expect(refunded.service.approve(CASE, 'prop-1', { commandId: CMD }, APPROVER)).rejects.toMatchObject({ status: 409 });
    expect(refunded.proposal?.status).toBe('PENDING');
  });

  it('C3: a refusal by the refund rules rolls back to the savepoint and records FAILED; a replay answers the same', async () => {
    const h = harness({ proposal: pending(), execute: async () => { throw new BadRequestException('Tổng tiền hoàn vượt số khách đã trả'); } });
    await expect(h.service.approve(CASE, 'prop-1', { commandId: CMD }, APPROVER))
      .rejects.toMatchObject({ response: expect.objectContaining({ code: 'REFUND_EXECUTION_FAILED' }) });
    expect(h.sql).toContain('ROLLBACK TO SAVEPOINT');
    expect(h.proposal).toMatchObject({ status: 'FAILED', failureCode: 'HTTP_400', decidedBy: APPROVER.id });
    expect(h.audits.map((a) => a.action)).toEqual(['SUPPORT_REFUND_PROPOSAL_FAILED']);
    expect(h.supportCases.notifyRefundExecuted).not.toHaveBeenCalled();
    await expect(h.service.approve(CASE, 'prop-1', { commandId: CMD }, APPROVER))
      .rejects.toMatchObject({ response: expect.objectContaining({ code: 'REFUND_EXECUTION_FAILED' }) });
  });

  it('C3: a deadlock or lock timeout is 503 for a retry, never FAILED', async () => {
    const deadlock = new QueryFailedError('UPDATE', [], Object.assign(new Error('deadlock'), { code: '40P01' }));
    const h = harness({ proposal: pending(), execute: async () => { throw deadlock; } });
    // The fake runs the callback without a real rollback; a real transaction would also undo the savepoint work.
    await expect(h.service.approve(CASE, 'prop-1', { commandId: CMD }, APPROVER)).rejects.toMatchObject({ status: 503 });
    expect(h.proposal?.status).toBe('PENDING');
  });

  it('C4/C10: a proposal past 72 hours is expired under the case lock and cannot be approved', async () => {
    const h = harness({ proposal: pending({ expiresAt: new Date(Date.now() - 1000) }) });
    await expect(h.service.approve(CASE, 'prop-1', { commandId: CMD }, APPROVER)).rejects.toMatchObject({ status: 409 });
    expect(h.proposal?.status).toBe('EXPIRED');
    expect(h.supportCases.executeApprovedRefund).not.toHaveBeenCalled();
  });
});

describe('D3 reject and withdraw', () => {
  it('an admin rejects with a note; only the proposer withdraws', async () => {
    const h = harness({ proposal: pending() });
    await expect(h.service.reject(CASE, 'prop-1', { commandId: CMD, note: 'Chưa đủ bằng chứng' }, APPROVER))
      .resolves.toMatchObject({ receipt: expect.objectContaining({ kind: 'REFUND_REJECTED', status: 'REJECTED' }) });
    expect(h.proposal).toMatchObject({ decisionNote: 'Chưa đủ bằng chứng' });
    const w = harness({ proposal: pending() });
    await expect(w.service.withdraw(CASE, 'prop-1', { commandId: CMD }, APPROVER)).rejects.toMatchObject({ status: 403 });
    await expect(w.service.withdraw(CASE, 'prop-1', { commandId: CMD }, PROPOSER))
      .resolves.toMatchObject({ receipt: expect.objectContaining({ status: 'WITHDRAWN' }) });
  });
});

describe('D3 generic resolve guard (C1)', () => {
  it('a live proposal blocks every close; the generic resolve never refunds, whether or not the case had a proposal', async () => {
    const counts: number[] = [];
    const manager = { count: vi.fn(async () => counts.shift() ?? 0) } as never;
    counts.push(1);
    await expect(assertGenericRefundClosureAllowed(manager, CASE)).rejects.toMatchObject({ status: 409 });
    counts.push(0);
    await expect(assertGenericRefundClosureAllowed(manager, CASE)).resolves.toBeUndefined();
    expect(() => assertNotGenericRefund('refund_to_wallet')).toThrow(expect.objectContaining({ status: 409,
      response: expect.objectContaining({ code: 'REFUND_REQUIRES_APPROVAL', message: expect.stringContaining('tạo đề xuất hoàn tiền') }) }));
    for (const code of ['no_action', 'refund_recorded', 'price_adjusted', 'escalate_admin']) expect(() => assertNotGenericRefund(code)).not.toThrow();
  });
});

describe('D3 reads for Web', () => {
  const pending = () => ({ id: 'prop-1', caseId: CASE, status: 'PENDING', proposedBy: PROPOSER.id, decidedBy: null,
    proposedAt: new Date(), expiresAt: new Date(Date.now() + 3600_000), amountVnd: 150000, grossRefundVnd: null, funded: false,
    invoiceGrandTotalVnd: 400000, refundedBeforeVnd: 0, evidenceRefs: null });

  it('a case list lets a fresh admin decide, never the proposer, a manager or an admin without refund:approve, and shows the proposer name', async () => {
    const h = harness({ proposal: pending() });
    const [asApprover] = await h.service.listForCase(CASE, APPROVER);
    expect(asApprover.capabilities).toEqual({ canWithdraw: false, canApprove: true, canReject: true });
    expect(asApprover.proposedByName).toBe('Quản lý A');
    expect(JSON.stringify(asApprover)).not.toMatch(/phone|email/i);
    const [asProposer] = await h.service.listForCase(CASE, PROPOSER);
    expect(asProposer.capabilities).toEqual({ canWithdraw: true, canApprove: false, canReject: false });
    const [noGrant] = await harness({ proposal: pending(), adminCodes: [] }).service.listForCase(CASE, APPROVER);
    expect(noGrant.capabilities).toEqual({ canWithdraw: false, canApprove: false, canReject: false });
    const [asOldApprover] = await h.service.listForCase(CASE, OLD_APPROVER);
    expect(asOldApprover.capabilities).toEqual({ canWithdraw: false, canApprove: false, canReject: false });
  });

  it('tells the propose form whether grossRefundVnd is required and how much is left', async () => {
    const plain = await harness().service.refundContext(CASE);
    expect(plain).toMatchObject({ hasVoucher: false, invoicePaid: true, remainingRefundableVnd: 400000, grossRefund: null });
    const funded = await harness({ funded: true }).service.refundContext(CASE);
    expect(funded).toMatchObject({ hasVoucher: true, remainingRefundableVnd: null,
      grossRefund: { originalGrossVnd: 400000, refundedGrossVnd: 100000, maxGrossRefundVnd: 300000 } });
  });
});

describe('D3 routes', () => {
  it('propose/withdraw: managers with refund:propose; approve/reject/queue: admins only, with refund:approve', () => {
    const proto = RefundProposalController.prototype;
    expect(Reflect.getMetadata(ROLES_KEY, RefundProposalController)).toEqual([Role.SERVICE_MANAGER]);
    expect(Reflect.getMetadata(PERMISSION_KEY, proto.propose)).toEqual(['refund:propose']);
    expect(Reflect.getMetadata(PERMISSION_KEY, proto.withdraw)).toEqual(['refund:propose']);
    for (const handler of [proto.approve, proto.reject, proto.queue]) {
      expect(Reflect.getMetadata(ROLES_KEY, handler)).toEqual([Role.ADMIN]);
      expect(Reflect.getMetadata(PERMISSION_KEY, handler)).toEqual(['refund:approve']);
    }
    for (const handler of [proto.propose, proto.withdraw]) expect(Reflect.getMetadata(ROLES_KEY, handler)).toBeUndefined();
    expect(Reflect.getMetadata(PERMISSION_KEY, proto.list)).toEqual(['support:read_all']);
    expect(Reflect.getMetadata(PERMISSION_KEY, proto.context)).toEqual(['support:read_all']);
    expect(Reflect.getMetadata(ROLES_KEY, proto.context)).toEqual([Role.SERVICE_MANAGER, Role.ADMIN]);
  });
});
