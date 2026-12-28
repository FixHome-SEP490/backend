import 'reflect-metadata';
import { ServiceUnavailableException } from '@nestjs/common';
import { HEADERS_METADATA, METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { RequestMethod } from '@nestjs/common/enums/request-method.enum';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { describe, expect, it, vi } from 'vitest';
import { PERMISSION_KEY } from '../../common/decorators/require-permission.decorator';
import { ROLES_KEY } from '../../common/decorators/roles.decorator';
import { Role } from '../../shared/enums';
import { SERVICE_MANAGER_ACCOUNT_ONLY_CODES, SERVICE_MANAGER_TOGGLEABLE_PERMISSIONS } from '../rbac/service-manager-permissions';
import { isQuoteRefusalFlagged, OFFICIAL_QUOTATION_STATUSES, QUOTE_REFUSAL_THRESHOLDS } from './quote-report-rules';
import { QuoteReportController } from './quote-report.controller';
import { QuoteRefusalReportQueryDto } from './quote-report.dto';
import { QuoteReportService, technicianQuoteStats } from './quote-report.service';

const NOW = new Date('2026-12-24T12:00:00.000Z');

function service(answer: unknown[] = [{ total: 0, rows: [] }]) {
  const query = vi.fn(async (_sql: string, _params?: unknown[]): Promise<any> => answer);
  return { svc: new QuoteReportService({ query } as never), query };
}
const dto = (raw: Record<string, unknown>) => plainToInstance(QuoteRefusalReportQueryDto, raw);

describe('Phần B: quote refusal thresholds', () => {
  it('defaults: 50% and at least 5 official quotations', () => {
    expect(QUOTE_REFUSAL_THRESHOLDS).toEqual({ rate: 0.5, minQuotations: 5 });
  });

  it('4 quotations are never flagged, 5 can be', () => {
    expect(isQuoteRefusalFlagged({ quotations: 4, refusalRate: 1 })).toBe(false);
    expect(isQuoteRefusalFlagged({ quotations: 5, refusalRate: 0.6 })).toBe(true);
  });

  it('49% is not flagged, 50% is', () => {
    expect(isQuoteRefusalFlagged({ quotations: 100, refusalRate: 0.49 })).toBe(false);
    expect(isQuoteRefusalFlagged({ quotations: 100, refusalRate: 0.5 })).toBe(true);
    expect(isQuoteRefusalFlagged({ quotations: 100, refusalRate: 0.4999 })).toBe(false);
  });
});

describe('Phần B: GET /service-manager/reports/quote-refusals', () => {
  it('is read by managers and admins holding quote_report:read, uncached', () => {
    const handler = QuoteReportController.prototype.refusals;
    expect(Reflect.getMetadata(PATH_METADATA, QuoteReportController)).toBe('service-manager/reports');
    expect(Reflect.getMetadata(PATH_METADATA, handler)).toBe('quote-refusals');
    expect(Reflect.getMetadata(METHOD_METADATA, handler)).toBe(RequestMethod.GET);
    expect(Reflect.getMetadata(ROLES_KEY, QuoteReportController)).toEqual([Role.SERVICE_MANAGER, Role.ADMIN]);
    expect(JSON.stringify(Reflect.getMetadata(PERMISSION_KEY, handler))).toContain('quote_report:read');
    expect(Reflect.getMetadata(HEADERS_METADATA, handler)).toEqual(expect.arrayContaining([{ name: 'Cache-Control', value: 'no-store' }]));
  });

  it('quote_report:read can be switched per manager account and is not account-only', () => {
    expect(SERVICE_MANAGER_TOGGLEABLE_PERMISSIONS.map((p) => p.code)).toContain('quote_report:read');
    expect([...SERVICE_MANAGER_ACCOUNT_ONLY_CODES]).not.toContain('quote_report:read');
  });

  it('days is 7, 30 or 90 (default 30); limit at most 100', () => {
    expect(validateSync(dto({}))).toEqual([]);
    expect(dto({}).days).toBe(30);
    for (const days of ['7', '30', '90']) expect(validateSync(dto({ days }))).toEqual([]);
    expect(validateSync(dto({ days: '14' }))).not.toEqual([]);
    expect(validateSync(dto({ limit: '101' }))).not.toEqual([]);
    expect(dto({ flaggedOnly: 'true' }).flaggedOnly).toBe(true);
  });
});

describe('Phần B: the report statement', () => {
  it('counts each order once: official statuses only, rejected per order, superseded is not a refusal', async () => {
    const { svc, query } = service();
    await svc.refusals(dto({}), NOW);
    expect(query).toHaveBeenCalledTimes(1);
    const [sql, params] = query.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain("bool_or(q.status::text = 'rejected') AS refused");
    expect(sql).toMatch(/GROUP BY q\.technician_id, q\.service_order_id/);
    expect(sql).toMatch(/COUNT\(\*\)::int AS quotations, COUNT\(\*\) FILTER \(WHERE refused\)::int AS refused\s+FROM per_order GROUP BY technician_id/);
    expect(params[0]).toEqual([...OFFICIAL_QUOTATION_STATUSES]);
    expect(OFFICIAL_QUOTATION_STATUSES).not.toContain('draft');
    expect(params[1]).toEqual(new Date(NOW.getTime() - 30 * 86_400_000));
  });

  it('inspection fees: paid INSPECTION invoices in the window, credited to the technician of the refused quotation', async () => {
    const { svc, query } = service();
    await svc.refusals(dto({ days: '7' }), NOW);
    const [sql, params] = query.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain("WHERE i.kind = $3 AND i.payment_status::text = $4 AND i.paid_at >= $2");
    expect(sql).toContain("q.service_order_id = i.service_order_id AND q.status::text = 'rejected'");
    expect(params.slice(1, 4)).toEqual([new Date(NOW.getTime() - 7 * 86_400_000), 'INSPECTION', 'paid']);
  });

  it('flags in SQL with the same thresholds, sorts by rate then refusals, pages on the server', async () => {
    const { svc, query } = service();
    await svc.refusals(dto({ page: '3', limit: '10', flaggedOnly: 'true' }), NOW);
    const [sql, params] = query.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('(p.quotations >= $6 AND ROUND(p.refused::numeric / p.quotations, 4) >= $5) AS flagged');
    expect(params.slice(4, 6)).toEqual([0.5, 5]);
    expect(sql).toContain('WHERE r.flagged');
    expect(sql).toContain('ORDER BY refusal_rate DESC, refused DESC, quotations DESC, technician_id ASC');
    expect(sql).toMatch(/LIMIT \$7 OFFSET \$8/);
    expect(params.slice(6)).toEqual([10, 20]);
    expect(sql).toContain('(SELECT COUNT(*)::int FROM filtered) AS total');
  });

  it('search ignores accents and escapes wildcards; province filters by the technician service areas', async () => {
    const { svc, query } = service();
    await svc.refusals(dto({ search: ' Nguyễn_%', provinceCode: '01' }), NOW);
    const [sql, params] = query.mock.calls[0] as [string, unknown[]];
    expect(params).toContain('%nguyen\\_\\%%');
    expect(params).toContain('01');
    expect(sql).toContain('tsa.province_code = $8');
  });

  it('maps rows and keeps the total on an empty page', async () => {
    const { svc } = service([{ total: 41, rows: [
      { technician_id: 't1', name: 'Thợ A', quotations: 5, refused: 3, refusal_rate: '0.6000', fee_count: 2, fee_amount: '100000' },
      { technician_id: 't2', name: 'Thợ B', quotations: 4, refused: 4, refusal_rate: '1.0000', fee_count: 0, fee_amount: 0 },
    ] }]);
    const result = await svc.refusals(dto({}), NOW);
    expect(result).toEqual({ data: { total: 41, days: 30, thresholds: { rate: 0.5, minQuotations: 5 }, rows: [
      { technicianId: 't1', name: 'Thợ A', quotations: 5, refused: 3, refusalRate: 0.6, inspectionFeesPaid: { count: 2, amountVnd: 100000 }, flagged: true },
      { technicianId: 't2', name: 'Thợ B', quotations: 4, refused: 4, refusalRate: 1, inspectionFeesPaid: { count: 0, amountVnd: 0 }, flagged: false },
    ] } });
    const empty = await service([{ total: 41, rows: null }]).svc.refusals(dto({ page: '9' }), NOW);
    expect(empty.data).toMatchObject({ total: 41, rows: [] });
  });

  it('a failed read is a 503', async () => {
    const query = vi.fn(async () => { throw new Error('db down'); });
    await expect(new QuoteReportService({ query } as never).refusals(dto({}), NOW)).rejects.toBeInstanceOf(ServiceUnavailableException);
  });
});

describe('Phần B: the technician drawer quoteStats30d', () => {
  it('one technician over 30 days with the same per-order counting', async () => {
    const query = vi.fn(async (_sql: string, _params: unknown[]): Promise<any> => [{ quotations: 3, refused: 1 }]);
    expect(await technicianQuoteStats({ query }, 'tech-1', NOW)).toEqual({ quotations: 3, refused: 1, refusalRate: 0.3333 });
    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain('AND q.technician_id = $3');
    expect(sql).toContain("bool_or(q.status::text = 'rejected')");
    expect(params).toEqual([[...OFFICIAL_QUOTATION_STATUSES], new Date(NOW.getTime() - 30 * 86_400_000), 'tech-1']);
  });

  it('no quotation: rate null; a failed read: null', async () => {
    expect(await technicianQuoteStats({ query: async () => [{ quotations: 0, refused: 0 }] } as never, 't', NOW)).toEqual({ quotations: 0, refused: 0, refusalRate: null });
    expect(await technicianQuoteStats({ query: async () => { throw new Error('x'); } } as never, 't', NOW)).toBeNull();
  });
});
