import { describe, expect, it, vi } from 'vitest';
import {
  assertPartRecordsComplete, computeMissing, savePartDeclarations, partSuggestion, receiptRequiredFor, serialMatches, summarizePartRecords, toPartDeclarationViews,
  type PartConfig,
} from './part-records';
import { OrderPartDeclaration } from './entities/order-part-declaration.entity';
import { ServiceOrder } from './entities/service-order.entity';
import { Booking } from '../bookings/entities/booking.entity';
import { EvidenceType, OldPartDisposition, PartDeclarationSource, PartDeclarationStatus, PartSealStatus, Role } from '../../shared/enums';
import { PartRecordsController } from './part-records.controller';
import { PartRecordsService } from './part-records.service';

const cfg: PartConfig = { receiptFromVnd: 500000, markupPct: 30, ratio: 3, mismatchPct: 10 };
const photos = { old: 1, new: 1, installed: 1, receipt: 0 };
const base = { noOldPart: false, oldPartDisposition: OldPartDisposition.CUSTOMER_KEPT, noSerial: false, serial: 'SN-1', receiptAmountVnd: null };
const decl = (over: Partial<OrderPartDeclaration> = {}) => ({
  id: 'd1', serviceOrderId: 'o1', quotationId: 'q1', additionalCostRequestId: null, name: 'Tụ điện', brandModel: null, quantity: 1,
  source: PartDeclarationSource.CUSTOMER_SUPPLIED, referencePriceVnd: 100000, note: null, status: PartDeclarationStatus.APPROVED,
  serial: 'SN-1', noSerial: false, noOldPart: false, noOldPartReason: null, oldPartDisposition: OldPartDisposition.CUSTOMER_KEPT,
  receiptAmountVnd: null, notUsedReason: null, installedAt: null, createdAt: new Date(), updatedAt: new Date(), ...over,
}) as OrderPartDeclaration;

describe('computeMissing', () => {
  it('is empty when every photo, the serial and the old-part choice are there', () => {
    expect(computeMissing(base, photos, false)).toEqual([]);
  });
  it('asks for each missing photo, the serial and who keeps the old part', () => {
    expect(computeMissing({ ...base, serial: ' ', oldPartDisposition: null }, { old: 0, new: 0, installed: 0, receipt: 0 }, false))
      .toEqual(['PART_OLD_PHOTO', 'OLD_PART_DISPOSITION', 'PART_NEW_PHOTO', 'SERIAL', 'PART_INSTALLED_PHOTO']);
  });
  it('does not ask for an old part or a serial the technician says do not exist', () => {
    expect(computeMissing({ ...base, noOldPart: true, oldPartDisposition: null, noSerial: true, serial: null }, { old: 0, new: 1, installed: 1, receipt: 0 }, false)).toEqual([]);
  });
  it('asks for the receipt photo and amount only when a receipt is required', () => {
    expect(computeMissing(base, photos, true)).toEqual(['PART_RECEIPT_PHOTO', 'RECEIPT_AMOUNT']);
    expect(computeMissing({ ...base, receiptAmountVnd: 800000 }, { ...photos, receipt: 1 }, true)).toEqual([]);
  });
});

describe('receiptRequiredFor', () => {
  it('applies to parts the technician bought at or above the threshold only', () => {
    const bought = PartDeclarationSource.TECHNICIAN_BOUGHT;
    expect(receiptRequiredFor({ source: bought, referencePriceVnd: 500000 }, cfg)).toBe(true);
    expect(receiptRequiredFor({ source: bought, referencePriceVnd: 499999 }, cfg)).toBe(false);
    expect(receiptRequiredFor({ source: PartDeclarationSource.CUSTOMER_SUPPLIED, referencePriceVnd: 9000000 }, cfg)).toBe(false);
  });
});

describe('seal and serial checks', () => {
  it('matches serials ignoring case and spaces, and has no verdict when there is no serial', () => {
    expect(serialMatches({ noSerial: false, serial: 'sn-1' }, ' SN-1 ')).toBe(true);
    expect(serialMatches({ noSerial: false, serial: 'SN-1' }, 'SN-2')).toBe(false);
    expect(serialMatches({ noSerial: false, serial: 'SN-1' }, '')).toBe(false);
    expect(serialMatches({ noSerial: true, serial: null }, 'anything')).toBeNull();
  });
  const check = (sealStatus: PartSealStatus, serialMatchesValue: boolean | null) => ({ declarationId: 'd1', sealStatus, observedSerial: null, serialMatches: serialMatchesValue, photoRef: 'p' });
  it('suggests a third-party repair for a torn or missing seal or a different serial', () => {
    const suggestion = { result: 'not_covered', reasonCode: 'third_party_repair' };
    expect(partSuggestion([check(PartSealStatus.BROKEN, true)])).toEqual(suggestion);
    expect(partSuggestion([check(PartSealStatus.MISSING, null)])).toEqual(suggestion);
    expect(partSuggestion([check(PartSealStatus.INTACT, false)])).toEqual(suggestion);
  });
  it('suggests nothing when every seal is intact and serial matches', () => {
    expect(partSuggestion([check(PartSealStatus.INTACT, true), check(PartSealStatus.INTACT, null)])).toBeNull();
    expect(partSuggestion(null)).toBeNull();
  });
});

describe('assertPartRecordsComplete', () => {
  it('blocks handover while an approved part has no finished record', async () => {
    const manager: any = { find: vi.fn(async () => [{ id: 'd1' }]) };
    await expect(assertPartRecordsComplete(manager, 'o1')).rejects.toMatchObject({ status: 409, response: { code: 'PART_RECORD_INCOMPLETE', details: { declarationIds: ['d1'] } } });
  });
  it('lets an order with no open part through', async () => {
    await expect(assertPartRecordsComplete({ find: vi.fn(async () => []) } as any, 'o1')).resolves.toBeUndefined();
  });
});

describe('toPartDeclarationViews', () => {
  it('groups photos by kind and reports what is missing only for approved parts', async () => {
    const approved = decl({ source: PartDeclarationSource.TECHNICIAN_BOUGHT, referencePriceVnd: 800000 });
    const installed = decl({ id: 'd2', status: PartDeclarationStatus.INSTALLED });
    const ev = (id: string, type: EvidenceType, partDeclarationId: string) => ({ id, type, partDeclarationId, mediaUrl: 'cloudinary://' + id, capturedAt: null, createdAt: new Date() }) as any;
    const [a, i] = await toPartDeclarationViews([approved, installed], [ev('e1', EvidenceType.PART_NEW, 'd1'), ev('e2', EvidenceType.PART_OLD, 'd1')], cfg, async u => 'signed:' + u);
    expect(a.photos.partNew.map(p => p.mediaUrl)).toEqual(['signed:cloudinary://e1']);
    expect(a.receiptRequired).toBe(true);
    expect(a.missing).toEqual(['PART_INSTALLED_PHOTO', 'PART_RECEIPT_PHOTO', 'RECEIPT_AMOUNT']);
    expect(i.missing).toEqual([]);
  });
});

describe('staff part photo access', () => {
  it.each([
    [Role.SERVICE_MANAGER, 'true', 'expiring', true],
    [Role.ADMIN, 'true', 'expiring', true],
    [Role.SERVICE_MANAGER, 'true', undefined, false],
    [Role.SERVICE_MANAGER, undefined, 'expiring', false],
    [Role.TECHNICIAN, 'true', 'expiring', false],
  ])('uses the expiring signer only on explicit staff list requests (%s, all=%s, photoAccess=%s)', async (role, all, photoAccess, expiring) => {
    const reference = 'cloudinary://evidence/fixhome/evidence/order/owner/photo';
    const evidence = { id: 'e1', type: EvidenceType.PART_NEW, partDeclarationId: 'd1', mediaUrl: reference, mimeType: 'image/png', createdAt: new Date() };
    const manager = {
      findOne: vi.fn().mockResolvedValue({ id: 'o1', bookingId: 'b1' }),
      findOneBy: vi.fn().mockResolvedValue({ serviceOrderId: 'o1' }),
      find: vi.fn().mockImplementation(async (entity) => entity === OrderPartDeclaration ? [decl()] : [evidence]),
    };
    const storage = {
      signedUrl: vi.fn().mockResolvedValue('https://fixture.invalid/legacy'),
      expiringPhotoUrl: vi.fn().mockResolvedValue('https://fixture.invalid/expiring'),
    };
    const controller = new PartRecordsController(new PartRecordsService(
      { manager } as any, { getInt: vi.fn((_key, fallback) => fallback) } as any, {} as any, storage as any,
    ));
    const result = await controller.list('o1', all, { user: { id: 'user1', role } }, photoAccess);
    if (expiring) {
      expect(storage.expiringPhotoUrl).toHaveBeenCalledWith(reference, 'image/png');
      expect(storage.signedUrl).not.toHaveBeenCalled();
      expect(result.data[0].photos.partNew[0].mediaUrl).toBe('https://fixture.invalid/expiring');
    } else {
      expect(storage.signedUrl).toHaveBeenCalledWith(reference);
      expect(storage.expiringPhotoUrl).not.toHaveBeenCalled();
    }
  });
});

describe('summarizePartRecords flags', () => {
  const run = async (decls: OrderPartDeclaration[], order: Partial<ServiceOrder>, includeFlags: boolean, dupes: string[] = []) => {
    const manager: any = {
      find: vi.fn(async (entity: unknown) => entity === OrderPartDeclaration ? decls
        : entity === ServiceOrder ? [{ id: 'o1', bookingId: 'b1', laborTotal: 100000, customerReportedPartsPaidVnd: null, ...order }]
        : entity === Booking ? [{ id: 'b1', fixedUnitPriceSnapshot: null }] : []),
      query: vi.fn(async () => dupes.map(id => ({ id }))),
    };
    return (await summarizePartRecords(manager, ['o1'], includeFlags, cfg)).get('o1')!;
  };
  const installed = (over: Partial<OrderPartDeclaration>) => decl({ status: PartDeclarationStatus.INSTALLED, ...over });

  it('counts parts by state and sums the reference price of installed ones, with no flags for non-staff', async () => {
    const s = await run([installed({ referencePriceVnd: 900000 }), decl(), decl({ id: 'd3', status: PartDeclarationStatus.NOT_USED })], {}, false);
    expect(s).toEqual({ approved: 1, installed: 1, notUsed: 1, installedReferenceTotalVnd: 900000, customerReportedPaidVnd: null });
    expect(s.flags).toBeUndefined();
  });
  it('flags parts costing more than the configured multiple of labor', async () => {
    expect((await run([installed({ referencePriceVnd: 300001 })], {}, true)).flags).toContain('PARTS_RATIO_HIGH');
    expect((await run([installed({ referencePriceVnd: 300000 })], {}, true)).flags).not.toContain('PARTS_RATIO_HIGH');
  });
  it('flags a reference price well above the receipt', async () => {
    expect((await run([installed({ referencePriceVnd: 800000, receiptAmountVnd: 500000 })], { laborTotal: 9000000 }, true)).flags).toContain('RECEIPT_MARKUP_HIGH');
    expect((await run([installed({ referencePriceVnd: 650000, receiptAmountVnd: 500000 })], { laborTotal: 9000000 }, true)).flags).not.toContain('RECEIPT_MARKUP_HIGH');
  });
  it('flags a customer-reported payment that differs from the declaration, and a serial seen on another customer\'s order', async () => {
    const s = await run([installed({ referencePriceVnd: 100000 })], { laborTotal: 9000000, customerReportedPartsPaidVnd: 150000 }, true, ['o1']);
    expect(s.flags).toEqual(expect.arrayContaining(['CUSTOMER_PAID_MISMATCH', 'SERIAL_DUPLICATE']));
    expect((await run([installed({ referencePriceVnd: 100000 })], { laborTotal: 9000000, customerReportedPartsPaidVnd: 105000 }, true)).flags).toEqual([]);
  });
});

describe('savePartDeclarations', () => {
  it('stores 0 for a customer-supplied part whatever price is sent, keeps the price of a bought one', async () => {
    const manager = { create: (_: unknown, v: object) => v, save: async (_: unknown, v: object[]) => v } as never;
    const out = await savePartDeclarations(manager, 'o1', { quotationId: 'q1' }, [
      { name: 'A', quantity: 1, source: PartDeclarationSource.CUSTOMER_SUPPLIED, referencePriceVnd: 900000 },
      { name: 'B', quantity: 1, source: PartDeclarationSource.TECHNICIAN_BOUGHT, referencePriceVnd: 250000 },
      { name: 'C', quantity: 1, source: PartDeclarationSource.CUSTOMER_SUPPLIED },
    ]);
    expect(out.map(d => d.referencePriceVnd)).toEqual([0, 250000, 0]);
  });
});
