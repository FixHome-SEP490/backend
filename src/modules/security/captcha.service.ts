import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Request } from 'express';
import { securityMonitor } from './security-monitor';

const VERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
const TIMEOUT_MS = 5000;

/**
 * Cloudflare Turnstile, on the web only (05/12/2026; PO: no captcha on mobile).
 *
 * The web marks its requests with X-Client: web. Mobile does not send it and is
 * never asked: account lockout, the global limit and the OTP protect it. Anyone
 * can leave the header off, so a script can skip the captcha the same way; it
 * still meets the same lockout and limits.
 *
 * Without TURNSTILE_SECRET nothing is checked, so a laptop and the e2e tests run
 * as before. When Cloudflare cannot be reached the request goes through and is
 * logged: a captcha outage must not stop people signing in.
 */
@Injectable()
export class CaptchaService {
  private readonly logger = new Logger(CaptchaService.name);

  constructor(private readonly config: ConfigService) {}

  private secret(): string {
    return (this.config.get<string>('TURNSTILE_SECRET') ?? '').trim();
  }

  isWeb(req: Request): boolean {
    return String(req.headers['x-client'] ?? '').toLowerCase() === 'web';
  }

  /** Whether this request has to carry a captcha at all. */
  applies(req: Request): boolean {
    return Boolean(this.secret()) && this.isWeb(req);
  }

  /** Throws 400 CAPTCHA_REQUIRED unless the token is good or Cloudflare cannot be asked. */
  async verify(token: string | undefined, req: Request): Promise<void> {
    const secret = this.secret();
    if (!secret || !this.isWeb(req)) return;
    const ip = req.ip ?? '';
    if (!token) this.refuse(ip, 'missing');

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    try {
      const body = new URLSearchParams({ secret, response: String(token), remoteip: ip });
      const reply = await fetch(VERIFY_URL, { method: 'POST', body, signal: controller.signal });
      const data = (await reply.json()) as { success?: boolean; 'error-codes'?: string[] };
      if (data.success === true) return;
      const codes = data['error-codes'] ?? [];
      if (codes.includes('internal-error')) {
        this.unreachable(ip, 'internal-error');
        return;
      }
      this.refuse(ip, codes.join(',') || 'rejected');
    } catch (error) {
      if (error instanceof BadRequestException) throw error;
      this.unreachable(ip, error instanceof Error ? error.name : 'error');
    } finally {
      clearTimeout(timer);
    }
  }

  private refuse(ip: string, reason: string): never {
    securityMonitor.count('captchaFailed');
    securityMonitor.event('captcha_failed', `ip:${ip}`, { detail: reason });
    throw new BadRequestException({
      message: 'Vui lòng xác nhận bạn không phải người máy rồi thử lại.',
      code: 'CAPTCHA_REQUIRED',
    });
  }

  private unreachable(ip: string, reason: string): void {
    this.logger.warn(`Turnstile unreachable (${reason}); letting the request through`);
    securityMonitor.event('captcha_unreachable', `ip:${ip}`, { detail: reason });
  }
}
