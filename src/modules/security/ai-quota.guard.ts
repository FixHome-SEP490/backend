import {
  CanActivate,
  ExecutionContext,
  HttpException,
  HttpStatus,
  Injectable,
  UseGuards,
  applyDecorators,
} from '@nestjs/common';
import { RequestWithSubject, subjectOf } from './global-abuse.guard';
import { securityMonitor } from './security-monitor';

const vnTime = (ms: number) =>
  new Date(ms).toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Ho_Chi_Minh' });

/**
 * A day's use of the assistant, per customer (per address when anonymous), and
 * a pause for whoever keeps tripping the per-minute limit (05/12/2026).
 *
 * Every message reaches a model on a rented GPU. Both refusals come back as 429
 * with their own code, which the apps treat exactly like the assistant being
 * unavailable: booking carries on without it.
 */
@Injectable()
export class AiQuotaGuard implements CanActivate {
  constructor(private readonly kind: 'ask' | 'analyze') {}

  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<RequestWithSubject>();
    const who = subjectOf(req);
    const blocked = securityMonitor.activeBlock(who.subject, 'ai');
    if (blocked) {
      throw new HttpException(
        {
          message: `Trợ lý AI tạm nghỉ với bạn đến ${vnTime(blocked.until)} vì nhận quá nhiều câu hỏi liên tục. Bạn vẫn đặt lịch bình thường.`,
          code: 'AI_TEMPORARILY_BLOCKED',
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    if (!securityMonitor.useAiAllowance(who.subject, this.kind, who.userId === null)) {
      throw new HttpException(
        {
          message: 'Bạn đã dùng hết lượt hỏi trợ lý hôm nay, mai dùng tiếp nhé. Bạn vẫn đặt lịch bình thường.',
          code: 'AI_DAILY_QUOTA',
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    return true;
  }
}

/** Declare after the auth and per-minute guards, so the customer is known and refusals there do not use the allowance. */
export const AiQuota = (kind: 'ask' | 'analyze') => applyDecorators(UseGuards(new AiQuotaGuard(kind)));
