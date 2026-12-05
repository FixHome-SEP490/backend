import {
  BadRequestException,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import type { Request } from 'express';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import { Role } from '../../shared/enums';
import { User } from '../users/entities/user.entity';
import { AiDiagnosisService } from '../ai-diagnosis/ai-diagnosis.service';
import { ConfigService } from '@nestjs/config';
import { COUNTERS, Counter, securityMonitor, subjectUserId } from './security-monitor';

const HOUR = 3_600_000;
const hoursOf = (raw: unknown, fallback = 24): number => {
  const n = Number(raw);
  return [1, 6, 24].includes(n) ? n : fallback;
};

/**
 * Admin: "Giám sát bảo mật" (05/12/2026). Reads the in-memory monitor, so
 * opening the page costs no database query except the names of blocked users.
 * Admin only; not delegable to a service manager.
 */
@ApiTags('Admin / Security')
@ApiBearerAuth()
@Controller('admin/security')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(Role.ADMIN)
export class AdminSecurityController {
  constructor(
    @InjectRepository(User) private readonly users: Repository<User>,
    private readonly ai: AiDiagnosisService,
    private readonly config: ConfigService,
  ) {}

  @Get('overview')
  @ApiOperation({ summary: 'Admin: 24-hour figures, current anomalies and health' })
  async overview() {
    const now = Date.now();
    const anomalies = securityMonitor.evaluate(now);
    const ai = await this.ai.checkAiServiceHealth().catch(() => ({ available: false, status: 'unavailable' }));
    return {
      startedAt: new Date(securityMonitor.startedAt).toISOString(),
      now: new Date(now).toISOString(),
      last24h: securityMonitor.sum(now, 24 * HOUR),
      lastHour: securityMonitor.sum(now, HOUR),
      latency: securityMonitor.latency(now, HOUR),
      activeBlocks: securityMonitor.listBlocks(now).length,
      anomalies: anomalies.map((a) => ({ ...a, since: new Date(a.since).toISOString() })),
      health: {
        uptimeSeconds: Math.round(process.uptime()),
        memoryMb: Math.round(process.memoryUsage().rss / 1048576),
        aiAvailable: ai.available === true,
        aiStatus: ai.status,
        captchaConfigured: Boolean((this.config.get<string>('TURNSTILE_SECRET') ?? '').trim()),
        aiKeyConfigured: Boolean((this.config.get<string>('AI_SERVICE_API_KEY') ?? '').trim()),
      },
    };
  }

  @Get('timeseries')
  @ApiOperation({ summary: 'Admin: counters per 5 minutes over 1, 6 or 24 hours' })
  timeseries(@Query('hours') hours?: string, @Query('metrics') metrics?: string) {
    const wanted = (metrics ?? '').split(',').filter((m): m is Counter => (COUNTERS as readonly string[]).includes(m));
    const series = securityMonitor.series(Date.now(), hoursOf(hours));
    return series.map((b) => ({
      start: new Date(b.start).toISOString(),
      p95: b.p95,
      ...(wanted.length ? Object.fromEntries(wanted.map((m) => [m, b.counts[m]])) : b.counts),
    }));
  }

  @Get('blocks')
  @ApiOperation({ summary: 'Admin: who is blocked right now, and until when' })
  async blocks() {
    const list = securityMonitor.listBlocks();
    const ids = [...new Set(list.map((b) => b.userId).filter((id): id is string => Boolean(id)))];
    const people = ids.length
      ? await this.users.find({ where: { id: In(ids) }, select: { id: true, fullName: true, email: true, role: true } })
      : [];
    const byId = new Map(people.map((p) => [p.id, p]));
    return list.map((b) => {
      const person = b.userId ? byId.get(b.userId) : undefined;
      return {
        subject: b.subject,
        kind: b.kind,
        reason: b.reason,
        since: new Date(b.since).toISOString(),
        until: new Date(b.until).toISOString(),
        ip: b.ip,
        strikes: b.strikes,
        user: person ? { id: person.id, fullName: person.fullName, email: person.email, role: person.role } : null,
      };
    });
  }

  @Post('blocks/release')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Admin: let a blocked account or address back in now' })
  release(@Query('subject') subject: string, @Req() req: Request & { user?: { id: string } }) {
    if (!subject || !/^(user:[0-9a-f-]{36}|ip:[0-9a-fA-F:.]{2,45}|login:[^\s]{1,300})$/.test(subject)) {
      throw new BadRequestException('Invalid subject');
    }
    const released = securityMonitor.release(subject, { userId: req.user?.id ?? 'unknown', ip: req.ip ?? null });
    return { released };
  }

  @Get('events')
  @ApiOperation({ summary: 'Admin: recent security events' })
  events(
    @Query('type') type?: string,
    @Query('subject') subject?: string,
    @Query('ip') ip?: string,
    @Query('hours') hours?: string,
    @Query('limit') limit?: string,
  ) {
    const h = Number(hours);
    return securityMonitor
      .listEvents({
        type: type || undefined,
        subject: subject || undefined,
        ip: ip || undefined,
        from: Number.isFinite(h) && h > 0 ? Date.now() - Math.min(h, 24) * HOUR : undefined,
        limit: Number(limit) || 200,
      })
      .map((e) => ({ ...e, at: new Date(e.at).toISOString(), userId: subjectUserId(e.subject) }));
  }

  @Get('errors')
  @ApiOperation({ summary: 'Admin: the latest server errors (5xx)' })
  errors() {
    return securityMonitor.listErrors().map((e) => ({ ...e, at: new Date(e.at).toISOString() }));
  }

  @Get('top')
  @ApiOperation({ summary: 'Admin: addresses, accounts or routes refused most often' })
  top(@Query('by') by?: string, @Query('hours') hours?: string) {
    const key = by === 'user' || by === 'route' ? by : 'ip';
    return securityMonitor.top(key, hoursOf(hours));
  }
}
