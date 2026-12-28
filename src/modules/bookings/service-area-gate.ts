import type { EntityManager } from 'typeorm';
import { BusinessException } from '../../common/exceptions/business.exception';
import { ErrorCodes } from '../../shared/constants/error-codes';
import { isCanonicalArea, resolveServiceArea } from '../../shared/utils/administrative-areas';
import { Address } from '../users/entities/address.entity';
import { ServiceArea } from '../service-areas/entities/service-area.entity';

/**
 * FINAL F05 (PO 23/12/2026, decision 1): a paused service area takes no new repair order.
 * The message is the contract Web and Mobile show as is.
 */
export const SERVICE_AREA_PAUSED_MESSAGE =
  'Khu vực của địa chỉ này đang tạm dừng nhận đơn sửa chữa mới. Vui lòng chọn địa chỉ khác.';

/**
 * Refuses a new repair order whose resolved address falls in a service area marked inactive.
 * Only the canonical (province, ward) code is compared: an address that does not resolve to
 * one, or an area row missing from service_areas, is never inferred to be paused. The row is
 * read FOR SHARE, so a status change waits for this booking's transaction (and vice versa).
 * Orders and warranty claims that already exist never pass through here.
 */
export async function assertServiceAreaOpen(
  manager: EntityManager,
  area: { provinceCode: string | null; districtCode: string | null; addressId?: string | null },
): Promise<void> {
  if (!isCanonicalArea(area.provinceCode, area.districtCode)) return;
  const rows: Array<{ is_active: boolean; province_name: string; district_name: string }> = await manager.query(
    `SELECT is_active, province_name, district_name FROM service_areas
     WHERE province_code = $1 AND district_code = $2 FOR SHARE`,
    [area.provinceCode, area.districtCode],
  );
  const row = rows[0];
  if (!row || row.is_active) return;
  throw new BusinessException(ErrorCodes.SERVICE_AREA_PAUSED, SERVICE_AREA_PAUSED_MESSAGE, {
    addressId: area.addressId ?? null,
    provinceCode: area.provinceCode,
    districtCode: area.districtCode,
    areaName: `${row.district_name}, ${row.province_name}`,
  });
}

/** One saved address a rebook draft can be moved to; areaPaused marks those a new order would be refused at. */
export interface DraftAddressOption {
  id: string;
  label: string | null;
  text: string;
  isDefault: boolean;
  areaPaused: boolean;
}

/**
 * FINAL F05: the customer's saved addresses for a rebook draft, so a paused area can be swapped for another
 * address in the same form. Read only; the create transaction stays the authority (assertServiceAreaOpen).
 */
export async function customerAddressOptions(manager: EntityManager, customerId: string): Promise<DraftAddressOption[]> {
  const addresses = await manager.find(Address, { where: { userId: customerId }, order: { isDefault: 'DESC', createdAt: 'DESC' } });
  if (!addresses.length) return [];
  const keys = addresses.map((address) => {
    const area = resolveServiceArea({
      province: address.province, district: address.district,
      provinceCode: address.provinceCode, districtCode: address.districtCode,
    });
    return isCanonicalArea(area.provinceCode, area.districtCode) ? `${area.provinceCode}|${area.districtCode}` : null;
  });
  // Same rule as the gate: only a canonical code is ever matched against a paused area row.
  const pausedKeys = keys.some(Boolean)
    ? new Set((await manager.find(ServiceArea, { where: { isActive: false } })).map((area) => `${area.provinceCode}|${area.districtCode}`))
    : new Set<string>();
  return addresses.map((address, i) => ({
    id: address.id,
    label: address.label ?? null,
    text: [address.line1, address.ward, address.district, address.province].filter(Boolean).join(', '),
    isDefault: address.isDefault === true,
    areaPaused: keys[i] != null && pausedKeys.has(keys[i]!),
  }));
}
