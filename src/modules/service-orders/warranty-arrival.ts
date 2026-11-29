import { CheckInResult } from '../../shared/enums';
import { haversineKm } from '../../shared/utils/geo';

export interface EvaluateArrivalInput {
  site: { lat: number; lng: number } | null;
  fix: { lat: number; lng: number; accuracyMeters: number };
  radiusMeters: number;
  minAccuracyMeters: number;
}

export interface EvaluateArrivalResult {
  result: CheckInResult;
  distanceMeters: number | null;
}

/** Pure geofence and GPS accuracy evaluation for a warranty arrival attempt. */
export function evaluateArrival(input: EvaluateArrivalInput): EvaluateArrivalResult {
  const { site, fix, radiusMeters, minAccuracyMeters } = input;
  if (
    ![fix.lat, fix.lng, fix.accuracyMeters].every(Number.isFinite) ||
    Math.abs(fix.lat) > 90 ||
    Math.abs(fix.lng) > 180 ||
    fix.accuracyMeters < 0
  ) {
    return { result: CheckInResult.FAILED, distanceMeters: null };
  }

  if (!site || !Number.isFinite(site.lat) || !Number.isFinite(site.lng)) {
    return { result: CheckInResult.OUT_OF_GEOFENCE, distanceMeters: null };
  }

  const distanceMeters = Math.round(haversineKm(site.lat, site.lng, fix.lat, fix.lng) * 1000);
  if (fix.accuracyMeters > minAccuracyMeters) {
    return { result: CheckInResult.LOW_ACCURACY, distanceMeters };
  }
  if (distanceMeters > radiusMeters) {
    return { result: CheckInResult.OUT_OF_GEOFENCE, distanceMeters };
  }
  return { result: CheckInResult.VALID, distanceMeters };
}
