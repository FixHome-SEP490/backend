import { describe, expect, it, vi } from 'vitest';
import { PartRecordsService } from './part-records.service';
import { OrderPartDeclaration } from './entities/order-part-declaration.entity';
import { RepairEvidence } from './entities/repair-evidence.entity';
import { TechnicianAssignment } from './entities/technician-assignment.entity';
import { ServiceOrder } from './entities/service-order.entity';
import { Booking } from '../bookings/entities/booking.entity';
import { EvidenceType, OldPartDisposition, PartDeclarationSource, PartDeclarationStatus, Role, ServiceOrderStatus } from '../../shared/enums';

const tech = { id: 'tech', role: Role.TECHNICIAN };

function setup(over: { order?: Partial<ServiceOrder>; decl?: Partial<OrderPartDeclaration>; photos?: Partial<Record<EvidenceType, number>> } = {}) {
  const order: any = { id: 'o1', status: ServiceOrderStatus.UNDER_REPAIR, completionRequestedAt: null, ...over.order };
  const decl: any = {
    id: 'd1', serviceOrderId: 'o1', name: 'Tụ', quantity: 1, source: PartDeclarationSource.CUSTOMER_SUPPLIED, referencePriceVnd: 100000,
    status: PartDeclarationStatus.APPROVED, serial: 'SN-1', noSerial: false, noOldPart: false, noOldPartReason: null,
    oldPartDisposition: OldPartDisposition.CUSTOMER_KEPT, receiptAmountVnd: null, createdAt: new Date(), ...over.decl,
  };
  const counts = { part_old: 1, part_new: 1, part_installed: 1, part_receipt: 0, ...over.photos } as Record<string, number>;
  const query: any = {
    select: () => query, addSelect: () => query, where: () => query, groupBy: () => query,
    getRawMany: async () => Object.entries(counts).map(([type, n]) => ({ type, n: String(n) })),
  };
  const manager: any = {
    findOne: vi.fn(async (entity: unknown) => entity === ServiceOrder ? order : null),
    findOneBy: vi.fn(async (entity: unknown) => entity === Booking ? { id: 'b1' } : entity === TechnicianAssignment ? { technicianId: 'tech', isActive: true } : entity === OrderPartDeclaration ? decl : null),
    find: vi.fn(async (entity: unknown) => entity === RepairEvidence ? [] : []),
    save: vi.fn(async (_e: unknown, v: unknown) => v),
    update: vi.fn(async () => undefined),
    createQueryBuilder: vi.fn(() => query),
  };
  const audit: any = { logWithManager: vi.fn() };
  const service = new PartRecordsService({ transaction: (work: any) => work(manager), manager } as any, { getInt: async (_k: string, d: number) => d } as any, audit, { signedUrl: async (u: string) => u } as any);
  return { service, decl, manager, audit };
}

describe('PartRecordsService', () => {
  it('marks a complete part installed and audits it', async () => {
    const s = setup();
    const view = await s.service.install('o1', 'd1', tech);
    expect(view.status).toBe('installed');
    expect(s.decl.installedAt).toBeInstanceOf(Date);
    expect(s.audit.logWithManager).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: 'PART_RECORD_INSTALLED' }));
  });

  it('refuses to install while photos are missing and says which', async () => {
    const s = setup({ photos: { part_installed: 0 } });
    await expect(s.service.install('o1', 'd1', tech)).rejects.toMatchObject({ status: 409, response: { code: 'PART_RECORD_INCOMPLETE', details: { missing: ['PART_INSTALLED_PHOTO'] } } });
    expect(s.decl.status).toBe('approved');
  });

  it('asks for the receipt when the technician bought an expensive part', async () => {
    const s = setup({ decl: { source: PartDeclarationSource.TECHNICIAN_BOUGHT, referencePriceVnd: 800000 } });
    await expect(s.service.install('o1', 'd1', tech)).rejects.toMatchObject({ response: { details: { missing: ['PART_RECEIPT_PHOTO', 'RECEIPT_AMOUNT'] } } });
  });

  it('locks every edit once handover is requested', async () => {
    const s = setup({ order: { completionRequestedAt: new Date() } });
    for (const run of [() => s.service.patch('o1', 'd1', { serial: 'X' }, tech), () => s.service.install('o1', 'd1', tech), () => s.service.notUsed('o1', 'd1', 'không cần', tech), () => s.service.reopen('o1', 'd1', tech)]) {
      await expect(run()).rejects.toMatchObject({ status: 409, response: { code: 'PART_DECLARATION_LOCKED' } });
    }
  });

  it('only edits a part that is still approved, and reopens an installed one', async () => {
    const installed = setup({ decl: { status: PartDeclarationStatus.INSTALLED } });
    await expect(installed.service.patch('o1', 'd1', { serial: 'X' }, tech)).rejects.toMatchObject({ response: { code: 'PART_DECLARATION_LOCKED' } });
    expect((await installed.service.reopen('o1', 'd1', tech)).status).toBe('approved');
  });

  it('needs a reason to skip a part, and a reason when there is no old part', async () => {
    const s = setup();
    await expect(s.service.notUsed('o1', 'd1', '  ', tech)).rejects.toMatchObject({ response: { code: 'VALIDATION_FAILED' } });
    await expect(s.service.patch('o1', 'd1', { noOldPart: true }, tech)).rejects.toMatchObject({ response: { code: 'VALIDATION_FAILED' } });
    expect((await s.service.notUsed('o1', 'd1', 'Khách đổi ý', tech)).status).toBe('not_used');
  });

  it('clears the serial when there is none, and the old-part choice when there is no old part', async () => {
    const s = setup();
    await s.service.patch('o1', 'd1', { noSerial: true, noOldPart: true, noOldPartReason: 'Lắp mới' }, tech);
    expect(s.decl).toMatchObject({ serial: null, noSerial: true, oldPartDisposition: null, noOldPartReason: 'Lắp mới' });
  });

  it('takes the customer-reported payment only after handover was requested', async () => {
    const customer = { id: 'c', role: Role.CUSTOMER };
    const early = setup();
    await expect(early.service.customerPaid('o1', 800000, customer)).rejects.toMatchObject({ response: { code: 'ORDER_INVALID_TRANSITION' } });
    expect(early.manager.update).not.toHaveBeenCalled();
    const after = setup({ order: { completionRequestedAt: new Date() } });
    await expect(after.service.customerPaid('o1', 800000, customer)).resolves.toEqual({ customerReportedPaidVnd: 800000 });
    expect(after.manager.update).toHaveBeenCalledWith(ServiceOrder, 'o1', { customerReportedPartsPaidVnd: 800000 });
  });
});
