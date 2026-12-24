import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, EntityManager, Repository } from 'typeorm';
import { User } from '../users/entities/user.entity';
import { maskEmail, maskPhone } from '../technicians/service-manager-directory.service';
import { TechnicianProfile } from '../technicians/entities/technician-profile.entity';
import { Notification } from '../notifications/entities/notification.entity';
import { BusinessConfigService } from '../system-config/business-config.service';
import { AccountStatus, Role } from '../../shared/enums';
import { startBackgroundJob } from '../../common/background-job';
import { ReputationEvent } from './entities/reputation-event.entity';
import { banLabel, clampPoints, DEFAULT_PENALTY_RULES, PENALTY_RULE_KEYS, penaltyFor, penaltyRulesProblem, REPUTATION_START, suspensionEnd, violationOutcome, type PenaltyRules, type ViolationOutcome } from './reputation-rules';
import { andWhereTextMatches } from '../../shared/utils/list-search';
import { REPUTATION_STATES, REPUTATION_STATE_WHERE, toReputationStats, type ReputationState, type ReputationStats } from './reputation-stats';

function isReputationState(value: unknown): value is ReputationState {
  return typeof value === 'string' && (REPUTATION_STATES as readonly string[]).includes(value);
}

export interface ReputationViolation {
  userId: string;
  role: Role;
  reason: string;
  serviceOrderId?: string | null;
  cancellationId?: string | null;
  /** What the user is told happened, before the points (defaults to the historical "Huỷ đơn đã có …" line). */
  notice?: string;
}

/** The violation cost and penalty steps in force, read once for a preview and the deduction it promises. */
export interface ViolationTerms {
  cost: number;
  rules: PenaltyRules;
}

export interface ViolationPreview {
  applies: boolean;
  exemption: 'TECHNICIAN_REPLACEMENT_REPORTED' | null;
  outcome: ViolationOutcome | null;
}

/** Reputation points of customers and technicians (PO 08/10/2026), see reputation-rules.ts. */
@Injectable()
export class ReputationService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ReputationService.name);
  private resetTimer: NodeJS.Timeout | null = null;

  constructor(
    @InjectRepository(ReputationEvent) private readonly eventRepo: Repository<ReputationEvent>,
    @InjectRepository(User) private readonly userRepo: Repository<User>,
    private readonly dataSource: DataSource,
    private readonly configService: BusinessConfigService,
  ) {}

  onModuleInit(): void {
    this.resetTimer = startBackgroundJob('reputation reset', this.logger, async () => { await this.resetSweep(); });
  }

  onModuleDestroy(): void {
    if (this.resetTimer) clearInterval(this.resetTimer);
  }

  /**
   * Deduct the violation points inside the caller's transaction and apply the
   * penalty of the new score. A technician's replacement report reserves its
   * own SM responsibility review; cancellation must not infer fault from it.
   */
  async penalize(manager: EntityManager, v: ReputationViolation, terms?: ViolationTerms): Promise<ReputationEvent | null> {
    if (v.role !== Role.CUSTOMER && v.role !== Role.TECHNICIAN) return null;
    if (await this.replacementReported(manager, v)) return null;
    const user = await manager.findOne(User, { where: { id: v.userId }, lock: { mode: 'pessimistic_write' } });
    if (!user) return null;
    // A caller that showed a preview passes the terms it showed, so the deduction is exactly what was previewed (L02).
    const { cost, rules } = terms ?? await this.violationTerms();
    const before = user.reputationPoints ?? REPUTATION_START;
    const after = violationOutcome(before, cost, rules).pointsAfter;
    await manager.update(User, user.id, { reputationPoints: after });
    const penalty = await this.applyPenalty(manager, user, v.role, after, rules);
    const event = await manager.save(ReputationEvent, manager.create(ReputationEvent, {
      userId: user.id, kind: 'violation', delta: after - before, pointsAfter: after, reason: v.reason,
      penalty, serviceOrderId: v.serviceOrderId ?? null, cancellationId: v.cancellationId ?? null, actorUserId: null,
    }));
    await manager.insert(Notification, {
      userId: user.id,
      title: 'Bạn bị trừ điểm uy tín',
      message: `${v.notice ?? `Huỷ đơn đã có ${v.role === Role.CUSTOMER ? 'thợ nhận' : 'khách đặt'}`}: trừ ${before - after} điểm, còn ${after}/100.${penalty ? ' ' + penalty : ''}`,
      type: 'REPUTATION_CHANGED',
      referenceId: v.serviceOrderId ?? null,
      referenceType: v.serviceOrderId ? 'SERVICE_ORDER' : null,
      isRead: false,
    });
    return event;
  }

  /** The cost of one violation and the penalty steps, read once so a preview and its deduction use the same values. */
  async violationTerms(): Promise<ViolationTerms> {
    return { cost: await this.configService.getInt('reputation.violation_points', 10), rules: await this.penaltyRules() };
  }

  /**
   * What `penalize` would do now, without writing or locking anything (L02 cancel preview). Null when penalize
   * would not deduct at all for this role; `applies: false` when a replacement report exempts the technician.
   */
  async previewViolation(manager: EntityManager, v: Pick<ReputationViolation, 'userId' | 'role' | 'serviceOrderId'>, terms: ViolationTerms): Promise<ViolationPreview | null> {
    if (v.role !== Role.CUSTOMER && v.role !== Role.TECHNICIAN) return null;
    if (await this.replacementReported(manager, v)) return { applies: false, exemption: 'TECHNICIAN_REPLACEMENT_REPORTED', outcome: null };
    const user = await manager.findOne(User, { where: { id: v.userId }, select: { id: true, reputationPoints: true } });
    if (!user) return null;
    return { applies: true, exemption: null, outcome: violationOutcome(user.reputationPoints ?? REPUTATION_START, terms.cost, terms.rules) };
  }

  /** A technician who reported the order for replacement is reviewed by a manager instead of losing points here. */
  private async replacementReported(manager: EntityManager, v: Pick<ReputationViolation, 'userId' | 'role' | 'serviceOrderId'>): Promise<boolean> {
    if (v.role !== Role.TECHNICIAN || !v.serviceOrderId) return false;
    const reported = await manager.query(
      `SELECT 1 FROM "support_cases" WHERE "service_order_id" = $1 AND "created_by_user_id" = $2 AND "case_type" = 'technician_replacement' LIMIT 1`,
      [v.serviceOrderId, v.userId],
    );
    return reported.length > 0;
  }

  /** Caller locks the typed case first and owns the transaction. The unique case index is the final backstop. */
  async penalizeReviewedCase(manager: EntityManager, input: {
    caseId: string; technicianId: string; serviceOrderId: string | null; actorId: string; reason: string;
  }): Promise<ReputationEvent> {
    const prior = await manager.findOne(ReputationEvent, { where: { supportCaseId: input.caseId } });
    if (prior) throw new ConflictException('Báo cáo này đã có sự kiện điểm uy tín.');
    const user = await manager.findOne(User, { where: { id: input.technicianId }, lock: { mode: 'pessimistic_write' } });
    if (!user || user.role !== Role.TECHNICIAN) throw new NotFoundException('Không tìm thấy kỹ thuật viên.');
    const cost = await this.configService.getInt('reputation.violation_points', 10);
    if (!Number.isSafeInteger(cost) || cost <= 0 || cost > 100) throw new ConflictException('Cấu hình điểm uy tín không hợp lệ.');
    const before = user.reputationPoints ?? REPUTATION_START;
    const after = clampPoints(before - cost);
    await manager.update(User, user.id, { reputationPoints: after });
    const penalty = await this.applyPenalty(manager, user, Role.TECHNICIAN, after);
    const event = await manager.save(ReputationEvent, manager.create(ReputationEvent, {
      userId: user.id, kind: 'violation', delta: after - before, pointsAfter: after,
      reason: input.reason, penalty, serviceOrderId: input.serviceOrderId,
      cancellationId: null, supportCaseId: input.caseId, actorUserId: input.actorId,
    }));
    await manager.insert(Notification, { userId: user.id,
      title: 'Điểm uy tín sau xem xét',
      message: `Quản lý đã xác minh trách nhiệm trong báo cáo và trừ ${before - after} điểm, còn ${after}/100.${penalty ? ' ' + penalty : ''}`,
      type: 'REPUTATION_CHANGED', referenceType: 'SUPPORT_CASE', referenceId: input.caseId, isRead: false });
    return event;
  }

  /**
   * Warranty penalty (PO 04/11/2026): only after a manager confirmed the decline was not
   * justified, the technician did not show, or the item could not be fixed in time.
   * One event per claim and cause; the caller locks the claim and owns the transaction.
   */
  async penalizeWarranty(manager: EntityManager, input: {
    claimId: string; cause: 'decline' | 'no_show' | 'unfixed'; technicianId: string;
    serviceOrderId: string | null; actorId: string; reason: string;
  }): Promise<ReputationEvent | null> {
    const prior = await manager.findOne(ReputationEvent, { where: { warrantyClaimId: input.claimId, warrantyCause: input.cause } });
    if (prior) return null;
    const user = await manager.findOne(User, { where: { id: input.technicianId }, lock: { mode: 'pessimistic_write' } });
    if (!user || user.role !== Role.TECHNICIAN) return null;
    const cost = await this.configService.getInt('reputation.warranty_violation_points', 5);
    if (!Number.isSafeInteger(cost) || cost <= 0 || cost > 100) throw new ConflictException('Cấu hình điểm uy tín bảo hành không hợp lệ.');
    const before = user.reputationPoints ?? REPUTATION_START;
    const after = clampPoints(before - cost);
    await manager.update(User, user.id, { reputationPoints: after });
    const penalty = await this.applyPenalty(manager, user, Role.TECHNICIAN, after);
    // The event's penalty column is varchar(40): the ban sentence goes into the notification only.
    let banNote = '';
    // PO 22/12/2026: an unjustified decline also bars new jobs for a while (its own column: warranty claims keep reaching the technician).
    const banDays = input.cause === 'decline' ? await this.configService.getInt('warranty.decline_ban_days', 7) : 0;
    if (banDays > 0) {
      const profile = await manager.findOne(TechnicianProfile, { where: { userId: user.id }, lock: { mode: 'pessimistic_write' } });
      if (profile) {
        const until = new Date(Date.now() + banDays * 86_400_000);
        await manager.update(TechnicianProfile, profile.id, { newJobBannedUntil: profile.newJobBannedUntil && profile.newJobBannedUntil > until ? profile.newJobBannedUntil : until });
        banNote = `Tạm ngưng nhận đơn mới ${banDays} ngày (bảo hành vẫn nhận bình thường).`;
      }
    }
    const event = await manager.save(ReputationEvent, manager.create(ReputationEvent, {
      userId: user.id, kind: 'violation', delta: after - before, pointsAfter: after,
      reason: input.reason, penalty, serviceOrderId: input.serviceOrderId,
      cancellationId: null, warrantyClaimId: input.claimId, warrantyCause: input.cause, actorUserId: input.actorId,
    }));
    await manager.insert(Notification, { userId: user.id,
      title: 'Điểm uy tín sau xem xét bảo hành',
      message: `Quản lý đã xác nhận bạn chưa hoàn thành nghĩa vụ bảo hành (${input.reason}): trừ ${before - after} điểm, còn ${after}/100.${penalty ? ' ' + penalty : ''}${banNote ? ' ' + banNote : ''}`,
      type: 'REPUTATION_CHANGED', referenceType: 'WARRANTY_CLAIM', referenceId: input.claimId, isRead: false });
    return event;
  }

  /**
   * The penalty steps the admin set (reputation.penalty_*, 60 s config cache, no extra query).
   * A set that breaks the order falls back to the defaults as a whole, never half of each.
   */
  async penaltyRules(): Promise<PenaltyRules> {
    const entries = await Promise.all((Object.keys(PENALTY_RULE_KEYS) as Array<keyof PenaltyRules>)
      .map(async (k) => [k, await this.configService.getInt(PENALTY_RULE_KEYS[k], DEFAULT_PENALTY_RULES[k])] as const));
    const rules = Object.fromEntries(entries) as unknown as PenaltyRules;
    const problem = penaltyRulesProblem(rules);
    if (problem) {
      this.logger.warn(`reputation penalty config ignored, defaults used: ${problem}`);
      return { ...DEFAULT_PENALTY_RULES };
    }
    return rules;
  }

  /** Suspends or locks by the new score; returns a short Vietnamese description, or null. */
  private async applyPenalty(manager: EntityManager, user: User, role: Role, points: number, rules?: PenaltyRules): Promise<string | null> {
    const penalty = penaltyFor(points, rules ?? await this.penaltyRules());
    if (penalty.kind === 'none') return null;
    if (penalty.kind === 'lock') {
      await manager.update(User, user.id, { status: AccountStatus.LOCKED });
      return 'Tài khoản bị khoá vì hết điểm uy tín.';
    }
    if (role === Role.CUSTOMER) {
      const until = suspensionEnd(user.bookingSuspendedUntil, penalty.hours);
      await manager.update(User, user.id, { bookingSuspendedUntil: until });
    } else {
      const profile = await manager.findOne(TechnicianProfile, { where: { userId: user.id }, lock: { mode: 'pessimistic_write' } });
      if (profile) await manager.update(TechnicianProfile, profile.id, { workSuspendedUntil: suspensionEnd(profile.workSuspendedUntil, penalty.hours) });
    }
    return `Tạm khoá ${role === Role.CUSTOMER ? 'đặt lịch' : 'nhận việc'} ${penalty.label}.`;
  }

  /**
   * Service Manager / admin change with a reason. Lowering applies the penalty
   * of the new score; raising to the first threshold (70 by default) or more lifts a running suspension (the
   * staff member decided the violation did not stand). A locked account is
   * unlocked by an admin through the user status, not here.
   */
  async adjust(actor: { id: string; role: string }, userId: string, delta: number, reason: string): Promise<{ points: number; event: ReputationEvent }> {
    if (!Number.isInteger(delta) || delta === 0 || Math.abs(delta) > 100) throw new BadRequestException('Số điểm điều chỉnh từ -100 đến 100, khác 0');
    if (!reason?.trim() || reason.trim().length < 5) throw new BadRequestException('Ghi lý do điều chỉnh, tối thiểu 5 ký tự');
    return this.dataSource.transaction(async (manager) => {
      const user = await manager.findOne(User, { where: { id: userId }, lock: { mode: 'pessimistic_write' } });
      if (!user || (user.role !== Role.CUSTOMER && user.role !== Role.TECHNICIAN)) throw new NotFoundException('Không tìm thấy khách hàng hoặc kỹ thuật viên');
      const before = user.reputationPoints ?? REPUTATION_START;
      const after = clampPoints(before + delta);
      await manager.update(User, user.id, { reputationPoints: after });
      let penalty: string | null = null;
      if (after < before) {
        penalty = await this.applyPenalty(manager, user, user.role, after);
      } else if (after >= (await this.penaltyRules()).suspendBelow) {
        if (user.role === Role.CUSTOMER) await manager.update(User, user.id, { bookingSuspendedUntil: null });
        else await manager.update(TechnicianProfile, { userId: user.id }, { workSuspendedUntil: null, newJobBannedUntil: null });
        penalty = 'Gỡ tạm khoá.';
      }
      const event = await manager.save(ReputationEvent, manager.create(ReputationEvent, {
        userId: user.id, kind: 'adjustment', delta: after - before, pointsAfter: after, reason: reason.trim(), penalty, actorUserId: actor.id,
      }));
      await manager.insert(Notification, {
        userId: user.id,
        title: 'Điểm uy tín được điều chỉnh',
        message: `Quản lý điều chỉnh ${after - before > 0 ? '+' : ''}${after - before} điểm, còn ${after}/100. Lý do: ${reason.trim()}`,
        type: 'REPUTATION_CHANGED',
        isRead: false,
      });
      return { points: after, event };
    });
  }

  /** Back to 100 every reset period; locked accounts are left as they are. */
  async resetSweep(): Promise<number> {
    const months = await this.configService.getInt('reputation.reset_months', 2);
    // For UPDATE ... RETURNING the Postgres driver answers [rows, rowCount], not the rows: reading it
    // as rows made every sweep since 09/10/2026 write NaN and fail (PO 14/10/2026).
    const result: unknown = await this.dataSource.query(
      `UPDATE "users" u SET "reputation_points" = 100, "reputation_period_start" = now()
         FROM (SELECT "id", "reputation_points" AS before FROM "users"
                WHERE "role" IN ('customer', 'technician') AND "status" <> 'locked'
                  AND "reputation_period_start" <= now() - make_interval(months => $1)
                FOR UPDATE) old
        WHERE u."id" = old."id"
        RETURNING u."id", old.before`,
      [months],
    );
    const rows = (Array.isArray(result) && Array.isArray(result[0]) ? result[0] : result) as Array<{ id: string; before: number }>;
    const changed = rows.filter((r) => Number(r.before) !== REPUTATION_START);
    for (const r of changed) {
      await this.eventRepo.save(this.eventRepo.create({
        userId: r.id, kind: 'reset', delta: REPUTATION_START - Number(r.before), pointsAfter: REPUTATION_START, reason: `Làm mới điểm định kỳ ${months} tháng`,
      }));
    }
    return changed.length;
  }

  /**
   * `forServiceManager` (D4, Tab BA 24/12/2026): phone and email come back masked with the SM directory masks and the
   * search matches the name only, the same as GET /users for a service manager. An admin sees and searches them in full.
   */
  async list(query: { role?: string; search?: string; state?: string; page?: number; pageSize?: number }, options: { forServiceManager?: boolean } = {}) {
    const page = Math.max(1, Number(query.page) || 1);
    const pageSize = Math.min(100, Math.max(1, Number(query.pageSize) || 20));
    const qb = this.userRepo.createQueryBuilder('u')
      .leftJoin(TechnicianProfile, 'tp', 'tp.userId = u.id')
      .select(['u.id AS id', 'u.fullName AS "fullName"', 'u.email AS email', 'u.phoneNumber AS "phoneNumber"', 'u.role AS role', 'u.status AS status',
        'u.reputationPoints AS "reputationPoints"', 'u.bookingSuspendedUntil AS "bookingSuspendedUntil"', 'tp.workSuspendedUntil AS "workSuspendedUntil"'])
      .where('u.role IN (:...roles)', { roles: query.role === 'customer' || query.role === 'technician' ? [query.role] : ['customer', 'technician'] });
    andWhereTextMatches(qb, options.forServiceManager ? ['u.fullName'] : ['u.fullName', 'u.email', 'u.phoneNumber'], query.search);
    if (isReputationState(query.state)) qb.andWhere(`(${REPUTATION_STATE_WHERE[query.state]})`, { lowBelow: (await this.penaltyRules()).suspendBelow });
    const total = await qb.getCount();
    const data = await qb.orderBy('u.reputationPoints', 'ASC').addOrderBy('u.fullName', 'ASC').offset((page - 1) * pageSize).limit(pageSize).getRawMany();
    return {
      data: data.map((r) => ({
        ...r,
        ...(options.forServiceManager ? { email: maskEmail(r.email ?? null), phoneNumber: maskPhone(r.phoneNumber ?? null) } : {}),
        reputationPoints: Number(r.reputationPoints),
      })),
      meta: { page, limit: pageSize, total, totalPages: Math.ceil(total / pageSize) },
    };
  }

  /**
   * Stat cards and role filter counts of the Service Manager page (BUG 318), over
   * every customer and technician account, not the page on screen, in one
   * aggregate query. The cards follow the role filter; the role counts never do.
   */
  async stats(query: { role?: string }): Promise<ReputationStats & { lowBelow: number; rules: PenaltyRules }> {
    const scope = query.role === 'customer' || query.role === 'technician' ? [query.role] : ['customer', 'technician'];
    const rules = await this.penaltyRules();
    const qb = this.userRepo.createQueryBuilder('u')
      .leftJoin(TechnicianProfile, 'tp', 'tp.userId = u.id')
      .select('COUNT(*)', 'all')
      .addSelect(`COUNT(*) FILTER (WHERE u.role = 'customer')`, 'customer')
      .addSelect(`COUNT(*) FILTER (WHERE u.role = 'technician')`, 'technician')
      .addSelect('COUNT(*) FILTER (WHERE u.role IN (:...scope))', 'total')
      .where('u.role IN (:...roles)', { roles: ['customer', 'technician'] })
      .setParameter('scope', scope)
      .setParameter('lowBelow', rules.suspendBelow);
    for (const state of REPUTATION_STATES) {
      qb.addSelect(`COUNT(*) FILTER (WHERE u.role IN (:...scope) AND (${REPUTATION_STATE_WHERE[state]}))`, state);
    }
    // The steps in force travel with the counts: the page labels its "low" card and previews adjustments with them.
    return { ...toReputationStats(await qb.getRawOne()), lowBelow: rules.suspendBelow, rules };
  }

  /** The customer's or technician's own score for the profile page: points, when they reset, any running ban and why the score moved. */
  async mine(userId: string) {
    const user = await this.userRepo.findOne({ where: { id: userId } });
    if (!user || (user.role !== Role.CUSTOMER && user.role !== Role.TECHNICIAN)) throw new NotFoundException('Chỉ khách hàng và kỹ thuật viên có điểm uy tín');
    const months = await this.configService.getInt('reputation.reset_months', 2);
    const violationPoints = await this.configService.getInt('reputation.violation_points', 10);
    const r = await this.penaltyRules();
    const resetsAt = new Date(user.reputationPeriodStart ?? new Date());
    resetsAt.setMonth(resetsAt.getMonth() + months);
    const ban = user.role === Role.CUSTOMER
      ? user.bookingSuspendedUntil
      : (await this.dataSource.manager.findOne(TechnicianProfile, { where: { userId } }))?.workSuspendedUntil;
    const events = await this.eventRepo.find({ where: { userId }, order: { createdAt: 'DESC' }, take: 20 });
    return {
      points: user.reputationPoints ?? REPUTATION_START,
      periodStart: user.reputationPeriodStart ?? null,
      resetsAt,
      suspendedUntil: ban && new Date(ban) > new Date() ? ban : null,
      locked: user.status === AccountStatus.LOCKED,
      // The rules in force, so the profile cards show the admin's values instead of copies of the defaults.
      rules: {
        violationPoints, resetMonths: months,
        steps: [
          { below: r.suspendBelow, hours: r.suspendHours, label: banLabel(r.suspendHours) },
          { below: r.longBelow, hours: r.longHours, label: banLabel(r.longHours) },
          { atMost: r.maxAtMost, hours: r.maxHours, label: banLabel(r.maxHours) },
        ],
      },
      events: events.map((e) => ({ id: e.id, kind: e.kind, delta: e.delta, pointsAfter: e.pointsAfter, reason: e.reason, penalty: e.penalty ?? null, createdAt: e.createdAt })),
    };
  }

  async events(userId: string): Promise<ReputationEvent[]> {
    return this.eventRepo.find({ where: { userId }, order: { createdAt: 'DESC' }, take: 100 });
  }
}
