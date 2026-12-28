import {
  applyDecorators,
  CanActivate,
  ExecutionContext,
  HttpException,
  HttpStatus,
  Injectable,
  SetMetadata,
  UseGuards,
} from '@nestjs/common';
import { securityMonitor } from '../../modules/security/security-monitor';

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

/** DEV pilot ceilings only. Tune this map from DEV 429/false-positive metrics before wider rollout. */
export const RISK_RATE_LIMITS = {
  'booking-create': { limit: 20, windowMs: 10 * MINUTE_MS },
  'booking-draft-write': { limit: 60, windowMs: MINUTE_MS },
  'booking-consultation': { limit: 10, windowMs: HOUR_MS },
  'onsite-contact': { limit: 10, windowMs: 10 * MINUTE_MS },
  'onsite-stop': { limit: 20, windowMs: MINUTE_MS },
  'user-payment-init': { limit: 30, windowMs: MINUTE_MS },
  'media-upload': { limit: 30, windowMs: MINUTE_MS },
  'media-video-upload': { limit: 6, windowMs: HOUR_MS },
  'message-write': { limit: 60, windowMs: MINUTE_MS },
  'message-attachment': { limit: 12, windowMs: MINUTE_MS },
  'socket-typing': { limit: 60, windowMs: 10_000 },
  'socket-call-invite': { limit: 10, windowMs: MINUTE_MS },
  // L07(b) B3: exact phone/email lookups in the SM directory. Rows come back masked; the window is longer than a
  // minute so a busy shift is refused (429) without counting towards a temporary security block.
  'contact-lookup': { limit: 30, windowMs: 10 * MINUTE_MS },
  // D4 (DECISIONS_R4 B3): one full phone number or email at a time; ten people in ten minutes is ordinary work, more is copying a list.
  'contact-reveal': { limit: 10, windowMs: 10 * MINUTE_MS },
  // PO 24/12/2026 (S5): an invited technician opening the customer's phone or chat; one or two invitations are live at a time.
  'invitation-contact': { limit: 20, windowMs: 10 * MINUTE_MS },
  // N01/L03: a customer or technician opening general support cases or historical appeals. The database cap is the real bound.
  'support-case-create': { limit: 10, windowMs: 10 * MINUTE_MS },
} as const;

export type RiskRateLimitBucket = keyof typeof RISK_RATE_LIMITS;

const RISK_RATE_LIMIT_METADATA = 'fixhome:risk-limit-bucket';
const CLEANUP_INTERVAL_MS = MINUTE_MS;

interface Counter {
  count: number;
  resetAt: number;
}

interface Decision {
  allowed: boolean;
  retryAfterSeconds: number;
}

/** Process-local fixed windows; no proxy header is parsed here. */
class InMemoryRiskRateLimiter {
  private readonly counters = new Map<string, Counter>();
  private nextCleanupAt = 0;

  consume(bucket: RiskRateLimitBucket, subject: string, now = Date.now()): Decision {
    this.removeExpired(now);

    const policy = RISK_RATE_LIMITS[bucket];
    const key = `${bucket}:${subject}`;
    const current = this.counters.get(key);
    if (!current || current.resetAt <= now) {
      this.counters.set(key, { count: 1, resetAt: now + policy.windowMs });
      return { allowed: true, retryAfterSeconds: 0 };
    }

    if (current.count >= policy.limit) {
      return {
        allowed: false,
        retryAfterSeconds: Math.max(1, Math.ceil((current.resetAt - now) / 1000)),
      };
    }

    current.count += 1;
    return { allowed: true, retryAfterSeconds: 0 };
  }

  private removeExpired(now: number): void {
    if (now < this.nextCleanupAt) return;
    for (const [key, counter] of this.counters) {
      if (counter.resetAt <= now) this.counters.delete(key);
    }
    this.nextCleanupAt = now + CLEANUP_INTERVAL_MS;
  }
}

const sharedLimiter = new InMemoryRiskRateLimiter();

/**
 * Socket limits whose refusal counts as a strike towards a temporary block.
 * Typing is left out: the web sends one event per keystroke, so a fast typist
 * or a held Backspace reaches that limit, and the extra events are only dropped.
 */
export const SOCKET_STRIKE_BUCKETS: ReadonlySet<RiskRateLimitBucket> = new Set<RiskRateLimitBucket>([
  'socket-call-invite',
]);

/** Shared by the HTTP guard and authenticated Socket.IO event handlers. */
export function consumeRiskRateLimit(
  bucket: RiskRateLimitBucket,
  subject: string,
  now = Date.now(),
): Decision {
  const decision = sharedLimiter.consume(bucket, subject, now);
  // HTTP refusals are counted by the exception filter; socket events never reach it.
  if (!decision.allowed && SOCKET_STRIKE_BUCKETS.has(bucket)) securityMonitor.strike(subject, `socket ${bucket}`, {}, now);
  return decision;
}

@Injectable()
export class RiskRateLimitGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const bucket = Reflect.getMetadata(
      RISK_RATE_LIMIT_METADATA,
      context.getHandler(),
    ) as RiskRateLimitBucket | undefined;
    if (!bucket) return true;

    const request = context.switchToHttp().getRequest<{
      user?: { id?: unknown };
      ip?: unknown;
      socket?: { remoteAddress?: unknown };
    }>();
    const response = context.switchToHttp().getResponse<{
      setHeader?: (name: string, value: string) => void;
    }>();
    const userId = request?.user?.id;
    const ip = request?.ip || request?.socket?.remoteAddress || 'unknown';
    const subject = typeof userId === 'string' && userId
      ? `user:${userId}`
      : `ip:${String(ip)}`;
    const decision = consumeRiskRateLimit(bucket, subject);

    if (!decision.allowed) {
      response?.setHeader?.('Retry-After', String(decision.retryAfterSeconds));
      // Allowances over ten minutes or an hour (videos, consultations, new bookings) are
      // reached by steady work, not by a burst, so they never count towards a temporary block.
      if (RISK_RATE_LIMITS[bucket].windowMs > MINUTE_MS) (request as { securityNoStrike?: boolean }).securityNoStrike = true;
      throw new HttpException(
        'Too many requests. Please try again later.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    return true;
  }
}

/** Opt in per route; auth guards must be declared below this decorator to run first. */
export function RiskLimit(bucket: RiskRateLimitBucket): MethodDecorator {
  return applyDecorators(
    SetMetadata(RISK_RATE_LIMIT_METADATA, bucket),
    UseGuards(new RiskRateLimitGuard()),
  );
}
