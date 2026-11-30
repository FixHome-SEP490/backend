import { describe, expect, it } from 'vitest';
import { CheckInResult } from '../../shared/enums';
import { evaluateArrival } from './warranty-arrival';

describe('evaluateArrival', () => {
  const site = { lat: 10.7769, lng: 106.7009 };

  it('returns VALID when inside geofence radius and accuracy is acceptable', () => {
    const res = evaluateArrival({
      site,
      fix: { lat: 10.777, lng: 106.701, accuracyMeters: 50 },
      radiusMeters: 5000,
      minAccuracyMeters: 5000,
    });
    expect(res.result).toBe(CheckInResult.VALID);
    expect(res.distanceMeters).toBeGreaterThanOrEqual(0);
    expect(res.distanceMeters).toBeLessThanOrEqual(5000);
  });

  it('returns OUT_OF_GEOFENCE when distance exceeds radiusMeters', () => {
    const res = evaluateArrival({
      site,
      fix: { lat: 10.8769, lng: 106.8009, accuracyMeters: 30 },
      radiusMeters: 5000,
      minAccuracyMeters: 5000,
    });
    expect(res.result).toBe(CheckInResult.OUT_OF_GEOFENCE);
    expect(res.distanceMeters).toBeGreaterThan(5000);
  });

  it('returns LOW_ACCURACY when GPS accuracy exceeds minAccuracyMeters', () => {
    const res = evaluateArrival({
      site,
      fix: { lat: 10.7769, lng: 106.7009, accuracyMeters: 5001 },
      radiusMeters: 5000,
      minAccuracyMeters: 5000,
    });
    expect(res.result).toBe(CheckInResult.LOW_ACCURACY);
    expect(res.distanceMeters).toBe(0);
  });

  it('returns OUT_OF_GEOFENCE with null distance when site coordinates are missing', () => {
    const res = evaluateArrival({
      site: null,
      fix: { lat: 10.7769, lng: 106.7009, accuracyMeters: 20 },
      radiusMeters: 5000,
      minAccuracyMeters: 5000,
    });
    expect(res).toEqual({ result: CheckInResult.OUT_OF_GEOFENCE, distanceMeters: null });
  });

  it('returns VALID when distance equals exact radiusMeters boundary', () => {
    const exactOffset = evaluateArrival({
      site: { lat: 10, lng: 106 },
      fix: { lat: 10.044966, lng: 106, accuracyMeters: 100 },
      radiusMeters: 5000,
      minAccuracyMeters: 5000,
    });
    expect(exactOffset.distanceMeters).toBe(5000);
    expect(exactOffset.result).toBe(CheckInResult.VALID);
  });

  it('returns FAILED when fix coordinates or accuracy are invalid', () => {
    expect(
      evaluateArrival({
        site,
        fix: { lat: 95, lng: 106.7, accuracyMeters: 10 },
        radiusMeters: 5000,
        minAccuracyMeters: 5000,
      }),
    ).toEqual({ result: CheckInResult.FAILED, distanceMeters: null });
    expect(
      evaluateArrival({
        site,
        fix: { lat: 10.7, lng: 106.7, accuracyMeters: -1 },
        radiusMeters: 5000,
        minAccuracyMeters: 5000,
      }),
    ).toEqual({ result: CheckInResult.FAILED, distanceMeters: null });
  });
});
