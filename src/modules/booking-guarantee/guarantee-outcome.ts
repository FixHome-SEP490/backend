import type { EntityManager } from 'typeorm';
import { SupportCaseType } from '../../shared/enums';
import type { GuaranteeStatus } from './entities/booking-guarantee.entity';

/** A customer's guarantee as their wallet shows it beside the entry that moved money. Never the split between technician and platform. */
export interface WalletGuaranteeView {
  guaranteeId: string;
  status: GuaranteeStatus;
  amountVnd: number;
  releasedVnd: number;
  appliedVnd: number;
  retainedVnd: number;
  /** The order it was decided on, or the booking's only order. Null before there is one, and for a whole visit. */
  orderId: string | null;
  orderCode: string | null;
  bookingId: string | null;
  visitGroupId: string | null;
  supportCaseId: string | null;
  heldAt: Date;
  settledAt: Date | null;
  reasonText: string | null;
}

export interface GuaranteeOutcome extends WalletGuaranteeView { caseType: SupportCaseType | null }

/** The order of the case that decided it; without a case, the order of its one booking. A visit's shared guarantee belongs to no single order. */
export const GUARANTEE_OUTCOME_SQL = `SELECT g.id AS "guaranteeId", g.status, g.amount_vnd AS "amountVnd", g.released_vnd AS "releasedVnd", g.applied_vnd AS "appliedVnd",
    g.retained_vnd AS "retainedVnd", g.booking_id AS "bookingId", g.visit_group_id AS "visitGroupId", g.support_case_id AS "supportCaseId",
    g.held_at AS "heldAt", g.settled_at AS "settledAt", g.reason_text AS "reasonText", sc.case_type::text AS "caseType", o.id AS "orderId", o.code AS "orderCode"
  FROM booking_guarantees g
  LEFT JOIN support_cases sc ON sc.id = g.support_case_id
  LEFT JOIN LATERAL (SELECT so.id, so.code FROM service_orders so WHERE so.id = sc.service_order_id OR so.booking_id = g.booking_id
    ORDER BY (so.id = sc.service_order_id) DESC NULLS LAST, so.id LIMIT 1) o ON true
  WHERE g.id = ANY($1::uuid[]) AND ($2::uuid IS NULL OR g.customer_id = $2::uuid)`;

/** `customerId` limits the read to that customer's own guarantees. */
export async function guaranteeOutcomes(source: { query: EntityManager['query'] }, ids: string[], customerId: string | null = null): Promise<Map<string, GuaranteeOutcome>> {
  if (!ids.length) return new Map();
  const rows = await source.query(GUARANTEE_OUTCOME_SQL, [[...new Set(ids)], customerId]) as GuaranteeOutcome[];
  return new Map((Array.isArray(rows) ? rows : []).filter(row => !!row?.guaranteeId).map(row => [row.guaranteeId, { ...row, amountVnd: Number(row.amountVnd),
    releasedVnd: Number(row.releasedVnd), appliedVnd: Number(row.appliedVnd), retainedVnd: Number(row.retainedVnd) }]));
}

export function walletGuaranteeView(outcome: GuaranteeOutcome | undefined): WalletGuaranteeView | null {
  if (!outcome) return null;
  const { caseType: _caseType, ...view } = outcome;
  return view;
}

/** What a technician reads on an order that ended: only what reached their wallet. No amount held, no platform share. */
export interface TechnicianGuaranteeOutcome {
  status: 'REVIEW_PENDING' | 'RETAINED' | 'RELEASED';
  creditedVnd: number;
  reasonText: string | null;
  supportCaseId: string;
  settledAt: Date | null;
}

/** The guarantee decided about this technician on this very order, or null. */
export async function technicianGuaranteeOutcome(source: { query: EntityManager['query'] }, orderId: string, technicianId: string): Promise<TechnicianGuaranteeOutcome | null> {
  const rows = await source.query(
    `SELECT g.status, g.technician_share_vnd AS "shareVnd", g.reason_text AS "reasonText", g.support_case_id AS "supportCaseId", g.settled_at AS "settledAt"
       FROM booking_guarantees g JOIN support_cases sc ON sc.id = g.support_case_id
      WHERE sc.service_order_id = $1::uuid AND g.technician_id = $2::uuid AND g.status IN ('REVIEW_PENDING', 'RETAINED', 'RELEASED') LIMIT 1`,
    [orderId, technicianId]) as Array<Omit<TechnicianGuaranteeOutcome, 'creditedVnd'> & { shareVnd: number | string }>;
  const row = Array.isArray(rows) ? rows[0] : undefined;
  if (!row || !['REVIEW_PENDING', 'RETAINED', 'RELEASED'].includes(row.status)) return null;
  return { status: row.status, creditedVnd: row.status === 'RETAINED' ? Number(row.shareVnd) : 0,
    // The review text is written for the customer.
    reasonText: row.status === 'REVIEW_PENDING' ? null : row.reasonText ?? null, supportCaseId: row.supportCaseId, settledAt: row.settledAt ?? null };
}
