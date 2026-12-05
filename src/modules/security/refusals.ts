import type { Request } from 'express';
import { logPath } from '../../shared/utils/log-path';
import { RequestWithSubject, subjectOf } from './global-abuse.guard';
import { securityMonitor } from './security-monitor';

/** Refusals that are the result of a block or an allowance, not a new burst. */
const NOT_A_STRIKE = new Set(['TEMPORARILY_BLOCKED', 'AI_DAILY_QUOTA', 'AI_TEMPORARILY_BLOCKED', 'LOGIN_LOCKED']);

const AI_ROUTE = /\/(ai|ai-diagnosis)\//;

/**
 * Sign-in, session refresh, sign-up and OTP routes keep their own limits, the
 * per-account login lock and the web captcha. A refusal there is not a strike:
 * the app refreshes sessions on its own, and a room on one wifi signing in
 * together must not lock the whole address out (PO 05/12/2026).
 */
const AUTH_ROUTE =
  /\/auth\/(login|refresh|register|verify-register-otp|resend-register-otp|forgot-password|reset-password|google|availability|verify-email|verify-phone)(\/|$)/;

/**
 * Only what a person does over and over counts towards a temporary block (PO
 * 05/12/2026): sending, saving, picking technicians, asking the assistant.
 * Reading is what screens do by themselves when they open or refresh, so a read
 * over the limit is refused for that minute and nothing more.
 */
export function countsAsStrike(request: Request, route: string, code: string): boolean {
  if (NOT_A_STRIKE.has(code) || AUTH_ROUTE.test(route)) return false;
  if ((request as { securityNoStrike?: boolean }).securityNoStrike) return false;
  const rateClass = (request as RequestWithSubject).securityRateClass;
  if (rateClass) return rateClass !== 'read';
  return !['GET', 'HEAD', 'OPTIONS'].includes(request.method);
}

/** The route without ids, so one screen on two orders is one route. */
export function routeShape(path: string): string {
  return path
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, ':id')
    .replace(/\/\d+(?=\/|$)/g, '/:n');
}

/**
 * Called by the global exception filter for every error response (05/12/2026).
 *
 * A 429 from any limit (the global one, RiskLimit, the throttles on sign-in, AI
 * and vouchers) is one strike for whoever sent it; enough strikes and the
 * account waits a while (SecurityMonitor.strike). On the assistant's routes it
 * also counts towards pausing only the assistant. A 5xx goes to the error list
 * on the admin page, with the route and the message only.
 */
export function recordRefusal(request: Request, status: number, code: string, message: string, exception: unknown): void {
  try {
    const route = routeShape(logPath(request.path || request.url?.split('?')[0] || ''));
    if (status === 429 && countsAsStrike(request, route, code)) {
      const who = subjectOf(request as RequestWithSubject);
      securityMonitor.strike(who.subject, `${request.method} ${route}`, { exempt: who.role === 'ADMIN' });
      if (AI_ROUTE.test(route)) securityMonitor.aiStrike(who.subject, route);
    }
    if (status >= 500) {
      const detail = exception instanceof Error ? `${exception.name}: ${exception.message}` : message;
      securityMonitor.recordError({ method: request.method, route, status, message: detail });
    }
  } catch {
    // Monitoring must never change the response.
  }
}
