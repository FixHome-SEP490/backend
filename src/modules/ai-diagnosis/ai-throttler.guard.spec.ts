import 'reflect-metadata';
import { describe, expect, it } from 'vitest';
import { AI_HOURLY_MESSAGE, AiThrottlerGuard, HourlyCounter } from './ai-throttler.guard';

// Counted per signed-in customer, so a household behind one router is not one
// person; per IP only for anonymous advice.
describe('AiThrottlerGuard tracker', () => {
  const guard = Object.create(AiThrottlerGuard.prototype) as AiThrottlerGuard;
  const track = (req: Record<string, unknown>) => (guard as any).getTracker(req);

  it('tracks a signed-in customer by account', async () => {
    expect(await track({ user: { id: 'c1' }, ip: '1.2.3.4' })).toBe('user:c1');
  });

  it('tracks anonymous advice by IP, preferring the forwarded client', async () => {
    expect(await track({ ip: '1.2.3.4' })).toBe('ip:1.2.3.4');
    expect(await track({ ips: ['9.9.9.9'], ip: '10.0.0.1' })).toBe('ip:9.9.9.9');
    expect(await track({})).toBe('ip:unknown');
  });
});

describe('AI calls per person per hour (ai.rate_limit_per_user_per_hour, PO 23/12/2026)', () => {
  it('lets a person through up to the limit, then again once an hour has passed', () => {
    const counter = new HourlyCounter();
    const t0 = 1_000_000;
    for (let i = 0; i < 3; i++) expect(counter.take('user:a', 3, t0 + i)).toBe(true);
    expect(counter.take('user:a', 3, t0 + 10)).toBe(false);
    expect(counter.take('user:b', 3, t0 + 10)).toBe(true);
    expect(counter.take('user:a', 3, t0 + 3_600_001)).toBe(true);
  });

  it('reads the admin value and keeps it between 10 and 1000', async () => {
    const guard = Object.create(AiThrottlerGuard.prototype) as AiThrottlerGuard;
    const withValue = (v: number) => Object.assign(guard as any, { businessConfig: { getInt: async () => v } }) as AiThrottlerGuard;
    expect(await withValue(50).hourlyLimit()).toBe(50);
    expect(await withValue(1).hourlyLimit()).toBe(10);
    expect(await withValue(99999).hourlyLimit()).toBe(1000);
    expect(await Object.assign(Object.create(AiThrottlerGuard.prototype), { businessConfig: undefined }).hourlyLimit()).toBe(1000);
  });

  it('refuses the call over the limit with a Vietnamese 429 before the per-minute check', async () => {
    const guard = Object.create(AiThrottlerGuard.prototype) as AiThrottlerGuard;
    Object.assign(guard as any, { businessConfig: { getInt: async () => 10 } });
    const id = `hour-${Date.now()}`;
    const context = { switchToHttp: () => ({ getRequest: () => ({ user: { id } }) }) } as any;
    const parent = Object.getPrototypeOf(AiThrottlerGuard.prototype);
    const original = parent.canActivate;
    parent.canActivate = async () => true;
    try {
      for (let i = 0; i < 10; i++) expect(await guard.canActivate(context)).toBe(true);
      await expect(guard.canActivate(context)).rejects.toMatchObject({ status: 429, message: AI_HOURLY_MESSAGE });
    } finally {
      parent.canActivate = original;
    }
  });
});
