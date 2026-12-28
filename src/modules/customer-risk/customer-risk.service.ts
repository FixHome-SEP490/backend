import { Injectable, Logger, Optional, ServiceUnavailableException } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import { BusinessException } from '../../common/exceptions/business.exception';
import { ErrorCodes } from '../../shared/constants';
import { Role } from '../../shared/enums';
import { AuditLogService } from '../audit-log/audit-log.service';
import { hasFreshServiceManagerPermissions } from '../rbac/fresh-account-permissions';
import { customerRiskDetail } from './customer-risk';
import type { RevokeCustomerRiskOverrideDto, SetCustomerRiskOverrideDto } from './customer-risk.dto';

export const CUSTOMER_RISK_OVERRIDE_SET = 'CUSTOMER_RISK_OVERRIDE_SET';
export const CUSTOMER_RISK_OVERRIDE_REVOKED = 'CUSTOMER_RISK_OVERRIDE_REVOKED';
const DAY = 86_400_000;

type Actor = { id: string; role: string };
interface OverrideRow {
  id: string; customer_id: string; until: Date; days: number; reason: string; created_by: string; created_at: Date;
  request_id: string; revoked_at: Date | null; revoked_by: string | null; revoke_reason: string | null; revoke_request_id: string | null;
}

/** Phần A (PO 24/12/2026): what a service manager reads and does about a customer's high-risk label. */
@Injectable()
export class CustomerRiskService {
  private readonly logger = new Logger(CustomerRiskService.name);

  constructor(private readonly dataSource: DataSource, @Optional() private readonly auditLogService?: AuditLogService) {}

  private async assertCustomer(manager: EntityManager | DataSource, customerId: string, lock = false): Promise<void> {
    const rows: unknown[] = await manager.query(
      `SELECT id FROM users WHERE id = $1 AND role::text = $2${lock ? ' FOR UPDATE' : ''}`, [customerId, Role.CUSTOMER]);
    if (!rows.length) throw new BusinessException(ErrorCodes.NOT_FOUND, 'Không tìm thấy khách hàng.');
  }

  async detail(customerId: string) {
    await this.assertCustomer(this.dataSource, customerId);
    try {
      return await customerRiskDetail(this.dataSource.manager, customerId);
    } catch (error) {
      this.logger.warn(`customer risk detail failed: ${error instanceof Error ? error.message : String(error)}`);
      throw new ServiceUnavailableException('Không đọc được nhãn rủi ro của khách. Vui lòng thử lại.');
    }
  }

  /** Newest first, from the audit log (who, when, why, how long). */
  async history(customerId: string) {
    await this.assertCustomer(this.dataSource, customerId);
    const rows: Array<{ action: string; at: Date | string; byUserId: string | null; byName: string | null; after: Record<string, unknown> | null }> =
      await this.dataSource.query(
        `SELECT a.action, a.created_at AS "at", a.actor_user_id AS "byUserId", u.full_name AS "byName", a."after"
           FROM audit_logs a LEFT JOIN users u ON u.id = a.actor_user_id
          WHERE a.resource_type = 'customer_risk' AND a.resource_id = $1 AND a.action IN ($2, $3)
          ORDER BY a.created_at DESC, a.id DESC LIMIT 100`,
        [customerId, CUSTOMER_RISK_OVERRIDE_SET, CUSTOMER_RISK_OVERRIDE_REVOKED]);
    return rows.map((row) => ({
      action: row.action === CUSTOMER_RISK_OVERRIDE_SET ? 'set' as const : 'revoke' as const,
      at: new Date(row.at).toISOString(),
      byName: row.byName ?? null,
      reason: typeof row.after?.reason === 'string' ? row.after.reason : null,
      until: typeof row.after?.until === 'string' ? row.after.until : null,
      days: typeof row.after?.days === 'number' ? row.after.days : null,
    }));
  }

  private async assertMayOverride(tx: EntityManager, actor: Actor): Promise<void> {
    // DECISIONS_R4 A3: the account's own grant, re-read inside the transaction (the guard reads a 60-second cache).
    if (!(await hasFreshServiceManagerPermissions(tx, actor.id, ['customer_risk:override']))) {
      throw new BusinessException(ErrorCodes.RBAC_FORBIDDEN, 'Bạn không có quyền gỡ nhãn khách rủi ro cao.');
    }
  }

  private async byName(tx: EntityManager, userId: string): Promise<string | null> {
    const [row] = await tx.query(`SELECT full_name AS "name" FROM users WHERE id = $1`, [userId]) as Array<{ name: string | null }>;
    return row?.name ?? null;
  }

  private async view(tx: EntityManager, row: OverrideRow) {
    return { until: new Date(row.until).toISOString(), reason: row.reason, byName: await this.byName(tx, row.created_by), at: new Date(row.created_at).toISOString() };
  }

  async setOverride(customerId: string, dto: SetCustomerRiskOverrideDto, actor: Actor) {
    return this.dataSource.transaction(async (tx) => {
      await this.assertMayOverride(tx, actor);
      await this.assertCustomer(tx, customerId, true);
      const [replay] = await tx.query(`SELECT * FROM customer_risk_overrides WHERE request_id = $1 OR revoke_request_id = $1`, [dto.requestId]) as OverrideRow[];
      if (replay) {
        if (replay.request_id === dto.requestId && replay.customer_id === customerId && replay.created_by === actor.id
            && replay.days === dto.days && replay.reason === dto.reason) {
          return { override: await this.view(tx, replay), replayed: true };
        }
        throw new BusinessException(ErrorCodes.CUSTOMER_RISK_REQUEST_REUSED, 'Mã yêu cầu đã dùng cho thao tác khác.');
      }
      const now = new Date();
      const [active] = await tx.query(
        `SELECT id FROM customer_risk_overrides WHERE customer_id = $1 AND revoked_at IS NULL AND until > $2`, [customerId, now]) as Array<{ id: string }>;
      if (active) throw new BusinessException(ErrorCodes.CUSTOMER_RISK_OVERRIDE_STATE_CHANGED, 'Nhãn của khách đã được gỡ trước đó. Vui lòng tải lại.');
      const until = new Date(now.getTime() + dto.days * DAY);
      const [row] = await tx.query(
        `INSERT INTO customer_risk_overrides (customer_id, until, days, reason, created_by, created_at, request_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
        [customerId, until, dto.days, dto.reason, actor.id, now, dto.requestId]) as OverrideRow[];
      await this.auditLogService?.logWithManagerStrict(tx, {
        actorUserId: actor.id, actorRole: actor.role, action: CUSTOMER_RISK_OVERRIDE_SET, resourceType: 'customer_risk', resourceId: customerId,
        after: { overrideId: row.id, days: dto.days, until: until.toISOString(), reason: dto.reason },
      });
      return { override: await this.view(tx, row), replayed: false };
    });
  }

  async revokeOverride(customerId: string, dto: RevokeCustomerRiskOverrideDto, actor: Actor) {
    return this.dataSource.transaction(async (tx) => {
      await this.assertMayOverride(tx, actor);
      await this.assertCustomer(tx, customerId, true);
      const [replay] = await tx.query(`SELECT * FROM customer_risk_overrides WHERE request_id = $1 OR revoke_request_id = $1`, [dto.requestId]) as OverrideRow[];
      if (replay) {
        if (replay.revoke_request_id === dto.requestId && replay.customer_id === customerId && replay.revoked_by === actor.id && replay.revoke_reason === dto.reason) {
          return { revokedAt: new Date(replay.revoked_at!).toISOString(), replayed: true };
        }
        throw new BusinessException(ErrorCodes.CUSTOMER_RISK_REQUEST_REUSED, 'Mã yêu cầu đã dùng cho thao tác khác.');
      }
      const now = new Date();
      const [active] = await tx.query(
        `SELECT * FROM customer_risk_overrides WHERE customer_id = $1 AND revoked_at IS NULL AND until > $2 ORDER BY until DESC LIMIT 1`, [customerId, now]) as OverrideRow[];
      if (!active) throw new BusinessException(ErrorCodes.CUSTOMER_RISK_OVERRIDE_STATE_CHANGED, 'Khách không còn được gỡ nhãn. Vui lòng tải lại.');
      await tx.query(
        `UPDATE customer_risk_overrides SET revoked_at = $2, revoked_by = $3, revoke_reason = $4, revoke_request_id = $5 WHERE id = $1`,
        [active.id, now, actor.id, dto.reason, dto.requestId]);
      await this.auditLogService?.logWithManagerStrict(tx, {
        actorUserId: actor.id, actorRole: actor.role, action: CUSTOMER_RISK_OVERRIDE_REVOKED, resourceType: 'customer_risk', resourceId: customerId,
        after: { overrideId: active.id, reason: dto.reason, until: new Date(active.until).toISOString() },
      });
      return { revokedAt: now.toISOString(), replayed: false };
    });
  }
}
