import { haversineKm } from '../../shared/utils/geo';

export type TravelPoint = { lat: number; lng: number; recordedAt: Date };

/** A hop faster than this is a GPS jump, not driving. */
const MAX_PLAUSIBLE_KMH = 150;

/** Metres driven along the recorded points; hops that imply more than 150 km/h are dropped. */
export function travelDistanceMeters(points: TravelPoint[]): number {
  let meters = 0;
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1];
    const b = points[i];
    const km = haversineKm(a.lat, a.lng, b.lat, b.lng);
    const hours = (b.recordedAt.getTime() - a.recordedAt.getTime()) / 3_600_000;
    if (hours > 0 && km / hours > MAX_PLAUSIBLE_KMH) continue;
    meters += km * 1000;
  }
  return Math.round(meters);
}

/** At most `max` points, always keeping the first and the last, for the route the apps draw. */
export function thinPoints<T>(points: T[], max: number): T[] {
  if (points.length <= max) return points;
  const step = (points.length - 1) / (max - 1);
  return Array.from({ length: max }, (_, i) => points[Math.round(i * step)]);
}
