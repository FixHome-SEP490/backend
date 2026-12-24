import { Logger } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import { CancelActor, CashSettlementStatus, InvoiceKind, PaymentStatus, Role } from '../../shared/enums';
import { CUSTOMER_RISK_EXCLUDED_CANCEL_REASONS, CUSTOMER_RISK_EXCLUDED_FROM_STATUSES, CUSTOMER_RISK_RULES, type CustomerRiskReason } from './customer-risk-rules';

/** A technician's cash declaration still waiting for the customer, or confirmed: the fee is not owed as a debt. */
export const DECLARED_CASH_STATUSES: readonly string[] = [CashSettlementStatus.PENDING_CONFIRMATION, CashSettlementStatus.CONFIRMED];
export const DECLARED_VISIT_CASH_STATUSES: readonly string[] = ['pending_confirmation', 'verified'];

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
  cancels: CustomerCancelAct[];
  reputationPoints: number | null;
}

/** Pure rule check; the reasons stay server-side (logs and tests), clients only see the boolean. */
export function evaluateCustomerRisk(signals: CustomerRiskSignals, now: Date, rules = CUSTOMER_RISK_RULES): CustomerRiskReason[] {
  const reasons: CustomerRiskReason[] = [];
  const t = now.getTime();
  if (signals.unpaidInspectionIssuedAt.some(at => t - at.getTime() > rules.unpaidInspectionHours * HOUR)) reasons.push('UNPAID_INSPECTION_FEE');
  const distinct = (since: number, afterAcceptOnly: boolean) =>
    new Set(signals.cancels.filter(c => c.at.getTime() >= since && (!afterAcceptOnly || c.afterAccept)).map(c => c.key)).size;
  if (distinct(t - rules.cancelAfterAcceptDays * DAY, true) >= rules.cancelAfterAcceptCount) reasons.push('CANCELS_AFTER_ACCEPT');
  if (signals.reputationPoints !== null && signals.reputationPoints < rules.reputationBelow) reasons.push('LOW_REPUTATION');
  if (distinct(t - rules.selfCancelDays * DAY, false) >= rules.selfCancelCount) reasons.push('SELF_CANCELS');
  return reasons;
}

type Rows<T> = T[];
const asDate = (v: unknown) => (v instanceof Date ? v : new Date(String(v)));

/**
 * Batch read for many customers (three queries whatever their number). Never throws: on any
 * failure every customer reads as not high risk and a warning is logged.
 */
export async function customerHighRiskMap(manager: Pick<EntityManager, 'query'>, customerIds: string[], now = new Date()): Promise<Map<string, boolean>> {
  const ids = [...new Set(customerIds.filter(Boolean))];
  const result = new Map<string, boolean>(ids.map(id => [id, false]));
  if (!ids.length) return result;
  try {
    const windowStart = new Date(now.getTime() - Math.max(CUSTOMER_RISK_RULES.cancelAfterAcceptDays, CUSTOMER_RISK_RULES.selfCancelDays) * DAY);
    const [invoices, cancels, users] = await Promise.all([
      manager.query(
        `SELECT b.customer_id AS "customerId", i.issued_at AS "issuedAt"
           FROM invoices i
           JOIN service_orders so ON so.id = i.service_order_id
           JOIN bookings b ON b.id = so.booking_id
          WHERE b.customer_id = ANY($1::uuid[]) AND i.kind = $2 AND i.payment_status::text = $3
            AND NOT EXISTS (SELECT 1 FROM cash_settlements cs
                             WHERE cs.service_order_id = i.service_order_id AND cs.status::text = ANY($4::text[]))
            AND NOT EXISTS (SELECT 1 FROM visit_group_payments vp
                             WHERE vp.rail = 'cash' AND vp.status = ANY($5::text[])
                               AND vp.allocations @> jsonb_build_array(jsonb_build_object('invoiceId', i.id::text)))`,
        [ids, InvoiceKind.INSPECTION, PaymentStatus.UNPAID, DECLARED_CASH_STATUSES, DECLARED_VISIT_CASH_STATUSES],
      ) as Promise<Rows<{ customerId: string; issuedAt: Date | string }>>,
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
    for (const id of ids) {
      const points = users.find(u => u.id === id)?.points;
      const reasons = evaluateCustomerRisk({
        unpaidInspectionIssuedAt: invoices.filter(r => r.customerId === id).map(r => asDate(r.issuedAt)),
        cancels: cancels.filter(r => r.customerId === id).map(r => ({ key: r.key, at: asDate(r.at), afterAccept: r.afterAccept === true })),
        reputationPoints: points === null || points === undefined ? null : Number(points),
      }, now);
      if (reasons.length) {
        result.set(id, true);
        logger.log(`customer ${id} high risk: ${reasons.join(',')}`);
      }
    }
  } catch (error) {
    logger.warn(`customer risk check failed, answering false: ${error instanceof Error ? error.message : String(error)}`);
    for (const id of ids) result.set(id, false);
  }
  return result;
}

/** One customer; same rules and same fallback. */
export async function isCustomerHighRisk(manager: Pick<EntityManager, 'query'>, customerId: string, now = new Date()): Promise<boolean> {
  return (await customerHighRiskMap(manager, [customerId], now)).get(customerId) === true;
}
