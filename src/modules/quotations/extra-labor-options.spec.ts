import { describe, expect, it, vi } from 'vitest';
import { Booking } from '../bookings/entities/booking.entity';
import { CostItemType, ServiceOrderStatus } from '../../shared/enums';
import { RepairEvidence } from '../service-orders/entities/repair-evidence.entity';
import { extraLaborOptions } from './extra-labor-options';
import { QuotationsService } from './quotations.service';

const SERVICE = { id: 'svc-1', code: 'LEGACY-01', name: 'Vệ sinh máy lạnh', pricing_mode: 'fixed_price', fixed_price: '250000', scope_description: 'Gồm xịt dàn lạnh', description: null };
const INSPECTION = { ...SERVICE, id: 'svc-2', code: 'LEGACY-02', name: 'Sửa điện', pricing_mode: 'inspection_required', fixed_price: null };
const AC02 = { ...SERVICE, id: 'svc-3', code: 'AC-02', name: 'Vệ sinh điều hòa' };
const AC02_ROW = { id: 'v1', service_id: 'svc-3', variant_code: 'AC-02-01', fixed_labor_price_vnd: '199000', included_scope: 'Treo tường <=1.5 HP', excluded_scope: null, is_active: true };
const tech = { id: 'tech', role: 'technician' };
const PHOTO = 'https://res.example/image/authenticated/s--x--/v1/fixhome/evidence/order/tech/p1';
const REF = 'cloudinary://evidence/fixhome/evidence/order/tech/p1';

function setup(services: unknown[], variants: unknown[] = []) {
  const manager: any = {
    query: vi.fn(async (sql: string) => sql.includes('FROM technician_profiles') ? services : variants),
    findOneBy: vi.fn(async () => null),
    findBy: vi.fn(async (entity: unknown) => entity === RepairEvidence ? [{ mediaUrl: REF }, { mediaUrl: 'cloudinary://evidence/fixhome/evidence/order/tech/p2' }] : []),
    findOneOrFail: vi.fn(async () => null),
    create: vi.fn((_e: unknown, v: unknown) => v),
    save: vi.fn(async (entity: unknown, values?: any) => Array.isArray(values) ? values : { id: 'cost-1', ...(values ?? (entity as object)) }),
  };
  const service = Object.create(QuotationsService.prototype) as any;
  service.configService = { getInt: vi.fn(async (_k: string, d: number) => d) };
  service.laborWarranty = vi.fn(async () => ({ days: 30, max: 90 }));
  service.auditLogService = { logWithManager: vi.fn() };
  service.evidenceStorage = { signedUrl: vi.fn(async (ref: string) => `https://signed.example/${ref.slice('cloudinary://evidence/'.length)}`) };
  const order: any = { id: 'order', bookingId: 'b', status: ServiceOrderStatus.UNDER_REPAIR, completionRequestedAt: null, code: 'FH-1' };
  manager.findOneBy = vi.fn(async (entity: unknown) => entity === Booking ? { id: 'b', customerId: 'c' } : null);
  const save = (dto: unknown) => service.saveAdditional(manager, order, dto, tech);
  return { manager, save, service };
}
const savedItems = (m: any) => m.save.mock.calls.find(([, v]: any[]) => Array.isArray(v))?.[1];

describe('extraLaborOptions', () => {
  it('offers fixed-price services at the catalog price and skips ones that need an inspection', async () => {
    const { manager } = setup([SERVICE, INSPECTION]);
    expect(await extraLaborOptions(manager, 'tech')).toEqual([
      { serviceId: 'svc-1', serviceName: 'Vệ sinh máy lạnh', variantCode: null, scopeVi: 'Gồm xịt dàn lạnh', laborPriceVnd: 250000, warrantyDays: 30 },
    ]);
  });

  it('offers a Catalog V2 tier only while it still matches the owner-approved price and scope', async () => {
    expect((await extraLaborOptions(setup([AC02], [AC02_ROW]).manager, 'tech')).map(o => [o.variantCode, o.laborPriceVnd])).toEqual([['AC-02-01', 199000]]);
    expect(await extraLaborOptions(setup([AC02], [{ ...AC02_ROW, fixed_labor_price_vnd: '1' }]).manager, 'tech')).toEqual([]);
  });
});

describe('additional cost lines: catalog or typed', () => {
  it('prices a catalog line on the server and ignores the price the client sent', async () => {
    const s = setup([SERVICE]);
    await s.save({ reason: 'Thêm vệ sinh', items: [{ type: CostItemType.LABOR, serviceId: 'svc-1', quantity: 2, unitPrice: 1, description: 'x' }] });
    expect(savedItems(s.manager)[0]).toMatchObject({ priceSource: 'catalog', serviceId: 'svc-1', unitPrice: 250000, lineTotal: 500000, scopeSnapshot: 'Gồm xịt dàn lạnh' });
  });

  it('rejects a catalog line the technician may not offer', async () => {
    const s = setup([SERVICE]);
    await expect(s.save({ reason: 'r', items: [{ type: CostItemType.LABOR, serviceId: 'svc-9', quantity: 1 }] }))
      .rejects.toMatchObject({ status: 422, response: { code: 'EXTRA_LABOR_OPTION_INVALID' } });
    await expect(s.save({ reason: 'r', items: [{ type: CostItemType.LABOR, serviceId: 'svc-1', variantCode: 'AC-02-01', quantity: 1 }] }))
      .rejects.toMatchObject({ response: { code: 'EXTRA_LABOR_OPTION_INVALID' } });
  });

  it('accepts a typed line without a photo and marks it custom', async () => {
    const s = setup([SERVICE]);
    await s.save({ reason: 'r', items: [{ type: CostItemType.LABOR, description: 'Thay ống', quantity: 1, unitPrice: 300000 }] });
    expect(savedItems(s.manager)[0]).toMatchObject({ priceSource: 'custom', unitPrice: 300000, serviceId: null });
  });
});

describe('additional cost photos: stored as references, shown as fresh links', () => {
  const costSave = (m: any) => m.save.mock.calls.find(([entity]: any[]) => entity?.name === 'AdditionalCostRequest')?.[1];

  it('stores the reference of the technician\'s own photo, once, and answers with a fresh signed link', async () => {
    const s = setup([SERVICE]);
    const cost = await s.save({ reason: 'r', items: [{ type: CostItemType.LABOR, description: 'Thay ống', quantity: 1, unitPrice: 300000 }], evidenceUrls: [PHOTO, PHOTO, REF] });
    expect(costSave(s.manager).evidenceUrls).toEqual([REF]);
    expect(cost.evidenceUrls).toEqual(['https://signed.example/fixhome/evidence/order/tech/p1']);
  });

  it('stores nothing when no photo is sent, and does not ask for one', async () => {
    const s = setup([SERVICE]);
    const cost = await s.save({ reason: 'r', items: [{ type: CostItemType.LABOR, description: 'Thay ống', quantity: 1, unitPrice: 300000 }] });
    expect(costSave(s.manager).evidenceUrls).toBeNull();
    expect(cost.evidenceUrls).toBeNull();
  });

  it('rejects a link that is not one of the technician\'s photos of this order', async () => {
    const s = setup([SERVICE]);
    await expect(s.save({ reason: 'r', items: [{ type: CostItemType.LABOR, description: 'Thay ống', quantity: 1, unitPrice: 300000 }], evidenceUrls: ['https://res.example/other/fixhome/evidence/other/zz/p9'] }))
      .rejects.toMatchObject({ status: 422, response: { code: 'VALIDATION_FAILED' } });
    expect(costSave(s.manager)).toBeUndefined();
  });

  it('signs stored references, keeps an old stored link and drops a photo it cannot sign', async () => {
    const s = setup([SERVICE]);
    s.service.evidenceStorage.signedUrl = vi.fn(async (ref: string) => { if (ref.endsWith('bad')) throw new Error('x'); return `https://signed.example/${ref.slice(22)}`; });
    expect(await s.service.signEvidence([REF, 'https://old.example/link', 'cloudinary://evidence/bad']))
      .toEqual(['https://signed.example/fixhome/evidence/order/tech/p1', 'https://old.example/link']);
    expect(await s.service.signEvidence(null)).toBeNull();
  });
});
