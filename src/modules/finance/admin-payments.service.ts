import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { PaymentAttemptStatus, PaymentPurpose } from '../../shared/enums';

export interface AdminPaymentQuery {
  search?: string;
  status?: string;
  purpose?: string;
  provider?: string;
  /** Vietnam calendar days, YYYY-MM-DD, both included. */
  from?: string;
  to?: string;
  page?: number;
  pageSize?: number;
}

const STATUSES = Object.values(PaymentAttemptStatus) as string[];
const PURPOSES = Object.values(PaymentPurpose) as string[];
const DAY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Admin: every payment attempt (PO 09/10/2026): invoices paid by VNPay or
 * the customer wallet, technician commission dues and wallet top-ups, with
 * who paid, the order behind it and the provider reference to reconcile.
 */
@Injectable()
export class AdminPaymentsService {
  constructor(private readonly dataSource: DataSource) {}

  async list(query: AdminPaymentQuery) {
    const page = Math.max(1, Math.floor(Number(query.page)) || 1);
    const limit = Math.min(100, Math.max(1, Math.floor(Number(query.pageSize)) || 20));
    const params: unknown[] = [];
    const add = (value: unknown) => { params.push(value); return `$${params.length}`; };
    const where: string[] = [];
    if (query.status && STATUSES.includes(query.status)) where.push(`p."status"::text = ${add(query.status)}`);
    if (query.purpose && PURPOSES.includes(query.purpose)) where.push(`p."purpose"::text = ${add(query.purpose)}`);
    if (query.provider === 'none') where.push(`p."provider" IS NULL`);
    else if (query.provider) where.push(`p."provider" = ${add(query.provider.slice(0, 64))}`);
    if (query.from && DAY.test(query.from)) where.push(`p."requested_at" >= (${add(query.from)}::date)::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh'`);
    if (query.to && DAY.test(query.to)) where.push(`p."requested_at" < ((${add(query.to)}::date + 1)::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh')`);
    const text = query.search?.trim().slice(0, 100) ?? '';
    if (text) {
      const like = add(`%${text}%`);
      where.push(`(so."code" ILIKE ${like} OR u."email" ILIKE ${like} OR u."full_name" ILIKE ${like} OR p."provider_reference" ILIKE ${like} OR p."id"::text ILIKE ${add(`${text.toLowerCase()}%`)})`);
    }
    const from = `
      FROM "payments" p
      JOIN "users" u ON u."id" = p."requested_by_user_id"
      LEFT JOIN "invoices" i ON i."id" = p."invoice_id"
      LEFT JOIN "commission_dues" cd ON cd."id" = p."commission_due_id"
      LEFT JOIN "service_orders" so ON so."id" = COALESCE(i."service_order_id", cd."service_order_id")
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''}`;
    // Verified money per Vietnam day since 1 January three years back, same filters as the list: the console
    // chart sums it into 7 days, 12 months or 4 years (it used to sum only the 20 rows on screen).
    const trendWhere = [...where, `p."status" = 'verified'`,
      `COALESCE(p."verified_at", p."requested_at") >= make_date(EXTRACT(YEAR FROM now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::int - 3, 1, 1)::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh'`];
    // Filter values are bind parameters, so the only WHERE in `from` is the clause itself.
    const trendFrom = `${from.split('WHERE')[0]} WHERE ${trendWhere.join(' AND ')}`;
    const [[totals], trend] = await Promise.all([
      this.dataSource.query(
        `SELECT COUNT(*)::int AS "total",
                COALESCE(SUM(p."amount") FILTER (WHERE p."status" = 'verified'), 0)::bigint AS "verifiedAmount",
                COUNT(*) FILTER (WHERE p."status" = 'verified')::int AS "verified",
                COUNT(*) FILTER (WHERE p."status" = 'pending')::int AS "pending",
                COUNT(*) FILTER (WHERE p."status" = 'failed')::int AS "failed",
                COUNT(*) FILTER (WHERE p."status" = 'refunded')::int AS "refunded",
                COUNT(*) FILTER (WHERE p."status" = 'cancelled')::int AS "cancelled"
           ${from}`,
        [...params],
      ),
      this.dataSource.query(
        `SELECT to_char((COALESCE(p."verified_at", p."requested_at") AT TIME ZONE 'Asia/Ho_Chi_Minh')::date, 'YYYY-MM-DD') AS "day",
                SUM(p."amount")::bigint AS "amount", COUNT(*)::int AS "count"
           ${trendFrom}
          GROUP BY 1 ORDER BY 1`,
        [...params],
      ),
    ]);
    const rows = await this.dataSource.query(
      `SELECT p."id", p."purpose", p."amount", p."currency", p."mode", p."provider", p."status",
              p."provider_reference" AS "providerReference", p."failure_code" AS "failureCode",
              p."requested_at" AS "requestedAt", p."verified_at" AS "verifiedAt", p."invoice_id" AS "invoiceId",
              u."id" AS "payerId", u."full_name" AS "payerName", u."email" AS "payerEmail", u."role" AS "payerRole",
              so."id" AS "orderId", so."code" AS "orderCode"
         ${from}
        ORDER BY p."requested_at" DESC, p."id" DESC
        LIMIT ${add(limit)} OFFSET ${add((page - 1) * limit)}`,
      params,
    );
    const total = Number(totals.total);
    return {
      data: rows.map((r: Record<string, unknown>) => ({ ...r, amount: Number(r.amount) })),
      meta: {
        page, limit, total, totalPages: Math.ceil(total / limit),
        summary: {
          verifiedAmount: Number(totals.verifiedAmount), verified: totals.verified, pending: totals.pending, failed: totals.failed,
          refunded: totals.refunded, cancelled: totals.cancelled,
        },
        trend: (trend as Array<Record<string, unknown>>).map((t) => ({ day: String(t.day), amount: Number(t.amount), count: Number(t.count) })),
      },
    };
  }
}
