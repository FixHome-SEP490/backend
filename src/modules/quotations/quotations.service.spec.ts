// src/modules/quotations/quotations.service.spec.ts
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { QuotationsService } from './quotations.service';
import { BusinessException } from '../../common/exceptions/business.exception';
import { CostItemType, PartSource } from '../../shared/enums';

describe('QuotationsService - labor-only item validation', () => {
  let service: QuotationsService;
  const manager: any = { findOne: vi.fn() };

  beforeEach(() => {
    manager.findOne.mockReset();
    service = new QuotationsService({} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any);
  });

  it.each([PartSource.FIXHOME, PartSource.TECHNICIAN, PartSource.EXTERNAL])('rejects a %s part line: parts are settled outside FixHome', async partSource => {
    const items = [{ type: CostItemType.PARTS_EQUIPMENT, description: 'Linh kiện', quantity: 1, unitPrice: 100000, partSource }];

    await expect((service as any).validateItems(manager, items, { days: 30, max: 90 })).rejects.toMatchObject({
      status: 422,
      response: { code: 'VALIDATION_FAILED' },
    });
    expect(manager.findOne).not.toHaveBeenCalled();
  });

  it('rejects part warranty fields on a labor line', async () => {
    const items = [{ type: CostItemType.LABOR, description: 'Tiền công', quantity: 1, unitPrice: 100000, partSource: PartSource.TECHNICIAN }];

    await expect((service as any).validateItems(manager, items, { days: 30, max: 90 })).rejects.toThrow(BusinessException);
  });

  it('should accept labor and keep its configured warranty default and limit', async () => {
    const items = [{ type: CostItemType.LABOR, description: 'Tiền công', quantity: 1, unitPrice: 100000 }];

    const validated = await (service as any).validateItems(manager, items, { days: 30, max: 90 });

    expect(validated[0].warrantyDays).toBe(30);
    await expect((service as any).validateItems(manager, [{ ...items[0], warrantyDays: 91 }], { days: 30, max: 90 }))
      .rejects.toThrow(BusinessException);
  });
});
