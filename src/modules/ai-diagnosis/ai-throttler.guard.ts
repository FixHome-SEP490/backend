// src/modules/ai-diagnosis/ai-throttler.guard.ts
import { ExecutionContext, HttpException, HttpStatus, Inject, Injectable, Optional } from '@nestjs/common';
import { ThrottlerGuard } from '@nestjs/throttler';
import { BusinessConfigService } from '../system-config/business-config.service';
import { AI_HOURLY_DEFAULT, AI_HOURLY_MAX, AI_HOURLY_MIN } from './ai-config-limits';

export const AI_HOURLY_MESSAGE = 'Bạn đã dùng trợ lý AI quá số lần cho phép trong một giờ. Vui lòng thử lại sau.';
const HOUR_MS = 3_600_000;

/**
 * Calls per person in the last hour, kept in memory like the per-minute throttler: one backend
 * container serves the API, and a restart only forgets an hour at most.
 */
export class HourlyCounter {
  private readonly hits = new Map<string, number[]>();

  /** Records the call and says whether it is still within the limit. */
  take(tracker: string, limit: number, now = Date.now()): boolean {
    const recent = (this.hits.get(tracker) ?? []).filter((at) => now - at < HOUR_MS);
    if (recent.length >= limit) {
      this.hits.set(tracker, recent);
      return false;
    }
    recent.push(now);
    this.hits.set(tracker, recent);
    if (this.hits.size > 10_000) this.prune(now);
    return true;
  }

  private prune(now: number): void {
    for (const [key, list] of this.hits) if (!list.some((at) => now - at < HOUR_MS)) this.hits.delete(key);
  }
}

/**
 * How often one customer may ask the assistant.
 *
 * Every message reaches a model on a rented GPU, and one card serves about
 * fifty people at once before replies slow past what a customer will wait for
 * (measured 16/10/2026). A single person scripting messages, or a page stuck
 * in a retry loop, would take that capacity from everybody else.
 *
 * Counted per signed-in customer, so a household behind one router is not
 * throttled as one person, and per IP for anonymous advice. Runs after
 * AiDiagnosisBookingAuthGuard, which is what puts the customer on the request.
 */
@Injectable()
export class AiThrottlerGuard extends ThrottlerGuard {
  @Optional() @Inject(BusinessConfigService) private readonly businessConfig?: BusinessConfigService;
  private static readonly hourly = new HourlyCounter();

  /** ai.rate_limit_per_user_per_hour (PO 23/12/2026), on top of the per-minute limits. */
  async hourlyLimit(): Promise<number> {
    const value = (await this.businessConfig?.getInt('ai.rate_limit_per_user_per_hour', AI_HOURLY_DEFAULT)) ?? AI_HOURLY_DEFAULT;
    return Math.min(AI_HOURLY_MAX, Math.max(AI_HOURLY_MIN, value));
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<Record<string, any>>();
    const tracker = await this.getTracker(req);
    if (!AiThrottlerGuard.hourly.take(tracker, await this.hourlyLimit())) {
      throw new HttpException(AI_HOURLY_MESSAGE, HttpStatus.TOO_MANY_REQUESTS);
    }
    return super.canActivate(context);
  }

  protected async getTracker(req: Record<string, any>): Promise<string> {
    const userId = req?.user?.id;
    if (typeof userId === 'string' && userId) return `user:${userId}`;
    const forwarded = req?.ips?.length ? req.ips[0] : undefined;
    return `ip:${forwarded || req?.ip || 'unknown'}`;
  }
}

/** Per minute. A person typing does not come close; a loop does. */
export const AI_ANALYZE_PER_MINUTE = 20;
export const AI_ASK_PER_MINUTE = 30;
