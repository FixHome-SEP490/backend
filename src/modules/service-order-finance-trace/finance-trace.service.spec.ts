import { describe, expect, it, vi } from 'vitest';
import { FinanceTraceService } from './finance-trace.service';
import { Role } from '../../shared/enums';

const ORDER_ID = '11111111-1111-4111-8111-111111111111';
const INVOICE_ID = '22222222-2222-4222-8222-222222222222';
const GROUP_ID = '33333333-3333-4333-8333-333333333333';
const OTHER_ORDER = '44444444-4444-4444-8444-444444444444';
const OTHER_INVOICE = '55555555-5555-4555-8555-555555555555';

function repo(overrides: Record<string, unknown> = {}) { return { find: vi.fn().mockResolvedValue([]), findOne: vi.fn().mockResolvedValue(null), findOneBy: vi.fn().mockResolvedValue(null), manager: { query: vi.fn().mockResolvedValue([]), getRepository: () => ({ find: vi.fn().mockResolvedValue([]) }) }, ...overrides }; }
function queryBuilder(rows: unknown[]) {
  const calls: Array<[string, unknown]> = [];
  const qb: any = {};
  for (const method of ['where', 'andWhere', 'select', 'orderBy', 'addOrderBy', 'take']) qb[method] = vi.fn((...args: unknown[]) => { calls.push([method, args]); return qb; });
  qb.getMany = vi.fn().mockResolvedValue(rows);
  return { qb, calls };
}
function makeService({ group = false, invoicePresent = true, platformDueRows = [], initialPermissions = ['order:read_related', 'invoice:read_related', 'support:read_all'], finalPermissions, finalRole, walletTransactions }: { group?: boolean; invoicePresent?: boolean; platformDueRows?: any[]; initialPermissions?: string[]; finalPermissions?: string[]; finalRole?: string; walletTransactions?: Record<string, unknown> } = {}) {
  const access = (permissions: string[], role: string = Role.SERVICE_MANAGER) => ({ role, isActive: true, status: 'active', permissions, permissionOverrides: null });
  const groupPayment = { id: 'group-payment', visitGroupId: GROUP_ID, rail: 'vnpay', status: 'verified', amount: 160000, allocations: [
    { invoiceId: INVOICE_ID, serviceOrderId: ORDER_ID, amount: 60000 },
    { invoiceId: OTHER_INVOICE, serviceOrderId: OTHER_ORDER, amount: 100000 },
  ], requestedAt: new Date('2026-12-12T03:00:00Z'), verifiedAt: null, failureCode: null };
  const intent = { id: 'cash-intent', scopeKind: 'VISIT_GROUP', scopeId: GROUP_ID, status: 'received', grossVnd: 160000, customerDueVnd: 160000, receivedAmountVnd: 160000, receivedAt: new Date('2026-12-12T03:00:00Z'), cashSettlementId: null, visitGroupPaymentId: 'group-payment', allocations: [
    { invoiceId: INVOICE_ID, serviceOrderId: ORDER_ID, originalGrossVnd: 70000, customerDueVnd: 60000 },
    { invoiceId: OTHER_INVOICE, serviceOrderId: OTHER_ORDER, originalGrossVnd: 120000, customerDueVnd: 100000 },
  ] };
  const soloIntent = { id: 'solo-cash-intent', scopeKind: 'SOLO', scopeId: ORDER_ID, status: 'received', grossVnd: 120000, customerDueVnd: 100000, receivedAmountVnd: 100000, receivedAt: new Date('2026-12-12T03:00:00Z'), cashSettlementId: null, visitGroupPaymentId: null, allocations: [
    { invoiceId: INVOICE_ID, serviceOrderId: ORDER_ID, originalGrossVnd: 120000, customerDueVnd: 100000 },
  ] };
  const voucherLink = { id: 'voucher-link', scopeKind: 'VISIT_GROUP', rail: 'CASH', originalGrossVnd: 320000, eligibleBaseVnd: 200000, subsidyVnd: 20000, customerDueVnd: 300000, allocationSnapshot: [
    { invoiceId: INVOICE_ID, serviceOrderId: ORDER_ID, originalGrossVnd: 120000, eligibleBaseVnd: 80000, subsidyVnd: 10000, customerDueVnd: 110000 },
    { invoiceId: OTHER_INVOICE, serviceOrderId: OTHER_ORDER, originalGrossVnd: 200000, eligibleBaseVnd: 120000, subsidyVnd: 10000, customerDueVnd: 190000 },
  ] };
  const groupQb = queryBuilder(group ? [groupPayment] : []);
  const intentQb = queryBuilder(group ? [intent] : invoicePresent ? [soloIntent] : []);
  const voucherQb = queryBuilder(group ? [voucherLink] : []);
  const invoice = invoicePresent ? {
    id: INVOICE_ID, serviceOrderId: ORDER_ID, laborTotal: '100000', partsTotal: '0', fixHomePartsTotal: '0', technicianPartsTotal: '0',
    technicianPartWarrantyFeeTotal: '0', shippingFee: '0', shippingPolicyVersion: 'LEGACY_100_0', customerShippingShare: null,
    technicianShippingShare: null, grandTotal: '100000', commissionBase: 'LABOR', commissionRateSnapshot: null,
    commissionAmount: null, paymentStatus: 'unpaid', issuedAt: new Date('2026-12-12T02:00:00Z'), paidAt: null,
  } : null;
  const dataSource = { query: vi.fn().mockResolvedValueOnce([access(initialPermissions)]).mockResolvedValueOnce([access(finalPermissions ?? ['order:read_related', 'invoice:read_related', 'support:read_all'], finalRole)]) };
  const platformDues = repo({ find: vi.fn(async (options: any) => platformDueRows.filter(row => row.serviceOrderId === options.where.serviceOrderId && row.invoiceId === options.where.invoiceId)) });
  const service = new FinanceTraceService(
    repo({ findOne: vi.fn().mockResolvedValue({ id: ORDER_ID, bookingId: 'booking', code: 'FH-TRACE', status: 'accepted', paymentStatus: 'unpaid' }) }) as any,
    repo({ findOne: vi.fn().mockResolvedValue({ id: 'booking', visitGroupId: group ? GROUP_ID : null }) }) as any,
    repo({ findOne: vi.fn().mockResolvedValue(invoice) }) as any,
    repo() as any,
    repo() as any,
    repo() as any,
    repo({ createQueryBuilder: vi.fn(() => intentQb.qb) }) as any,
    repo({ createQueryBuilder: vi.fn(() => groupQb.qb) }) as any,
    repo() as any,
    platformDues as any,
    repo(walletTransactions) as any,
    repo() as any,
    repo() as any,
    repo({ createQueryBuilder: vi.fn(() => voucherQb.qb) }) as any,
    repo() as any,
    dataSource as any,
  );
  return { service, dataSource, groupQb, intentQb, voucherQb, platformDues };
}

describe('FinanceTraceService', () => {
  it('L08: every technician wallet row carries its wallet, so rows of two wallets (a reassignment) are never summed as one', async () => {
    const tx = (id: string, walletId: string, type: string, before: number, after: number) => ({ id, walletId, type, amount: Math.abs(after - before), balanceBefore: before, balanceAfter: after, referenceType: 'SERVICE_ORDER', referenceId: ORDER_ID, createdAt: new Date('2026-12-12T03:00:00Z') });
    const claimId = '66666666-6666-4666-8666-666666666666';
    const query = vi.fn(async (sql: string) => {
      if (sql.includes('FROM warranty_claims')) return [{ id: claimId, status: 'resolved', handoverCount: 1, refundAmount: null }];
      if (sql.includes('FROM wallet_transactions')) return [{ id: 'w-tx', walletId: 'wallet-b', claimId, amount: '35000', balanceBefore: '500000', balanceAfter: '465000', key: 'WARRANTY_HANDOVER:x:1', createdAt: new Date('2026-12-13T03:00:00Z') }];
      return [];
    });
    const { service } = makeService({ walletTransactions: {
      find: vi.fn(async (options: any) => options.where?.referenceType === 'SERVICE_ORDER' ? [tx('a', 'wallet-a', 'PLATFORM_FEE', 300000, 280000), tx('b', 'wallet-b', 'ONLINE_EARNING', 100000, 180000)] : []),
      manager: { query, getRepository: () => ({ find: vi.fn().mockResolvedValue([]) }) },
    } });
    const result = await service.get(ORDER_ID, { id: 'manager', role: Role.SERVICE_MANAGER });
    expect(result.technicianWalletTransactions.map(row => [row.id, row.walletId, row.direction])).toEqual([['a', 'wallet-a', 'debit'], ['b', 'wallet-b', 'credit']]);
    expect(result.warranty.claims[0].walletTransactions[0]).toMatchObject({ id: 'w-tx', walletId: 'wallet-b', direction: 'debit' });
    expect(String(query.mock.calls.find(([sql]) => String(sql).includes("reference_type = 'WARRANTY_CLAIM'"))?.[0])).toContain('wallet_id AS "walletId"');
  });

  it('returns only the selected order and invoice allocation for group payment and cash intent', async () => {
    const { service, groupQb, intentQb, voucherQb } = makeService({ group: true });
    const result = await service.get(ORDER_ID, { id: 'manager', role: Role.SERVICE_MANAGER });

    expect(result.scope).toBe('VISIT_GROUP');
    expect(result.invoice?.commissionRateSnapshot).toBeNull();
    expect(result.invoice?.commissionAmount).toBeNull();
    expect(result.visitGroupPayment?.payments).toEqual([expect.objectContaining({ amount: 160000, selectedAllocation: expect.objectContaining({ invoiceId: INVOICE_ID, serviceOrderId: ORDER_ID, amount: 60000 }) })]);
    expect(result.cashIntents).toEqual([expect.objectContaining({ grossVnd: 70000, customerDueVnd: 60000, groupReceivedAmountVnd: 160000 })]);
    expect(result.voucherFunding.link).toEqual(expect.objectContaining({ invoiceId: INVOICE_ID, serviceOrderId: ORDER_ID, originalGrossVnd: 120000, subsidyVnd: 10000, customerDueVnd: 110000 }));
    expect(result.voucherFunding.link).not.toHaveProperty('eligibleBaseVnd', 200000);
    expect(JSON.stringify(result)).not.toContain(OTHER_ORDER);
    expect(JSON.stringify(result)).not.toContain(OTHER_INVOICE);
    expect(JSON.stringify(result)).not.toContain('idempotency');
    expect(JSON.stringify(result)).not.toContain('providerReference');
    expect(groupQb.calls.find(([method]) => method === 'andWhere')?.[1][1]).toEqual(expect.objectContaining({ allocation: JSON.stringify([{ serviceOrderId: ORDER_ID, invoiceId: INVOICE_ID }]) }));
    expect(intentQb.calls.find(([method]) => method === 'andWhere')?.[1][1]).toEqual(expect.objectContaining({ allocation: JSON.stringify([{ serviceOrderId: ORDER_ID, invoiceId: INVOICE_ID }]) }));
    expect(voucherQb.calls.find(([method]) => method === 'andWhere')?.[1][1]).toEqual(expect.objectContaining({ allocation: JSON.stringify([{ serviceOrderId: ORDER_ID, invoiceId: INVOICE_ID }]) }));
  });

  it('keeps absent invoice and snapshot facts null', async () => {
    const { service, intentQb, platformDues } = makeService({ invoicePresent: false, platformDueRows: [{ id: 'legacy-due', serviceOrderId: ORDER_ID, invoiceId: OTHER_INVOICE, dueAmount: 80000 }] });
    const result = await service.get(ORDER_ID, { id: 'manager', role: Role.SERVICE_MANAGER });
    expect(result.invoice).toBeNull();
    expect(result.paymentAttempts).toEqual([]);
    expect(result.cashIntents).toEqual([]);
    expect(result.dues.platformDues).toEqual([]);
    expect(intentQb.qb.where).not.toHaveBeenCalled();
    expect(platformDues.find).not.toHaveBeenCalled();
    expect(result.voucherFunding).toEqual({ available: false, link: null, entries: [] });
  });

  it('filters SOLO cash allocations before limiting so earlier mismatches cannot hide a later match', async () => {
    const { service, intentQb } = makeService();
    const candidates: any[] = Array.from({ length: 20 }, (_, index) => ({
      id: `mismatched-cash-intent-${index}`,
      allocations: [{ serviceOrderId: ORDER_ID, invoiceId: OTHER_INVOICE }],
    }));
    candidates.push({
      id: 'solo-cash-intent',
      scopeKind: 'SOLO', status: 'received', grossVnd: 120000, customerDueVnd: 100000,
      receivedAmountVnd: 100000, receivedAt: new Date('2026-12-12T03:00:00Z'), cashSettlementId: null, visitGroupPaymentId: null,
      allocations: [{ serviceOrderId: ORDER_ID, invoiceId: INVOICE_ID, originalGrossVnd: 120000, customerDueVnd: 100000 }],
    });
    intentQb.qb.getMany.mockImplementation(async () => {
      const allocationParams = intentQb.calls.find(([method]) => method === 'andWhere')?.[1][1] as { allocation?: string } | undefined;
      const allocation = allocationParams?.allocation ? JSON.parse(allocationParams.allocation)[0] : null;
      const matching = allocation
        ? candidates.filter(row => row.allocations.some(item => item.serviceOrderId === allocation.serviceOrderId && item.invoiceId === allocation.invoiceId))
        : candidates;
      return matching.slice(0, 20);
    });
    const result = await service.get(ORDER_ID, { id: 'manager', role: Role.SERVICE_MANAGER });

    expect(result.cashIntents).toEqual([expect.objectContaining({ id: 'solo-cash-intent', grossVnd: 120000, customerDueVnd: 100000 })]);
    expect(intentQb.calls.find(([method]) => method === 'where')?.[1]).toEqual(['ci.scopeKind = :scopeKind AND ci.scopeId = :scopeId', { scopeKind: 'SOLO', scopeId: ORDER_ID }]);
    expect(intentQb.calls.find(([method]) => method === 'andWhere')?.[1]).toEqual(['ci.allocations @> CAST(:allocation AS jsonb)', { allocation: JSON.stringify([{ serviceOrderId: ORDER_ID, invoiceId: INVOICE_ID }]) }]);
    expect(intentQb.calls.findIndex(([method]) => method === 'andWhere')).toBeLessThan(intentQb.calls.findIndex(([method]) => method === 'take'));
  });

  it('queries platform dues for the current invoice before applying the row limit', async () => {
    const mismatchedDue = { id: 'legacy-due', serviceOrderId: ORDER_ID, invoiceId: OTHER_INVOICE, dueAmount: 80000 };
    const { service, platformDues } = makeService({ platformDueRows: [mismatchedDue] });
    const result = await service.get(ORDER_ID, { id: 'manager', role: Role.SERVICE_MANAGER });

    expect(platformDues.find).toHaveBeenCalledWith(expect.objectContaining({ where: { serviceOrderId: ORDER_ID, invoiceId: INVOICE_ID }, take: 100 }));
    expect(result.dues.platformDues).toEqual([]);
  });

  it('rejects support details when support permission is revoked before response', async () => {
    const { service } = makeService({ finalPermissions: ['order:read_related', 'invoice:read_related'] });
    await expect(service.get(ORDER_ID, { id: 'manager', role: Role.SERVICE_MANAGER })).rejects.toMatchObject({ response: { code: 'RBAC_FORBIDDEN' } });
  });

  it('requires both order and invoice permissions even though route metadata is multi-name', async () => {
    const { service } = makeService({ initialPermissions: ['invoice:read_related'] });
    await expect(service.get(ORDER_ID, { id: 'manager', role: Role.SERVICE_MANAGER })).rejects.toMatchObject({ response: { code: 'RBAC_FORBIDDEN' } });
  });

  it.each(['order:read_related', 'invoice:read_related'])('rejects when %s is revoked after the read starts', async (revoked) => {
    const finalPermissions = ['order:read_related', 'invoice:read_related', 'support:read_all'].filter(permission => permission !== revoked);
    const { service, dataSource } = makeService({ finalPermissions });
    await expect(service.get(ORDER_ID, { id: 'manager', role: Role.SERVICE_MANAGER })).rejects.toMatchObject({ response: { code: 'RBAC_FORBIDDEN' } });
    expect(dataSource.query).toHaveBeenCalledTimes(2);
  });

  it('rejects a role change before returning the trace', async () => {
    const { service } = makeService({ finalRole: Role.ADMIN });
    await expect(service.get(ORDER_ID, { id: 'manager', role: Role.SERVICE_MANAGER })).rejects.toMatchObject({ response: { code: 'RBAC_FORBIDDEN' } });
  });

  describe('booking guarantee', () => {
    const CASE_ID = '77777777-7777-4777-8777-777777777777';
    const row = (extra: Record<string, unknown> = {}) => ({ id: 'g1', visitGroupId: null, status: 'RETAINED', amountVnd: 50000, technicianShareBps: 9000, releasedVnd: 0, appliedVnd: 0,
      appliedToOrderVnd: '0', retainedVnd: 50000, technicianShareVnd: 45000, platformShareVnd: 5000, reasonText: 'Báo giá đúng với thiết bị', supportCaseId: CASE_ID,
      heldAt: new Date('2026-12-27T02:00:00Z'), settledAt: new Date('2026-12-27T04:00:00Z'), ledger: [
        { id: 'c1', side: 'CUSTOMER', kind: 'HOLD', amount: 50000, at: '2026-12-27T02:00:00+00:00' },
        { id: 't1', side: 'TECHNICIAN', kind: 'COMPENSATION', amount: 45000, at: '2026-12-27T04:00:00+00:00' }], ...extra });
    const withGuarantee = (answer: () => unknown, options: Parameters<typeof makeService>[0] = {}) => {
      const query = vi.fn(async (sql: string, _params?: unknown[]) => (sql.includes('FROM booking_guarantees') ? answer() : []));
      const made = makeService({ invoicePresent: false, ...options, walletTransactions: { manager: { query, getRepository: () => ({ find: vi.fn().mockResolvedValue([]) }) } } });
      return { ...made, query, read: () => made.service.get(ORDER_ID, { id: 'manager', role: Role.SERVICE_MANAGER }) };
    };

    it('is told for a cancelled order without an invoice, with the figures and entries as stored', async () => {
      const { read, query } = withGuarantee(() => [row()]);
      const result = await read();
      expect(result.invoice).toBeNull();
      expect(result.guarantee).toEqual({ id: 'g1', scope: 'BOOKING', status: 'RETAINED', amountVnd: 50000, heldAt: '2026-12-27T02:00:00.000Z', settledAt: '2026-12-27T04:00:00.000Z',
        releasedVnd: 0, appliedVnd: 0, appliedToOrderVnd: 0, retainedVnd: 50000, technicianShareVnd: 45000, platformShareVnd: 5000, technicianShareBps: 9000,
        reasonText: 'Báo giá đúng với thiết bị', supportCaseId: CASE_ID, ledger: [
          { id: 'c1', side: 'CUSTOMER', kind: 'HOLD', amountVnd: 50000, createdAt: '2026-12-27T02:00:00.000Z' },
          { id: 't1', side: 'TECHNICIAN', kind: 'COMPENSATION', amountVnd: 45000, createdAt: '2026-12-27T04:00:00.000Z' }] });
      expect(result.dataAvailability.guaranteeAvailable).toBe(true);
      expect(query.mock.calls.find(([sql]) => sql.includes('FROM booking_guarantees'))?.[1]).toEqual(['booking', null, ORDER_ID]);
      for (const [sql] of query.mock.calls) expect(sql).not.toMatch(/\b(INSERT|UPDATE|DELETE)\b/i);
    });

    it('null means there is none; a read that failed leaves the field out and says so, and the rest still answers', async () => {
      const none = await withGuarantee(() => []).read();
      expect(none.guarantee).toBeNull();
      expect(none.dataAvailability.guaranteeAvailable).toBe(true);
      const failed = await withGuarantee(() => { throw new Error('connection lost'); }).read();
      expect(failed).not.toHaveProperty('guarantee');
      expect(failed.dataAvailability.guaranteeAvailable).toBe(false);
      expect(failed.orderId).toBe(ORDER_ID);
    });

    it('a visit reads its shared guarantee by the visit, never by the device', async () => {
      const { read, query } = withGuarantee(() => [row({ visitGroupId: GROUP_ID, status: 'APPLIED', retainedVnd: 0, appliedVnd: 50000, appliedToOrderVnd: '30000', technicianShareVnd: 0, platformShareVnd: 0, supportCaseId: null })], { group: true });
      expect((await read()).guarantee).toMatchObject({ scope: 'VISIT_GROUP', appliedVnd: 50000, appliedToOrderVnd: 30000 });
      expect(query.mock.calls.find(([sql]) => sql.includes('FROM booking_guarantees'))?.[1]).toEqual(['booking', GROUP_ID, ORDER_ID]);
    });

    it('names the case only to a manager who may read support cases, and shows nothing once access is revoked', async () => {
      const finance = ['order:read_related', 'invoice:read_related'];
      const plain = await withGuarantee(() => [row()], { initialPermissions: finance, finalPermissions: finance }).read();
      expect(plain.guarantee).toMatchObject({ retainedVnd: 50000, supportCaseId: null });
      await expect(withGuarantee(() => [row()], { finalPermissions: finance }).read()).rejects.toMatchObject({ response: { code: 'RBAC_FORBIDDEN' } });
    });

    it('an unknown state or a malformed figure is unknown, not zero', async () => {
      const { guarantee } = await withGuarantee(() => [row({ status: 'LATER', retainedVnd: 'x', heldAt: null, ledger: null })]).read();
      expect(guarantee).toMatchObject({ status: null, retainedVnd: null, heldAt: null, ledger: [] });
    });
  });
});
