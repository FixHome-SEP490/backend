import { Logger } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import { CancelActor, CashSettlementStatus, InvoiceKind, PaymentStatus, Role } from '../../shared/enums';
import { SUPPORT_CASE_FINAL_STATUSES } from '../../shared/enums/support-case-status.enum';
import { CUSTOMER_RISK_EXCLUDED_CANCEL_REASONS, CUSTOMER_RISK_EXCLUDED_FROM_STATUSES, CUSTOMER_RISK_RULES, type CustomerRiskReason } from './customer-risk-rules';

/** A technician's cash declaration still waiting for the customer, or confirmed: the fee is not owed as a debt. */
export const DECLARED_CASH_STATUSES: readonly string[] = [CashSettlementStatus.PENDING_CONFIRMATION, CashSettlementStatus.CONFIRMED];
export const DECLARED_VISIT_CASH_STATUSES: readonly string[] = ['pending_confirmation', 'verified'];

/**
 * A support case the customer opened on the invoice's service order and that is not final yet (open or in review):
 * the fee is in dispute and is not counted as a debt. Once the case is resolved or rejected and the invoice is still
 * unpaid it counts again, the 24 hours still running from the invoice's issued_at.
 */
export const DISPUTE_FINAL_CASE_STATUSES: readonly string[] = [...SUPPORT_CASE_FINAL_STATUSES];

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const logger = new Logger('CustomerRisk');

/** One cancellation act of the customer; `key` merges the devices of one visit into one act. */
export interface CustomerCancelAct {
  key: string;
  at: Date;
  /** true when a technician had taken the job (a cancellations row exists for the order). */
  afterAccept: boolean;
}

export interface CustomerRiskSignals {
  unpaidInspectionIssuedAt: Date[];
  /** Same order as unpaidInspectionIssuedAt; the service order of each invoice (refId of INSPECTION_FEE_OVERDUE). */
  unpaidInspectionOrderIds?: string[];
  cancels: CustomerCancelAct[];
  reputationPoints: number | null;
}

/** One reason as the service manager reads it (GET /users/:customerId/risk); never sent to a technician or the customer. */
export interface CustomerRiskReasonView {
  code: CustomerRiskReason;
  count?: number;
  windowDays?: number;
  points?: number;
  refId?: string;
}

/** Pure rule check with the counts behind each reason. */
export function evaluateCustomerRiskReasons(signals: CustomerRiskSignals, now: Date, rules = CUSTOMER_RISK_RULES): CustomerRiskReasonView[] {
  const reasons: CustomerRiskReasonView[] = [];
  const t = now.getTime();
  const overdue = signals.unpaidInspectionIssuedAt
    .map((at, i) => ({ at, orderId: signals.unpaidInspectionOrderIds?.[i] }))
    .filter(({ at }) => t - at.getTime() > rules.unpaidInspectionHours * HOUR)
    .sort((a, b) => a.at.getTime() - b.at.getTime());
  if (overdue.length) {
    reasons.push({ code: 'INSPECTION_FEE_OVERDUE', count: overdue.length, ...(overdue[0].orderId ? { refId: overdue[0].orderId } : {}) });
  }
  const distinct = (since: number, afterAcceptOnly: boolean) =>
    new Set(signals.cancels.filter(c => c.at.getTime() >= since && (!afterAcceptOnly || c.afterAccept)).map(c => c.key)).size;
  const afterAssign = distinct(t - rules.cancelAfterAcceptDays * DAY, true);
  if (afterAssign >= rules.cancelAfterAcceptCount) reasons.push({ code: 'CANCEL_AFTER_ASSIGN', count: afterAssign, windowDays: rules.cancelAfterAcceptDays });
  if (signals.reputationPoints !== null && signals.reputationPoints < rules.reputationBelow) reasons.push({ code: 'LOW_REPUTATION', points: signals.reputationPoints });
  const own = distinct(t - rules.selfCancelDays * DAY, false);
  if (own >= rules.selfCancelCount) reasons.push({ code: 'SELF_CANCEL_STREAK', count: own, windowDays: rules.selfCancelDays });
  return reasons;
}

/** The reason codes only (tests and logs). */
export function evaluateCustomerRisk(signals: CustomerRiskSignals, now: Date, rules = CUSTOMER_RISK_RULES): CustomerRiskReason[] {
  return evaluateCustomerRiskReasons(signals, now, rules).map(reason => reason.code);
}

/** An active lift of the label (not revoked, not expired). */
export interface CustomerRiskOverrideView {
  id: string;
  until: string;
  reason: string;
  byUserId: string;
  byName: string | null;
  at: string;
}

type Rows<T> = T[];
const asDate = (v: unknown) => (v instanceof Date ? v : new Date(String(v)));

async function loadSignals(manager: Pick<EntityManager, 'query'>, ids: string[], now: Date): Promise<Map<string, CustomerRiskSignals>> {
  const windowStart = new Date(now.getTime() - Math.max(CUSTOMER_RISK_RULES.cancelAfterAcceptDays, CUSTOMER_RISK_RULES.selfCancelDays) * DAY);
  const [invoices, cancels, users] = await Promise.all([
    manager.query(
      `SELECT b.customer_id AS "customerId", i.issued_at AS "issuedAt", i.service_order_id AS "serviceOrderId"
         FROM invoices i
         JOIN service_orders so ON so.id = i.service_order_id
         JOIN bookings b ON b.id = so.booking_id
        WHERE b.customer_id = ANY($1::uuid[]) AND i.kind = $2 AND i.payment_status::text = $3
          AND NOT EXISTS (SELECT 1 FROM cash_settlements cs
                           WHERE cs.service_order_id = i.service_order_id AND cs.status::text = ANY($4::text[]))
          AND NOT EXISTS (SELECT 1 FROM visit_group_payments vp
                           WHERE vp.rail = 'cash' AND vp.status = ANY($5::text[])
                             AND vp.allocations @> jsonb_build_array(jsonb_build_object('invoiceId', i.id::text)))
          AND NOT EXISTS (SELECT 1 FROM support_cases sc
                           WHERE sc.service_order_id = i.service_order_id AND sc.created_by_user_id = b.customer_id
                             AND NOT (sc.status::text = ANY($6::text[])))`,
      [ids, InvoiceKind.INSPECTION, PaymentStatus.UNPAID, DECLARED_CASH_STATUSES, DECLARED_VISIT_CASH_STATUSES, DISPUTE_FINAL_CASE_STATUSES],
    ) as Promise<Rows<{ customerId: string; issuedAt: Date | string; serviceOrderId?: string }>>,
    // After a technician took the job: cancellations rows by the customer. Before: the customer's own
    // booking or booking-only visit cancel, recorded in the audit log. The same visit counts once.
    manager.query(
      `SELECT b.customer_id AS "customerId", COALESCE(b.visit_group_id, b.id)::text AS "key", c.created_at AS "at", true AS "afterAccept"
         FROM cancellations c
         JOIN service_orders so ON so.id = c.service_order_id
         JOIN bookings b ON b.id = so.booking_id
        WHERE b.customer_id = ANY($1::uuid[]) AND c.actor::text = $2 AND c.actor_user_id = b.customer_id
          AND c.created_at >= $3 AND NOT (c.reason = ANY($4::text[]))
       UNION ALL
       SELECT a.actor_user_id AS "customerId", COALESCE(b.visit_group_id::text, a.resource_id) AS "key", a.created_at AS "at", false AS "afterAccept"
         FROM audit_logs a
         LEFT JOIN bookings b ON a.resource_type = 'booking' AND b.id::text = a.resource_id
        WHERE a.actor_user_id = ANY($1::uuid[]) AND a.actor_role = '${Role.CUSTOMER}' AND a.action IN ('BOOKING_CANCEL', 'VISIT_GROUP_CANCEL') AND a.created_at >= $3
          AND NOT (COALESCE(a."after"->>'fromStatus', '') = ANY($5::text[]))`,
      [ids, CancelActor.CUSTOMER, windowStart, CUSTOMER_RISK_EXCLUDED_CANCEL_REASONS, CUSTOMER_RISK_EXCLUDED_FROM_STATUSES],
    ) as Promise<Rows<{ customerId: string; key: string; at: Date | string; afterAccept: boolean }>>,
    manager.query(
      `SELECT id, reputation_points AS "points" FROM users WHERE id = ANY($1::uuid[])`,
      [ids],
    ) as Promise<Rows<{ id: string; points: number | string | null }>>,
  ]);
  const signals = new Map<string, CustomerRiskSignals>();
  for (const id of ids) {
    const points = users.find(u => u.id === id)?.points;
    const mine = invoices.filter(r => r.customerId === id);
    signals.set(id, {
      unpaidInspectionIssuedAt: mine.map(r => asDate(r.issuedAt)),
      unpaidInspectionOrderIds: mine.map(r => String(r.serviceOrderId ?? '')),
      cancels: cancels.filter(r => r.customerId === id).map(r => ({ key: r.key, at: asDate(r.at), afterAccept: r.afterAccept === true })),
      reputationPoints: points === null || points === undefined ? null : Number(points),
    });
  }
  return signals;
}

/**
 * Active lifts per customer. Read on its own: a failure (table not migrated yet) means "no lift" and a warning,
 * never a broken label read.
 */
export async function activeRiskOverrides(manager: Pick<EntityManager, 'query'>, ids: string[], now = new Date()): Promise<Map<string, CustomerRiskOverrideView>> {
  const result = new Map<string, CustomerRiskOverrideView>();
  if (!ids.length) return result;
  try {
    const rows = await manager.query(
      `SELECT DISTINCT ON (o.customer_id) o.id, o.customer_id AS "customerId", o.until, o.reason, o.created_by AS "byUserId",
              u.full_name AS "byName", o.created_at AS "at"
         FROM customer_risk_overrides o LEFT JOIN users u ON u.id = o.created_by
        WHERE o.customer_id = ANY($1::uuid[]) AND o.revoked_at IS NULL AND o.until > $2
        ORDER BY o.customer_id, o.until DESC`,
      [ids, now],
    ) as Array<{ id: string; customerId: string; until: Date | string; reason: string; byUserId: string; byName: string | null; at: Date | string }>;
    for (const row of rows) {
      result.set(row.customerId, { id: row.id, until: asDate(row.until).toISOString(), reason: row.reason, byUserId: row.byUserId,
        byName: row.byName ?? null, at: asDate(row.at).toISOString() });
    }
  } catch (error) {
    logger.warn(`customer risk override read failed, treating as none: ${error instanceof Error ? error.message : String(error)}`);
  }
  return result;
}

/**
 * Batch read for many customers (a fixed number of queries whatever their number), after any active lift.
 * Never throws: on any failure every customer reads as not high risk and a warning is logged.
 */
export async function customerHighRiskMap(manager: Pick<EntityManager, 'query'>, customerIds: string[], now = new Date()): Promise<Map<string, boolean>> {
  const ids = [...new Set(customerIds.filter(Boolean))];
  const result = new Map<string, boolean>(ids.map(id => [id, false]));
  if (!ids.length) return result;
  try {
    const [signals, overrides] = await Promise.all([loadSignals(manager, ids, now), activeRiskOverrides(manager, ids, now)]);
    for (const id of ids) {
      const reasons = evaluateCustomerRisk(signals.get(id)!, now);
      if (!reasons.length) continue;
      if (overrides.has(id)) {
        logger.log(`customer ${id} risk lifted until ${overrides.get(id)!.until}: ${reasons.join(',')}`);
        continue;
      }
      result.set(id, true);
      logger.log(`customer ${id} high risk: ${reasons.join(',')}`);
    }
  } catch (error) {
    logger.warn(`customer risk check failed, answering false: ${error instanceof Error ? error.message : String(error)}`);
    for (const id of ids) result.set(id, false);
  }
  return result;
}

/**
 * Phần A shared entry point for other modules (matching queue, notices): the label per customer, in one batch, after any
 * active lift. Same rules and same never-throw fallback as customerHighRiskMap.
 */
export function customerHighRiskAfterOverride(manager: Pick<EntityManager, 'query'>, customerIds: string[], now = new Date()): Promise<Map<string, boolean>> {
  return customerHighRiskMap(manager, customerIds, now);
}

/** One customer; same rules and same fallback. */
export async function isCustomerHighRisk(manager: Pick<EntityManager, 'query'>, customerId: string, now = new Date()): Promise<boolean> {
  return (await customerHighRiskMap(manager, [customerId], now)).get(customerId) === true;
}

/**
 * The service manager's view: every reason with its counts, the active lift, and highRisk after the lift.
 * Unlike the technician's label this read fails loudly: the caller answers 503 rather than "no reason".
 */
export async function customerRiskDetail(manager: Pick<EntityManager, 'query'>, customerId: string, now = new Date()): Promise<{
  highRisk: boolean; reasons: CustomerRiskReasonView[]; override: Omit<CustomerRiskOverrideView, 'id' | 'byUserId'> | null;
}> {
  const [signals, overrides] = await Promise.all([loadSignals(manager, [customerId], now), activeRiskOverrides(manager, [customerId], now)]);
  const reasons = evaluateCustomerRiskReasons(signals.get(customerId)!, now);
  const active = overrides.get(customerId) ?? null;
  return {
    highRisk: reasons.length > 0 && !active,
    reasons,
    override: active ? { until: active.until, reason: active.reason, byName: active.byName, at: active.at } : null,
  };
}
