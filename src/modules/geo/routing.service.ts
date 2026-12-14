import { HttpService } from '@nestjs/axios';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { firstValueFrom, timeout } from 'rxjs';
import { haversineKm } from '../../shared/utils/geo';

export type LatLng = { lat: number; lng: number };
export type RouteResult = {
  distanceMeters: number;
  durationSeconds: number;
  /** Precision-6 encoded polyline of the road route; null for an estimate (no road geometry). */
  geometry: string | null;
  source: 'maptiler' | 'estimate';
};

/** Straight line is shorter than the road: 1.3 is a city detour factor, 25 km/h an urban average. */
const DETOUR_FACTOR = 1.3;
const URBAN_KMH = 25;

/** Straight-line stand-in for a route, used whenever MapTiler cannot answer. */
export function estimateRoute(from: LatLng, to: LatLng): RouteResult {
  const meters = haversineKm(from.lat, from.lng, to.lat, to.lng) * 1000 * DETOUR_FACTOR;
  return { distanceMeters: Math.round(meters), durationSeconds: Math.round((meters / 1000 / URBAN_KMH) * 3600), geometry: null, source: 'estimate' };
}

/**
 * Directions through MapTiler (same key as the geocoding proxy; it stays server-side).
 * Any failure (no key, 403 on the plan, timeout) returns the estimate, so tracking never breaks.
 *
 * @see https://docs.maptiler.com/cloud/api/routing/
 */
@Injectable()
export class RoutingService {
  private readonly logger = new Logger(RoutingService.name);
  private readonly url = 'https://api.maptiler.com/routing/v1/directions';

  constructor(
    private readonly httpService: HttpService,
    private readonly configService: ConfigService,
  ) {}

  async route(from: LatLng, to: LatLng): Promise<RouteResult> {
    const key = this.configService.get<string>('MAPTILER_API_KEY');
    if (!key) return estimateRoute(from, to);
    try {
      const response = await firstValueFrom(
        this.httpService
          .post(
            this.url,
            { locations: [{ lon: from.lng, lat: from.lat }, { lon: to.lng, lat: to.lat }], profile: 'car' },
            { params: { key } },
          )
          .pipe(timeout(5000)),
      );
      const route = response.data?.route;
      const km = Number(route?.summary?.totalLength);
      const seconds = Number(route?.summary?.totalTime);
      const geometry = route?.legs?.[0]?.geometry;
      if (!Number.isFinite(km) || !Number.isFinite(seconds) || typeof geometry !== 'string') throw new Error('Unexpected MapTiler response');
      // totalLength is in km (the request has no units option set), totalTime in seconds.
      return { distanceMeters: Math.round(km * 1000), durationSeconds: Math.round(seconds), geometry, source: 'maptiler' };
    } catch (error) {
      this.logger.warn(`MapTiler directions failed, using estimate: ${(error as Error)?.name || 'unknown'}`);
      return estimateRoute(from, to);
    }
  }
}
