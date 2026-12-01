import { describe, expect, it } from 'vitest';
import { nearestEligible, selectOptimalWarehouse, straightLineKm } from './warehouse-distance.rules';

describe('warehouse nearest-distance ranking', () => {
  const warehouses = [
    { id: 'warehouse-a', latitude: '10.77', longitude: '106.69' },
    { id: 'warehouse-b', latitude: '10.80', longitude: '106.73' },
    { id: 'warehouse-c', latitude: null, longitude: null },
  ];

  it('selects geographically closest eligible warehouse, not first ID', () => {
    expect(nearestEligible(warehouses, { latitude: 10.801, longitude: 106.731 })?.id).toBe('warehouse-b');
  });

  it('falls back to existing ID order when technician or all warehouse coordinates missing', () => {
    expect(nearestEligible(warehouses, null)?.id).toBe('warehouse-a');
    expect(nearestEligible(warehouses, { latitude: 120, longitude: 106 })?.id).toBe('warehouse-a');
    expect(nearestEligible([warehouses[2]], { latitude: 10.77, longitude: 106.7 })?.id).toBe('warehouse-c');
  });

  it('ranks only eligible candidates and uses ID as a tie breaker', () => {
    expect(nearestEligible([warehouses[0], warehouses[2]], { latitude: 10.80, longitude: 106.73 })?.id).toBe('warehouse-a');
    expect(nearestEligible([warehouses[1], warehouses[0]], { latitude: 10.77, longitude: 106.69 })?.id).toBe('warehouse-a');
    expect(nearestEligible([
      { id: 'b', latitude: 10.78, longitude: 106.7 },
      { id: 'a', latitude: 10.78, longitude: 106.7 },
    ], { latitude: 10.78, longitude: 106.7 })?.id).toBe('a');
  });

  it('uses great-circle distance, not degrees or an artificial stock score', () => {
    const km = straightLineKm({ latitude: 10.77, longitude: 106.69 }, { latitude: 10.78, longitude: 106.69 });
    expect(km).not.toBeNull();
    expect(km!).toBeGreaterThan(1);
    expect(km!).toBeLessThan(1.2);
    expect(straightLineKm({ latitude: null, longitude: 0 }, { latitude: 0, longitude: 0 })).toBeNull();
  });

  it('selects lowest total T -> W -> C when technician is not yet at customer site', () => {
    // T = (10.77, 106.69), C = (10.87, 106.69) (~11.1km north of T).
    // Kho A is right next to T (10.771) but far from C (~11km); Kho B is midway (10.82) -> total similar, pick Kho B slightly closer detour:
    // Use lateral offset for Kho A so T->A + A->C is clearly longer than T->B + B->C.
    const tech = { latitude: 10.77, longitude: 106.69 };
    const customer = { latitude: 10.83, longitude: 106.75 };
    const candidates = [
      // Next to T (~0.1km from T), far from C (~9.4km)
      { id: 'wh-a', latitude: 10.77, longitude: 106.691 },
      // Directly between T and C (~4.7km + ~4.7km = 9.4km, wait detour: put wh-a west so T->A + A->C > T->B + B->C)
      { id: 'wh-detour', latitude: 10.76, longitude: 106.62 },
      // On path between T and C
      { id: 'wh-mid', latitude: 10.80, longitude: 106.72 },
    ];
    const picked = selectOptimalWarehouse([candidates[1], candidates[2]], {
      atCustomer: false,
      technicianLocation: tech,
      customerLocation: customer,
    });
    expect(picked?.warehouse.id).toBe('wh-mid');
    expect(picked?.selectionMode).toBe('tech_gps_plus_customer');
    expect(picked?.originToWarehouseKm).toBeGreaterThan(0);
    expect(picked?.warehouseToCustomerKm).toBeGreaterThan(0);
    expect(picked?.totalEstimatedKm).toBeCloseTo(
      (picked!.originToWarehouseKm ?? 0) + (picked!.warehouseToCustomerKm ?? 0),
      1,
    );
  });

  it('uses C -> W -> C round-trip when technician is already at customer site', () => {
    const customer = { latitude: 10.85, longitude: 106.75 };
    // Stale/far T ignored when atCustomer=true
    const picked = selectOptimalWarehouse(
      [
        { id: 'wh-near-tech', latitude: 10.77, longitude: 106.69 },
        { id: 'wh-near-cust', latitude: 10.852, longitude: 106.752 },
      ],
      {
        atCustomer: true,
        technicianLocation: { latitude: 10.77, longitude: 106.69 },
        customerLocation: customer,
      },
    );
    expect(picked?.warehouse.id).toBe('wh-near-cust');
    expect(picked?.selectionMode).toBe('customer_round_trip');
    expect(picked?.originToWarehouseKm).toBe(picked?.warehouseToCustomerKm);
    expect(picked?.totalEstimatedKm).toBeCloseTo((picked!.warehouseToCustomerKm ?? 0) * 2, 1);
  });

  it('falls back cleanly to customer_only when technician live GPS is missing, and stable_fallback when no coords exist', () => {
    const customerOnly = selectOptimalWarehouse(
      [
        { id: 'wh-far', latitude: 10.77, longitude: 106.69 },
        { id: 'wh-near-c', latitude: 10.83, longitude: 106.75 },
      ],
      {
        atCustomer: false,
        technicianLocation: null,
        customerLocation: { latitude: 10.831, longitude: 106.751 },
      },
    );
    expect(customerOnly?.warehouse.id).toBe('wh-near-c');
    expect(customerOnly?.selectionMode).toBe('customer_only');
    expect(customerOnly?.originToWarehouseKm).toBeNull();
    expect(customerOnly?.totalEstimatedKm).toBe(customerOnly?.warehouseToCustomerKm);

    const noCoords = selectOptimalWarehouse(
      [
        { id: 'wh-1', latitude: null, longitude: null },
        { id: 'wh-2', latitude: null, longitude: null },
      ],
      { atCustomer: false, technicianLocation: null, customerLocation: null },
    );
    expect(noCoords?.warehouse.id).toBe('wh-1');
    expect(noCoords?.selectionMode).toBe('stable_fallback');
    expect(noCoords?.totalEstimatedKm).toBeNull();
  });
});
