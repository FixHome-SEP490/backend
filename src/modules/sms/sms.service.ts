// src/modules/sms/sms.service.ts
import {
  BadRequestException,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

/**
 * Phone OTP through eOTP (https://eotp.com.vn). eOTP generates, expires and
 * rate-limits the code; we only remember the request_id that verify needs.
 */
@Injectable()
export class SmsService {
  private readonly logger = new Logger(SmsService.name);
  // ponytail: in-memory, lost on restart and per instance; move to a DB table if we run several instances
  private readonly requests = new Map<string, string>();

  constructor(private readonly configService: ConfigService) {}

  /** 0394060729 -> +84394060729 */
  toE164(phone: string): string {
    const p = phone.replace(/[\s.-]/g, '');
    if (p.startsWith('+')) return p;
    if (p.startsWith('0')) return `+84${p.slice(1)}`;
    return `+${p}`;
  }

  async sendOtp(phone: string): Promise<void> {
    const to = this.toE164(phone);
    const res = await this.call('send', { phone: to, channel: 'sms' });
    this.requests.set(to, String(res.request_id));
  }

  /** true when eOTP approves the code; false when it is wrong, expired or already used. */
  async checkOtp(phone: string, code: string): Promise<boolean> {
    const to = this.toE164(phone);
    const requestId = this.requests.get(to);
    if (!requestId) return false;
    const res = await this.call('verify', { request_id: requestId, code: code.trim() });
    if (res.verified) this.requests.delete(to);
    return res.verified === true;
  }

  private async call(
    path: 'send' | 'verify',
    body: Record<string, string>,
  ): Promise<{ request_id?: string; verified?: boolean; error?: string }> {
    const key = this.configService.get<string>('EOTP_API_KEY');
    const secret = this.configService.get<string>('EOTP_API_SECRET');
    if (!key || !secret) {
      throw new ServiceUnavailableException('SMS chưa được cấu hình (EOTP_*)');
    }

    const res = await fetch(`https://eotp.com.vn/api/v1/otp/${path}`, {
      method: 'POST',
      headers: {
        'X-Api-Key': key,
        'X-Api-Secret': secret,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });
    const json = (await res.json().catch(() => ({}))) as {
      request_id?: string;
      verified?: boolean;
      error?: string;
    };

    if (res.ok) return json;
    this.logger.error(`eOTP ${path} ${res.status}: ${JSON.stringify(json)}`);
    // A wrong, expired or cancelled code is a 4xx on verify, not an outage.
    if (path === 'verify' && res.status >= 400 && res.status < 500 && res.status !== 429)
      return { verified: false };
    if (res.status === 429) throw new BadRequestException('Gửi quá nhiều lần, vui lòng thử lại sau');
    throw new ServiceUnavailableException('Không gửi được SMS, vui lòng thử lại sau');
  }
}
