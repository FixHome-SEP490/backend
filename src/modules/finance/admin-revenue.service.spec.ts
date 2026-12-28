import { BadRequestException } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import { AdminRevenueService, revenueRange } from './admin-revenue.service';

// 23/12/2026 10:00 in Vietnam.
const NOW = new Date('2026-12-23T03:00:00Z');

describe('Admin revenue period (PO 23/12/2026)', () => {
  it('defaults to this month in Vietnam so far', () => {
    expect(revenueRange({}, NOW)).toEqual({ from: '2026-12-01', to: '2026-12-23' });
    // 31/12 20:00 UTC is already 1 January in Vietnam.
    expect(revenueRange({}, new Date('2026-12-31T20:00:00Z'))).toEqual({ from: '2027-01-01', to: '2027-01-01' });
  });

  it('refuses a malformed, impossible, reversed or longer-than-a-year range', () => {
    for (const bad of [{ from: '2026-1-1' }, { from: '2026-02-30', to: '2026-03-01' }, { from: '2026-12-10', to: '2026-12-01' }, { from: '2025-01-01', to: '2026-12-23' }, { from: "2026-12-01'; DROP", to: '2026-12-02' }]) {
      expect(() => revenueRange(bad, NOW)).toThrow(BadRequestException);
    }
    expect(revenueRange({ from: '2026-01-01', to: '2026-12-31' }, NOW)).toEqual({ from: '2026-01-01', to: '2026-12-31' });
  });
});

describe('Admin revenue report', () => {
  const totals = { orders: 2, paid_orders: 1, order_value: '1150000', labor_total: '700000', parts_total: '400000', commission: '70000', parts_ops_fee: '6000', shipping_share: '10000', unpaid_platform_fee: '35000', unpaid_commission: '35000', unpaid_parts_ops_fee: '0', unpaid_orders: 1, voucher_subsidy: '40000' };
  const rows = [
    { order_id: 'o2', code: 'SO-2', completed_at: '2026-12-23T02:00:00Z', service_name: 'Máy giặt', customer_name: 'Khách', technician_name: 'Thợ', order_value: '750000', labor_total: '350000', parts_total: '400000', commission: '35000', parts_ops_fee: '6000', shipping_share: '10000', voucher_subsidy: '40000', paid: true },
    { order_id: 'o1', code: 'SO-1', completed_at: '2026-12-22T02:00:00Z', service_name: 'Tủ lạnh', customer_name: 'Khách', technician_name: 'Thợ', order_value: '400000', labor_total: '350000', parts_total: '0', commission: '35000', parts_ops_fee: '0', shipping_share: '0', voucher_subsidy: '0', paid: false },
  ];
  const trend = [{ day: '2026-12-22', orders: 1, order_value: '400000', platform_fee: '35000' }, { day: '2026-12-23', orders: 1, order_value: '750000', platform_fee: '41000' }];
  const query = vi.fn(async (sql: string) => (sql.includes('to_regclass') ? [{ ok: true }] : sql.includes('GROUP BY 1') ? trend : sql.includes('LIMIT $3') ? rows : [totals]));
  const service = new AdminRevenueService({ query } as never);

  it('uses one period for cards, trend and table, and the platform cut is commission plus the parts fee', async () => {
    const result = await service.report({ from: '2026-12-22', to: '2026-12-23', page: 1, pageSize: 20 }, NOW);
    // The voucher ledger check, then the three reads; the check is kept once the ledger is there.
    expect(query).toHaveBeenCalledTimes(4);
    expect(query.mock.calls.filter(([sql]) => String(sql).includes('voucher_funding_entries f'))).toHaveLength(3);
    for (const [sql, params] of (query.mock.calls as unknown as Array<[string, unknown[]]>).filter(([sql]) => !sql.includes('to_regclass'))) {
      expect(sql).toContain(`so.status = 'completed'`);
      expect(params.slice(0, 2)).toEqual(['2026-12-22', '2026-12-23']);
    }
    expect(result.meta.summary).toEqual({
      orders: 2, paidOrders: 1, orderValue: 1150000, laborTotal: 700000, partsTotal: 400000,
      commission: 70000, partsOpsFee: 6000, platformFee: 76000, technicianNet: 1014000, unpaidPlatformFee: 35000,
      unpaidCommission: 35000, unpaidPartsOpsFee: 0, unpaidOrders: 1, voucherSubsidy: 40000, platformProfit: 36000,
      guaranteePlatformShare: 0,
    });
    // The rows add up to the cards.
    expect(result.data.reduce((s, r) => s + r.platformFee, 0)).toBe(result.meta.summary.platformFee);
    expect(result.data.reduce((s, r) => s + r.orderValue, 0)).toBe(result.meta.summary.orderValue);
    expect(result.data.reduce((s, r) => s + r.technicianNet, 0)).toBe(result.meta.summary.technicianNet);
    expect(result.meta.trend.reduce((s, t) => s + t.platformFee, 0)).toBe(result.meta.summary.platformFee);
    // Bug 425: the voucher the platform paid for comes off its profit, never off the technician.
    expect(result.data.reduce((s, r) => s + r.platformProfit, 0)).toBe(result.meta.summary.platformProfit);
    expect(result.data[0]).toMatchObject({ code: 'SO-2', platformFee: 41000, voucherSubsidy: 40000, platformProfit: 1000, technicianNet: 350000 + 400000 - 41000 - 10000, paid: true });
  });

  it('inspection fee: adds only paid INSPECTION invoices of cancelled orders, on their payment day, and labels only those rows', async () => {
    query.mockClear();
    const result = await service.report({ from: '2026-12-22', to: '2026-12-23' }, NOW);
    for (const [sql] of query.mock.calls as unknown as Array<[string]>) {
      expect(sql).toMatch(/so\.status::text = 'cancelled' AND i\.kind = 'INSPECTION' AND LOWER\(i\.payment_status::text\) = 'paid'/);
      expect(sql).toContain('i.paid_at >= ($1::date)');
    }
    expect(result.data.every((row) => !('kind' in row))).toBe(true);
    const feeRow = { ...rows[1], order_id: 'o3', code: 'SO-3', invoice_kind: 'INSPECTION', order_value: '50000', labor_total: '50000', commission: '5000', paid: true };
    query.mockImplementationOnce(async () => [totals]).mockImplementationOnce(async () => trend).mockImplementationOnce(async () => [feeRow]);
    const withFee = await service.report({ from: '2026-12-22', to: '2026-12-23' }, NOW);
    expect(withFee.data[0]).toMatchObject({ code: 'SO-3', kind: 'INSPECTION', platformFee: 5000, technicianNet: 45000, paid: true });
  });

  it('bug 430: lists only the orders whose fees are not collected, and counts those for the pages', async () => {
    query.mockClear();
    const result = await service.report({ from: '2026-12-22', to: '2026-12-23', unpaid: true }, NOW);
    const listCall = (query.mock.calls as unknown as Array<[string]>).find(([sql]) => sql.includes('LIMIT $3'))!;
    expect(listCall[0]).toContain("AND NOT (CASE WHEN i.kind = 'INSPECTION'");
    expect(result.meta).toMatchObject({ total: 1, totalPages: 1, unpaidOnly: true });
    const all = await service.report({ from: '2026-12-22', to: '2026-12-23' }, NOW);
    const allList = (query.mock.calls as unknown as Array<[string]>).filter(([sql]) => sql.includes('LIMIT $3')).pop()!;
    expect(allList[0]).not.toContain('AND NOT (');
    expect(all.meta).toMatchObject({ total: 2, unpaidOnly: false });
  });

  it('reads no voucher ledger where the database has none (the voucher release is gated)', async () => {
    const bare = vi.fn(async (sql: string) => (sql.includes('to_regclass') ? [{ ok: false }] : sql.includes('GROUP BY 1') ? trend : sql.includes('LIMIT $3') ? rows : [totals]));
    await new AdminRevenueService({ query: bare } as never).report({ from: '2026-12-22', to: '2026-12-23' }, NOW);
    for (const [sql] of bare.mock.calls as unknown as Array<[string]>) expect(sql).not.toContain('voucher_funding_entries f');
    expect(bare.mock.calls.some(([sql]) => String(sql).includes('0 AS voucher_subsidy'))).toBe(true);
  });

  it('pages at most 500 rows', async () => {
    query.mockClear();
    const result = await service.report({ page: 3, pageSize: 99999 }, NOW);
    const listCall = (query.mock.calls as unknown as Array<[string, unknown[]]>).find(([sql]) => sql.includes('LIMIT $3'))!;
    expect(listCall[1].slice(2)).toEqual([500, 1000]);
    expect(result.meta).toMatchObject({ page: 3, limit: 500, from: '2026-12-01', to: '2026-12-23' });
  });
});
