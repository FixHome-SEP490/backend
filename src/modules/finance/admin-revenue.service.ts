import { BadRequestException, Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';

export interface AdminRevenueQuery {
  /** Vietnam calendar days, YYYY-MM-DD, both included; completion day of the order. */
  from?: string;
  to?: string;
  page?: number;
  pageSize?: number;
  /** Bug 430: only the rows whose fees are not collected yet. */
  unpaid?: boolean | string;
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const PAID_SQL = `CASE WHEN i.kind = 'INSPECTION' THEN LOWER(i.payment_status::text) = 'paid' ELSE LOWER(so.payment_status::text) = 'paid' END`;
/** A year and a day: enough for "this year" plus a leap day, small enough to stay one cheap query. */
export const REVENUE_MAX_DAYS = 366;
/** The export reads the table in pages this big. */
export const REVENUE_MAX_PAGE_SIZE = 500;

const vietnamToday = (now = new Date()) => new Date(now.getTime() + 7 * 3_600_000).toISOString().slice(0, 10);
const isDay = (value: string) => DAY.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`)) && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;

/** The period asked for, or this month in Vietnam so far. Refuses a bad or reversed range, or one longer than a year. */
export function revenueRange(query: Pick<AdminRevenueQuery, 'from' | 'to'>, now = new Date()): { from: string; to: string } {
  const today = vietnamToday(now);
  const from = query.from?.trim() || `${today.slice(0, 8)}01`;
  const to = query.to?.trim() || today;
  if (!isDay(from) || !isDay(to)) throw new BadRequestException('Ngày không hợp lệ, dùng dạng năm-tháng-ngày.');
  const days = (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000 + 1;
  if (days < 1) throw new BadRequestException('Ngày bắt đầu phải trước hoặc trùng ngày kết thúc.');
  if (days > REVENUE_MAX_DAYS) throw new BadRequestException(`Chỉ xem được tối đa ${REVENUE_MAX_DAYS} ngày một lần.`);
  return { from, to };
}

/**
 * Admin: what the platform earned in a period (PO 23/12/2026), from the issued invoices of the
 * orders completed in it, with the same formula as the technician earnings card: the platform's
 * cut is commission (labour only) plus the warranty-operations fee on parts, and what reaches the
 * technician is labour plus parts minus that cut and their shipping share. The cards, the trend
 * and the table read one WHERE, so the table rows always add up to the cards.
 */
@Injectable()
export class AdminRevenueService {
  constructor(private readonly dataSource: DataSource) {}

  /** The voucher ledger is not in every database (the voucher release is gated); once seen it stays, so a true answer is kept. */
  private voucherLedger = false;
  private async hasVoucherLedger(): Promise<boolean> {
    if (this.voucherLedger) return true;
    const [row] = (await this.dataSource.query(`SELECT to_regclass('public.voucher_funding_entries') IS NOT NULL AS ok`)) ?? [];
    this.voucherLedger = row?.ok === true;
    return this.voucherLedger;
  }

  async report(query: AdminRevenueQuery, now = new Date()) {
    const { from, to } = revenueRange(query, now);
    const page = Math.max(1, Math.floor(Number(query.page)) || 1);
    const limit = Math.min(REVENUE_MAX_PAGE_SIZE, Math.max(1, Math.floor(Number(query.pageSize)) || 20));
    const scope = `
      FROM service_orders so
      LEFT JOIN invoices i ON i.service_order_id = so.id
     WHERE ((so.status = 'completed'
       AND so.completed_at >= ($1::date)::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh'
       AND so.completed_at < (($2::date + 1)::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh'))
        -- Inspection fee: a cancelled order's paid INSPECTION invoice counts on the day it was paid.
        -- With no INSPECTION invoice this branch matches nothing and the report is what it was.
        OR (so.status::text = 'cancelled' AND i.kind = 'INSPECTION' AND LOWER(i.payment_status::text) = 'paid'
       AND i.paid_at >= ($1::date)::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh'
       AND i.paid_at < (($2::date + 1)::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh')))`;
    /** When the revenue happened: completion, or the payment of an inspection fee. */
    const voucherSql = (await this.hasVoucherLedger())
      ? `COALESCE((SELECT SUM(CASE WHEN f.kind = 'SUBSIDY_COMMITTED' THEN f.amount_vnd ELSE -f.amount_vnd END) FROM voucher_funding_entries f
                 WHERE f.invoice_id = i.id AND f.kind IN ('SUBSIDY_COMMITTED', 'SUBSIDY_REVERSAL')), 0)`
      : '0';
    const at = `CASE WHEN so.status = 'completed' THEN so.completed_at ELSE i.paid_at END`;
    const money = `
      COALESCE(i.grand_total, so.grand_total, 0) AS order_value,
      COALESCE(i.labor_total, so.labor_total, 0) AS labor_total,
      COALESCE(i.parts_total, so.parts_total, 0) AS parts_total,
      COALESCE(i.commission_amount, 0) AS commission,
      COALESCE(i.parts_warranty_ops_fee, 0) AS parts_ops_fee,
      COALESCE(i.technician_shipping_share, 0) AS shipping_share,
      -- Bug 425: the voucher discount the platform pays for, never the technician (PO 26/12/2026).
      ${voucherSql} AS voucher_subsidy,
      (${PAID_SQL}) AS paid`;
    const unpaidOnly = query.unpaid === true || query.unpaid === 'true';
    const [[totals], trend, rows] = await Promise.all([
      this.dataSource.query(
        `SELECT COUNT(*)::int AS orders,
                COUNT(*) FILTER (WHERE m.paid)::int AS paid_orders,
                COALESCE(SUM(m.order_value), 0)::bigint AS order_value,
                COALESCE(SUM(m.labor_total), 0)::bigint AS labor_total,
                COALESCE(SUM(m.parts_total), 0)::bigint AS parts_total,
                COALESCE(SUM(m.commission), 0)::bigint AS commission,
                COALESCE(SUM(m.parts_ops_fee), 0)::bigint AS parts_ops_fee,
                COALESCE(SUM(m.shipping_share), 0)::bigint AS shipping_share,
                COALESCE(SUM(m.commission + m.parts_ops_fee) FILTER (WHERE NOT m.paid), 0)::bigint AS unpaid_platform_fee,
                COALESCE(SUM(m.commission) FILTER (WHERE NOT m.paid), 0)::bigint AS unpaid_commission,
                COALESCE(SUM(m.parts_ops_fee) FILTER (WHERE NOT m.paid), 0)::bigint AS unpaid_parts_ops_fee,
                COUNT(*) FILTER (WHERE NOT m.paid AND m.commission + m.parts_ops_fee > 0)::int AS unpaid_orders,
                COALESCE(SUM(m.voucher_subsidy), 0)::bigint AS voucher_subsidy,
                -- Guarantees a manager decided to keep: the platform's part, on the day of the decision. Not an order fee.
                (SELECT COALESCE(SUM(g.platform_share_vnd), 0)::bigint FROM booking_guarantees g WHERE g.status = 'RETAINED'
                    AND g.settled_at >= ($1::date)::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh'
                    AND g.settled_at < (($2::date + 1)::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh')) AS guarantee_platform_share
           FROM (SELECT ${money} ${scope}) m`,
        [from, to],
      ),
      this.dataSource.query(
        `SELECT to_char((m.revenue_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date, 'YYYY-MM-DD') AS day,
                COUNT(*)::int AS orders,
                COALESCE(SUM(m.order_value), 0)::bigint AS order_value,
                COALESCE(SUM(m.commission + m.parts_ops_fee), 0)::bigint AS platform_fee
           FROM (SELECT ${at} AS revenue_at, ${money} ${scope}) m
          GROUP BY 1 ORDER BY 1`,
        [from, to],
      ),
      this.dataSource.query(
        `SELECT so.id AS order_id, so.code, ${at} AS completed_at, i.kind AS invoice_kind, b.service_name_snapshot AS service_name,
                cu.full_name AS customer_name, tu.full_name AS technician_name, ${money}
           ${scope.replace('LEFT JOIN invoices i ON i.service_order_id = so.id', `LEFT JOIN invoices i ON i.service_order_id = so.id
      JOIN bookings b ON b.id = so.booking_id
      LEFT JOIN users cu ON cu.id = b.customer_id
      LEFT JOIN technician_assignments ta ON ta.service_order_id = so.id AND ta.is_active = true
      LEFT JOIN users tu ON tu.id = ta.technician_id`)}
          ${unpaidOnly ? `AND NOT (${PAID_SQL}) AND COALESCE(i.commission_amount, 0) + COALESCE(i.parts_warranty_ops_fee, 0) > 0` : ''}
          ORDER BY ${at} DESC, so.id DESC
          LIMIT $3 OFFSET $4`,
        [from, to, limit, (page - 1) * limit],
      ),
    ]);
    const n = (value: unknown) => Number(value ?? 0);
    const commission = n(totals.commission);
    const partsOpsFee = n(totals.parts_ops_fee);
    const laborTotal = n(totals.labor_total);
    const partsTotal = n(totals.parts_total);
    const shippingShare = n(totals.shipping_share);
    const total = n(totals.orders);
    const voucherSubsidy = n(totals.voucher_subsidy);
    const rowsTotal = unpaidOnly ? n(totals.unpaid_orders) : total;
    return {
      data: (rows as Array<Record<string, unknown>>).map((r) => {
        const platformFee = n(r.commission) + n(r.parts_ops_fee);
        return {
          orderId: String(r.order_id),
          code: (r.code as string | null) ?? null,
          completedAt: r.completed_at ? new Date(r.completed_at as string).toISOString() : null,
          serviceName: (r.service_name as string | null) ?? null,
          customerName: (r.customer_name as string | null) ?? null,
          technicianName: (r.technician_name as string | null) ?? null,
          orderValue: n(r.order_value),
          laborTotal: n(r.labor_total),
          partsTotal: n(r.parts_total),
          commission: n(r.commission),
          partsOpsFee: n(r.parts_ops_fee),
          platformFee,
          voucherSubsidy: n(r.voucher_subsidy),
          platformProfit: platformFee - n(r.voucher_subsidy),
          technicianNet: n(r.labor_total) + n(r.parts_total) - platformFee - n(r.shipping_share),
          paid: r.paid === true,
          // Only on an inspection fee row (cancelled order, completedAt = when the fee was paid); repair rows are unchanged.
          ...(r.invoice_kind === 'INSPECTION' ? { kind: 'INSPECTION' as const } : {}),
        };
      }),
      meta: {
        page, limit, total: rowsTotal, totalPages: Math.ceil(rowsTotal / limit), from, to, unpaidOnly,
        summary: {
          orders: total,
          paidOrders: n(totals.paid_orders),
          orderValue: n(totals.order_value),
          laborTotal,
          partsTotal,
          commission,
          partsOpsFee,
          platformFee: commission + partsOpsFee,
          technicianNet: laborTotal + partsTotal - commission - partsOpsFee - shippingShare,
          unpaidPlatformFee: n(totals.unpaid_platform_fee),
          unpaidCommission: n(totals.unpaid_commission),
          unpaidPartsOpsFee: n(totals.unpaid_parts_ops_fee),
          unpaidOrders: n(totals.unpaid_orders),
          voucherSubsidy,
          platformProfit: commission + partsOpsFee - voucherSubsidy,
          guaranteePlatformShare: n(totals.guarantee_platform_share),
        },
        trend: (trend as Array<Record<string, unknown>>).map((t) => ({ day: String(t.day), orders: n(t.orders), orderValue: n(t.order_value), platformFee: n(t.platform_fee) })),
      },
    };
  }
}
