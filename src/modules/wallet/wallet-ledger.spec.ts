import 'reflect-metadata';
import { describe, expect, it, vi } from 'vitest';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { PERMISSION_KEY } from '../../common/decorators';
import { ROLES_KEY } from '../../common/decorators/roles.decorator';
import { Role, WalletTransactionType, WithdrawalStatus } from '../../shared/enums';
import { QueryWalletLedgerSummaryDto, QueryWalletTransactionsDto } from './dto';
import { WalletTransaction } from './entities';
import { ServiceManagerWalletController } from './service-manager-wallet.controller';
import { TechnicianWalletController } from './technician-wallet.controller';
import {
  assertLedgerFilters,
  LEDGER_LINK_SQL,
  LEDGER_PERIOD_SQL,
  ledgerLink,
  ledgerLinkMeta,
  ledgerMovement,
  ledgerPeriod,
  ledgerVnd,
  type LedgerPeriodRow,
} from './wallet-ledger';
import { WalletService } from './wallet.service';

const WALLET = '11111111-1111-4111-8111-111111111111';
const TECH = '22222222-2222-4222-8222-222222222222';
const ORDER = '33333333-3333-4333-8333-333333333333';
const ACTOR = '44444444-4444-4444-8444-444444444444';
const LINK = { canLink: true };
const NO_LINK = { canLink: false };

function invalidProps<T extends object>(cls: new () => T, payload: Record<string, unknown>): string[] {
  return validateSync(plainToInstance(cls, payload) as object, { whitelist: true, forbidNonWhitelisted: true }).map((error) => error.property);
}

/** Records the conditions the service builds and renders them with $n placeholders, in first-use order like TypeORM. */
class FakeQueryBuilder {
  wheres: string[] = [];
  params: Record<string, unknown> = {};
  orders: string[] = [];
  selects: string[] = [];
  takeValue?: number;
  skipValue?: number;
  constructor(private readonly onMany: (qb: FakeQueryBuilder) => [unknown[], number], private readonly onRaw: (qb: FakeQueryBuilder) => unknown) {}
  where(sql: string, params: Record<string, unknown> = {}) { this.wheres = [sql]; Object.assign(this.params, params); return this; }
  andWhere(sql: string, params: Record<string, unknown> = {}) { this.wheres.push(sql); Object.assign(this.params, params); return this; }
  orderBy(column: string, direction: string) { this.orders = [`${column} ${direction}`]; return this; }
  addOrderBy(column: string, direction: string) { this.orders.push(`${column} ${direction}`); return this; }
  skip(value: number) { this.skipValue = value; return this; }
  take(value: number) { this.takeValue = value; return this; }
  select(expression: string, alias: string) { this.selects = [`${expression} AS ${alias}`]; return this; }
  addSelect(expression: string, alias: string) { this.selects.push(`${expression} AS ${alias}`); return this; }
  getQueryAndParameters(): [string, unknown[]] {
    const names: string[] = [];
    const raw = `SELECT ${this.selects.join(', ') || 'tx.*'} FROM wallet_transactions tx WHERE ${this.wheres.join(' AND ')}${this.orders.length ? ` ORDER BY ${this.orders.join(', ')}` : ''}`;
    const sql = raw.replace(/(?<!:):(\w+)/g, (_match, name: string) => {
      if (!names.includes(name)) names.push(name);
      return `$${names.indexOf(name) + 1}`;
    });
    return [sql, names.map((name) => this.params[name])];
  }
  async getManyAndCount() { return this.onMany(this); }
  async getRawOne() { return this.onRaw(this); }
}

type Captured = { sql: string; params: unknown[]; take?: number; skip?: number };

function harness(options: {
  rows?: Partial<WalletTransaction>[];
  total?: number;
  links?: Record<string, unknown>[];
  linkFails?: boolean;
  listFails?: boolean;
  period?: Partial<LedgerPeriodRow>;
  subset?: Record<string, unknown>;
  transactionFails?: boolean;
  viewerRows?: Record<string, unknown>[];
  viewerFails?: boolean;
} = {}) {
  const captured: Captured[] = [];
  const rawCalls: Captured[] = [];
  const builder = () => new FakeQueryBuilder((qb) => {
    const [sql, params] = qb.getQueryAndParameters();
    captured.push({ sql, params, take: qb.takeValue, skip: qb.skipValue });
    if (options.listFails) throw new Error('db down');
    return [options.rows ?? [], options.total ?? (options.rows ?? []).length];
  }, (qb) => {
    const [sql, params] = qb.getQueryAndParameters();
    rawCalls.push({ sql, params });
    return options.subset ?? { count: 0, credits: '0', debits: '0' };
  });
  const query = vi.fn(async (sql: string, params: unknown[]) => {
    if (sql.includes('permission_overrides')) {
      if (options.viewerFails) throw new Error('db down');
      return options.viewerRows ?? [];
    }
    if (sql.includes('LEFT JOIN warranty_claims wc')) {
      if (options.linkFails) throw new Error('db down');
      return options.links ?? [];
    }
    rawCalls.push({ sql, params });
    return [{
      balance: '465000', asOf: new Date('2026-12-23T08:00:00.000Z'), sumAll: '265000', sumSinceFrom: '-35000', sumSinceTo: '0',
      count: 4, credits: '315000', debits: '350000', brokenRows: 0, ...options.period,
    }];
  });
  const manager = { query, getRepository: vi.fn(() => ({ createQueryBuilder: builder })) };
  const dataSource = {
    query,
    transaction: vi.fn(async (isolation: string, work: (m: unknown) => Promise<unknown>) => {
      if (options.transactionFails) throw new Error('could not serialize access');
      return work(manager);
    }),
  };
  const txRepo = { createQueryBuilder: vi.fn(builder) };
  const service = new WalletService({} as never, txRepo as never, {} as never, {} as never, dataSource as never, {} as never, {} as never);
  return { service, captured, rawCalls, dataSource, query };
}

const row = (over: Partial<WalletTransaction> = {}) => ({
  id: 'aaaaaaaa-0000-4000-8000-000000000001', walletId: WALLET, type: WalletTransactionType.ADJUSTMENT, amount: 35000,
  balanceBefore: 500000, balanceAfter: 465000, referenceType: 'WARRANTY_CLAIM', referenceId: 'claim-1', idempotencyKey: 'k',
  description: 'Rút về STK 0123456789', createdAt: new Date('2026-12-20T03:00:00.000Z'), ...over,
}) as WalletTransaction;

describe('L08 wallet ledger: list filters and order', () => {
  it('sorts newest first with the id as tie-break, scoped to the wallet', async () => {
    const { service, captured } = harness();
    await service.listTransactions(WALLET, { page: 2, limit: 10 });
    const { sql, params, take, skip } = captured[0];
    expect(sql).toContain('ORDER BY tx.createdAt DESC, tx.id DESC');
    expect(sql).toContain('tx.wallet_id = $1');
    expect(params[0]).toBe(WALLET);
    expect([take, skip]).toEqual([10, 10]);
  });

  it('bounds the period as [dateFrom, dateTo) and refuses an empty one before any query', async () => {
    const { service, captured } = harness();
    await service.listTransactions(WALLET, { dateFrom: '2026-11-30T17:00:00.000Z', dateTo: '2026-12-31T17:00:00.000Z' });
    expect(captured[0].sql).toContain('tx.created_at >= $2');
    expect(captured[0].sql).toContain('tx.created_at < $3');

    const refused = harness();
    for (const filters of [
      { dateFrom: '2026-12-31T17:00:00.000Z', dateTo: '2026-12-31T17:00:00.000Z' },
      { dateFrom: '2026-12-31T17:00:00.000Z', dateTo: '2026-12-01T17:00:00.000Z' },
      { serviceOrderId: ORDER, orderCode: 'FH-1' },
      { referenceId: 'x' },
      { referenceType: 'NONE' as const, referenceId: 'x' },
    ]) {
      await expect(refused.service.listTransactions(WALLET, filters, LINK)).rejects.toMatchObject({ status: 400 });
    }
    expect(refused.captured).toHaveLength(0);
  });

  it('review L08: bounds are one UTC instant on both sides; unreadable ISO forms are 400; ids match whatever their case', async () => {
    const { service, captured } = harness();
    await service.listTransactions(WALLET, { dateFrom: '2026-12-01T00:00:00+07:00', dateTo: '2026-12-02T00:00:00+07:00' });
    expect(captured[0].params).toEqual([WALLET, '2026-11-30T17:00:00.000Z', '2026-12-01T17:00:00.000Z']);
    const summary = harness();
    const result = await summary.service.getLedgerSummary(WALLET, TECH, { dateFrom: '2026-12-01T00:00:00+07:00' }, NO_LINK);
    expect(summary.rawCalls[0].params).toEqual([WALLET, '2026-11-30T17:00:00.000Z', null]);
    expect(result.period.dateFrom).toBe('2026-11-30T17:00:00.000Z');

    const refused = harness();
    // Review L08 (L1): a date alone (read as UTC) or a time without an offset (read in the server zone) is refused too.
    for (const bad of ['2026-W49-1', '2026-335', '2026-12-01', '2026-12-01T00:00:00', '2026-12-01 00:00:00+07:00']) {
      await expect(refused.service.listTransactions(WALLET, { dateFrom: bad })).rejects.toMatchObject({ status: 400 });
      await expect(refused.service.getLedgerSummary(WALLET, TECH, { dateTo: bad }, NO_LINK)).rejects.toMatchObject({ status: 400 });
    }
    expect(refused.captured).toHaveLength(0);
    expect(refused.rawCalls).toHaveLength(0);

    const upper = harness();
    await upper.service.listTransactions(WALLET, { serviceOrderId: ORDER.toUpperCase() }, LINK);
    await upper.service.listTransactions(WALLET, { referenceType: 'WITHDRAWAL_REQUEST', referenceId: ORDER.toUpperCase() });
    await upper.service.listTransactions(WALLET, { referenceType: 'UAT_FIXTURE', referenceId: 'Fixture-A' });
    expect(upper.captured[0].params).toContain(ORDER);
    expect(upper.captured[1].params).toContain(ORDER);
    expect(upper.captured[2].params).toContain('Fixture-A');
  });

  it('F6: the order filter follows the real links by reference type, compared as text, never the description', async () => {
    const { service, captured } = harness();
    await service.listTransactions(WALLET, { serviceOrderId: ORDER }, LINK);
    const { sql, params } = captured[0];
    expect(sql).toContain("tx.reference_type = 'SERVICE_ORDER' AND tx.reference_id = $2");
    // Review L08 (M3): the claims of the order are read once, never one subquery per ledger row.
    expect(sql).toContain('tx.reference_id IN (\n      SELECT lwc.id::text FROM warranty_claims lwc WHERE lwc.service_order_id = CAST($2 AS uuid))');
    expect(sql).toContain('lve.wallet_transaction_id = tx.id');
    // Review L08 (M1): the subsidy reversal of a voucher refund belongs to the order too, so its net is not overstated.
    expect(sql).toContain("tx.reference_type IN ('VOUCHER_FUNDING', 'VOUCHER_REFUND')");
    expect(sql).toContain("tx.reference_type = 'VOUCHER_REFUND' AND lve.kind = 'SUBSIDY_REVERSAL'");
    // What a guarantee paid or compensated is part of the order: by the invoice in its key, or by the case that kept it.
    expect(sql).toContain("SELECT 'GUARANTEE_CASH_CREDIT:' || tx.reference_id || ':' || lgi.id::text FROM invoices lgi WHERE lgi.service_order_id = CAST($2 AS uuid)");
    expect(sql).toContain('JOIN support_cases lgc ON lgc.id = lg.support_case_id WHERE lgc.service_order_id = CAST($2 AS uuid)');
    expect(sql).not.toMatch(/LIKE|description/i);
    expect(params).toContain(ORDER);

    const byCode = harness();
    await byCode.service.listTransactions(WALLET, { orderCode: '  FH-20261220-AB ' }, LINK);
    expect(byCode.captured[0].sql).toContain('IN (SELECT lso.id::text FROM service_orders lso WHERE lso.code IN ($2, $3))');
    expect(byCode.captured[0].sql).toContain('lwc.service_order_id IN (SELECT lso.id FROM service_orders lso WHERE lso.code IN ($2, $3))');
    expect(byCode.captured[0].params).toContain('FH-20261220-AB');
    // FH-06: typed in small letters it is still that order.
    const small = harness();
    await small.service.listTransactions(WALLET, { orderCode: 'fh-20261220-ab' }, LINK);
    expect(small.captured[0].params).toContain('FH-20261220-AB');
  });

  it('F7: refuses the order filter (403) to an account without both codes, before reading any row', async () => {
    const { service, captured } = harness();
    await expect(service.listTransactions(WALLET, { serviceOrderId: ORDER }, NO_LINK)).rejects.toMatchObject({ status: 403 });
    await expect(service.listTransactions(WALLET, { orderCode: 'FH-1' })).rejects.toMatchObject({ status: 403 });
    expect(captured).toHaveLength(0);
  });

  it('referenceType NONE matches rows with no reference; a reference is matched whole', async () => {
    const none = harness();
    await none.service.listTransactions(WALLET, { referenceType: 'NONE' });
    expect(none.captured[0].sql).toContain('tx.reference_type IS NULL');
    const exact = harness();
    await exact.service.listTransactions(WALLET, { referenceType: 'WITHDRAWAL_REQUEST', referenceId: ' w-1 ' });
    expect(exact.captured[0].sql).toContain('tx.reference_type = $2');
    expect(exact.captured[0].sql).toContain('tx.reference_id = $3');
    expect(exact.captured[0].params).toEqual([WALLET, 'WITHDRAWAL_REQUEST', 'w-1']);
  });

  it('adds the signed movement and the link to every row and keeps masking account numbers', async () => {
    const rows = [row(), row({ id: 'aaaaaaaa-0000-4000-8000-000000000002', type: WalletTransactionType.TOP_UP, referenceType: 'TOP_UP', balanceBefore: 0, balanceAfter: 200000, amount: 200000 })];
    const { service, query } = harness({ rows, links: [{ id: rows[0].id, serviceOrderId: ORDER, serviceOrderCode: 'FH-9', warrantyClaimId: 'claim-1', withdrawalRequestId: null, withdrawalStatus: null, voucherEntryKind: null }] });
    const result = await service.listTransactions(WALLET, {}, LINK);
    expect(result.linksAvailable).toBe(true);
    expect(result.data[0]).toMatchObject({ direction: 'debit', signedAmount: -35000, link: { source: 'WARRANTY_CLAIM', serviceOrderId: ORDER, serviceOrderCode: 'FH-9', warrantyClaimId: 'claim-1' } });
    expect(result.data[1]).toMatchObject({ direction: 'credit', signedAmount: 200000, link: { source: 'TOP_UP', serviceOrderId: null, withdrawalRequestId: null } });
    expect(result.data[0].description).not.toContain('0123456789');
    const linkCall = query.mock.calls.find(([sql]) => String(sql).includes('LEFT JOIN warranty_claims wc'));
    expect(linkCall?.[1]).toEqual([WALLET, rows.map((r) => r.id)]);
  });

  it('a link read failure is 503, never rows without links', async () => {
    const { service } = harness({ rows: [row()], linkFails: true });
    await expect(service.listTransactions(WALLET, {}, LINK)).rejects.toMatchObject({ status: 503 });
  });

  it('review L08: a page the database could not read is 503 too, never a 500', async () => {
    const { service } = harness({ listFails: true });
    await expect(service.listTransactions(WALLET, {}, LINK)).rejects.toMatchObject({ status: 503 });
  });

  it('review L08 (M2): the links join by primary key: a reference id is cast only after it reads as a UUID', () => {
    expect(LEDGER_LINK_SQL).not.toMatch(/\.id::text = /);
    expect(LEDGER_LINK_SQL).toContain("wc.id = (CASE WHEN tx.reference_id ~* '^[0-9a-f]{8}-");
    expect(LEDGER_LINK_SQL).toContain('wr.id = (CASE WHEN tx.reference_id ~*');
    expect(LEDGER_LINK_SQL).toContain("WHEN 'VOUCHER_REFUND' THEN i.service_order_id");
    expect(LEDGER_LINK_SQL).toContain("tx.reference_type = 'VOUCHER_REFUND' AND e.kind = 'SUBSIDY_REVERSAL'");
  });

  it('review L08 (L2): asOf is rounded up to the millisecond, so dateTo = asOf keeps every row read', () => {
    expect(LEDGER_PERIOD_SQL).toContain("date_trunc('milliseconds', now()) + CASE WHEN now() = date_trunc('milliseconds', now()) THEN interval '0' ELSE interval '1 millisecond' END AS \"asOf\"");
  });
});

describe('L08 wallet ledger: links (F6, F7)', () => {
  const linkRow = { id: 'r', serviceOrderId: ORDER, serviceOrderCode: 'FH-9', warrantyClaimId: 'c', withdrawalRequestId: 'w', withdrawalStatus: 'PROCESSING', voucherEntryKind: 'CASH_TECH_CREDIT' };

  it('links the order only for SERVICE_ORDER, WARRANTY_CLAIM, VOUCHER_FUNDING, VOUCHER_REFUND and BOOKING_GUARANTEE, and only with both codes', () => {
    for (const source of ['SERVICE_ORDER', 'WARRANTY_CLAIM', 'VOUCHER_FUNDING', 'VOUCHER_REFUND', 'BOOKING_GUARANTEE']) {
      expect(ledgerLink(source, linkRow, LINK)).toMatchObject({ source, serviceOrderId: ORDER, serviceOrderCode: 'FH-9' });
      expect(ledgerLink(source, linkRow, NO_LINK)).toMatchObject({ source, serviceOrderId: null, serviceOrderCode: null, warrantyClaimId: null });
    }
    for (const source of ['TOP_UP', 'ADMIN_ADJUSTMENT', 'UAT_FIXTURE', 'WITHDRAWAL_REQUEST']) {
      expect(ledgerLink(source, linkRow, LINK)).toMatchObject({ serviceOrderId: null, serviceOrderCode: null, warrantyClaimId: null });
    }
    expect(ledgerLink('VOUCHER_FUNDING', linkRow, LINK).voucherEntryKind).toBe('CASH_TECH_CREDIT');
    expect(ledgerLink('VOUCHER_REFUND', { ...linkRow, voucherEntryKind: 'SUBSIDY_REVERSAL' }, LINK).voucherEntryKind).toBe('SUBSIDY_REVERSAL');
    expect(ledgerLink('TOP_UP', linkRow, LINK).voucherEntryKind).toBeNull();
    expect(ledgerLink(null, linkRow, LINK).source).toBe('UNKNOWN');
    expect(ledgerLink('SOMETHING_NEW', linkRow, LINK).source).toBe('UNKNOWN');
  });

  it('SM-05: the technician\'s share of a kept guarantee names the reason and the case, no other row does', () => {
    const kept = { ...linkRow, guaranteeReason: 'Báo giá đúng', guaranteeCaseId: 's1' };
    expect(ledgerLink('BOOKING_GUARANTEE', kept, LINK)).toMatchObject({ serviceOrderCode: 'FH-9', guaranteeReason: 'Báo giá đúng', guaranteeCaseId: 's1' });
    expect(ledgerLink('BOOKING_GUARANTEE', kept, NO_LINK)).toMatchObject({ guaranteeReason: null, guaranteeCaseId: null });
    expect(ledgerLink('SERVICE_ORDER', kept, LINK)).toMatchObject({ guaranteeReason: null, guaranteeCaseId: null });
  });

  it('a withdrawal row carries its request and status (shown without the order codes); an unresolved reference stays null', () => {
    expect(ledgerLink('WITHDRAWAL_REQUEST', linkRow, NO_LINK)).toMatchObject({ withdrawalRequestId: 'w', withdrawalStatus: WithdrawalStatus.PROCESSING });
    expect(ledgerLink('WITHDRAWAL_REQUEST', { ...linkRow, withdrawalStatus: 'WEIRD' }, LINK).withdrawalStatus).toBeNull();
    expect(ledgerLink('WARRANTY_CLAIM', undefined, LINK)).toMatchObject({ serviceOrderId: null, warrantyClaimId: null });
  });

  it('the movement sign comes from the balances, never from the type', () => {
    expect(ledgerMovement(500000, 465000)).toEqual({ direction: 'debit', signedAmount: -35000 });
    expect(ledgerMovement('100', '250')).toEqual({ direction: 'credit', signedAmount: 150 });
    expect(ledgerMovement(5, 5)).toEqual({ direction: null, signedAmount: 0 });
    expect(ledgerMovement('x', 5)).toEqual({ direction: null, signedAmount: null });
  });
});

describe('L08 wallet ledger: summary', () => {
  it('works opening and closing back from the balance so opening + credits − debits = closing', () => {
    const period = ledgerPeriod({
      balance: '465000', asOf: '2026-12-23T08:00:00.000Z', sumAll: '265000', sumSinceFrom: '-35000', sumSinceTo: '0',
      count: 4, credits: '315000', debits: '350000', brokenRows: 0,
    }, { dateFrom: '2026-11-30T17:00:00.000Z', dateTo: '2026-12-31T17:00:00.000Z' });
    expect(period.period).toMatchObject({ openingBalance: 500000, credits: 315000, debits: 350000, net: -35000, closingBalance: 465000, count: 4 });
    expect(period.period.openingBalance! + period.period.credits! - period.period.debits!).toBe(period.period.closingBalance);
    expect(period.balanceBeforeLedger).toBe(200000);
    expect(period.integrity).toBe('OK');
  });

  it('with no bounds: opening is the balance before the first row (legacy wallets start above 0), closing is the balance', () => {
    const period = ledgerPeriod({ balance: '200000', asOf: new Date(), sumAll: '0', sumSinceFrom: '0', sumSinceTo: '0', count: 0, credits: '0', debits: '0', brokenRows: 0 }, {});
    expect(period.period).toMatchObject({ openingBalance: 200000, closingBalance: 200000, count: 0, dateFrom: null, dateTo: null });
  });

  it('F8: a really broken row makes opening/closing null; credits and debits stay; unknown sums are null, never 0', () => {
    const broken = ledgerPeriod({ balance: '465000', asOf: new Date(), sumAll: '1', sumSinceFrom: '1', sumSinceTo: '0', count: 1, credits: '10', debits: '0', brokenRows: 2 }, {});
    expect(broken).toMatchObject({ integrity: 'LEDGER_INCONSISTENT', inconsistentRows: 2, balanceBeforeLedger: null });
    expect(broken.period).toMatchObject({ openingBalance: null, closingBalance: null, credits: 10, debits: 0 });
    const unsafe = ledgerPeriod({ balance: '465000', asOf: new Date(), sumAll: '99999999999999999999', sumSinceFrom: '0', sumSinceTo: '0', count: 1, credits: 'NaN', debits: '0', brokenRows: 0 }, {});
    expect(unsafe.period).toMatchObject({ openingBalance: null, credits: null, net: null });
    expect([ledgerVnd('12'), ledgerVnd('-5'), ledgerVnd('1.5'), ledgerVnd(null), ledgerVnd('9007199254740993')]).toEqual([12, -5, null, null, null]);
  });

  it('F8: the integrity check is per row (amount > 0, |after − before| = amount, direction matches the type), not a chain', () => {
    expect(LEDGER_PERIOD_SQL).toContain('t.amount > 0 AND abs(t.d) = t.amount');
    expect(LEDGER_PERIOD_SQL).toMatch(/WHEN t\.type IN \('TOP_UP', 'ONLINE_EARNING', 'WITHDRAW_REFUND', 'guarantee_compensation'\) THEN t\.d > 0/);
    expect(LEDGER_PERIOD_SQL).toMatch(/WHEN t\.type IN \('WITHDRAW', 'PLATFORM_FEE'\) THEN t\.d < 0/);
    expect(LEDGER_PERIOD_SQL).not.toMatch(/ORDER BY|LAG\(|LEAD\(/);
  });

  it('reads the period and the subset in one REPEATABLE READ snapshot, the subset with the list filter', async () => {
    const { service, dataSource, rawCalls } = harness({ subset: { count: 2, credits: '0', debits: '70000' } });
    const summary = await service.getLedgerSummary(WALLET, TECH, { type: WalletTransactionType.PLATFORM_FEE, dateFrom: '2026-11-30T17:00:00.000Z' }, NO_LINK);
    expect(dataSource.transaction.mock.calls[0][0]).toBe('REPEATABLE READ');
    expect(rawCalls[0].params).toEqual([WALLET, '2026-11-30T17:00:00.000Z', null]);
    expect(rawCalls[1].sql).toContain('tx.type = $2');
    expect(rawCalls[1].sql).toContain('tx.created_at >= $3');
    expect(summary).toMatchObject({ walletId: WALLET, technicianId: TECH, currentBalance: 465000, asOf: '2026-12-23T08:00:00.000Z' });
    expect(summary.filtered).toEqual({ filters: { type: 'PLATFORM_FEE', serviceOrderId: null, orderCode: null, referenceType: null, referenceId: null }, count: 2, credits: 0, debits: 70000, net: -70000 });
    // The subset never changes the period figures.
    expect(summary.period).toMatchObject({ openingBalance: 500000, credits: 315000, debits: 350000 });
  });

  it('filtered is null with no type/order/reference filter; a database failure is 503', async () => {
    const plain = harness();
    expect((await plain.service.getLedgerSummary(WALLET, TECH, {}, NO_LINK)).filtered).toBeNull();
    expect(plain.rawCalls).toHaveLength(1);
    const failing = harness({ transactionFails: true });
    await expect(failing.service.getLedgerSummary(WALLET, TECH, {}, NO_LINK)).rejects.toMatchObject({ status: 503 });
    await expect(failing.service.getLedgerSummary(WALLET, TECH, { orderCode: 'FH-1' }, NO_LINK)).rejects.toMatchObject({ status: 403 });
  });
});

describe('L08 wallet ledger: who may link (F7, read fresh)', () => {
  it('needs both codes from the role, with a service manager\'s own overrides applied', async () => {
    const both = harness({ viewerRows: [{ role: 'service_manager', permissions: ['order:read_related', 'invoice:read_related'], permissionOverrides: null }] });
    expect(await both.service.ledgerViewer(ACTOR)).toEqual({ canLink: true, missing: [] });
    const one = harness({ viewerRows: [{ role: 'admin', permissions: ['order:read_related'], permissionOverrides: null }] });
    expect(await one.service.ledgerViewer(ACTOR)).toEqual({ canLink: false, missing: ['invoice:read_related'] });
    const gone = harness({ viewerRows: [] });
    expect(await gone.service.ledgerViewer(ACTOR)).toEqual({ canLink: false });
    const failing = harness({ viewerFails: true });
    await expect(failing.service.ledgerViewer(ACTOR)).rejects.toMatchObject({ status: 503 });
    const params = both.query.mock.calls[0][1] as unknown[];
    expect(params).toEqual([ACTOR, ['order:read_related', 'invoice:read_related'], 'active']);
  });
});

describe('L08 wallet ledger: query contract', () => {
  it('accepts the new filters and refuses bad dates, ids, types and extra fields', () => {
    expect(invalidProps(QueryWalletTransactionsDto, {
      dateFrom: '2026-11-30T17:00:00.000Z', dateTo: '2026-12-31T17:00:00.000Z', serviceOrderId: ORDER,
      referenceType: 'VOUCHER_FUNDING', referenceId: 'abc', type: 'ADJUSTMENT', page: '1', limit: '20',
    })).toEqual([]);
    expect(invalidProps(QueryWalletTransactionsDto, { dateFrom: '2026-11-31' })).toContain('dateFrom');
    expect(invalidProps(QueryWalletTransactionsDto, { dateTo: 'yesterday' })).toContain('dateTo');
    expect(invalidProps(QueryWalletTransactionsDto, { serviceOrderId: 'FH-1' })).toContain('serviceOrderId');
    expect(invalidProps(QueryWalletTransactionsDto, { referenceType: 'PAYMENT' })).toContain('referenceType');
    expect(invalidProps(QueryWalletTransactionsDto, { orderCode: 'x'.repeat(41) })).toContain('orderCode');
    expect(invalidProps(QueryWalletTransactionsDto, { referenceId: 'a\u0000b' })).toContain('referenceId');
    expect(invalidProps(QueryWalletTransactionsDto, { search: '0901' })).toContain('search');
    expect(invalidProps(QueryWalletLedgerSummaryDto, { page: 1 })).toContain('page');
    expect(invalidProps(QueryWalletLedgerSummaryDto, { referenceType: 'NONE', dateFrom: '2026-12-01T00:00:00+07:00' })).toEqual([]);
  });

  it('assertLedgerFilters is the only place the combination rules live', () => {
    expect(() => assertLedgerFilters({ dateFrom: '2026-12-02T00:00:00Z', dateTo: '2026-12-01T00:00:00Z' })).toThrow();
    expect(() => assertLedgerFilters({ dateFrom: '2026-12-01T00:00:00Z', dateTo: '2026-12-02T00:00:00Z', referenceType: 'TOP_UP', referenceId: 'x' })).not.toThrow();
  });
});

describe('L08 wallet ledger: endpoints', () => {
  it('SM/Admin summary checks the id is a technician first and reads the actor fresh', async () => {
    const calls: string[] = [];
    const walletService = {
      getTechnicianWalletSummary: vi.fn(async () => { calls.push('technician'); return { id: WALLET }; }),
      ledgerViewer: vi.fn(async () => { calls.push('viewer'); return LINK; }),
      getLedgerSummary: vi.fn(async () => { calls.push('summary'); return { walletId: WALLET }; }),
    };
    const controller = new ServiceManagerWalletController(walletService as never, {} as never, {} as never);
    const result = await controller.getWalletLedgerSummary(TECH, { referenceType: 'NONE' }, { id: ACTOR });
    expect(result).toEqual({ data: { walletId: WALLET } });
    expect(calls).toEqual(['technician', 'viewer', 'summary']);
    expect(walletService.ledgerViewer).toHaveBeenCalledWith(ACTOR);
    expect(walletService.getLedgerSummary).toHaveBeenCalledWith(WALLET, TECH, { referenceType: 'NONE' }, LINK);

    const customer = { ...walletService, getTechnicianWalletSummary: vi.fn(async () => { throw Object.assign(new Error('Không tìm thấy kỹ thuật viên'), { status: 404 }); }), getLedgerSummary: vi.fn() };
    const refused = new ServiceManagerWalletController(customer as never, {} as never, {} as never);
    await expect(refused.getWalletLedgerSummary(TECH, {}, { id: ACTOR })).rejects.toMatchObject({ status: 404 });
    expect(customer.getLedgerSummary).not.toHaveBeenCalled();

    const roles = Reflect.getMetadata(ROLES_KEY, ServiceManagerWalletController) as Role[];
    expect(roles).toEqual([Role.SERVICE_MANAGER, Role.ADMIN]);
    expect(Reflect.getMetadata(PERMISSION_KEY, ServiceManagerWalletController.prototype.getWalletLedgerSummary)).toBeUndefined();
  });

  it('SM/Admin list passes the fresh viewer and reports whether links are shown', async () => {
    const walletService = {
      getTechnicianWalletSummary: vi.fn(async () => ({ id: WALLET })),
      ledgerViewer: vi.fn(async () => NO_LINK),
      listTransactions: vi.fn(async () => ({ data: [], total: 57, linksAvailable: false })),
    };
    const controller = new ServiceManagerWalletController(walletService as never, {} as never, {} as never);
    const result = await controller.getWalletTransactions(TECH, { page: 1, limit: 20 }, { id: ACTOR });
    expect(walletService.listTransactions).toHaveBeenCalledWith(WALLET, { page: 1, limit: 20 }, NO_LINK);
    expect(result.meta).toEqual({ page: 1, limit: 20, total: 57, totalPages: 3, linksAvailable: false,
      linksMissingPermissions: ['order:read_related', 'invoice:read_related'], linksUnavailableReason: expect.stringContaining('xem đơn và xem hoá đơn') });
    // FH-06: only what this account lacks is named; nothing is said when links work.
    expect(ledgerLinkMeta({ canLink: false, missing: ['invoice:read_related'] })).toMatchObject({ linksMissingPermissions: ['invoice:read_related'],
      linksUnavailableReason: expect.not.stringContaining('xem đơn và') });
    expect(ledgerLinkMeta({ canLink: true })).toEqual({ linksAvailable: true, linksUnavailableReason: null, linksMissingPermissions: [] });
  });

  it('a technician only ever reads the wallet of the signed-in account', async () => {
    const walletService = {
      getWalletSummary: vi.fn(async () => ({ id: WALLET })),
      ledgerViewer: vi.fn(async () => LINK),
      listTransactions: vi.fn(async () => ({ data: [], total: 0, linksAvailable: true })),
      getLedgerSummary: vi.fn(async () => ({ walletId: WALLET })),
    };
    const controller = new TechnicianWalletController(walletService as never, {} as never, {} as never);
    await controller.getMyLedgerSummary({ id: TECH } as never, { dateFrom: '2026-12-01T00:00:00Z' });
    await controller.getMyTransactions({ id: TECH } as never, { serviceOrderId: ORDER });
    expect(walletService.getWalletSummary.mock.calls).toEqual([[TECH], [TECH]]);
    expect(walletService.getLedgerSummary).toHaveBeenCalledWith(WALLET, TECH, { dateFrom: '2026-12-01T00:00:00Z' }, LINK);
    expect(walletService.listTransactions).toHaveBeenCalledWith(WALLET, { serviceOrderId: ORDER }, LINK);
  });
});
