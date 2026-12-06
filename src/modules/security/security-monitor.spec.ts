import { afterEach, describe, expect, it, vi } from 'vitest';
import { SecurityMonitor, normalizeIdentifier, percentile, securityLimits, vnDay } from './security-monitor';

const MIN = 60_000;
const T0 = Date.UTC(2026, 11, 5, 3, 0, 0); // 10:00 in Vietnam

describe('SecurityMonitor: fixed windows', () => {
  it('allows up to the limit, then refuses until the window ends', () => {
    const m = new SecurityMonitor(T0);
    for (let i = 0; i < 3; i++) expect(m.consume('k', 3, MIN, T0 + i).allowed).toBe(true);
    const refused = m.consume('k', 3, MIN, T0 + 10);
    expect(refused.allowed).toBe(false);
    expect(refused.retryAfterSeconds).toBeGreaterThan(0);
    expect(m.consume('k', 3, MIN, T0 + MIN + 1).allowed).toBe(true);
  });

  it('keeps separate counters per key', () => {
    const m = new SecurityMonitor(T0);
    expect(m.consume('a', 1, MIN, T0).allowed).toBe(true);
    expect(m.consume('b', 1, MIN, T0).allowed).toBe(true);
    expect(m.consume('a', 1, MIN, T0).allowed).toBe(false);
  });
});

describe('SecurityMonitor: strikes and temporary blocks', () => {
  it('counts at most one strike per route per minute, so a polling screen is one strike', () => {
    const m = new SecurityMonitor(T0);
    for (let i = 0; i < 20; i++) m.strike('user:a', 'GET /x', {}, T0 + i * 1000);
    expect(m.activeBlock('user:a', 'account', T0 + 30_000)).toBeNull();
  });

  it('blocks the account for 15 minutes after 5 strikes in 15 minutes', () => {
    const m = new SecurityMonitor(T0);
    let block = null;
    for (let i = 0; i < 5; i++) block = m.strike('user:a', `GET /r${i}`, {}, T0 + i * 1000);
    expect(block?.kind).toBe('account');
    expect(m.activeBlock('user:a', 'account', T0 + 14 * MIN)).not.toBeNull();
    expect(m.activeBlock('user:a', 'account', T0 + 16 * MIN)).toBeNull();
    expect(m.activeBlock('user:b', 'account', T0 + MIN)).toBeNull();
  });

  it('blocks for 30 minutes the second time within 24 hours (PO 05/12/2026: not too harsh)', () => {
    const m = new SecurityMonitor(T0);
    for (let i = 0; i < 5; i++) m.strike('user:a', `GET /r${i}`, {}, T0 + i);
    const later = T0 + 20 * MIN;
    let second = null;
    for (let i = 0; i < 5; i++) second = m.strike('user:a', `GET /s${i}`, {}, later + i);
    expect(second && second.until - second.since).toBe(30 * MIN);
  });

  it('never blocks an exempt subject (admin), but still records the refusal', () => {
    const m = new SecurityMonitor(T0);
    for (let i = 0; i < 10; i++) m.strike('user:admin', `GET /r${i}`, { exempt: true }, T0 + i);
    expect(m.activeBlock('user:admin', 'account', T0 + MIN)).toBeNull();
    expect(m.listEvents({ type: 'rate_limited' })).toHaveLength(10);
  });

  it('strikes spread over more than 15 minutes do not add up', () => {
    const m = new SecurityMonitor(T0);
    for (let i = 0; i < 5; i++) m.strike('user:a', `GET /r${i}`, {}, T0 + i * 4 * MIN);
    expect(m.activeBlock('user:a', 'account', T0 + 17 * MIN)).toBeNull();
  });

  it('writes a temporary block to the audit sink once', () => {
    const m = new SecurityMonitor(T0);
    const sink = vi.fn();
    m.setAuditSink(sink);
    for (let i = 0; i < 6; i++) m.strike('user:a', `GET /r${i}`, {}, T0 + i);
    expect(sink).toHaveBeenCalledTimes(1);
    expect(sink.mock.calls[0][0]).toMatchObject({ action: 'SECURITY_TEMP_BLOCKED', userId: 'a' });
  });

  it('lets an admin release every kind of block on a subject', () => {
    const m = new SecurityMonitor(T0);
    const sink = vi.fn();
    m.setAuditSink(sink);
    m.block('user:a', 'account', 'x', 15 * MIN, 5, T0);
    m.block('user:a', 'ai', 'x', 15 * MIN, 3, T0);
    expect(m.release('user:a', { userId: 'admin-1', ip: null }, T0 + 1)).toBe(2);
    expect(m.listBlocks(T0 + 2)).toHaveLength(0);
    expect(sink).toHaveBeenCalledWith(expect.objectContaining({ action: 'SECURITY_ADMIN_UNBLOCK' }));
  });

  it('a sink that throws never breaks the caller', () => {
    const m = new SecurityMonitor(T0);
    m.setAuditSink(() => {
      throw new Error('db down');
    });
    expect(() => {
      for (let i = 0; i < 5; i++) m.strike('user:a', `GET /r${i}`, {}, T0 + i);
    }).not.toThrow();
  });
});

describe('SecurityMonitor: assistant allowance', () => {
  it('allows 100 questions a day for a customer, then refuses', () => {
    const m = new SecurityMonitor(T0);
    for (let i = 0; i < securityLimits.aiDaily('ask', false); i++) expect(m.useAiAllowance('user:a', 'ask', false, T0 + i)).toBe(true);
    expect(m.useAiAllowance('user:a', 'ask', false, T0 + 1000)).toBe(false);
    expect(m.useAiAllowance('user:a', 'analyze', false, T0 + 1000)).toBe(true);
  });

  it('starts again at midnight Vietnam time', () => {
    const m = new SecurityMonitor(T0);
    for (let i = 0; i < 30; i++) m.useAiAllowance('user:a', 'analyze', false, T0);
    expect(m.useAiAllowance('user:a', 'analyze', false, T0)).toBe(false);
    const nextVnDay = Date.UTC(2026, 11, 5, 17, 0, 1); // 00:00:01 on 06/12 in Vietnam
    expect(vnDay(nextVnDay)).not.toBe(vnDay(T0));
    expect(m.useAiAllowance('user:a', 'analyze', false, nextVnDay)).toBe(true);
  });

  it('gives an anonymous address more, since a whole room may share it', () => {
    expect(securityLimits.aiDaily('ask', true)).toBeGreaterThan(securityLimits.aiDaily('ask', false));
  });

  it('pauses only the assistant after 3 per-minute refusals in 10 minutes', () => {
    const m = new SecurityMonitor(T0);
    m.aiStrike('user:a', '/ai/chat/ask', T0);
    m.aiStrike('user:a', '/ai/chat/ask', T0 + 30_000); // same minute: not counted
    m.aiStrike('user:a', '/ai/chat/ask', T0 + 2 * MIN);
    expect(m.activeBlock('user:a', 'ai', T0 + 2 * MIN)).toBeNull();
    m.aiStrike('user:a', '/ai/chat/ask', T0 + 4 * MIN);
    expect(m.activeBlock('user:a', 'ai', T0 + 5 * MIN)).not.toBeNull();
    expect(m.activeBlock('user:a', 'account', T0 + 5 * MIN)).toBeNull();
  });
});

describe('SecurityMonitor: figures and anomalies', () => {
  it('sums 5-minute buckets and reports latency', () => {
    const m = new SecurityMonitor(T0);
    m.recordRequest(200, 100, T0);
    m.recordRequest(429, 50, T0 + MIN);
    m.recordRequest(500, 3000, T0 + 6 * MIN);
    const total = m.sum(T0 + 7 * MIN, 60 * MIN);
    expect(total.requests).toBe(3);
    expect(total.status429).toBe(1);
    expect(total.status5xx).toBe(1);
    expect(m.latency(T0 + 7 * MIN, 60 * MIN).p95).toBe(3000);
    expect(m.series(T0 + 7 * MIN, 1).length).toBe(12);
  });

  it('flags one address guessing passwords for several accounts', () => {
    const m = new SecurityMonitor(T0);
    for (let i = 0; i < 15; i++) m.event('login_failed', 'ip:1.2.3.4', { detail: `u${i % 4}@x.vn` }, T0 + i * 1000);
    const found = m.evaluate(T0 + 20_000);
    expect(found.map((a) => a.code)).toContain('BRUTE_FORCE');
  });

  it('flags a burst of server errors, and audits a new anomaly once', () => {
    const m = new SecurityMonitor(T0);
    const sink = vi.fn();
    m.setAuditSink(sink);
    for (let i = 0; i < 20; i++) m.recordRequest(500, 10, T0 + i);
    expect(m.evaluate(T0 + MIN).map((a) => a.code)).toContain('ERROR_SPIKE');
    m.evaluate(T0 + 2 * MIN);
    expect(sink.mock.calls.filter((c) => c[0].action === 'SECURITY_ANOMALY_DETECTED')).toHaveLength(1);
  });

  it('flags many accounts registered from one address', () => {
    const m = new SecurityMonitor(T0);
    for (let i = 0; i < 5; i++) m.event('register', 'ip:5.6.7.8', {}, T0 + i);
    expect(m.evaluate(T0 + MIN).map((a) => a.code)).toContain('MASS_REGISTER');
  });

  it('stays quiet with normal traffic', () => {
    const m = new SecurityMonitor(T0);
    for (let i = 0; i < 300; i++) m.recordRequest(200, 80, T0 + i * 100);
    for (let i = 0; i < 3; i++) m.event('login_failed', 'ip:1.1.1.1', { detail: 'a@b.vn' }, T0 + i);
    expect(m.evaluate(T0 + MIN)).toEqual([]);
  });

  it('keeps the error list short and the message trimmed', () => {
    const m = new SecurityMonitor(T0);
    for (let i = 0; i < 250; i++) m.recordError({ method: 'GET', route: '/x', status: 500, message: 'e'.repeat(1000) }, T0 + i);
    expect(m.listErrors()).toHaveLength(200);
    expect(m.listErrors()[0].message.length).toBe(300);
  });

  it('ranks the addresses refused most often', () => {
    const m = new SecurityMonitor(T0);
    m.strike('ip:9.9.9.9', 'GET /a', {}, T0);
    m.strike('ip:9.9.9.9', 'GET /b', {}, T0 + 1);
    m.strike('ip:8.8.8.8', 'GET /a', {}, T0 + 2);
    expect(m.top('ip', 1, T0 + 3)[0]).toEqual({ key: '9.9.9.9', count: 2 });
  });
});

describe('helpers', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('normalises e-mail and Vietnamese phone numbers', () => {
    expect(normalizeIdentifier('  An@FixHome.VN ')).toBe('an@fixhome.vn');
    expect(normalizeIdentifier('+84 912 345 678')).toBe('0912345678');
    expect(normalizeIdentifier('0912.345.678')).toBe('0912345678');
  });

  it('reads limits from the environment, with defaults', () => {
    expect(securityLimits.perMinute('read', false)).toBe(240);
    expect(securityLimits.perMinute('heavy', false)).toBe(30);
    vi.stubEnv('RATE_HEAVY_PER_MIN', '45');
    expect(securityLimits.perMinute('heavy', false)).toBe(45);
    vi.stubEnv('RATE_HEAVY_PER_MIN', 'nonsense');
    expect(securityLimits.perMinute('heavy', false)).toBe(30);
  });

  it('percentile of nothing is zero', () => {
    expect(percentile([], 0.95)).toBe(0);
  });
});
