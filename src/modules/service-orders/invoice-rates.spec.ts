import { describe, expect, it, vi } from 'vitest';
import { invoiceNetPreview, invoiceRates } from './service-orders.service';

const config = (values: Record<string, number>) => vi.fn(async (key: string, fallback: number) => values[key] ?? fallback);

describe('invoiceRates (bugs 467, 468; PO 30/12/2026)', () => {
  it('reads both rates from the configuration at the first issue, the parts rate even with no parts yet', async () => {
    const read = config({ 'commission.rate_bps': 1000, 'parts.warranty_ops_fee_bps': 150 });
    expect(await invoiceRates(undefined, read)).toEqual({ commissionRate: 0.1, partsWarrantyOpsRate: 0.015 });
  });

  it('a reissue keeps the rates of the invoice it replaces, whatever an admin set since', async () => {
    const read = config({ 'commission.rate_bps': 1500, 'parts.warranty_ops_fee_bps': 300 });
    const reissue = { commissionRateSnapshot: '0.1000' as unknown as number, partsWarrantyOpsRateSnapshot: '0.0150' as unknown as number, technicianPartsTotal: 0 };
    expect(await invoiceRates(reissue, read)).toEqual({ commissionRate: 0.1, partsWarrantyOpsRate: 0.015 });
    expect(read).not.toHaveBeenCalled();
  });

  it('keeps a recorded 0% parts rate when the old invoice had parts at that rate', async () => {
    const read = config({ 'parts.warranty_ops_fee_bps': 300 });
    expect(await invoiceRates({ commissionRateSnapshot: 0.1, partsWarrantyOpsRateSnapshot: 0, technicianPartsTotal: 200000 }, read))
      .toEqual({ commissionRate: 0.1, partsWarrantyOpsRate: 0 });
  });

  it('an older invoice with no parts recorded no parts rate: parts added at handover take the current one', async () => {
    const read = config({ 'commission.rate_bps': 1500, 'parts.warranty_ops_fee_bps': 200 });
    expect(await invoiceRates({ commissionRateSnapshot: 0.1, partsWarrantyOpsRateSnapshot: 0, technicianPartsTotal: 0 }, read))
      .toEqual({ commissionRate: 0.1, partsWarrantyOpsRate: 0.02 });
  });
});

describe('invoiceNetPreview (estimate flag, PO 30/12/2026 (d))', () => {
  it('an issued invoice is not an estimate and shows its own rates', () => {
    const preview = invoiceNetPreview({ laborTotal: 500000, partsTotal: 200000, grandTotal: 700000, commissionAmount: 50000, fixHomePartsTotal: 0, shippingFee: 0,
      partsWarrantyOpsFee: 3000, partsWarrantyOpsRateSnapshot: 0.015, commissionRateSnapshot: 0.1 });
    expect(preview).toMatchObject({ net: 647000, estimate: false, commissionBps: 1000, partsWarrantyOpsFeeBps: 150 });
  });
});
