import 'reflect-metadata';
import { ServiceUnavailableException } from '@nestjs/common';
import { HEADERS_METADATA, METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { RequestMethod } from '@nestjs/common/enums/request-method.enum';
import { describe, expect, it, vi } from 'vitest';
import { PERMISSION_KEY } from '../../common/decorators/require-permission.decorator';
import { RATE_CLASS_KEY } from '../../common/rate-limit/rate-class.decorator';
import { Role } from '../../shared/enums';
import { MATCHING_BUCKETS } from './dto/matching-queue.dto';
import { ServiceManagerMatchingController } from './service-manager-matching.controller';
import { ServiceManagerMatchingService } from './service-manager-matching.service';

const granted = {
  role: Role.SERVICE_MANAGER, isActive: true, status: 'active',
  permissions: ['booking:read_all', 'order:read_related'], permissionOverrides: null,
};
const revoked = { ...granted, permissions: ['order:read_related'] };

function makeService(responses: unknown[][], bookings = { getCandidatesWithDiagnostics: vi.fn() }) {
  const dataSource = { query: vi.fn(async () => responses.shift() ?? []) };
  const service = new ServiceManagerMatchingService(dataSource as never, bookings as never);
  return { service, dataSource };
}

function safeGroupRow() {
  return {
    unit_id: '11111111-1111-4111-8111-111111111111', unit_type: 'visit_group', lead_id: '22222222-2222-4222-8222-222222222222',
    customer_id: '33333333-3333-4333-8333-333333333333', customer_name: 'Nguyễn An', customer_phone: '0901234567',
    booking_status: 'matching', booking_mode: 'scheduled', slot: 'morning', preferred_start_at: null, preferred_end_at: null,
    created_at: new Date('2026-01-01T00:00:00Z'), device_count: 2, service_names: ['Điều hòa'], province_name: 'Hà Nội', district_name: 'Ba Đình',
    overdue: false, invite_count: 1, declined_count: 0, expired_count: 0, cancelled_count: 0, pending_count: 1, standby_count: 0,
    has_expired_pending: false, current_priority: 1, current_expires: null, order_id: null, order_code: null, order_status: null,
    has_exhausted_notice: false, has_conflicting_notice: false,
  };
}

describe('ServiceManagerMatchingService', () => {
  it('counts grouped units before paging and returns privacy-minimized rows', async () => {
    const { service } = makeService([[granted], [safeGroupRow()], [{ total: 1 }], [granted]]);
    const result = await service.queue('staff-id', { page: 1, pageSize: 20 } as never);
    expect(result.meta.total).toBe(1);
    expect(result.data[0]).toMatchObject({ unitType: 'visit_group', deviceCount: 2, unitCode: 'VG-11111111' });
    expect(result.data[0].customer.maskedPhone).not.toBe('0901234567');
    for (const forbidden of ['description', 'customerNote', 'addressTextSnapshot', 'latitudeSnapshot', 'longitudeSnapshot', 'deviceLabel', 'email']) {
      expect(result.data[0]).not.toHaveProperty(forbidden);
    }
  });

  it('returns the filtered total even when the requested page has no rows', async () => {
    const { service } = makeService([[granted], [], [{ total: 41 }], [granted]]);
    const result = await service.queue('staff-id', { page: 3, pageSize: 20 } as never);
    expect(result.data).toEqual([]);
    expect(result.meta).toMatchObject({ page: 3, total: 41, totalPages: 3 });
  });

  it('keeps CLOSED with a cancelled historical order unknown in detail and exhaustion evidence', async () => {
    const closed = { ...safeGroupRow(), unit_type: 'booking', unit_id: '22222222-2222-4222-8222-222222222222', lead_id: '22222222-2222-4222-8222-222222222222', booking_status: 'closed', effective_status: 'closed', device_count: 1, order_id: '55555555-5555-4555-8555-555555555555', order_code: 'SO-1', order_status: 'cancelled', has_exhausted_notice: false };
    const { service } = makeService([[granted], [closed], [], [], [{ id: closed.order_id, code: 'SO-1', status: 'cancelled' }], [granted]]);
    const result = await service.detail('staff-id', closed.unit_id);
    expect(result.matchingState).toBe('closed_unknown');
    expect(result.exhaustionEvidence).toMatchObject({ isVerifiedExhausted: false, reasonCode: 'UNKNOWN_CLOSED' });
  });

  it('never verifies group exhaustion when any device has an order', async () => {
    const group = {
      ...safeGroupRow(),
      booking_status: 'closed',
      effective_status: 'accepted',
      has_exhausted_notice: true,
      pending_count: 0,
      declined_count: 1,
      has_group_order: true,
    };
    const { service } = makeService([[granted], [group], [], [], [{ id: 'child-order' }], [], [granted]]);
    const result = await service.detail('staff-id', group.unit_id);
    expect(result.matchingState).toBe('closed_unknown');
    expect(result.exhaustionEvidence).toMatchObject({ isVerifiedExhausted: false, reasonCode: 'UNKNOWN_CLOSED' });
  });

  it('rechecks booking permission after reading and withholds the response on revocation', async () => {
    const { service } = makeService([[granted], [], [{ total: 0 }], [revoked]]);
    await expect(service.queue('staff-id', { page: 1, pageSize: 20 } as never)).rejects.toThrow();
  });

  it('uses the lead candidate method with asVisit and exposes only safe candidate fields', async () => {
    const row = { ...safeGroupRow(), has_expired_pending: true };
    const getCandidatesWithDiagnostics = vi.fn(async () => ({
      emptyReason: null,
      candidates: [{ userId: '44444444-4444-4444-8444-444444444444', fullName: 'Kỹ thuật viên', distanceKm: 2.2, averageRating: 4.7, ratingCount: 10, reliabilityScore: 90, isAvailable: true, bio: 'private', listedLaborPrice: 900000 }],
    }));
    const { service } = makeService([[granted], [row], [granted]], { getCandidatesWithDiagnostics });
    const result = await service.candidateDiagnostics('staff-id', Role.SERVICE_MANAGER, row.unit_id);
    expect(getCandidatesWithDiagnostics).toHaveBeenCalledWith(row.lead_id, { id: 'staff-id', role: Role.SERVICE_MANAGER }, { asVisit: true });
    expect(result).toMatchObject({ skilledCount: null, locationEligibleCount: null, eligibleCount: null, topRejectionSummary: null });
    expect(result.candidates[0]).toHaveProperty('distanceBand', { minKm: 1, maxKm: 3 });
    expect(result.candidates[0]).not.toHaveProperty('bio');
    expect(result.candidates[0]).not.toHaveProperty('listedLaborPrice');
  });
});

describe('L07(c) matching queue counts (SM UAT closure 23/12)', () => {
  const counted = { waiting: 7, active_matching: 3, exhausted: 1, closed_other: 2, overdue: 1, high_risk: 1, all: 25 };
  /** Before the counts: the read of high-risk customers among the units over the refused/expired threshold (none here). */
  const noHighRisk: unknown[] = [];
  /** The WHERE of the list statement for one bucket, as sent to the database. */
  const listWhere = async (bucket: string, filters: Record<string, unknown> = {}) => {
    const { service, dataSource } = makeService(bucket === 'high_risk' ? [[granted], noHighRisk, [], [{ total: 0 }], [granted]] : [[granted], [], [{ total: 0 }], [granted]]);
    await service.queue('staff-id', { page: 1, pageSize: 20, bucket, ...filters } as never);
    const calls = dataSource.query.mock.calls as unknown as Array<[string, unknown[]]>;
    const count = calls.find(([sql]) => sql.includes('COUNT(*)::int AS total'))!;
    return { sql: count[0].slice(count[0].indexOf('filtered AS')), params: count[1] };
  };

  it('counts every bucket in one statement over the same filtered units as the list, as integers', async () => {
    const { service, dataSource } = makeService([[granted], noHighRisk, [counted], [granted]]);
    const result = await service.queueCounts('staff-id', {} as never);
    expect(result).toMatchObject({ unit: 'dispatch_unit', counts: counted });
    expect(Object.keys(result.counts)).toEqual([...MATCHING_BUCKETS]);
    expect(Number.isNaN(Date.parse(result.asOf))).toBe(false);
    const statements = (dataSource.query.mock.calls as unknown as Array<[string]>).map(([sql]) => sql).filter((sql) => sql.includes('AS "all"'));
    expect(statements).toHaveLength(1);
    expect(statements[0]).toContain('COUNT(*)::int AS "all"');
  });

  it.each(MATCHING_BUCKETS.filter((b) => b !== 'all'))('F5: the %s count uses the very predicate the list filters by', async (bucket) => {
    const { service, dataSource } = makeService([[granted], noHighRisk, [counted], [granted]]);
    await service.queueCounts('staff-id', {} as never);
    const countSql = (dataSource.query.mock.calls as unknown as Array<[string]>).map(([sql]) => sql).find((sql) => sql.includes('AS "all"'))!;
    const end = countSql.indexOf(`)::int AS "${bucket}"`);
    const opener = 'COUNT(*) FILTER (WHERE ';
    const start = countSql.lastIndexOf(opener, end) + opener.length;
    const predicate = end > 0 ? countSql.slice(start, end) : '';
    expect(predicate).toBeTruthy();
    expect((await listWhere(bucket)).sql).toContain(`WHERE ${predicate}`);
  });

  it('F5: the queue filters reach the counts exactly as they reach the list, and the bucket, sort and page do not', async () => {
    const filters = { bookingMode: 'urgent', unitType: 'visit_group', status: 'matching', overdue: false, search: 'VG-1234abcd' };
    const { service, dataSource } = makeService([[granted], noHighRisk, [counted], [granted]]);
    await service.queueCounts('staff-id', filters as never);
    const [countSql, countParams] = (dataSource.query.mock.calls as unknown as Array<[string, unknown[]]>).find(([sql]) => sql.includes('AS "all"'))!;
    const list = await listWhere('all', filters);
    // The last parameter is the high-risk customer list of the high_risk column; the filters come before it, as in the list.
    expect(countParams.slice(0, -1)).toEqual(list.params);
    expect(countParams.at(-1)).toEqual([]);
    const whereOf = (sql: string) => {
      const start = sql.indexOf('WHERE', sql.indexOf('cu.id=f.customer_id'));
      return sql.slice(start, sql.lastIndexOf(')', sql.indexOf('SELECT', start)));
    };
    expect(whereOf(list.sql)).toContain('f.booking_mode=');
    expect(whereOf(countSql)).toBe(whereOf(list.sql));
  });

  it('withholds the counts when booking:read_all is revoked while they are read', async () => {
    const { service } = makeService([[granted], noHighRisk, [counted], [revoked]]);
    await expect(service.queueCounts('staff-id', {} as never)).rejects.toThrow();
  });

  it('refuses without booking:read_all before any count is read', async () => {
    const { service, dataSource } = makeService([[revoked]]);
    await expect(service.queueCounts('staff-id', {} as never)).rejects.toThrow();
    expect(dataSource.query).toHaveBeenCalledTimes(1);
  });

  it('answers 503, never a row of zeros, when the counts cannot be read', async () => {
    const failing = makeService([[granted]]);
    failing.dataSource.query.mockImplementationOnce(async () => [granted]).mockImplementationOnce(async () => { throw new Error('db down'); });
    await expect(failing.service.queueCounts('staff-id', {} as never)).rejects.toBeInstanceOf(ServiceUnavailableException);
    const empty = makeService([[granted], noHighRisk, [], [granted]]);
    await expect(empty.service.queueCounts('staff-id', {} as never)).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('serves GET queue/counts uncached, in the heavy rate class, under the controller booking:read_all guard', () => {
    const handler = ServiceManagerMatchingController.prototype.queueCounts;
    expect(Reflect.getMetadata(PATH_METADATA, handler)).toBe('queue/counts');
    expect(Reflect.getMetadata(METHOD_METADATA, handler)).toBe(RequestMethod.GET);
    expect(Reflect.getMetadata(HEADERS_METADATA, handler)).toEqual([{ name: 'Cache-Control', value: 'no-store' }]);
    expect(Reflect.getMetadata(RATE_CLASS_KEY, handler)).toBe('heavy');
    expect(Reflect.getMetadata(PERMISSION_KEY, handler)).toBeUndefined();
    expect(Reflect.getMetadata(PERMISSION_KEY, ServiceManagerMatchingController)).toEqual(['booking:read_all']);
  });
});
