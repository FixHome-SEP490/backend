import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import { InvoiceKind, PaymentStatus } from '../../shared/enums';
import { VN_FROM, VN_TO } from '../technicians/admin-technicians.service';
import { isQuoteRefusalFlagged, OFFICIAL_QUOTATION_STATUSES, QUOTE_REFUSAL_THRESHOLDS } from './quote-report-rules';
import type { QuoteRefusalReportQueryDto } from './quote-report.dto';

const DAY_MS = 86_400_000;

export interface QuoteRefusalRow {
  technicianId: string;
  name: string;
  quotations: number;
  refused: number;
  refusalRate: number;
  inspectionFeesPaid: { count: number; amountVnd: number };
  flagged: boolean;
}

/**
 * Per technician and service order (one device of a visit is one order) inside the window: did the technician send
 * an official quotation, and was one of them refused? A revised quotation of the same order counts once; a superseded
 * one is not a refusal.
 */
function perOrderSql(technicianFilter: string): string {
  return `SELECT q.technician_id, q.service_order_id, bool_or(q.status::text = 'rejected') AS refused
      FROM quotations q
     WHERE q.status::text = ANY($1::text[]) AND COALESCE(q.sent_at, q.created_at) >= $2 ${technicianFilter}
     GROUP BY q.technician_id, q.service_order_id`;
}

function num(value: unknown): number {
  const n = Number(value ?? 0);
  return Number.isFinite(n) ? n : 0;
}

@Injectable()
export class QuoteReportService {
  private readonly logger = new Logger(QuoteReportService.name);

  constructor(private readonly dataSource: DataSource) {}

  /** One statement: aggregates, filters, the total and the page together, so an empty page still knows the total. */
  async refusals(query: QuoteRefusalReportQueryDto, now = new Date()) {
    const days = query.days ?? 30;
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const params: unknown[] = [[...OFFICIAL_QUOTATION_STATUSES], new Date(now.getTime() - days * DAY_MS),
      InvoiceKind.INSPECTION, PaymentStatus.PAID, QUOTE_REFUSAL_THRESHOLDS.rate, QUOTE_REFUSAL_THRESHOLDS.minQuotations];
    const bind = (value: unknown) => { params.push(value); return `$${params.length}`; };
    const where: string[] = [];
    if (query.search?.trim()) {
      const folded = query.search.trim().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/g, 'd').replace(/Đ/g, 'D')
        .toLowerCase().replace(/[\\%_]/g, '\\$&');
      where.push(`translate(lower(COALESCE(r.name, '')), '${VN_FROM}', '${VN_TO}') LIKE ${bind(`%${folded}%`)} ESCAPE '\\'`);
    }
    if (query.provinceCode) {
      where.push(`EXISTS (SELECT 1 FROM technician_profiles tp JOIN technician_service_areas tsa ON tsa.technician_id = tp.id
        WHERE tp.user_id = r.technician_id AND tsa.province_code = ${bind(query.provinceCode)})`);
    }
    if (query.flaggedOnly) where.push('r.flagged');
    const limitRef = bind(limit);
    const offsetRef = bind((page - 1) * limit);
    const sql = `
      WITH per_order AS (${perOrderSql('')}),
      per_tech AS (
        SELECT technician_id, COUNT(*)::int AS quotations, COUNT(*) FILTER (WHERE refused)::int AS refused
          FROM per_order GROUP BY technician_id
      ),
      fees AS (
        SELECT fee_tech.technician_id, COUNT(*)::int AS fee_count, COALESCE(SUM(i.grand_total), 0)::bigint AS fee_amount
          FROM invoices i
          CROSS JOIN LATERAL (SELECT q.technician_id FROM quotations q
             WHERE q.service_order_id = i.service_order_id AND q.status::text = 'rejected'
             ORDER BY q.decided_at DESC NULLS LAST, q.id DESC LIMIT 1) fee_tech
         WHERE i.kind = $3 AND i.payment_status::text = $4 AND i.paid_at >= $2
         GROUP BY fee_tech.technician_id
      ),
      report AS (
        SELECT p.technician_id, u.full_name AS name, p.quotations, p.refused,
               ROUND(p.refused::numeric / p.quotations, 4) AS refusal_rate,
               COALESCE(f.fee_count, 0) AS fee_count, COALESCE(f.fee_amount, 0) AS fee_amount,
               (p.quotations >= $6 AND ROUND(p.refused::numeric / p.quotations, 4) >= $5) AS flagged
          FROM per_tech p JOIN users u ON u.id = p.technician_id
          LEFT JOIN fees f ON f.technician_id = p.technician_id
         WHERE p.quotations > 0
      ),
      filtered AS (SELECT r.* FROM report r ${where.length ? `WHERE ${where.join(' AND ')}` : ''})
      SELECT (SELECT COUNT(*)::int FROM filtered) AS total,
             COALESCE((SELECT json_agg(x) FROM (
               SELECT * FROM filtered
                ORDER BY refusal_rate DESC, refused DESC, quotations DESC, technician_id ASC
                LIMIT ${limitRef} OFFSET ${offsetRef}) x), '[]'::json) AS rows`;
    let result: Array<{ total: unknown; rows: unknown }>;
    try {
      result = await this.dataSource.query(sql, params);
    } catch (error) {
      this.logger.warn(`quote refusal report failed: ${error instanceof Error ? error.message : String(error)}`);
      throw new ServiceUnavailableException('Không đọc được báo cáo từ chối báo giá. Vui lòng thử lại.');
    }
    const head = result[0];
    if (!head) throw new ServiceUnavailableException('Không đọc được báo cáo từ chối báo giá. Vui lòng thử lại.');
    const rawRows = (typeof head.rows === 'string' ? JSON.parse(head.rows) : head.rows ?? []) as Array<Record<string, unknown>>;
    const rows: QuoteRefusalRow[] = rawRows.map((r) => {
      const quotations = num(r.quotations);
      const refusalRate = num(r.refusal_rate);
      return {
        technicianId: String(r.technician_id), name: String(r.name ?? ''), quotations, refused: num(r.refused), refusalRate,
        inspectionFeesPaid: { count: num(r.fee_count), amountVnd: num(r.fee_amount) },
        flagged: isQuoteRefusalFlagged({ quotations, refusalRate }),
      };
    });
    return { data: { rows, total: num(head.total), thresholds: { ...QUOTE_REFUSAL_THRESHOLDS }, days } };
  }
}

/** The technician drawer: one technician over the last 30 days, same counting. Null when the read fails. */
export async function technicianQuoteStats(
  manager: Pick<EntityManager, 'query'>, technicianId: string, now = new Date(),
): Promise<{ quotations: number; refused: number; refusalRate: number | null } | null> {
  try {
    const [row] = await manager.query(
      `WITH per_order AS (${perOrderSql('AND q.technician_id = $3')})
       SELECT COUNT(*)::int AS quotations, COUNT(*) FILTER (WHERE refused)::int AS refused FROM per_order`,
      [[...OFFICIAL_QUOTATION_STATUSES], new Date(now.getTime() - 30 * DAY_MS), technicianId],
    ) as Array<{ quotations: unknown; refused: unknown }>;
    const quotations = num(row?.quotations);
    const refused = num(row?.refused);
    return { quotations, refused, refusalRate: quotations ? Math.round((refused / quotations) * 10_000) / 10_000 : null };
  } catch {
    return null;
  }
}
