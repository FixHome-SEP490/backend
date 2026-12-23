import { BadRequestException, Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';

export interface AdminRevenueQuery {
  /** Vietnam calendar days, YYYY-MM-DD, both included; completion day of the order. */
  from?: string;
  to?: string;
  page?: number;
  pageSize?: number;
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;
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

  async report(query: AdminRevenueQuery, now = new Date()) {
    const { from, to } = revenueRange(query, now);
    const page = Math.max(1, Math.floor(Number(query.page)) || 1);
    const limit = Math.min(REVENUE_MAX_PAGE_SIZE, Math.max(1, Math.floor(Number(query.pageSize)) || 20));
    const scope = `
      FROM service_orders so
      LEFT JOIN invoices i ON i.service_order_id = so.id
     WHERE so.status = 'completed'
       AND so.completed_at >= ($1::date)::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh'
       AND so.completed_at < (($2::date + 1)::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh')`;
    const money = `
      COALESCE(i.grand_total, so.grand_total, 0) AS order_value,
      COALESCE(i.labor_total, so.labor_total, 0) AS labor_total,
      COALESCE(i.parts_total, so.parts_total, 0) AS parts_total,
      COALESCE(i.commission_amount, 0) AS commission,
      COALESCE(i.parts_warranty_ops_fee, 0) AS parts_ops_fee,
      COALESCE(i.technician_shipping_share, 0) AS shipping_share,
      (LOWER(so.payment_status::text) = 'paid') AS paid`;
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
                COALESCE(SUM(m.commission + m.parts_ops_fee) FILTER (WHERE NOT m.paid), 0)::bigint AS unpaid_platform_fee
           FROM (SELECT ${money} ${scope}) m`,
        [from, to],
      ),
      this.dataSource.query(
        `SELECT to_char((m.completed_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date, 'YYYY-MM-DD') AS day,
                COUNT(*)::int AS orders,
                COALESCE(SUM(m.order_value), 0)::bigint AS order_value,
                COALESCE(SUM(m.commission + m.parts_ops_fee), 0)::bigint AS platform_fee
           FROM (SELECT so.completed_at, ${money} ${scope}) m
          GROUP BY 1 ORDER BY 1`,
        [from, to],
      ),
      this.dataSource.query(
        `SELECT so.id AS order_id, so.code, so.completed_at, b.service_name_snapshot AS service_name,
                cu.full_name AS customer_name, tu.full_name AS technician_name, ${money}
           ${scope.replace('LEFT JOIN invoices i ON i.service_order_id = so.id', `LEFT JOIN invoices i ON i.service_order_id = so.id
      JOIN bookings b ON b.id = so.booking_id
      LEFT JOIN users cu ON cu.id = b.customer_id
      LEFT JOIN technician_assignments ta ON ta.service_order_id = so.id AND ta.is_active = true
      LEFT JOIN users tu ON tu.id = ta.technician_id`)}
          ORDER BY so.completed_at DESC, so.id DESC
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
          technicianNet: n(r.labor_total) + n(r.parts_total) - platformFee - n(r.shipping_share),
          paid: r.paid === true,
        };
      }),
      meta: {
        page, limit, total, totalPages: Math.ceil(total / limit), from, to,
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
        },
        trend: (trend as Array<Record<string, unknown>>).map((t) => ({ day: String(t.day), orders: n(t.orders), orderValue: n(t.order_value), platformFee: n(t.platform_fee) })),
      },
    };
  }
}
