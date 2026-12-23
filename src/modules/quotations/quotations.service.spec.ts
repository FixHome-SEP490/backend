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

describe('QuotationsService.closeNoAgreement records the assignment it ends (L02 review)', () => {
  it('reads the active assignment before deactivating it, and the row stays outside the Priority Boost', async () => {
    const { Cancellation } = await import('../service-orders/entities/cancellation.entity');
    const { TechnicianAssignment } = await import('../service-orders/entities/technician-assignment.entity');
    const { isPriorityBoostEligible } = await import('../service-orders/service-orders.service');
    const { CancelActor, CompensationStatus, Role, ServiceOrderStatus } = await import('../../shared/enums');
    const steps: string[] = [];
    let cancellation: Record<string, unknown> | undefined;
    const manager: any = {
      update: vi.fn(async (entity: unknown) => { steps.push(entity === TechnicianAssignment ? 'deactivate' : 'update'); return { affected: 1 }; }),
      insert: vi.fn(async (entity: unknown, row: Record<string, unknown>) => { if (entity === Cancellation) cancellation = row; }),
      findOneBy: vi.fn(async (entity: unknown) => { steps.push('read'); return entity === TechnicianAssignment ? { id: 'assign-1' } : null; }),
    };
    const audit = { logWithManager: vi.fn(async () => undefined) };
    const service = new QuotationsService({} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, audit as any);
    await (service as any).closeNoAgreement(manager, { id: 'o1', bookingId: 'b1', status: ServiceOrderStatus.EN_ROUTE },
      { id: 'c1', role: Role.CUSTOMER }, 'Official quotation rejected; no agreement');
    expect(cancellation).toMatchObject({ technicianAssignmentId: 'assign-1', assignmentRecorded: true, actor: CancelActor.CUSTOMER,
      stateAtCancel: ServiceOrderStatus.EN_ROUTE, compensationStatus: CompensationStatus.NOT_ELIGIBLE });
    expect(steps.indexOf('read')).toBeLessThan(steps.indexOf('deactivate'));
    expect(isPriorityBoostEligible(cancellation as never)).toBe(false);
  });

  it('records no assignment when none is active, still marked as recorded', async () => {
    const { Cancellation } = await import('../service-orders/entities/cancellation.entity');
    const { Role, ServiceOrderStatus } = await import('../../shared/enums');
    let cancellation: Record<string, unknown> | undefined;
    const manager: any = {
      update: vi.fn(async () => ({ affected: 1 })),
      insert: vi.fn(async (entity: unknown, row: Record<string, unknown>) => { if (entity === Cancellation) cancellation = row; }),
      findOneBy: vi.fn(async () => null),
    };
    const service = new QuotationsService({} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, { logWithManager: vi.fn() } as any);
    await (service as any).closeNoAgreement(manager, { id: 'o1', bookingId: 'b1', status: ServiceOrderStatus.EN_ROUTE }, { id: 'c1', role: Role.CUSTOMER }, 'x');
    expect(cancellation).toMatchObject({ technicianAssignmentId: null, assignmentRecorded: true });
  });
});
