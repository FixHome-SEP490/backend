import { EntityManager } from 'typeorm';
import { ServiceOrderStatus } from '../../shared/enums';

export interface CompletedOrderEarning {
  orderId: string;
  code: string | null;
  completedAt: Date | null;
  customerName: string | null;
  serviceName: string | null;
  laborTotal: number;
  /** Declared parts billed with the labour (PO 21/12/2026); the technician is paid them through the order. */
  partsTotal: number;
  /** Warranty-operations fee withheld from the parts. */
  partsOpsFee: number;
  commission: number;
  /** W3 paid delivery: the technician's share of the shipping fee, taken from the payout (W-17). */
  shippingShare: number;
  /** What the customer was billed for the whole order (labour, parts, extras). */
  orderValue: number;
  paid: boolean;
}

/** What the order brought in for the technician before FixHome's cut: labour plus declared parts. */
export const earningGross = (row: Pick<CompletedOrderEarning, 'laborTotal' | 'partsTotal'>) => row.laborTotal + row.partsTotal;

/** FixHome's cut: commission (labour only) plus the warranty-operations fee on parts. */
export const earningPlatformFee = (row: Pick<CompletedOrderEarning, 'commission' | 'partsOpsFee'>) => row.commission + row.partsOpsFee;

/** What reaches the technician: gross minus FixHome's cut and the technician's shipping share. */
export const earningNet = (row: CompletedOrderEarning) => earningGross(row) - earningPlatformFee(row) - row.shippingShare;

/** Completion time window, `to` exclusive. */
export interface EarningsRange {
  from?: Date;
  to?: Date;
}

/**
 * The labour a technician earned on orders they completed, read from the
 * issued invoice: labour and commission are the amounts snapshotted there
 * (BRX-026), never a hard-coded 10%, and parts never enter it. Only orders the
 * technician still held when they were completed count; a technician who was
 * replaced keeps none of that order's earnings.
 */
export async function completedOrderEarnings(
  manager: EntityManager,
  technicianId: string,
  range?: Date | EarningsRange,
): Promise<CompletedOrderEarning[]> {
  const { from, to } = range instanceof Date ? { from: range, to: undefined } : (range ?? {});
  const params: unknown[] = [technicianId, ServiceOrderStatus.COMPLETED];
  const bounds: string[] = [];
  if (from) { params.push(from); bounds.push(`AND so.completed_at >= $${params.length}`); }
  if (to) { params.push(to); bounds.push(`AND so.completed_at < $${params.length}`); }
  const rows: Array<Record<string, unknown>> = await manager.query(
    `SELECT so.id AS "orderId", so.code AS "code", so.completed_at AS "completedAt",
            u.full_name AS "customerName", b.service_name_snapshot AS "serviceName",
            COALESCE(i.labor_total, so.labor_total, 0) AS "laborTotal",
            COALESCE(i.parts_total, so.parts_total, 0) AS "partsTotal",
            COALESCE(i.parts_warranty_ops_fee, 0) AS "partsOpsFee",
            COALESCE(i.commission_amount, 0) AS "commission",
            COALESCE(i.technician_shipping_share, 0) AS "shippingShare",
            COALESCE(i.grand_total, so.grand_total, 0) AS "orderValue",
            (LOWER(so.payment_status::text) = 'paid') AS "paid"
       FROM technician_assignments ta
       JOIN service_orders so ON so.id = ta.service_order_id
       JOIN bookings b ON b.id = so.booking_id
       LEFT JOIN users u ON u.id = b.customer_id
       LEFT JOIN invoices i ON i.service_order_id = so.id
      WHERE ta.technician_id = $1 AND ta.is_active = true AND so.status = $2
        ${bounds.join(' ')}
      ORDER BY so.completed_at DESC`,
    params,
  );
  return rows.map((row) => ({
    orderId: String(row.orderId),
    code: (row.code as string | null) ?? null,
    completedAt: row.completedAt ? new Date(row.completedAt as string) : null,
    customerName: (row.customerName as string | null) ?? null,
    serviceName: (row.serviceName as string | null) ?? null,
    laborTotal: Number(row.laborTotal ?? 0),
    partsTotal: Number(row.partsTotal ?? 0),
    partsOpsFee: Number(row.partsOpsFee ?? 0),
    commission: Number(row.commission ?? 0),
    shippingShare: Number(row.shippingShare ?? 0),
    orderValue: Number(row.orderValue ?? 0),
    paid: row.paid === true,
  }));
}

/** 00:00 Vietnam time of a "YYYY-MM-DD" calendar date, as a UTC instant. */
export function vietnamDayStart(date: string): Date {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d) - 7 * 3_600_000);
}

/** 00:00 on the first day of the current month in Vietnam (UTC+7). */
export function startOfVietnamMonth(now: Date = new Date()): Date {
  const vn = new Date(now.getTime() + 7 * 3_600_000);
  return new Date(Date.UTC(vn.getUTCFullYear(), vn.getUTCMonth(), 1) - 7 * 3_600_000);
}

/** A rating is shown only once there is at least one review. */
export function displayRating(averageRating: unknown, ratingCount: unknown): number | null {
  return Number(ratingCount) > 0 ? Number(averageRating) : null;
}

/** Bug 469 (PO 30/12/2026): money a technician earned outside a completed order, shown as its own lines. */
export interface OtherEarning {
  kind: 'INSPECTION_FEE' | 'GUARANTEE_COMPENSATION';
  /** The order (or the guarantee, when no order exists) this money came from. */
  referenceId: string;
  orderCode: string | null;
  at: Date | null;
  customerName: string | null;
  serviceName: string | null;
  /** What the customer paid (the inspection fee) or the guarantee kept. */
  gross: number;
  /** FixHome's cut: the service fee on an inspection fee, the platform share of a kept guarantee. */
  platformFee: number;
  /** What reached the technician's wallet. */
  net: number;
}

/**
 * Inspection fees of cancelled orders, once paid, and the technician's share of a kept
 * booking guarantee, both from the snapshot of the time (the invoice, the guarantee row).
 * The inspection fee is this technician's when its commission due or its wallet entry is
 * theirs; the order itself has no active assignment any more.
 */
export async function otherEarnings(manager: EntityManager, technicianId: string, range: EarningsRange = {}): Promise<OtherEarning[]> {
  const params: unknown[] = [technicianId];
  const bound = (column: string) => {
    const parts: string[] = [];
    if (range.from) { params.push(range.from); parts.push(`AND ${column} >= $${params.length}`); }
    if (range.to) { params.push(range.to); parts.push(`AND ${column} < $${params.length}`); }
    return parts.join(' ');
  };
  const inspectionBounds = bound('i.paid_at');
  const guaranteeBounds = bound('g.settled_at');
  const rows: Array<Record<string, unknown>> = await manager.query(
    `SELECT 'INSPECTION_FEE' AS kind, so.id::text AS "referenceId", so.code AS "orderCode", i.paid_at AS "at",
            u.full_name AS "customerName", b.service_name_snapshot AS "serviceName",
            COALESCE(i.labor_total, 0) AS gross, COALESCE(i.commission_amount, 0) AS "platformFee",
            COALESCE(i.labor_total, 0) - COALESCE(i.commission_amount, 0) AS net
       FROM invoices i
       JOIN service_orders so ON so.id = i.service_order_id
       JOIN bookings b ON b.id = so.booking_id
       LEFT JOIN users u ON u.id = b.customer_id
      WHERE i.kind::text = 'INSPECTION' AND LOWER(i.payment_status::text) = 'paid' AND so.status::text = 'cancelled'
        AND (EXISTS (SELECT 1 FROM commission_dues cd WHERE cd.service_order_id = so.id AND cd.technician_id = $1)
          OR EXISTS (SELECT 1 FROM wallet_transactions t JOIN wallets w ON w.id = t.wallet_id
                      WHERE w.technician_id = $1 AND t.reference_type = 'SERVICE_ORDER' AND t.reference_id = so.id::text))
        ${inspectionBounds}
     UNION ALL
     SELECT 'GUARANTEE_COMPENSATION', COALESCE(so.id, g.id)::text, so.code, g.settled_at,
            u.full_name, b.service_name_snapshot,
            g.retained_vnd, g.platform_share_vnd, g.technician_share_vnd
       FROM booking_guarantees g
       LEFT JOIN bookings b ON b.id = g.booking_id
       LEFT JOIN LATERAL (SELECT s.id, s.code FROM service_orders s
                           WHERE s.booking_id = g.booking_id ORDER BY s.created_at DESC LIMIT 1) so ON true
       LEFT JOIN users u ON u.id = g.customer_id
      WHERE g.technician_id = $1 AND g.status = 'RETAINED' AND g.technician_share_vnd > 0
        ${guaranteeBounds}
      ORDER BY 4 DESC NULLS LAST`,
    params,
  );
  return rows.map((row) => ({
    kind: row.kind === 'GUARANTEE_COMPENSATION' ? 'GUARANTEE_COMPENSATION' : 'INSPECTION_FEE',
    referenceId: String(row.referenceId),
    orderCode: (row.orderCode as string | null) ?? null,
    at: row.at ? new Date(row.at as string) : null,
    customerName: (row.customerName as string | null) ?? null,
    serviceName: (row.serviceName as string | null) ?? null,
    gross: Number(row.gross ?? 0),
    platformFee: Number(row.platformFee ?? 0),
    net: Number(row.net ?? 0),
  }));
}

/**
 * Bug 471 (PO 30/12/2026): what the technician still owes FixHome on cash orders. It is the
 * platform due the settlement will take from the wallet (service fee, parts fee, FixHome parts,
 * shipping; BR-030/BR-057), less the commission they already paid on their own, exactly as the
 * settlement counts it. A pending commission due with no platform due (older orders) counts as is.
 */
export async function pendingPlatformDues(manager: EntityManager, technicianId: string): Promise<{ count: number; amount: number }> {
  const rows: Array<{ owed: string | number }> = await manager.query(
    `WITH mine AS (
       SELECT service_order_id FROM commission_dues WHERE technician_id = $1
        UNION
       SELECT service_order_id FROM technician_assignments WHERE technician_id = $1 AND is_active = true
     )
     SELECT CASE WHEN pd.id IS NOT NULL
                 THEN GREATEST(0, pd.due_amount - COALESCE((SELECT SUM(c.due_amount) FROM commission_dues c
                        WHERE c.service_order_id = m.service_order_id AND c.status::text = 'paid'
                          AND COALESCE(c.payment_reference, '') NOT LIKE 'SETTLED_VIA_WALLET%'), 0))
                 ELSE (SELECT SUM(c.due_amount) FROM commission_dues c
                        WHERE c.service_order_id = m.service_order_id AND c.technician_id = $1 AND c.status::text = 'pending')
            END AS owed
       FROM mine m
       LEFT JOIN platform_dues pd ON pd.service_order_id = m.service_order_id AND pd.status::text = 'pending'
      WHERE pd.id IS NOT NULL
         OR EXISTS (SELECT 1 FROM commission_dues c WHERE c.service_order_id = m.service_order_id
                     AND c.technician_id = $1 AND c.status::text = 'pending')`,
    [technicianId],
  );
  const owed = rows.map((row) => Number(row.owed ?? 0)).filter((value) => value > 0);
  return { count: owed.length, amount: owed.reduce((sum, value) => sum + value, 0) };
}
