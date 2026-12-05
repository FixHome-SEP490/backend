import { Logger, Module, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ConfigModule } from '@nestjs/config';
import { AuthModule } from '../auth/auth.module';
import { AiDiagnosisModule } from '../ai-diagnosis/ai-diagnosis.module';
import { AuditLogService } from '../audit-log/audit-log.service';
import { User } from '../users/entities/user.entity';
import { GlobalAbuseGuard } from './global-abuse.guard';
import { AdminSecurityController } from './admin-security.controller';
import { securityMonitor } from './security-monitor';

/**
 * Basic protection against spam and guessing, and the admin page that watches
 * it (SEP-184, 05/12/2026). The global guard is registered here as APP_GUARD so
 * it runs before every route's own guards.
 */
@Module({
  imports: [ConfigModule, AuthModule, AiDiagnosisModule, TypeOrmModule.forFeature([User])],
  controllers: [AdminSecurityController],
  providers: [{ provide: APP_GUARD, useClass: GlobalAbuseGuard }],
})
export class SecurityModule implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger('Security');
  private timer: NodeJS.Timeout | null = null;

  constructor(private readonly audit: AuditLogService) {}

  onModuleInit(): void {
    securityMonitor.setAuditSink((entry) => {
      this.logger.warn(JSON.stringify({ evt: 'security', action: entry.action, subject: entry.subject, ...entry.detail }));
      void this.audit.log({
        actorUserId: entry.action === 'SECURITY_ADMIN_UNBLOCK' ? String(entry.detail.releasedBy ?? '') || null : entry.userId,
        actorRole: entry.action === 'SECURITY_ADMIN_UNBLOCK' ? 'ADMIN' : null,
        action: entry.action,
        resourceType: 'security',
        resourceId: entry.subject.slice(0, 128),
        after: entry.detail,
        ip: entry.ip,
      });
    });
    this.timer = setInterval(() => {
      try {
        securityMonitor.evaluate();
      } catch {
        // never let monitoring take the process down
      }
    }, 60_000);
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    securityMonitor.setAuditSink(null);
  }
}
