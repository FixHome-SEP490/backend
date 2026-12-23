import { describe, expect, it, vi } from 'vitest';
import { WarrantyPartReplacementService } from './warranty-part-replacement.service';
import { OrderPartDeclaration } from './entities/order-part-declaration.entity';
import { WarrantyClaim } from './entities/warranty-claim.entity';
import { WarrantyVisit } from './entities/warranty-visit.entity';
import { OldPartDisposition, PartDeclarationSource, PartDeclarationStatus, Role, WarrantyClaimStatus } from '../../shared/enums';

const tech = { id: 'tech', role: Role.TECHNICIAN };

function setup(over: { claim?: Partial<WarrantyClaim> | null; visits?: number; photos?: Record<string, number>; hasReplacement?: boolean; unfinished?: boolean } = {}) {
  const claim: any = over.claim === null ? null : { id: 'c1', serviceOrderId: 'o1', technicianId: 'tech', status: WarrantyClaimStatus.IN_PROGRESS, ...over.claim };
  const old: any = {
    id: 'old', serviceOrderId: 'o1', name: 'Tụ', brandModel: 'ABC', quantity: 2, source: PartDeclarationSource.CUSTOMER_SUPPLIED, referencePriceVnd: 0,
    status: PartDeclarationStatus.INSTALLED, serial: 'SN-OLD', noSerial: false, noOldPart: false, oldPartDisposition: OldPartDisposition.CUSTOMER_KEPT,
  };
  const fresh: any = {
    id: 'new', serviceOrderId: 'o1', warrantyClaimId: 'c1', replacesId: 'old', name: 'Tụ', quantity: 2, source: PartDeclarationSource.CUSTOMER_SUPPLIED,
    referencePriceVnd: 0, status: PartDeclarationStatus.APPROVED, serial: 'SN-NEW', noSerial: false, noOldPart: false,
    oldPartDisposition: OldPartDisposition.CUSTOMER_KEPT, receiptAmountVnd: null,
  };
  const manager: any = {
    findOne: vi.fn(async (entity: unknown) => (entity === WarrantyClaim ? claim : entity === OrderPartDeclaration ? old : null)),
    findOneBy: vi.fn(async (entity: unknown, where: any) => {
      if (entity !== OrderPartDeclaration) return null;
      if (where.replacesId) return over.hasReplacement ? (over.unfinished ? fresh : { id: 'other', status: 'installed' }) : null;
      return where.id === 'old' ? old : where.id === 'new' ? fresh : null;
    }),
    count: vi.fn(async (entity: unknown) => (entity === WarrantyVisit ? over.visits ?? 1 : 0)),
    find: vi.fn(async () => []),
    create: vi.fn((_e: unknown, v: unknown) => ({ ...(v as object) })),
    save: vi.fn(async (_e: unknown, v: unknown) => v),
    delete: vi.fn(),
  };
  const audit: any = { logWithManager: vi.fn() };
  const photos = { part_old: 1, part_new: 1, part_installed: 1, part_receipt: 0, ...over.photos };
  const partRecords: any = {
    photoCounts: vi.fn(async () => ({ old: photos.part_old, new: photos.part_new, installed: photos.part_installed, receipt: photos.part_receipt })),
    viewOf: vi.fn(async (_m: unknown, d: any) => ({ id: d.id, status: d.status })),
  };
  const config: any = { getInt: async (_k: string, d: number) => d };
  const service = new WarrantyPartReplacementService({ transaction: (work: any) => work(manager), manager } as any, config, audit, {} as any, partRecords);
  return { service, manager, old, fresh, audit };
}

describe('WarrantyPartReplacementService', () => {
  it('starts the new record from the old part, approved and linked to the claim', async () => {
    const s = setup();
    const view = await s.service.create('c1', tech, { replacesId: 'old' });
    const saved = s.manager.save.mock.calls[0][1];
    expect(saved).toMatchObject({ warrantyClaimId: 'c1', replacesId: 'old', name: 'Tụ', brandModel: 'ABC', quantity: 2, status: 'approved', quotationId: null, additionalCostRequestId: null });
    expect(view.status).toBe('approved');
    expect(s.old.status).toBe('installed');
  });

  it('needs the technician’s warranty days for a part he buys, stores them, and none for a customer’s part', async () => {
    const s = setup();
    s.old.source = PartDeclarationSource.TECHNICIAN_BOUGHT;
    await expect(s.service.create('c1', tech, { replacesId: 'old', referencePriceVnd: 100000 })).rejects.toThrow('số ngày bảo hành');
    await s.service.create('c1', tech, { replacesId: 'old', referencePriceVnd: 100000, warrantyDays: 0 });
    expect(s.manager.save.mock.calls[0][1]).toMatchObject({ warrantyDays: 0 });
    const c = setup();
    await c.service.create('c1', tech, { replacesId: 'old', warrantyDays: 30 });
    expect(c.manager.save.mock.calls[0][1]).toMatchObject({ warrantyDays: null });
  });

  it('refuses a second replacement for the same part', async () => {
    const s = setup({ hasReplacement: true });
    await expect(s.service.create('c1', tech, { replacesId: 'old' })).rejects.toMatchObject({ status: 409 });
  });

  it('picks up an unfinished record of the same claim instead of starting another', async () => {
    const s = setup({ hasReplacement: true, unfinished: true });
    const view = await s.service.create('c1', tech, { replacesId: 'old', name: 'Tụ mới', brandModel: 'Samwha' });
    expect(view.id).toBe('new');
    expect(s.manager.save).toHaveBeenCalledWith(OrderPartDeclaration, expect.objectContaining({ id: 'new', name: 'Tụ mới', brandModel: 'Samwha' }));
  });

  it('turns the old record replaced when the new one is installed, without touching its content', async () => {
    const s = setup();
    const view = await s.service.install('c1', 'new', tech, {});
    expect(view.status).toBe('installed');
    expect(s.old).toMatchObject({ status: 'replaced', replacedById: 'new', serial: 'SN-OLD', name: 'Tụ' });
    expect(s.old.replacedAt).toBeInstanceOf(Date);
    expect(s.fresh.installedAt).toBeInstanceOf(Date);
    expect(s.manager.save.mock.calls[0][1]).toEqual([s.fresh, s.old]);
  });

  it('saves the typed fields without finishing the record', async () => {
    const s = setup();
    const view = await s.service.save('c1', 'new', tech, { serial: ' sn-new ', noOldPart: false, oldPartDisposition: 'customer_kept' as never });
    expect(s.fresh).toMatchObject({ serial: 'sn-new', status: 'approved' });
    expect(s.old.status).toBe('installed');
    expect(view.status).toBe('approved');
  });

  it('keeps the old record installed while the new one is incomplete, and says what is missing', async () => {
    const s = setup({ photos: { part_installed: 0 } });
    await expect(s.service.install('c1', 'new', tech, {})).rejects.toMatchObject({ status: 409, response: { code: 'PART_RECORD_INCOMPLETE', details: { missing: ['PART_INSTALLED_PHOTO'] } } });
    expect(s.old.status).toBe('installed');
    expect(s.fresh.status).toBe('approved');
  });

  it('refuses anyone but the claim technician, a closed claim, or a technician never on site', async () => {
    await expect(setup({ claim: null }).service.create('c1', tech, { replacesId: 'old' })).rejects.toMatchObject({ status: 404 });
    await expect(setup().service.create('c1', { id: 'other', role: Role.TECHNICIAN }, { replacesId: 'old' })).rejects.toMatchObject({ status: 404 });
    await expect(setup({ claim: { status: WarrantyClaimStatus.RESOLVED } }).service.create('c1', tech, { replacesId: 'old' })).rejects.toMatchObject({ status: 409, response: { code: 'PART_DECLARATION_LOCKED' } });
    await expect(setup({ visits: 0 }).service.create('c1', tech, { replacesId: 'old' })).rejects.toMatchObject({ status: 409 });
  });

  it('drops an unfinished replacement and leaves the old part installed', async () => {
    const s = setup();
    await s.service.discard('c1', 'new', tech);
    expect(s.manager.delete).toHaveBeenCalledWith(OrderPartDeclaration, { id: 'new' });
    expect(s.old.status).toBe('installed');
  });

  it('needs the real price and a receipt before a replacement for a claim handed to another technician is finished', async () => {
    const noPrice = setup({ claim: { handoverCount: 1 } as any });
    noPrice.fresh.source = PartDeclarationSource.TECHNICIAN_BOUGHT;
    await expect(noPrice.service.install('c1', 'new', tech, {})).rejects.toMatchObject({ status: 422 });

    const noReceipt = setup({ claim: { handoverCount: 1 } as any });
    noReceipt.fresh.source = PartDeclarationSource.TECHNICIAN_BOUGHT;
    noReceipt.fresh.referencePriceVnd = 250_000;
    await expect(noReceipt.service.install('c1', 'new', tech, {})).rejects.toMatchObject({ status: 409, response: { code: 'PART_RECORD_INCOMPLETE' } });

    const done = setup({ claim: { handoverCount: 1 } as any, photos: { part_receipt: 1 } });
    done.fresh.source = PartDeclarationSource.TECHNICIAN_BOUGHT;
    done.fresh.referencePriceVnd = 250_000;
    done.fresh.receiptAmountVnd = 250_000;
    expect((await done.service.install('c1', 'new', tech, {})).status).toBe('installed');
  });
});
