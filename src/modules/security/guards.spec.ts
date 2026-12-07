import { describe, expect, it, vi } from 'vitest';
import { HttpException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { GlobalAbuseGuard } from './global-abuse.guard';
import { AiQuotaGuard } from './ai-quota.guard';
import { securityMonitor } from './security-monitor';
import { LoginAttempts, PAIR_LIMIT } from './login-attempts';
import { countsAsStrike, recordRefusal, routeShape } from './refusals';
import { CaptchaService } from './captcha.service';

const SECRET = 'test-secret-for-security-guards-0123456789';
const jwt = new JwtService({ secret: SECRET });
let n = 0;
const uid = () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`;

const ctx = (req: Record<string, unknown>, meta: Record<string, unknown> = {}) => {
  const res = { setHeader: vi.fn() };
  const handler = () => undefined;
  const cls = class {};
  for (const [k, v] of Object.entries(meta)) Reflect.defineMetadata(k, v, handler);
  return {
    getType: () => 'http',
    getHandler: () => handler,
    getClass: () => cls,
    switchToHttp: () => ({ getRequest: () => req, getResponse: () => res }),
    res,
  } as never;
};

const guard = new GlobalAbuseGuard(new Reflector(), jwt);
const reqFor = (userId: string | null, method = 'GET', role = 'CUSTOMER', ip = `10.9.${n}.1`) => ({
  method,
  ip,
  headers: userId ? { authorization: `Bearer ${jwt.sign({ sub: userId, role })}` } : {},
});

const statusOf = (fn: () => unknown) => {
  try {
    fn();
    return 200;
  } catch (e) {
    return e instanceof HttpException ? e.getStatus() : 500;
  }
};
const codeOf = (fn: () => unknown) => {
  try {
    fn();
    return null;
  } catch (e) {
    return ((e as HttpException).getResponse() as { code?: string }).code;
  }
};

describe('GlobalAbuseGuard', () => {
  it('lets a person reading 240 times a minute through, and refuses the 241st', () => {
    const user = uid();
    for (let i = 0; i < 240; i++) expect(guard.canActivate(ctx(reqFor(user)))).toBe(true);
    expect(codeOf(() => guard.canActivate(ctx(reqFor(user))))).toBe('RATE_LIMITED');
  });

  it('counts per account, so two people behind one address do not share a limit', () => {
    const a = uid();
    const b = uid();
    for (let i = 0; i < 60; i++) guard.canActivate(ctx(reqFor(a, 'POST', 'CUSTOMER', '10.0.0.1')));
    expect(statusOf(() => guard.canActivate(ctx(reqFor(a, 'POST', 'CUSTOMER', '10.0.0.1'))))).toBe(429);
    expect(guard.canActivate(ctx(reqFor(b, 'POST', 'CUSTOMER', '10.0.0.1')))).toBe(true);
  });

  it('puts sorting and picking technicians in the heavy group: 30 a minute', () => {
    const user = uid();
    const heavy = { 'fixhome:rate-class': 'heavy' };
    for (let i = 0; i < 30; i++) guard.canActivate(ctx(reqFor(user), heavy));
    expect(statusOf(() => guard.canActivate(ctx(reqFor(user), heavy)))).toBe(429);
    expect(guard.canActivate(ctx(reqFor(user)))).toBe(true);
  });

  it('skips routes marked for machines and video streams', () => {
    const user = uid();
    const skip = { 'fixhome:skip-global-limit': true };
    for (let i = 0; i < 1000; i++) expect(guard.canActivate(ctx(reqFor(user), skip))).toBe(true);
  });

  it('treats a bad token as anonymous instead of failing', () => {
    const req = { method: 'GET', ip: '10.1.2.3', headers: { authorization: 'Bearer nonsense' } } as Record<string, unknown>;
    expect(guard.canActivate(ctx(req))).toBe(true);
    expect((req.securitySubject as { subject: string }).subject).toBe('ip:10.1.2.3');
  });

  it('refuses a temporarily blocked account everywhere, but never an admin', () => {
    const user = uid();
    const admin = uid();
    securityMonitor.block(`user:${user}`, 'account', 'test', 60_000, 5);
    securityMonitor.block(`user:${admin}`, 'account', 'test', 60_000, 5);
    expect(codeOf(() => guard.canActivate(ctx(reqFor(user))))).toBe('TEMPORARILY_BLOCKED');
    expect(guard.canActivate(ctx(reqFor(admin, 'GET', 'ADMIN')))).toBe(true);
    expect(guard.canActivate(ctx(reqFor(uid())))).toBe(true);
  });

  it('leaves websocket traffic alone', () => {
    expect(guard.canActivate({ getType: () => 'ws' } as never)).toBe(true);
  });
});

describe('Refusals feed the temporary block', () => {
  it('five refusals on different routes block the account; a refusal caused by the block is not a strike', () => {
    const user = uid();
    const req = { method: 'POST', path: '/api/v1/x', ip: '1.1.1.1', securitySubject: { subject: `user:${user}`, userId: user, role: 'CUSTOMER' } };
    for (let i = 0; i < 4; i++) recordRefusal({ ...req, path: `/api/v1/r${i}` } as never, 429, 'TOO_MANY_REQUESTS', 'x', null);
    expect(securityMonitor.activeBlock(`user:${user}`, 'account')).toBeNull();
    recordRefusal({ ...req, path: '/api/v1/r9' } as never, 429, 'TEMPORARILY_BLOCKED', 'x', null);
    expect(securityMonitor.activeBlock(`user:${user}`, 'account')).toBeNull();
    recordRefusal({ ...req, path: '/api/v1/r5' } as never, 429, 'RATE_LIMITED', 'x', null);
    expect(securityMonitor.activeBlock(`user:${user}`, 'account')).not.toBeNull();
  });

  it('only repeated actions count (PO 05/12/2026): screens reading on their own and sign-in routes never block', () => {
    const user = uid();
    const who = { subject: `user:${user}`, userId: user, role: 'CUSTOMER' };
    // Reads over the limit, ten different screens: refused, never blocked.
    for (let i = 0; i < 10; i++) {
      recordRefusal({ method: 'GET', path: `/api/v1/read${i}`, ip: '1.1.1.1', securitySubject: who, securityRateClass: 'read' } as never, 429, 'RATE_LIMITED', 'x', null);
    }
    expect(securityMonitor.activeBlock(who.subject, 'account')).toBeNull();
    // A room on one wifi signing in, refreshing sessions and asking for OTPs: the address is never blocked.
    const room = { method: 'POST', ip: '9.9.9.9', securitySubject: { subject: 'ip:9.9.9.9', userId: null, role: null } };
    for (const path of ['login', 'refresh', 'register', 'verify-register-otp', 'resend-register-otp', 'forgot-password', 'reset-password', 'google/exchange']) {
      recordRefusal({ ...room, path: `/api/v1/auth/${path}` } as never, 429, 'TOO_MANY_REQUESTS', 'x', null);
    }
    expect(securityMonitor.activeBlock('ip:9.9.9.9', 'account')).toBeNull();
    // Picking technicians over and over is a heavy read and still counts.
    const picker = uid();
    const pickerWho = { subject: `user:${picker}`, userId: picker, role: 'CUSTOMER' };
    for (let i = 0; i < 5; i++) {
      recordRefusal({ method: 'GET', path: `/api/v1/heavy${i}`, ip: '1.1.1.1', securitySubject: pickerWho, securityRateClass: 'heavy' } as never, 429, 'RATE_LIMITED', 'x', null);
    }
    expect(securityMonitor.activeBlock(pickerWho.subject, 'account')).not.toBeNull();
  });

  it('countsAsStrike: writes and heavy reads count, plain reads and sign-in routes do not', () => {
    const at = (method: string, securityRateClass?: string) => ({ method, securityRateClass }) as never;
    expect(countsAsStrike(at('POST', 'write'), '/api/v1/conversations/:id/messages', 'RATE_LIMITED')).toBe(true);
    expect(countsAsStrike(at('GET', 'heavy'), '/api/v1/bookings/:id/technician-candidates', 'RATE_LIMITED')).toBe(true);
    expect(countsAsStrike(at('GET', 'read'), '/api/v1/notifications', 'RATE_LIMITED')).toBe(false);
    expect(countsAsStrike(at('GET'), '/api/v1/bookings/media/stream/:id', 'TOO_MANY_REQUESTS')).toBe(false);
    expect(countsAsStrike(at('POST'), '/api/v1/ai/chat/ask', 'TOO_MANY_REQUESTS')).toBe(true);
    expect(countsAsStrike(at('POST', 'write'), '/api/v1/auth/refresh', 'TOO_MANY_REQUESTS')).toBe(false);
    expect(countsAsStrike(at('POST', 'write'), '/api/v1/auth/login', 'TOO_MANY_REQUESTS')).toBe(false);
    expect(countsAsStrike(at('POST', 'write'), '/api/v1/auth/logout', 'RATE_LIMITED')).toBe(true);
    expect(countsAsStrike(at('POST', 'write'), '/api/v1/bookings', 'TEMPORARILY_BLOCKED')).toBe(false);
  });

  it('ignores ordinary errors and lists server errors', () => {
    const before = securityMonitor.listErrors().length;
    recordRefusal({ method: 'GET', path: '/api/v1/y', ip: '1.1.1.1' } as never, 404, 'NOT_FOUND', 'x', null);
    recordRefusal({ method: 'GET', path: '/api/v1/y', ip: '1.1.1.1' } as never, 500, 'INTERNAL', 'x', new Error('boom'));
    expect(securityMonitor.listErrors().length).toBe(before + 1);
  });

  it('one screen on two orders is one route', () => {
    expect(routeShape('/api/v1/bookings/3f2b1c4d-1111-4222-8333-444455556666/technician-candidates')).toBe(
      '/api/v1/bookings/:id/technician-candidates',
    );
  });
});

describe('AiQuotaGuard', () => {
  it('refuses with AI_DAILY_QUOTA once the day is used up, without touching the account', () => {
    const user = uid();
    const q = new AiQuotaGuard('analyze');
    const req = { securitySubject: { subject: `user:${user}`, userId: user, role: 'CUSTOMER' } };
    for (let i = 0; i < 30; i++) expect(q.canActivate(ctx(req))).toBe(true);
    expect(codeOf(() => q.canActivate(ctx(req)))).toBe('AI_DAILY_QUOTA');
    expect(securityMonitor.activeBlock(`user:${user}`, 'account')).toBeNull();
  });

  it('refuses with AI_TEMPORARILY_BLOCKED while the assistant is paused for this person', () => {
    const user = uid();
    securityMonitor.block(`user:${user}`, 'ai', 'test', 60_000, 3);
    const req = { securitySubject: { subject: `user:${user}`, userId: user, role: 'CUSTOMER' } };
    expect(codeOf(() => new AiQuotaGuard('ask').canActivate(ctx(req)))).toBe('AI_TEMPORARILY_BLOCKED');
  });
});

describe('LoginAttempts', () => {
  it('locks one account from one address after 5 wrong passwords, not the same account elsewhere', () => {
    const attempts = new LoginAttempts();
    const id = `pair-${uid()}@x.vn`;
    for (let i = 0; i < PAIR_LIMIT; i++) attempts.failed('login', id, '7.7.7.7');
    expect(() => attempts.assertAllowed('login', id, '7.7.7.7')).toThrow(HttpException);
    expect(() => attempts.assertAllowed('login', id, '7.7.7.8')).not.toThrow();
    expect(() => attempts.assertAllowed('login', `other-${id}`, '7.7.7.7')).not.toThrow();
  });

  it('locks the account itself after 20 wrong passwords from many addresses', () => {
    const attempts = new LoginAttempts();
    const id = `acct-${uid()}@x.vn`;
    for (let i = 0; i < 20; i++) attempts.failed('login', id, `6.6.${i}.1`);
    expect(() => attempts.assertAllowed('login', id, '6.6.200.1')).toThrow(HttpException);
  });

  it('a correct password clears the count for that address', () => {
    const attempts = new LoginAttempts();
    const id = `ok-${uid()}@x.vn`;
    for (let i = 0; i < PAIR_LIMIT - 1; i++) attempts.failed('login', id, '5.5.5.5');
    attempts.succeeded('login', id, '5.5.5.5');
    attempts.failed('login', id, '5.5.5.5');
    expect(() => attempts.assertAllowed('login', id, '5.5.5.5')).not.toThrow();
    expect(attempts.recentFailures('login', id, '5.5.5.5')).toBe(1);
  });

  it('treats the e-mail case and phone formats as one account', () => {
    const attempts = new LoginAttempts();
    for (let i = 0; i < PAIR_LIMIT; i++) attempts.failed('login', i % 2 ? '+84 911 000 111' : '0911000111', '4.4.4.4');
    expect(() => attempts.assertAllowed('login', '0911 000 111', '4.4.4.4')).toThrow(HttpException);
  });
});

describe('CaptchaService', () => {
  const service = (secret: string | undefined) => new CaptchaService({ get: () => secret } as never);
  const webReq = { headers: { 'x-client': 'web' }, ip: '1.2.3.4' } as never;
  const mobileReq = { headers: {}, ip: '1.2.3.4' } as never;

  it('asks nothing without a secret, and nothing of the mobile app', async () => {
    await expect(service(undefined).verify(undefined, webReq)).resolves.toBeUndefined();
    await expect(service('s').verify(undefined, mobileReq)).resolves.toBeUndefined();
    expect(service('s').applies(mobileReq)).toBe(false);
    expect(service('s').applies(webReq)).toBe(true);
  });

  it('refuses the web without a token', async () => {
    await expect(service('s').verify(undefined, webReq)).rejects.toMatchObject({ response: { code: 'CAPTCHA_REQUIRED' } });
  });

  it('accepts a token Cloudflare confirms, refuses one it rejects', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch');
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ success: true })));
    await expect(service('s').verify('good', webReq)).resolves.toBeUndefined();
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ success: false, 'error-codes': ['invalid-input-response'] })));
    await expect(service('s').verify('bad', webReq)).rejects.toMatchObject({ response: { code: 'CAPTCHA_REQUIRED' } });
    fetchMock.mockRestore();
  });

  it('lets the request through when Cloudflare cannot be reached', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new TypeError('fetch failed'));
    await expect(service('s').verify('any', webReq)).resolves.toBeUndefined();
    fetchMock.mockRestore();
  });
});
