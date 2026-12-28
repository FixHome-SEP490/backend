// src/modules/audit-log/audit-log.service.ts
import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { AuditLog } from './entities/audit-log.entity';
import { User } from '../users/entities/user.entity';

/** An audit row as the admin list returns it: the actor's name and email come from the same query. */
export type AuditLogListItem = AuditLog & { actorName: string | null; actorEmail: string | null };

export interface AuditEntry {
  actorUserId: string | null;
  actorRole: string | null;
  action: string;
  resourceType: string;
  resourceId?: string | null;
  before?: Record<string, unknown> | null;
  after?: Record<string, unknown> | null;
  ip?: string | null;
  userAgent?: string | null;
}

/**
 * Programmatic audit logging service.
 * P10.1 #10: Required for lock user, assign override, config changes,
 * cancellations, waive strike, price changes.
 *
 * Usage:
 *   await this.auditService.log({
 *     actorUserId: user.id,
 *     actorRole: user.role,
 *     action: 'CONFIG_UPDATE',
 *     resourceType: 'system_config',
 *     resourceId: key,
 *     before: { value: oldValue },
 *     after: { value: newValue },
 *   });
 */
@Injectable()
export class AuditLogService {
  private readonly logger = new Logger(AuditLogService.name);

  constructor(
    @InjectRepository(AuditLog)
    private readonly auditRepo: Repository<AuditLog>,
  ) {}

  /** Record an audit log entry. Never throws — logs error internally. */
  async log(entry: AuditEntry): Promise<void> {
    try {
      await this.auditRepo.insert({
        actorUserId: entry.actorUserId,
        actorRole: entry.actorRole,
        action: entry.action,
        resourceType: entry.resourceType,
        resourceId: entry.resourceId ?? null,
        before: entry.before ?? null,
        after: entry.after ?? null,
        ip: entry.ip ?? null,
        userAgent: entry.userAgent ?? null,
      });
    } catch (error) {
      // Audit logging must never crash the business operation
      this.logger.error(
        `Failed to record audit: ${entry.action} on ${entry.resourceType}`,
        error,
      );
    }
  }

  /**
   * Log within an existing transaction (e.g., inside state transitions — D-22).
   * Caller provides the EntityManager from their transaction.
   */
  async logWithManager(
    manager: import('typeorm').EntityManager,
    entry: AuditEntry,
  ): Promise<void> {
    try {
      await manager.insert(AuditLog, {
        actorUserId: entry.actorUserId,
        actorRole: entry.actorRole,
        action: entry.action,
        resourceType: entry.resourceType,
        resourceId: entry.resourceId ?? null,
        before: entry.before ?? null,
        after: entry.after ?? null,
        ip: entry.ip ?? null,
        userAgent: entry.userAgent ?? null,
      });
    } catch (error) {
      this.logger.error(
        `Failed to record transactional audit: ${entry.action} on ${entry.resourceType}`,
        error,
      );
    }
  }

  /**
   * Strict transactional variant for governance/security-sensitive actions.
   * Uses the caller's EntityManager so the audit row joins the ambient
   * transaction; logs the failure, then rethrows so the transaction aborts
   * instead of silently succeeding without an audit trail. Callers opt in
   * explicitly; legacy normal-flow callers keep fail-open `logWithManager`.
   */
  async logWithManagerStrict(
    manager: import('typeorm').EntityManager,
    entry: AuditEntry,
  ): Promise<void> {
    try {
      await manager.insert(AuditLog, {
        actorUserId: entry.actorUserId,
        actorRole: entry.actorRole,
        action: entry.action,
        resourceType: entry.resourceType,
        resourceId: entry.resourceId ?? null,
        before: entry.before ?? null,
        after: entry.after ?? null,
        ip: entry.ip ?? null,
        userAgent: entry.userAgent ?? null,
      });
    } catch (error) {
      this.logger.error(
        `Failed to record strict transactional audit: ${entry.action} on ${entry.resourceType}`,
        error,
      );
      throw error;
    }
  }

  /** Query audit logs (for admin UI). */
  async findAll(options: {
    page: number;
    limit: number;
    resourceType?: string;
    actorUserId?: string;
    action?: string;
  }): Promise<{ data: AuditLogListItem[]; total: number }> {
    // One query: the actor's name and email are joined in, only those two columns (never the password hash).
    const qb = this.auditRepo
      .createQueryBuilder('log')
      .leftJoinAndMapOne('log.actor', User, 'actor', 'actor.id = log.actorUserId')
      .select(['log', 'actor.id', 'actor.fullName', 'actor.email']);
    // Physical legacy observations are SM-only, including their notes/evidence.
    // The official readback is the guarded legacy part-return API.
    qb.andWhere('log.action <> :privateAction', { privateAction: 'SM_LEGACY_PARTS_MANUAL_REVIEW' });

    if (options.resourceType) {
      qb.andWhere('log.resourceType = :resourceType', {
        resourceType: options.resourceType,
      });
    }
    if (options.actorUserId) {
      qb.andWhere('log.actorUserId = :actorUserId', {
        actorUserId: options.actorUserId,
      });
    }
    if (options.action) {
      qb.andWhere('log.action = :action', { action: options.action });
    }

    qb.orderBy('log.createdAt', 'DESC')
      .offset((options.page - 1) * options.limit)
      .limit(options.limit);

    const [rows, total] = await qb.getManyAndCount();
    const data = rows.map((row) => {
      const { actor, ...log } = row as AuditLog & { actor?: Pick<User, 'fullName' | 'email'> | null };
      return { ...log, actorName: actor?.fullName ?? null, actorEmail: actor?.email ?? null } as AuditLogListItem;
    });
    return { data, total };
  }

  /** Find a single audit log by ID. Returns null if not found. */
  async findById(id: string): Promise<AuditLog | null> {
    const entry = await this.auditRepo.findOneBy({ id });
    return entry?.action === 'SM_LEGACY_PARTS_MANUAL_REVIEW' ? null : entry;
  }
}
