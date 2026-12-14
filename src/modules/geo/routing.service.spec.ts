import { describe, expect, it, vi } from 'vitest';
import { of, throwError } from 'rxjs';
import { RoutingService } from './routing.service';

const A = { lat: 10.7769, lng: 106.7009 };
const B = { lat: 10.8231, lng: 106.6297 };
const make = (post: ReturnType<typeof vi.fn>, key: string | null = 'k') =>
  new RoutingService({ post } as never, { get: () => key ?? undefined } as never);

describe('RoutingService', () => {
  it('turns MapTiler km into metres and keeps the encoded road', async () => {
    const post = vi.fn((..._args: unknown[]) => of({ data: { route: { summary: { totalLength: 10.811, totalTime: 1858.9 }, legs: [{ geometry: 'abc' }] } } }));
    const r = await make(post).route(A, B);
    expect(r).toEqual({ distanceMeters: 10811, durationSeconds: 1859, geometry: 'abc', source: 'maptiler' });
    expect(post.mock.calls[0][1]).toMatchObject({ profile: 'car', locations: [{ lon: A.lng, lat: A.lat }, { lon: B.lng, lat: B.lat }] });
  });

  it('falls back to the estimate when MapTiler fails (403, timeout)', async () => {
    const r = await make(vi.fn(() => throwError(() => new Error('403')))).route(A, B);
    expect(r.source).toBe('estimate');
    expect(r.geometry).toBeNull();
  });

  it('falls back to the estimate without a key, without calling MapTiler', async () => {
    const post = vi.fn();
    expect((await make(post, null).route(A, B)).source).toBe('estimate');
    expect(post).not.toHaveBeenCalled();
  });
});
