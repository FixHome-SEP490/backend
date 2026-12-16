import { describe, expect, it } from 'vitest';
import { thinPoints, travelDistanceMeters } from './travel-route';
import { estimateRoute } from '../geo/routing.service';

const at = (min: number) => new Date(Date.UTC(2026, 11, 14, 3, min));

describe('travelDistanceMeters', () => {
  it('sums the hops of a plausible drive', () => {
    // 0.01 degree of latitude is about 1.11 km, five minutes apart (13 km/h).
    const meters = travelDistanceMeters([
      { lat: 10.0, lng: 106.0, recordedAt: at(0) },
      { lat: 10.01, lng: 106.0, recordedAt: at(5) },
      { lat: 10.02, lng: 106.0, recordedAt: at(10) },
    ]);
    expect(meters).toBeGreaterThan(2200);
    expect(meters).toBeLessThan(2250);
  });

  it('drops a GPS jump above 150 km/h', () => {
    const meters = travelDistanceMeters([
      { lat: 10.0, lng: 106.0, recordedAt: at(0) },
      { lat: 11.0, lng: 106.0, recordedAt: at(1) }, // 111 km in one minute
      { lat: 11.01, lng: 106.0, recordedAt: at(6) },
    ]);
    expect(meters).toBeLessThan(1200);
  });

  it('is 0 for fewer than two points', () => {
    expect(travelDistanceMeters([])).toBe(0);
  });
});

describe('thinPoints', () => {
  it('keeps the first and last point', () => {
    const list = Array.from({ length: 1000 }, (_, i) => i);
    const thin = thinPoints(list, 300);
    expect(thin).toHaveLength(300);
    expect(thin[0]).toBe(0);
    expect(thin[299]).toBe(999);
  });
});

describe('estimateRoute', () => {
  it('has no geometry and says it is an estimate', () => {
    const r = estimateRoute({ lat: 10.7769, lng: 106.7009 }, { lat: 10.8231, lng: 106.6297 });
    expect(r.source).toBe('estimate');
    expect(r.geometry).toBeNull();
    expect(r.distanceMeters).toBeGreaterThan(9000);
  });
});
