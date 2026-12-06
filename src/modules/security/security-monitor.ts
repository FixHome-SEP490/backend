/**
 * What the admin "Giám sát bảo mật" page shows, and the state that decides who
 * is blocked (05/12/2026).
 *
 * Everything lives in this process's memory: Backend runs as one container, and
 * the Supabase free tier cannot take a write per request. A restart or a deploy
 * starts the counters again; the page says since when. Only rare, important
 * events (a temporary block, a locked login, an anomaly, an admin releasing
 * someone) also go to audit_logs through the sink, so their history survives.
 *
 * Every method takes `now` so the rules can be tested without waiting.
 */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const BUCKET_MS = 5 * MINUTE;
const BUCKETS_KEPT = 288; // 24 hours of 5-minute buckets
const EVENTS_KEPT = 2000;
const ERRORS_KEPT = 200;
const DURATION_SAMPLES = 400;

export type RateClass = 'read' | 'write' | 'heavy';
export type BlockKind = 'account' | 'login' | 'ai';

export type SecurityEventType =
  | 'rate_limited'
  | 'temp_blocked'
  | 'login_failed'
  | 'register'
  | 'login_locked'
  | 'captcha_failed'
  | 'captcha_unreachable'
  | 'ai_quota'
  | 'ai_blocked'
  | 'admin_unblock'
  | 'anomaly';

export interface SecurityEvent {
  at: number;
  type: SecurityEventType;
  subject: string;
  ip: string | null;
  route: string | null;
  detail: string | null;
}

export interface ErrorEntry {
  at: number;
  method: string;
  route: string;
  status: number;
  message: string;
}

export interface Block {
  subject: string;
  kind: BlockKind;
  reason: string;
  since: number;
  until: number;
  ip: string | null;
  userId: string | null;
  strikes: number;
}

export type AnomalyCode =
  | 'BRUTE_FORCE'
  | 'CREDENTIAL_STUFFING'
  | 'MASS_REGISTER'
  | 'SPAM_SPIKE'
  | 'ERROR_SPIKE'
  | 'SLOW_API'
  | 'AI_ABUSE';

export interface Anomaly {
  code: AnomalyCode;
  level: 'high' | 'medium';
  message: string;
  since: number;
  subject: string | null;
}

export type Counter =
  | 'requests'
  | 'status401'
  | 'status403'
  | 'status404'
  | 'status429'
  | 'status5xx'
  | 'loginOk'
  | 'loginFailed'
  | 'register'
  | 'captchaFailed'
  | 'aiAsk'
  | 'aiAnalyze'
  | 'aiRefused'
  | 'blocks';

export const COUNTERS: readonly Counter[] = [
  'requests', 'status401', 'status403', 'status404', 'status429', 'status5xx',
  'loginOk', 'loginFailed', 'register', 'captchaFailed', 'aiAsk', 'aiAnalyze', 'aiRefused', 'blocks',
];

interface Bucket {
  start: number;
  counts: Record<Counter, number>;
  durations: number[];
}

export interface AuditSinkEntry {
  action: string;
  subject: string;
  userId: string | null;
  ip: string | null;
  detail: Record<string, unknown>;
}

const num = (name: string, fallback: number): number => {
  const raw = Number(process.env[name]);
  return Number.isFinite(raw) && raw > 0 ? raw : fallback;
};

/** Limits, read on use so .env and tests can change them. Defaults: SECURITY-PLAN 2.6, 2.7. */
export const securityLimits = {
  perMinute(rateClass: RateClass, anonymous: boolean): number {
    if (rateClass === 'heavy') return num('RATE_HEAVY_PER_MIN', 30);
    if (rateClass === 'write') return num('RATE_WRITE_PER_MIN', 60);
    return anonymous ? num('RATE_READ_ANON_PER_MIN', 600) : num('RATE_READ_PER_MIN', 240);
  },
  strikes: () => num('ABUSE_STRIKES', 5),
  strikeWindowMs: () => num('ABUSE_STRIKE_WINDOW_MIN', 15) * MINUTE,
  blockMs: () => num('ABUSE_BLOCK_MINUTES', 15) * MINUTE,
  repeatBlockMs: () => num('ABUSE_REPEAT_BLOCK_MINUTES', 30) * MINUTE,
  aiDaily(kind: 'ask' | 'analyze', anonymous: boolean): number {
    if (kind === 'ask') return anonymous ? num('AI_DAILY_ASK_ANON', 200) : num('AI_DAILY_ASK', 100);
    return anonymous ? num('AI_DAILY_ANALYZE_ANON', 60) : num('AI_DAILY_ANALYZE', 30);
  },
  aiStrikes: () => num('AI_ABUSE_STRIKES', 3),
  aiBlockMs: () => num('AI_BLOCK_MINUTES', 15) * MINUTE,
};

const emptyCounts = (): Record<Counter, number> =>
  Object.fromEntries(COUNTERS.map((c) => [c, 0])) as Record<Counter, number>;

/** Vietnam calendar day, so the AI allowance starts again at midnight in Vietnam. */
export const vnDay = (now: number): string => new Date(now + 7 * HOUR).toISOString().slice(0, 10);

export const subjectIp = (subject: string): string | null =>
  subject.startsWith('ip:') ? subject.slice(3) : null;
export const subjectUserId = (subject: string): string | null =>
  subject.startsWith('user:') ? subject.slice(5) : null;

export class SecurityMonitor {
  readonly startedAt: number;
  private buckets: Bucket[] = [];
  private events: SecurityEvent[] = [];
  private errors: ErrorEntry[] = [];
  private windows = new Map<string, { count: number; resetAt: number }>();
  private blocks = new Map<string, Block>(); // key `${kind}|${subject}`
  private strikes = new Map<string, number[]>();
  private lastStrike = new Map<string, number>();
  private blockHistory = new Map<string, number[]>();
  private aiStrikes = new Map<string, number[]>();
  private aiDaily = new Map<string, number>(); // `${day}|${kind}|${subject}`
  private aiQuotaLogged = new Set<string>();
  private anomalies = new Map<string, Anomaly>();
  private sink: ((entry: AuditSinkEntry) => void) | null = null;
  private lastCleanup = 0;

  constructor(now = Date.now()) {
    this.startedAt = now;
  }

  /** Tests start each case from nothing, as they do with the throttler storage. */
  reset(): void {
    this.buckets = [];
    this.events = [];
    this.errors = [];
    this.windows.clear();
    this.blocks.clear();
    this.strikes.clear();
    this.lastStrike.clear();
    this.blockHistory.clear();
    this.aiStrikes.clear();
    this.aiDaily.clear();
    this.aiQuotaLogged.clear();
    this.anomalies.clear();
  }

  setAuditSink(sink: ((entry: AuditSinkEntry) => void) | null): void {
    this.sink = sink;
  }

  // ------------------------------------------------------------ counters

  private bucket(now: number): Bucket {
    const start = now - (now % BUCKET_MS);
    let last = this.buckets[this.buckets.length - 1];
    if (!last || last.start !== start) {
      last = { start, counts: emptyCounts(), durations: [] };
      this.buckets.push(last);
      if (this.buckets.length > BUCKETS_KEPT) this.buckets.splice(0, this.buckets.length - BUCKETS_KEPT);
    }
    return last;
  }

  count(counter: Counter, now = Date.now(), by = 1): void {
    this.bucket(now).counts[counter] += by;
  }

  recordRequest(status: number, durationMs: number, now = Date.now()): void {
    const b = this.bucket(now);
    b.counts.requests += 1;
    if (status === 401) b.counts.status401 += 1;
    else if (status === 403) b.counts.status403 += 1;
    else if (status === 404) b.counts.status404 += 1;
    else if (status === 429) b.counts.status429 += 1;
    else if (status >= 500) b.counts.status5xx += 1;
    if (b.durations.length < DURATION_SAMPLES) b.durations.push(durationMs);
    else b.durations[Math.floor(Math.random() * DURATION_SAMPLES)] = durationMs;
  }

  recordError(entry: Omit<ErrorEntry, 'at'>, now = Date.now()): void {
    this.errors.push({ ...entry, message: entry.message.slice(0, 300), at: now });
    if (this.errors.length > ERRORS_KEPT) this.errors.splice(0, this.errors.length - ERRORS_KEPT);
  }

  event(type: SecurityEventType, subject: string, extra: { route?: string | null; detail?: string | null } = {}, now = Date.now()): void {
    this.events.push({
      at: now,
      type,
      subject,
      ip: subjectIp(subject),
      route: extra.route ?? null,
      detail: extra.detail ?? null,
    });
    if (this.events.length > EVENTS_KEPT) this.events.splice(0, this.events.length - EVENTS_KEPT);
  }

  private audit(action: string, subject: string, detail: Record<string, unknown>): void {
    try {
      this.sink?.({ action, subject, userId: subjectUserId(subject), ip: subjectIp(subject), detail });
    } catch {
      // Monitoring must never break a request.
    }
  }

  // ------------------------------------------------------------ fixed windows

  /** One fixed window per key. Returns whether this call fits, and seconds until it would. */
  consume(key: string, limit: number, windowMs: number, now = Date.now()): { allowed: boolean; retryAfterSeconds: number } {
    this.cleanup(now);
    const current = this.windows.get(key);
    if (!current || current.resetAt <= now) {
      this.windows.set(key, { count: 1, resetAt: now + windowMs });
      return { allowed: true, retryAfterSeconds: 0 };
    }
    if (current.count >= limit) {
      return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((current.resetAt - now) / 1000)) };
    }
    current.count += 1;
    return { allowed: true, retryAfterSeconds: 0 };
  }

  private cleanup(now: number): void {
    if (now - this.lastCleanup < MINUTE) return;
    this.lastCleanup = now;
    for (const [key, w] of this.windows) if (w.resetAt <= now) this.windows.delete(key);
    for (const [key, b] of this.blocks) if (b.until <= now) this.blocks.delete(key);
    for (const [key, list] of this.strikes) {
      const kept = list.filter((t) => now - t < DAY);
      if (kept.length) this.strikes.set(key, kept);
      else this.strikes.delete(key);
    }
    for (const [key, t] of this.lastStrike) if (now - t > HOUR) this.lastStrike.delete(key);
    for (const [key, list] of this.blockHistory) {
      const kept = list.filter((t) => now - t < DAY);
      if (kept.length) this.blockHistory.set(key, kept);
      else this.blockHistory.delete(key);
    }
    for (const [key, list] of this.aiStrikes) {
      const kept = list.filter((t) => now - t < HOUR);
      if (kept.length) this.aiStrikes.set(key, kept);
      else this.aiStrikes.delete(key);
    }
    const today = vnDay(now);
    for (const key of this.aiDaily.keys()) if (!key.startsWith(today)) this.aiDaily.delete(key);
    for (const key of this.aiQuotaLogged) if (!key.startsWith(today)) this.aiQuotaLogged.delete(key);
  }

  // ------------------------------------------------------------ blocks

  activeBlock(subject: string, kind: BlockKind, now = Date.now()): Block | null {
    const b = this.blocks.get(`${kind}|${subject}`);
    if (!b) return null;
    if (b.until <= now) {
      this.blocks.delete(`${kind}|${subject}`);
      return null;
    }
    return b;
  }

  block(subject: string, kind: BlockKind, reason: string, durationMs: number, strikes: number, now = Date.now()): Block {
    const b: Block = {
      subject,
      kind,
      reason,
      since: now,
      until: now + durationMs,
      ip: subjectIp(subject) ?? (subject.includes('|') ? subject.split('|')[1] ?? null : null),
      userId: subjectUserId(subject),
      strikes,
    };
    this.blocks.set(`${kind}|${subject}`, b);
    this.count('blocks', now);
    return b;
  }

  listBlocks(now = Date.now()): Block[] {
    return [...this.blocks.values()].filter((b) => b.until > now).sort((a, b) => b.since - a.since);
  }

  /** Admin lets someone back in early: every kind of block on this subject goes. */
  release(subject: string, by: { userId: string; ip: string | null }, now = Date.now()): number {
    let removed = 0;
    for (const [key, b] of this.blocks) {
      if (b.subject === subject || b.subject.startsWith(`login:${subject}|`)) {
        this.blocks.delete(key);
        removed += 1;
      }
    }
    this.strikes.delete(subject);
    this.aiStrikes.delete(subject);
    this.event('admin_unblock', subject, { detail: `by ${by.userId}` }, now);
    this.audit('SECURITY_ADMIN_UNBLOCK', subject, { releasedBy: by.userId, removed });
    return removed;
  }

  /**
   * Someone was refused with 429. One strike per subject per route per minute,
   * so a polling screen that hits a limit a few times is still one strike.
   * Enough strikes and the whole account (or address) waits a while.
   */
  strike(subject: string, route: string, opts: { exempt?: boolean } = {}, now = Date.now()): Block | null {
    const key = `${subject}|${route}`;
    const last = this.lastStrike.get(key);
    if (last !== undefined && now - last < MINUTE) return null;
    this.lastStrike.set(key, now);
    this.event('rate_limited', subject, { route }, now);
    if (opts.exempt) return null;

    const window = securityLimits.strikeWindowMs();
    const list = (this.strikes.get(subject) ?? []).filter((t) => now - t < window);
    list.push(now);
    this.strikes.set(subject, list);
    if (list.length < securityLimits.strikes() || this.activeBlock(subject, 'account', now)) return null;

    const history = (this.blockHistory.get(subject) ?? []).filter((t) => now - t < DAY);
    const repeat = history.length > 0;
    history.push(now);
    this.blockHistory.set(subject, history);
    this.strikes.delete(subject);
    const duration = repeat ? securityLimits.repeatBlockMs() : securityLimits.blockMs();
    const b = this.block(subject, 'account', repeat ? 'Spam lặp lại trong 24 giờ' : 'Bị chặn nhiều lần liên tiếp', duration, list.length, now);
    this.event('temp_blocked', subject, { route, detail: `${Math.round(duration / MINUTE)} phút` }, now);
    this.audit('SECURITY_TEMP_BLOCKED', subject, { route, minutes: Math.round(duration / MINUTE), strikes: list.length, repeat });
    return b;
  }

  /** The per-minute AI limit refused this subject. A few of those and only the assistant waits. */
  aiStrike(subject: string, route: string, now = Date.now()): Block | null {
    const list = (this.aiStrikes.get(subject) ?? []).filter((t) => now - t < 10 * MINUTE);
    const last = list[list.length - 1];
    if (last !== undefined && now - last < MINUTE) return null;
    list.push(now);
    this.aiStrikes.set(subject, list);
    this.count('aiRefused', now);
    if (list.length < securityLimits.aiStrikes() || this.activeBlock(subject, 'ai', now)) return null;
    this.aiStrikes.delete(subject);
    const b = this.block(subject, 'ai', 'Hỏi trợ lý AI dồn dập', securityLimits.aiBlockMs(), list.length, now);
    this.event('ai_blocked', subject, { route }, now);
    this.audit('SECURITY_AI_BLOCKED', subject, { route, minutes: Math.round(securityLimits.aiBlockMs() / MINUTE) });
    return b;
  }

  /** Count one use of the assistant today; false when the day's allowance is spent. */
  useAiAllowance(subject: string, kind: 'ask' | 'analyze', anonymous: boolean, now = Date.now()): boolean {
    const key = `${vnDay(now)}|${kind}|${subject}`;
    const used = this.aiDaily.get(key) ?? 0;
    if (used >= securityLimits.aiDaily(kind, anonymous)) {
      this.count('aiRefused', now);
      if (!this.aiQuotaLogged.has(key)) {
        this.aiQuotaLogged.add(key);
        this.event('ai_quota', subject, { detail: kind }, now);
        this.audit('SECURITY_AI_QUOTA_EXHAUSTED', subject, { kind, limit: securityLimits.aiDaily(kind, anonymous) });
      }
      return false;
    }
    this.aiDaily.set(key, used + 1);
    this.count(kind === 'ask' ? 'aiAsk' : 'aiAnalyze', now);
    return true;
  }

  loginLocked(subject: string, detail: Record<string, unknown>, now = Date.now()): void {
    this.event('login_locked', subject, { detail: String(detail.scope ?? '') }, now);
    this.audit('SECURITY_LOGIN_LOCKED', subject, detail);
  }

  // ------------------------------------------------------------ anomalies

  /** Simple rules over the last few minutes. New anomalies go to the audit log once. */
  evaluate(now = Date.now()): Anomaly[] {
    const found: Anomaly[] = [];
    const since = (ms: number) => this.events.filter((e) => now - e.at < ms);

    const fails = since(10 * MINUTE).filter((e) => e.type === 'login_failed');
    const byIp = new Map<string, Set<string>>();
    const failsByIp = new Map<string, number>();
    for (const e of fails) {
      const ip = e.ip ?? 'unknown';
      failsByIp.set(ip, (failsByIp.get(ip) ?? 0) + 1);
      const set = byIp.get(ip) ?? new Set<string>();
      if (e.detail) set.add(e.detail);
      byIp.set(ip, set);
    }
    for (const [ip, total] of failsByIp) {
      if (total >= 15 && (byIp.get(ip)?.size ?? 0) >= 3) {
        found.push({ code: 'BRUTE_FORCE', level: 'high', message: `IP ${ip} đăng nhập sai ${total} lần vào ${byIp.get(ip)?.size} tài khoản trong 10 phút`, since: now, subject: `ip:${ip}` });
      }
    }

    const last5 = this.sum(now, 5 * MINUTE);
    if (last5.loginFailed >= 50) {
      found.push({ code: 'CREDENTIAL_STUFFING', level: 'high', message: `${last5.loginFailed} lần đăng nhập sai toàn hệ thống trong 5 phút`, since: now, subject: null });
    }
    if (last5.status5xx >= 20) {
      found.push({ code: 'ERROR_SPIKE', level: 'high', message: `${last5.status5xx} lỗi máy chủ (5xx) trong 5 phút`, since: now, subject: null });
    }
    const hourBefore = this.sum(now - 5 * MINUTE, HOUR);
    const avg429 = hourBefore.status429 / 12;
    if (last5.status429 >= 30 && last5.status429 >= 5 * Math.max(avg429, 1)) {
      found.push({ code: 'SPAM_SPIKE', level: 'medium', message: `${last5.status429} lượt bị chặn vì gửi quá nhanh trong 5 phút`, since: now, subject: null });
    }

    const registers = new Map<string, number>();
    for (const e of since(HOUR)) {
      if (e.type !== 'register' || !e.ip) continue;
      registers.set(e.ip, (registers.get(e.ip) ?? 0) + 1);
    }
    for (const [ip, n] of registers) {
      if (n >= 5) found.push({ code: 'MASS_REGISTER', level: 'medium', message: `IP ${ip} đăng ký ${n} tài khoản trong 1 giờ`, since: now, subject: `ip:${ip}` });
    }

    const recent = this.buckets.filter((b) => b.start > now - 2 * BUCKET_MS - (now % BUCKET_MS));
    if (recent.length >= 2 && recent.slice(-2).every((b) => b.durations.length >= 20 && percentile(b.durations, 0.95) > 3000)) {
      found.push({ code: 'SLOW_API', level: 'medium', message: 'Thời gian phản hồi p95 trên 3 giây trong 10 phút', since: now, subject: null });
    }

    const aiBlocks = new Map<string, number>();
    for (const e of since(DAY)) if (e.type === 'ai_blocked') aiBlocks.set(e.subject, (aiBlocks.get(e.subject) ?? 0) + 1);
    for (const [subject, n] of aiBlocks) {
      if (n >= 2) found.push({ code: 'AI_ABUSE', level: 'medium', message: `${subject} bị khoá trợ lý AI ${n} lần trong 24 giờ`, since: now, subject });
    }

    const current = new Map<string, Anomaly>();
    for (const a of found) {
      const key = `${a.code}|${a.subject ?? ''}`;
      const existing = this.anomalies.get(key);
      if (existing) {
        current.set(key, { ...a, since: existing.since });
      } else {
        current.set(key, a);
        this.event('anomaly', a.subject ?? 'system', { detail: a.code }, now);
        this.audit('SECURITY_ANOMALY_DETECTED', a.subject ?? 'system', { code: a.code, level: a.level, message: a.message });
      }
    }
    this.anomalies = current;
    return [...current.values()];
  }

  // ------------------------------------------------------------ reading

  sum(now: number, spanMs: number): Record<Counter, number> {
    const total = emptyCounts();
    for (const b of this.buckets) {
      if (b.start + BUCKET_MS <= now - spanMs || b.start > now) continue;
      for (const c of COUNTERS) total[c] += b.counts[c];
    }
    return total;
  }

  latency(now: number, spanMs: number): { p50: number; p95: number } {
    const all: number[] = [];
    for (const b of this.buckets) if (b.start + BUCKET_MS > now - spanMs && b.start <= now) all.push(...b.durations);
    return { p50: percentile(all, 0.5), p95: percentile(all, 0.95) };
  }

  series(now: number, hours: number): Array<{ start: number; counts: Record<Counter, number>; p95: number }> {
    const from = now - hours * HOUR;
    const out: Array<{ start: number; counts: Record<Counter, number>; p95: number }> = [];
    const first = from - (from % BUCKET_MS) + BUCKET_MS;
    const byStart = new Map(this.buckets.map((b) => [b.start, b]));
    for (let start = first; start <= now; start += BUCKET_MS) {
      const b = byStart.get(start);
      out.push({ start, counts: b ? { ...b.counts } : emptyCounts(), p95: b ? percentile(b.durations, 0.95) : 0 });
    }
    return out;
  }

  listEvents(filter: { type?: string; subject?: string; ip?: string; from?: number; limit?: number } = {}): SecurityEvent[] {
    const limit = Math.min(Math.max(filter.limit ?? 200, 1), 500);
    const out: SecurityEvent[] = [];
    for (let i = this.events.length - 1; i >= 0 && out.length < limit; i -= 1) {
      const e = this.events[i];
      if (filter.type && e.type !== filter.type) continue;
      if (filter.subject && !e.subject.includes(filter.subject)) continue;
      if (filter.ip && e.ip !== filter.ip && !e.subject.includes(filter.ip)) continue;
      if (filter.from && e.at < filter.from) continue;
      out.push(e);
    }
    return out;
  }

  listErrors(): ErrorEntry[] {
    return [...this.errors].reverse();
  }

  top(by: 'ip' | 'user' | 'route', hours: number, now = Date.now()): Array<{ key: string; count: number }> {
    const counts = new Map<string, number>();
    for (const e of this.events) {
      if (e.type !== 'rate_limited' || now - e.at > hours * HOUR) continue;
      const key = by === 'route' ? e.route : by === 'ip' ? e.ip : subjectUserId(e.subject);
      if (!key) continue;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return [...counts.entries()].map(([key, count]) => ({ key, count })).sort((a, b) => b.count - a.count).slice(0, 20);
  }
}

export function percentile(values: number[], p: number): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];
}

/** One monitor per process, shared by guards, the exception filter and the admin page. */
export const securityMonitor = new SecurityMonitor();

/** Normalise e-mail or phone the way login looks them up. */
export function normalizeIdentifier(raw: string | undefined | null): string {
  const value = (raw ?? '').trim().toLowerCase();
  if (value.includes('@')) return value;
  const digits = value.replace(/[\s.-]/g, '');
  return digits.startsWith('+84') ? `0${digits.slice(3)}` : digits;
}
