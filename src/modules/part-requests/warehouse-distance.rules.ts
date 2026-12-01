/** Straight-line distance (Haversine) for warehouse *ranking*, not road distance or an ETA. */
export type Coordinates = { latitude: number | string | null | undefined; longitude: number | string | null | undefined };

export type WarehouseSelectionMode =
  | 'tech_gps_plus_customer'
  | 'customer_round_trip'
  | 'customer_only'
  | 'stable_fallback';

export interface RouteSelectionInput {
  atCustomer: boolean;
  /** Live technician GPS fix only — never registered profile/work address. */
  technicianLocation: Coordinates | null;
  customerLocation: Coordinates | null;
}

export interface SelectedWarehouseRoute<T> {
  warehouse: T;
  originToWarehouseKm: number | null;
  warehouseToCustomerKm: number | null;
  totalEstimatedKm: number | null;
  selectionMode: WarehouseSelectionMode;
}

const roundKm = (km: number | null): number | null => (km === null ? null : Math.round(km * 100) / 100);

export function point(value: Coordinates | null | undefined): { latitude: number; longitude: number } | null {
  if (value?.latitude === null || value?.latitude === undefined ||
    value.longitude === null || value?.longitude === undefined) return null;
  const latitude = Number(value.latitude);
  const longitude = Number(value.longitude);
  return Number.isFinite(latitude) && Number.isFinite(longitude) &&
    Math.abs(latitude) <= 90 && Math.abs(longitude) <= 180 ? { latitude, longitude } : null;
}

export function straightLineKm(a: Coordinates, b: Coordinates): number | null {
  const start = point(a);
  const end = point(b);
  if (!start || !end) return null;
  const rad = Math.PI / 180;
  const dLat = (end.latitude - start.latitude) * rad;
  const dLng = (end.longitude - start.longitude) * rad;
  const hav = Math.sin(dLat / 2) ** 2 +
    Math.cos(start.latitude * rad) * Math.cos(end.latitude * rad) * Math.sin(dLng / 2) ** 2;
  return 6371.0088 * 2 * Math.atan2(Math.sqrt(hav), Math.sqrt(Math.max(0, 1 - hav)));
}

/**
 * Selects the optimal whole-stock warehouse using straight-line Haversine totals:
 * - At customer site: Distance(C, W) + Distance(W, C)
 * - Not at customer site with live GPS T: Distance(T, W) + Distance(W, C)
 * - Missing live GPS T with customer C: Distance(W, C)
 * - Missing coordinates: deterministic ID tie-breaker
 */
export function selectOptimalWarehouse<T extends Coordinates & { id: string }>(
  eligible: T[],
  input: RouteSelectionInput,
): SelectedWarehouseRoute<T> | null {
  if (!eligible.length) return null;
  const customer = point(input.customerLocation);
  const tech = input.atCustomer ? customer : point(input.technicianLocation);

  type Candidate = {
    warehouse: T;
    rawTotal: number;
    rawOrigin: number;
    originToWarehouseKm: number | null;
    warehouseToCustomerKm: number | null;
    totalEstimatedKm: number | null;
    selectionMode: WarehouseSelectionMode;
  };

  const scored: Candidate[] = [];
  for (const warehouse of eligible) {
    if (!point(warehouse)) continue;
    if (input.atCustomer && customer) {
      const cw = straightLineKm(customer, warehouse)!;
      scored.push({
        warehouse,
        rawTotal: cw * 2,
        rawOrigin: cw,
        originToWarehouseKm: roundKm(cw),
        warehouseToCustomerKm: roundKm(cw),
        totalEstimatedKm: roundKm(cw * 2),
        selectionMode: 'customer_round_trip',
      });
      continue;
    }
    if (tech && customer) {
      const tw = straightLineKm(tech, warehouse)!;
      const wc = straightLineKm(warehouse, customer)!;
      scored.push({
        warehouse,
        rawTotal: tw + wc,
        rawOrigin: tw,
        originToWarehouseKm: roundKm(tw),
        warehouseToCustomerKm: roundKm(wc),
        totalEstimatedKm: roundKm(tw + wc),
        selectionMode: 'tech_gps_plus_customer',
      });
      continue;
    }
    if (customer) {
      const wc = straightLineKm(warehouse, customer)!;
      scored.push({
        warehouse,
        rawTotal: wc,
        rawOrigin: wc,
        originToWarehouseKm: null,
        warehouseToCustomerKm: roundKm(wc),
        totalEstimatedKm: roundKm(wc),
        selectionMode: 'customer_only',
      });
      continue;
    }
    if (tech) {
      const tw = straightLineKm(tech, warehouse)!;
      scored.push({
        warehouse,
        rawTotal: tw,
        rawOrigin: tw,
        originToWarehouseKm: roundKm(tw),
        warehouseToCustomerKm: null,
        totalEstimatedKm: roundKm(tw),
        selectionMode: 'tech_gps_plus_customer',
      });
    }
  }

  if (!scored.length) {
    return {
      warehouse: eligible[0],
      originToWarehouseKm: null,
      warehouseToCustomerKm: null,
      totalEstimatedKm: null,
      selectionMode: 'stable_fallback',
    };
  }

  scored.sort(
    (a, b) =>
      a.rawTotal - b.rawTotal ||
      a.rawOrigin - b.rawOrigin ||
      a.warehouse.id.localeCompare(b.warehouse.id),
  );
  const best = scored[0];
  return {
    warehouse: best.warehouse,
    originToWarehouseKm: best.originToWarehouseKm,
    warehouseToCustomerKm: best.warehouseToCustomerKm,
    totalEstimatedKm: best.totalEstimatedKm,
    selectionMode: best.selectionMode,
  };
}

/** Called only after all-stock eligibility. Stable ID order remains the fallback. */
export function nearestEligible<T extends Coordinates & { id: string }>(
  eligible: T[],
  reference: Coordinates | null,
): T | undefined {
  if (!reference || !point(reference)) return eligible[0];
  const ranked = eligible.map((warehouse) => ({
    warehouse, distance: straightLineKm(reference, warehouse),
  })).filter((candidate): candidate is { warehouse: T; distance: number } => candidate.distance !== null);
  if (!ranked.length) return eligible[0];
  ranked.sort((a, b) => a.distance - b.distance || a.warehouse.id.localeCompare(b.warehouse.id));
  return ranked[0].warehouse;
}
