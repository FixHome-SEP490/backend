import { describe, expect, it, vi } from 'vitest';
import { assertServiceAreaOpen, SERVICE_AREA_PAUSED_MESSAGE } from './service-area-gate';
import { VIETNAM_ADMINISTRATIVE_AREAS, isCanonicalArea } from '../../shared/utils/administrative-areas';

const hcm = VIETNAM_ADMINISTRATIVE_AREAS.find((p) => p.code === '79')!;
const ward = hcm.districts[0];
const managerWith = (rows: unknown[]) => ({ query: vi.fn(async () => rows) });

describe('FINAL F05 service area gate', () => {
  it('refuses an address in a paused canonical ward with the stable code and message, locking the row for share', async () => {
    const manager = managerWith([{ is_active: false, province_name: hcm.name, district_name: ward.name }]);
    await expect(assertServiceAreaOpen(manager as never, { provinceCode: '79', districtCode: ward.code, addressId: 'a1' }))
      .rejects.toMatchObject({ response: { code: 'SERVICE_AREA_PAUSED', message: SERVICE_AREA_PAUSED_MESSAGE }, status: 422 });
    expect(manager.query).toHaveBeenCalledWith(expect.stringContaining('FOR SHARE'), ['79', ward.code]);
  });

  it('lets an open area or an area with no row through', async () => {
    await expect(assertServiceAreaOpen(managerWith([{ is_active: true }]) as never, { provinceCode: '79', districtCode: ward.code })).resolves.toBeUndefined();
    await expect(assertServiceAreaOpen(managerWith([]) as never, { provinceCode: '79', districtCode: ward.code })).resolves.toBeUndefined();
  });

  it('never infers a legacy or unresolved code is paused and does not even read it', async () => {
    for (const area of [{ provinceCode: '79', districtCode: '760' }, { provinceCode: 'P1', districtCode: 'D1' }, { provinceCode: null, districtCode: null }]) {
      const manager = managerWith([{ is_active: false }]);
      await expect(assertServiceAreaOpen(manager as never, area)).resolves.toBeUndefined();
      expect(manager.query).not.toHaveBeenCalled();
    }
    expect(isCanonicalArea('79', ward.code)).toBe(true);
    expect(isCanonicalArea('01', ward.code)).toBe(false);
  });
});
