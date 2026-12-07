import {
  CanActivate,
  ExecutionContext,
  HttpException,
  HttpStatus,
  Injectable,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import type { Request, Response } from 'express';
import { RATE_CLASS_KEY, SKIP_GLOBAL_LIMIT_KEY } from '../../common/rate-limit/rate-class.decorator';
import { RateClass, securityLimits, securityMonitor } from './security-monitor';

export interface SecuritySubject {
  subject: string;
  userId: string | null;
  role: string | null;
}

export type RequestWithSubject = Request & { securitySubject?: SecuritySubject; securityRateClass?: RateClass };

const vnTime = (ms: number) =>
  new Date(ms).toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Ho_Chi_Minh' });

/**
 * One limit on every route, counted per account (per address before sign-in),
 * and the temporary block once someone keeps hitting limits (05/12/2026).
 *
 * Runs before the route's own guards, so the account is read from the bearer
 * token here: a signature check, no database. A bad or expired token is treated
 * as anonymous; the route's JwtAuthGuard still refuses it as before.
 *
 * Limits sit well above what a person does (SECURITY-PLAN 2.6): the busiest
 * mobile screens poll about 35 times a minute, the read limit is 240. Routes
 * with their own limit keep it; theirs is lower and is reached first.
 */
@Injectable()
export class GlobalAbuseGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly jwt: JwtService,
  ) {}

  canActivate(context: ExecutionContext): boolean {
    if (context.getType() !== 'http') return true;
    const targets = [context.getHandler(), context.getClass()];
    if (this.reflector.getAllAndOverride<boolean>(SKIP_GLOBAL_LIMIT_KEY, targets)) return true;

    const req = context.switchToHttp().getRequest<RequestWithSubject>();
    const res = context.switchToHttp().getResponse<Response>();
    const who = this.identify(req);
    req.securitySubject = who;

    if (who.role !== 'ADMIN') {
      const block = securityMonitor.activeBlock(who.subject, 'account');
      if (block) {
        res.setHeader?.('Retry-After', String(Math.max(1, Math.ceil((block.until - Date.now()) / 1000))));
        throw new HttpException(
          {
            message: `Bạn thao tác quá nhanh nên tài khoản tạm khoá đến ${vnTime(block.until)}. Vui lòng thử lại sau.`,
            code: 'TEMPORARILY_BLOCKED',
          },
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }
    }

    const rateClass: RateClass =
      this.reflector.getAllAndOverride<RateClass>(RATE_CLASS_KEY, targets) ??
      (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS' ? 'read' : 'write');
    req.securityRateClass = rateClass;
    const limit = securityLimits.perMinute(rateClass, who.userId === null);
    const decision = securityMonitor.consume(`global-${rateClass}:${who.subject}`, limit, 60_000);
    if (!decision.allowed) {
      res.setHeader?.('Retry-After', String(decision.retryAfterSeconds));
      throw new HttpException(
        { message: 'Bạn thao tác quá nhanh. Vui lòng chờ một chút rồi thử lại.', code: 'RATE_LIMITED' },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    return true;
  }

  private identify(req: Request): SecuritySubject {
    const header = req.headers?.authorization;
    if (typeof header === 'string' && header.startsWith('Bearer ')) {
      try {
        const payload = this.jwt.verify<{ sub?: unknown; role?: unknown; purpose?: unknown }>(header.slice(7));
        if (typeof payload.sub === 'string' && payload.purpose === undefined) {
          return { subject: `user:${payload.sub}`, userId: payload.sub, role: typeof payload.role === 'string' ? payload.role : null };
        }
      } catch {
        // Anonymous; the route's own guard decides what an invalid token gets.
      }
    }
    return { subject: `ip:${req.ip || req.socket?.remoteAddress || 'unknown'}`, userId: null, role: null };
  }
}

/** Who a request is, for code that runs after the global guard. */
export function subjectOf(req: RequestWithSubject): SecuritySubject {
  if (req.securitySubject) return req.securitySubject;
  const user = (req as Request & { user?: { id?: string; role?: string } }).user;
  if (user?.id) return { subject: `user:${user.id}`, userId: user.id, role: user.role ?? null };
  return { subject: `ip:${req.ip || 'unknown'}`, userId: null, role: null };
}
