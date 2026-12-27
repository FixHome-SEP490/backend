import 'reflect-metadata';
import type { EntityManager } from 'typeorm';
import { describe, expect, it } from 'vitest';
import { CancelActor, ServiceOrderStatus, SupportCaseType } from '../../shared/enums';
import { CustomerWalletService } from '../customer-wallet/customer-wallet.service';
import { CustomerWallet } from '../customer-wallet/entities/customer-wallet.entity';
import { CustomerWalletTransaction } from '../customer-wallet/entities/customer-wallet-transaction.entity';
import { QUOTE_REJECTED_REASON } from '../finance/inspection-fee-terms';
import { Notification } from '../notifications/entities/notification.entity';
import { ServiceOrdersService } from '../service-orders/service-orders.service';
import { Wallet } from '../wallet/entities/wallet.entity';
import { WalletTransaction } from '../wallet/entities/wallet-transaction.entity';
import { applyGuarantee, holdGuarantee, releaseGuarantee, retainGuarantee, settleEndedGuarantee } from './booking-guarantee';
import { BookingGuarantee } from './entities/booking-guarantee.entity';
import { QuoteDispute } from './entities/quote-dispute.entity';
import type { GuaranteePolicy } from './guarantee-policy';
import { technicianGuaranteeOutcome } from './guarantee-outcome';

const POLICY = { enabled: true, cohort: 'all', amountVnd: 50000, technicianShareBps: 9000, policyVersion: 'BG1-50000-9000' } as GuaranteePolicy;
const REASON = 'Báo giá đúng với thiết bị';
type Row = Record<string, unknown>;

/** A database of one customer, one technician and one order, holding what the guarantee functions write. */
function database(options: { orderId?: string | null; caseType?: SupportCaseType; caseOrderId?: string; device?: Row; dispute?: Row } = {}) {
  const orders: Record<string, string> = { o1: 'FH-1', o2: 'FH-2' };
  const state = { balance: 80000, earned: 0, guarantee: null as BookingGuarantee | null, entries: [] as Row[], credits: [] as Row[], notices: [] as Row[] };
  const outcome = () => {
    const g = state.guarantee!;
    const orderId = g.supportCaseId ? options.caseOrderId ?? 'o1' : g.visitGroupId ? null : options.orderId === undefined ? 'o1' : options.orderId;
    return { ...g, guaranteeId: g.id, settledAt: g.settledAt ?? null, orderId, orderCode: orderId ? orders[orderId] : null, caseType: g.supportCaseId ? options.caseType ?? SupportCaseType.QUOTE_DISPUTE : null };
  };
  const manager = {
    query: async (sql: string, params: unknown[] = []) => {
      if (sql.includes('AS "guaranteeId"')) {
        const [ids, customerId] = params as [string[], string | null];
        return state.guarantee && ids.includes(state.guarantee.id) && (!customerId || customerId === state.guarantee.customerId) ? [outcome()] : [];
      }
      if (sql.includes('AS "shareVnd"')) {
        const g = state.guarantee;
        return g?.supportCaseId && outcome().orderId === params[0] && g.technicianId === params[1] ? [{ ...g, shareVnd: String(g.technicianShareVnd) }] : [];
      }
      if (sql.includes('SELECT id, code FROM service_orders')) return (params[0] as string[]).map(id => ({ id, code: orders[id] }));
      if (sql.includes('AS "disputeCaseId"')) return options.device ? [options.device] : [];
      if (sql.includes('AS held')) return [{ held: state.guarantee?.status === 'HELD' ? 50000 : 0 }];
      return sql.includes('FROM customer_wallets') ? [{ balance: String(state.balance) }] : [];
    },
    findOne: async (entity: unknown, { where }: { where: Row }) => (entity === BookingGuarantee ? state.guarantee
      : entity === CustomerWalletTransaction ? state.entries.find(e => e.idempotencyKey === where.idempotencyKey) ?? null : null),
    findOneOrFail: async (entity: unknown) => (entity === CustomerWallet ? { id: 'w1', balance: state.balance } : null),
    findOneByOrFail: async (entity: unknown) => (entity === QuoteDispute ? options.dispute : null),
    create: (entity: unknown, value: Row) => (entity === BookingGuarantee ? Object.assign(new BookingGuarantee(), value) : value),
    save: async (entity: unknown, value: Row) => {
      if (entity === BookingGuarantee) return (state.guarantee = Object.assign(value as unknown as BookingGuarantee, { id: 'g1' }));
      if (entity === CustomerWalletTransaction) state.entries.push({ id: `e${state.entries.length + 1}`, createdAt: new Date(), ...value });
      return value;
    },
    update: async (entity: unknown, _where: unknown, value: Row) => {
      if (entity === CustomerWallet) state.balance = value.balance as number;
      if (entity === BookingGuarantee) Object.assign(state.guarantee!, value);
      return { affected: 1 };
    },
    insert: async (entity: unknown, value: Row | Row[]) => { if (entity === Notification) state.notices.push(...value as Row[]); },
    getRepository: (entity: unknown) => ({
      findOneOrFail: async () => ({ id: 'tw1', balance: state.earned }),
      findOne: async ({ where }: { where: Row }) => (entity === Wallet ? { id: 'tw1', balance: state.earned } : state.credits.find(c => c.idempotencyKey === where.idempotencyKey) ?? null),
      create: (value: Row) => value,
      save: async (value: Row) => { if (entity === WalletTransaction) state.credits.push(value); else state.earned = value.balance as number; return value; },
    }),
  };
  const db = manager as unknown as EntityManager;
  const wallet = new CustomerWalletService({ findOne: async () => ({ id: 'w1', balance: state.balance }) } as never,
    { findAndCount: async () => [state.entries, state.entries.length] } as never, manager as never);
  const hold = (scope: { bookingId?: string; visitGroupId?: string } = { bookingId: 'b1' }) =>
    holdGuarantee(db, { customerId: 'c1', policy: POLICY, consent: { policyVersion: POLICY.policyVersion }, ...scope });
  return { db, state, wallet, hold, of: (userId: string) => state.notices.filter(n => n.userId === userId) };
}
const retain = (d: ReturnType<typeof database>, reasonText = REASON) =>
  retainGuarantee(d.db, d.state.guarantee!, { reasonText, technicianId: 't1', supportCaseId: 's1', actor: { id: 'm1', role: 'service_manager' } });

describe('guarantee notices (SM-05)', () => {
  it('holding debits once and tells the customer, opening the booking or the visit', async () => {
    const solo = database();
    await solo.hold();
    expect(solo.state.balance).toBe(30000);
    expect(solo.state.entries.map(e => [e.type, e.amount, e.idempotencyKey])).toEqual([['guarantee_hold', 50000, 'GUARANTEE_HOLD:g1']]);
    expect(solo.state.notices).toMatchObject([{ userId: 'c1', type: 'GUARANTEE_HELD', referenceType: 'BOOKING', referenceId: 'b1', message: expect.stringContaining('50.000đ') }]);
    const visit = database();
    await visit.hold({ visitGroupId: 'v1' });
    expect(visit.state.notices).toMatchObject([{ type: 'GUARANTEE_HELD', referenceType: 'VISIT_GROUP', referenceId: 'v1' }]);
  });

  it('found reasonable, then refused: kept without a second debit, and both sides are told once with the order, the amount and the reason', async () => {
    const device = { bookingId: 'b1', bookingStatus: 'cancelled', windowOver: false, orderId: 'o1', orderCode: 'FH-1', orderStatus: ServiceOrderStatus.CANCELLED, paid: false,
      activeTechnicianId: null, cancelActor: CancelActor.CUSTOMER, cancelReason: QUOTE_REJECTED_REASON, stateAtCancel: 'en_route', cancelTechnicianId: 't1',
      quotationId: 'q1', quotationStatus: 'rejected', quotationTechnicianId: 't1', disputeStatus: 'REASONABLE', disputeCaseId: 's1', stopReason: null, stopTechnicianId: null };
    const d = database({ device, dispute: { supportCaseId: 's1', conclusionText: REASON } });
    await d.hold();
    d.state.notices.length = 0;
    await settleEndedGuarantee(d.db, { id: 'b1' }, { id: 'c1', role: 'customer' });
    await settleEndedGuarantee(d.db, { id: 'b1' }, { id: 'c1', role: 'customer' });
    expect(d.state.guarantee).toMatchObject({ status: 'RETAINED', retainedVnd: 50000, technicianShareVnd: 45000, platformShareVnd: 5000 });
    expect(d.state.balance).toBe(30000);
    expect(d.state.entries).toHaveLength(1);
    expect(d.state.credits.map(c => [c.amount, c.idempotencyKey])).toEqual([[45000, 'GUARANTEE_COMPENSATION:g1']]);
    const [customer, technician] = [d.of('c1'), d.of('t1')];
    expect(customer).toHaveLength(1);
    expect(technician).toHaveLength(1);
    for (const notice of [customer[0], technician[0]]) {
      expect(notice).toMatchObject({ type: 'GUARANTEE_RETAINED', referenceType: 'SERVICE_ORDER', referenceId: 'o1' });
      expect(notice.message).toContain('#FH-1');
      expect(notice.message).toContain(REASON);
    }
    expect(customer[0].message).toContain('50.000đ');
    // The technician reads what reached their wallet, never the amount held or the platform's part.
    expect(technician[0].message).toContain('45.000đ');
    expect(technician[0].message).not.toMatch(/50\.000|[^4]5\.000/);
  });

  it('a release pays back exactly once and says why; on a cancelled visit the technician is told too, without an amount', async () => {
    const d = database({ caseType: SupportCaseType.CANCELLATION_REVIEW });
    const g = await d.hold();
    Object.assign(g, { status: 'REVIEW_PENDING', supportCaseId: 's1', technicianId: 't1' });
    d.state.notices.length = 0;
    const release = () => releaseGuarantee(d.db, g, { reasonText: 'Khách có lý do chính đáng', decision: { by: 'm1', requestId: 'r1' } });
    expect([await release(), await release()]).toEqual([true, false]);
    expect(d.state.balance).toBe(80000);
    expect(d.state.entries.map(e => e.type)).toEqual(['guarantee_hold', 'guarantee_release']);
    expect(d.of('c1')).toMatchObject([{ type: 'GUARANTEE_RELEASED', referenceType: 'SERVICE_ORDER', referenceId: 'o1', message: 'FixHome đã trả 50.000đ khoản đảm bảo của đơn #FH-1 về ví của bạn. Lý do: Khách có lý do chính đáng' }]);
    expect(d.of('t1')).toMatchObject([{ type: 'GUARANTEE_RELEASED', referenceId: 'o1' }]);
    expect(d.of('t1')[0].message).not.toMatch(/\dđ/);
  });

  it('the technician of a disputed quotation gets the conclusion notice only, so a release does not add a second one', async () => {
    const d = database();
    const g = await d.hold();
    Object.assign(g, { status: 'REVIEW_PENDING', supportCaseId: 's1', technicianId: 't1' });
    await releaseGuarantee(d.db, g, { reasonText: 'Giá cao', decision: { by: 'm1', requestId: 'r1' } });
    expect(d.of('t1')).toEqual([]);
  });

  it('a visit opens the order the manager decided on; without a case it opens the visit', async () => {
    const decided = database({ caseOrderId: 'o2' });
    await decided.hold({ visitGroupId: 'v1' });
    await retain(decided);
    expect(decided.of('t1')).toMatchObject([{ referenceType: 'SERVICE_ORDER', referenceId: 'o2', message: expect.stringContaining('#FH-2') }]);
    const paid = database();
    const guarantee = await paid.hold({ visitGroupId: 'v1' });
    paid.state.notices.length = 0;
    await applyGuarantee(paid.db, { guarantee, appliedVnd: 30000, allocations: [{ invoiceId: 'i2', serviceOrderId: 'o2', amountVnd: 30000 }] }, { cashTechnicians: new Map([['i2', 't1']]) });
    expect(paid.of('c1')).toMatchObject([{ type: 'GUARANTEE_APPLIED', referenceType: 'VISIT_GROUP', referenceId: 'v1' }]);
    expect(paid.of('t1')).toMatchObject([{ type: 'GUARANTEE_APPLIED', referenceType: 'SERVICE_ORDER', referenceId: 'o2', message: expect.stringContaining('#FH-2') }]);
  });

  it('without a guarantee nothing is written or sent', async () => {
    const d = database();
    await settleEndedGuarantee(d.db, { id: 'b1' });
    expect([d.state.entries, d.state.credits, d.state.notices, d.state.balance]).toEqual([[], [], [], 80000]);
  });
});

describe('what each side reads afterwards (SM-05)', () => {
  it('the wallet shows the original hold beside its present outcome, and never the split', async () => {
    const d = database();
    await d.hold();
    const held = (await d.wallet.summary('c1')).transactions;
    expect(held).toMatchObject([{ type: 'guarantee_hold', amount: 50000, guarantee: { status: 'HELD', amountVnd: 50000, settledAt: null } }]);
    await retain(d);
    const kept = (await d.wallet.summary('c1')).transactions;
    expect(kept).toHaveLength(1);
    expect(kept[0].guarantee).toMatchObject({ guaranteeId: 'g1', status: 'RETAINED', retainedVnd: 50000, releasedVnd: 0, appliedVnd: 0, orderId: 'o1', orderCode: 'FH-1', supportCaseId: 's1',
      reasonText: REASON, settledAt: expect.any(Date) });
  });

  it('entries that are not about a guarantee carry null, and another customer\'s guarantee is never joined', async () => {
    const d = database();
    await d.hold();
    d.state.entries.push({ id: 'top', type: 'top_up', amount: 10000, balanceAfter: 1, referenceType: 'TOP_UP', referenceId: 'g1' });
    expect((await d.wallet.summary('c1')).transactions.map(t => t.guarantee?.status ?? null)).toEqual(['HELD', null]);
    expect((await d.wallet.summary('c2')).transactions.map(t => t.guarantee)).toEqual([null, null]);
  });

  it('the technician reads the credited share, the reason and the case of their own order, and nothing else', async () => {
    const d = database();
    await d.hold();
    expect(await technicianGuaranteeOutcome(d.db, 'o1', 't1')).toBeNull();
    await retain(d);
    expect(await technicianGuaranteeOutcome(d.db, 'o1', 't1')).toEqual({ status: 'RETAINED', creditedVnd: 45000, reasonText: REASON, supportCaseId: 's1', settledAt: expect.any(Date) });
    expect(await technicianGuaranteeOutcome(d.db, 'o1', 't2')).toBeNull();
    expect(await technicianGuaranteeOutcome(d.db, 'o2', 't1')).toBeNull();
  });

  it('a cancelled order in the technician\'s history carries that outcome without any amount held or platform share', async () => {
    const d = database();
    await d.hold();
    await retain(d);
    const order = { id: 'o1', code: 'FH-1', bookingId: 'b1', status: ServiceOrderStatus.CANCELLED, createdAt: new Date(), cancelledAt: new Date() };
    const service = Object.assign(Object.create(ServiceOrdersService.prototype), {
      dataSource: { manager: { ...d.db, find: async () => [], findOneBy: async () => null } },
      cancellationRepo: { findOne: async () => ({ actor: CancelActor.CUSTOMER, actorUserId: 'c1', reason: QUOTE_REJECTED_REASON, createdAt: new Date() }) },
    }) as { presentHistoricalOrder(order: unknown, assignment: unknown): Promise<Row> };
    const summary = await service.presentHistoricalOrder(order, { technicianId: 't1' });
    expect(summary.guaranteeOutcome).toMatchObject({ status: 'RETAINED', creditedVnd: 45000 });
    expect(JSON.stringify(summary)).not.toMatch(/platform|retainedVnd|amountVnd|50000|:5000\b/);
  });
});
