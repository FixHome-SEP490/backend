import { GUARDS_METADATA } from '@nestjs/common/constants';
import { HttpException, type ExecutionContext } from '@nestjs/common';
import { ThrottlerGuard } from '@nestjs/throttler';
import { describe, expect, it, vi } from 'vitest';
import { AuthController } from '../../modules/auth/auth.controller';
import { AiDiagnosisController } from '../../modules/ai-diagnosis/ai-diagnosis.controller';
import { BookingsController } from '../../modules/bookings/bookings.controller';
import { VisitGroupsController } from '../../modules/visit-groups/visit-groups.controller';
import { CustomerWalletController } from '../../modules/finance/customer-wallet.controller';
import { FundedFinanceController } from '../../modules/finance/finance.controller';
import { VnpayController } from '../../modules/finance/vnpay/vnpay.controller';
import { ServiceOrdersController } from '../../modules/service-orders/service-orders.controller';
import { MediaController } from '../../modules/media/media.controller';
import { ConversationsController, MessagesController } from '../../modules/messaging/messaging.controller';
import { MessagingGateway } from '../../modules/messaging/messaging.gateway';

const RISK_LIMIT_METADATA = 'fixhome:risk-limit-bucket';

function bucketOf(handler: Function): string | undefined {
  return Reflect.getMetadata(RISK_LIMIT_METADATA, handler) as string | undefined;
}

function guardsOf(handler: Function): unknown[] {
  return (Reflect.getMetadata(GUARDS_METADATA, handler) as unknown[] | undefined) ?? [];
}

function guardName(guard: unknown): string | undefined {
  return typeof guard === 'function'
    ? guard.name
    : (guard as { constructor?: { name?: string } })?.constructor?.name;
}

function riskGuardOf(handler: Function): { canActivate: (context: ExecutionContext) => boolean } | undefined {
  return guardsOf(handler).find((guard) => guardName(guard) === 'RiskRateLimitGuard') as
    | { canActivate: (context: ExecutionContext) => boolean }
    | undefined;
}

function httpContext(handler: Function, request: Record<string, unknown>, response = { setHeader: vi.fn() }): ExecutionContext {
  return {
    getHandler: () => handler,
    switchToHttp: () => ({
      getRequest: () => request,
      getResponse: () => response,
    }),
  } as unknown as ExecutionContext;
}

describe('P0-1A risk rate limits', () => {
  it('uses one create bucket for solo and grouped visits and a separate consultation bucket', () => {
    expect(bucketOf(BookingsController.prototype.create)).toBe('booking-create');
    expect(bucketOf(VisitGroupsController.prototype.create)).toBe('booking-create');
    expect(bucketOf(VisitGroupsController.prototype.consultation)).toBe('booking-consultation');
    expect(bucketOf(BookingsController.prototype.rebook)).toBeUndefined();
    expect(bucketOf(BookingsController.prototype.confirmInterruptionRebook)).toBeUndefined();

    const bookingGuards = guardsOf(BookingsController.prototype.create).map(guardName);
    expect(bookingGuards).toEqual(['JwtAuthGuard', 'PermissionGuard', 'RiskRateLimitGuard']);
  });

  it('limits payment-init routes while leaving signed VNPay IPN, auth, and AI guards independent', () => {
    const paymentRoutes = [
      CustomerWalletController.prototype.topUp,
      CustomerWalletController.prototype.payWithWallet,
      ServiceOrdersController.prototype.createInvoiceVnpayUrl,
      VisitGroupsController.prototype.payWithVnpay,
      FundedFinanceController.prototype.soloVnpay,
      FundedFinanceController.prototype.visitVnpay,
      FundedFinanceController.prototype.soloWallet,
      FundedFinanceController.prototype.visitWallet,
    ];
    for (const route of paymentRoutes) expect(bucketOf(route)).toBe('user-payment-init');

    expect(bucketOf(VnpayController.prototype.ipn)).toBeUndefined();
    expect(guardsOf(AuthController.prototype.register).some((guard) => guard === ThrottlerGuard)).toBe(true);
    expect(bucketOf(AuthController.prototype.register)).toBeUndefined();
    expect(guardsOf(AiDiagnosisController.prototype.analyze).map(guardName)).toContain('AiThrottlerGuard');
    expect(bucketOf(AiDiagnosisController.prototype.analyze)).toBeUndefined();
  });

  it('keys shared booking bursts by authenticated actor and returns Retry-After on 429', () => {
    const soloGuard = riskGuardOf(BookingsController.prototype.create);
    const groupGuard = riskGuardOf(VisitGroupsController.prototype.create);
    expect(soloGuard).toBeDefined();
    expect(groupGuard).toBeDefined();

    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-04T02:30:00.000Z'));
    try {
      const sameNat = '203.0.113.8';
      for (let request = 0; request < 20; request += 1) {
        const handler = request % 2 === 0
          ? BookingsController.prototype.create
          : VisitGroupsController.prototype.create;
        expect(soloGuard!.canActivate(httpContext(handler, { user: { id: 'customer-a' }, ip: sameNat }))).toBe(true);
      }

      expect(groupGuard!.canActivate(httpContext(VisitGroupsController.prototype.create, {
        user: { id: 'customer-b' }, ip: sameNat,
      }))).toBe(true);

      const response = { setHeader: vi.fn() };
      let rateLimitError: unknown;
      try {
        soloGuard!.canActivate(httpContext(BookingsController.prototype.create, {
          user: { id: 'customer-a' }, ip: sameNat,
        }, response));
      } catch (error) {
        rateLimitError = error;
      }
      expect(rateLimitError).toBeInstanceOf(HttpException);
      expect((rateLimitError as HttpException).getStatus()).toBe(429);
      expect((rateLimitError as HttpException).message).toMatch(/too many requests/i);
      expect(response.setHeader).toHaveBeenCalledWith('Retry-After', '600');

      vi.advanceTimersByTime(10 * 60 * 1000);
      expect(groupGuard!.canActivate(httpContext(VisitGroupsController.prototype.create, {
        user: { id: 'customer-a' }, ip: sameNat,
      }))).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not trust caller-supplied X-Forwarded-For for anonymous IP fallback', () => {
    const guard = riskGuardOf(BookingsController.prototype.create);
    expect(guard).toBeDefined();

    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-04T03:00:00.000Z'));
    try {
      for (let request = 0; request < 20; request += 1) {
        expect(guard!.canActivate(httpContext(BookingsController.prototype.create, {
          ip: '203.0.113.12',
          headers: { 'x-forwarded-for': `198.51.100.${request + 1}` },
        }))).toBe(true);
      }
      expect(() => guard!.canActivate(httpContext(BookingsController.prototype.create, {
        ip: '203.0.113.12',
        headers: { 'x-forwarded-for': '192.0.2.99' },
      }))).toThrowError(/too many requests/i);
    } finally {
      vi.useRealTimers();
    }
  });

  it('guards upload and message mutations, while socket typing/call pressure is actor-scoped', async () => {
    expect(bucketOf(MediaController.prototype.uploadBookingPhoto)).toBe('media-upload');
    expect(bucketOf(MediaController.prototype.uploadBookingVideo)).toBe('media-video-upload');
    expect(bucketOf(MediaController.prototype.uploadFile)).toBe('media-upload');
    expect(bucketOf(ConversationsController.prototype.send)).toBe('message-write');
    expect(bucketOf(ConversationsController.prototype.sendAttachment)).toBe('message-attachment');
    expect(bucketOf(MessagesController.prototype.edit)).toBe('message-write');
    expect(bucketOf(MessagesController.prototype.remove)).toBe('message-write');

    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-04T04:00:00.000Z'));
    try {
      const emit = vi.fn();
      const gateway = Object.create(MessagingGateway.prototype) as unknown as {
        messagingService: { isMember: ReturnType<typeof vi.fn>; resolveCallPeer: ReturnType<typeof vi.fn> };
        onTyping: (socket: never, data: { conversationId: string }) => Promise<void>;
        onCallInvite: (socket: never, data: { conversationId: string }) => Promise<void>;
      };
      gateway.messagingService = {
        isMember: vi.fn().mockResolvedValue(true),
        resolveCallPeer: vi.fn().mockResolvedValue(null),
      };
      const actor = { id: 'socket-customer', role: 'customer' };
      const socket = {
        data: { user: actor },
        to: vi.fn(() => ({ emit })),
      };

      for (let event = 0; event < 60; event += 1) {
        await gateway.onTyping(socket as never, { conversationId: 'conversation-1' });
      }
      await gateway.onTyping({ ...socket, data: { user: actor } } as never, { conversationId: 'conversation-2' });
      expect(emit).toHaveBeenCalledTimes(60);

      for (let event = 0; event < 10; event += 1) {
        await gateway.onCallInvite(socket as never, { conversationId: 'conversation-1' });
      }
      await gateway.onCallInvite({ ...socket, data: { user: actor } } as never, { conversationId: 'conversation-2' });
      expect(gateway.messagingService.resolveCallPeer).toHaveBeenCalledTimes(10);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('socket refusals and temporary blocks (05/12/2026)', () => {
  it('never blocks a fast typist: typing refusals are dropped without a strike', async () => {
    const { consumeRiskRateLimit } = await import('./risk-rate-limit');
    const { securityMonitor } = await import('../../modules/security/security-monitor');
    securityMonitor.reset();
    const subject = 'user:typist-0512';
    const start = 1_800_000_000_000;
    // One keystroke event every 50 ms (a held Backspace) for 15 minutes: every
    // 10-second window overflows, which used to add a strike each time.
    for (let t = 0; t < 15 * 60_000; t += 50) consumeRiskRateLimit('socket-typing', subject, start + t);
    expect(consumeRiskRateLimit('socket-typing', subject, start + 15 * 60_000 + 10_001).allowed).toBe(true);
    expect(securityMonitor.activeBlock(subject, 'account', start + 15 * 60_000)).toBeNull();
    securityMonitor.reset();
  });

  it('still blocks a caller who keeps ringing past the limit', async () => {
    const { consumeRiskRateLimit } = await import('./risk-rate-limit');
    const { securityMonitor } = await import('../../modules/security/security-monitor');
    securityMonitor.reset();
    const subject = 'user:ringer-0512';
    const start = 1_800_100_000_000;
    for (let minute = 0; minute < 5; minute += 1) {
      for (let i = 0; i < 11; i += 1) consumeRiskRateLimit('socket-call-invite', subject, start + minute * 61_000 + i);
    }
    expect(securityMonitor.activeBlock(subject, 'account', start + 5 * 61_000)).not.toBeNull();
    securityMonitor.reset();
  });
});

describe('RiskRateLimitGuard refusals and temporary blocks (PO 05/12/2026)', () => {
  const refuse = async (bucket: string, user: string) => {
    const { RiskRateLimitGuard } = await import('./risk-rate-limit');
    const handler = () => undefined;
    Reflect.defineMetadata(RISK_LIMIT_METADATA, bucket, handler);
    const request: Record<string, unknown> = { user: { id: user }, ip: '1.1.1.1' };
    const ctx = { getHandler: () => handler, switchToHttp: () => ({ getRequest: () => request, getResponse: () => ({ setHeader: () => undefined }) }) };
    const guard = new RiskRateLimitGuard();
    for (let i = 0; i < 200; i++) {
      try { guard.canActivate(ctx as never); } catch { return request; }
    }
    throw new Error('never refused');
  };

  it('an hourly allowance (videos) is refused without a strike', async () => {
    expect((await refuse('media-video-upload', 'u-video-0512')).securityNoStrike).toBe(true);
  });

  it('a per-minute burst (messages) still counts', async () => {
    expect((await refuse('message-write', 'u-msg-0512')).securityNoStrike).toBeUndefined();
  });
});

describe('writes the apps send on their own count like reads (PO 05/12/2026)', () => {
  it('location pings and read receipts are in the read class, so they never lead to a block', async () => {
    const { RATE_CLASS_KEY } = await import('./rate-class.decorator');
    const { ServiceOrdersController } = await import('../../modules/service-orders/service-orders.controller');
    const { WarrantyClaimsTechnicianController } = await import('../../modules/service-orders/warranty-claims-technician.controller');
    const { TechniciansController } = await import('../../modules/technicians/technicians.controller');
    const { NotificationsController } = await import('../../modules/notifications/notifications.controller');
    const handlers: Function[] = [
      ServiceOrdersController.prototype.updateLocation,
      WarrantyClaimsTechnicianController.prototype.updateLocation,
      TechniciansController.prototype.reportLocation,
      ConversationsController.prototype.markRead,
      NotificationsController.prototype.markAsRead,
      NotificationsController.prototype.markAllAsRead,
    ];
    for (const handler of handlers) expect(Reflect.getMetadata(RATE_CLASS_KEY, handler), handler.name).toBe('read');
  });
});
