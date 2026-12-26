import { describe, expect, it } from 'vitest';
import { fixedPackageLabor, invoiceNetPreview } from './service-orders.service';
import { ServicePricingMode } from '../../shared/enums';

describe('technician net preview (bugs 422, 423)', () => {
  it('422: a fixed-price booking counts its package price as labour before the invoice', () => {
    expect(fixedPackageLabor({ pricingModeSnapshot: ServicePricingMode.FIXED_PRICE, fixedUnitPriceSnapshot: 300000 as never, quantity: 1 })).toBe(300000);
    expect(fixedPackageLabor({ pricingModeSnapshot: ServicePricingMode.FIXED_PRICE, fixedUnitPriceSnapshot: '150000' as never, quantity: 2 })).toBe(300000);
    expect(fixedPackageLabor({ pricingModeSnapshot: ServicePricingMode.INSPECTION_REQUIRED, fixedUnitPriceSnapshot: null as never, quantity: 1 })).toBe(0);
    expect(fixedPackageLabor(null)).toBe(0);
  });

  it('423: an issued invoice is previewed with its frozen figures, the same sum the wallet is credited with', () => {
    // 350.000 labour + 150.000 parts, 10% commission 35.000, parts fee 1.5% 2.250 → 462.750 (FH 26/12 order).
    const p = invoiceNetPreview({ laborTotal: 350000, partsTotal: 150000, grandTotal: 500000, commissionAmount: 35000, fixHomePartsTotal: 0, shippingFee: 0, partsWarrantyOpsFee: 2250, partsWarrantyOpsRateSnapshot: 0.015 } as never);
    expect(p).toEqual({ laborTotal: 350000, partsTotal: 150000, commissionAmount: 35000, partsWarrantyOpsFee: 2250, partsWarrantyOpsFeeBps: 150, net: 462750 });
  });
});

describe('declared part line on the invoice (bugs 389, 424, 443)', () => {
  it('shows how many were fitted and keeps quantity × unit price equal to the declared line total', async () => {
    const { declaredPartLine } = await import('./service-orders.service');
    expect(declaredPartLine('Bộ ly hợp máy giặt', 2, 300000)).toEqual({ description: 'Bộ ly hợp máy giặt', quantity: 2, unitPrice: 150000, lineTotal: 300000 });
    expect(declaredPartLine('Bac dan 6205', 3, 100000)).toEqual({ description: 'Bac dan 6205 (×3)', quantity: 1, unitPrice: 100000, lineTotal: 100000 });
    expect(declaredPartLine('Tụ', 1, 50000)).toEqual({ description: 'Tụ', quantity: 1, unitPrice: 50000, lineTotal: 50000 });
    expect(declaredPartLine('Tụ', null, 50000)).toMatchObject({ quantity: 1, lineTotal: 50000 });
  });
});
