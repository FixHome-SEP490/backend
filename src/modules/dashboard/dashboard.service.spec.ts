import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ForbiddenException, ServiceUnavailableException } from '@nestjs/common';
import { BookingStatus, Role, ServiceOrderStatus, SupportCaseStatus, SupportCaseType } from '../../shared/enums';
import { DashboardService } from './dashboard.service';

const NOW = new Date('2026-12-11T17:30:00.000Z'); // 12 Dec, 00:30 ICT

type HarnessOptions = {
  role?: string;
  permissions?: string[];
  permissionOverrides?: Record<string, boolean> | null;
  accessError?: Error;
  finalAccessError?: Error;
  accessSnapshots?: Array<{
    role?: string;
    isActive?: boolean;
    status?: string;
    permissions?: string[];
    permissionOverrides?: Record<string, boolean> | null;
  } | null>;
  supportError?: Error;
  trendError?: Error;
  recentError?: Error;
  noDepartureError?: Error;
  noDepartureCount?: string;
};

function makeHarness(options: HarnessOptions = {}) {
  const orderCounts = [
    { status: ServiceOrderStatus.ACCEPTED, count: '104' },
    { status: ServiceOrderStatus.EN_ROUTE, count: '2' },
    { status: ServiceOrderStatus.UNDER_REPAIR, count: '3' },
    { status: ServiceOrderStatus.COMPLETED, count: '23' },
  ];
  const trendRows = [
    { date: '2026-12-12', count: '117' },
    { date: '2026-12-10', count: '4' },
  ];
  const recentRows = Array.from({ length: 6 }, (_, index) => ({
    id: `order-${index + 1}`,
    code: index === 0 ? null : `FH-20261212-${index}`,
    status: ServiceOrderStatus.ACCEPTED,
    createdAt: new Date(`2026-12-11T17:${String(20 - index).padStart(2, '0')}:00.000Z`),
    scheduledAt: null,
    serviceName: 'Sửa máy lạnh',
    customerName: 'Khách fixture',
    technicianName: index === 0 ? null : 'Kỹ thuật viên fixture',
  }));
  const builder = {
    select: vi.fn().mockReturnThis(),
    addSelect: vi.fn().mockReturnThis(),
    groupBy: vi.fn().mockReturnThis(),
    getRawMany: vi.fn().mockResolvedValue(orderCounts),
  };
  const queryLog: string[] = [];
  let accessCalls = 0;
  const query = vi.fn(async (sql: string, _params?: unknown[]) => {
    if (sql.includes('FROM users') && sql.includes('user_scopes')) {
      const call = accessCalls++;
      queryLog.push(`access:${call + 1}`);
      if (call === 0 && options.accessError) throw options.accessError;
      if (call > 0 && options.finalAccessError) throw options.finalAccessError;
      const snapshot = options.accessSnapshots?.[Math.min(call, options.accessSnapshots.length - 1)];
      if (snapshot === null) return [];
      const role = snapshot?.role ?? options.role ?? Role.SERVICE_MANAGER;
      const isActive = snapshot?.isActive ?? true;
      const status = snapshot?.status ?? 'active';
      if ((role !== Role.SERVICE_MANAGER && role !== Role.ADMIN) || !isActive || status !== 'active') return [];
      return [{
        role,
        isActive,
        status,
        permissions: snapshot?.permissions ?? options.permissions ?? ['dashboard:read_operational', 'support:read_all', 'order:read_related'],
        permissionOverrides: snapshot && 'permissionOverrides' in snapshot
          ? snapshot.permissionOverrides
          : options.permissionOverrides ?? null,
      }];
    }
    if (sql.includes('FROM support_cases')) {
      queryLog.push('support');
      if (options.supportError) throw options.supportError;
      return [{ open: '7', inReview: '3', replacementOpen: '2', replacementInReview: '1' }];
    }
    if (sql.includes('AS "boostPending" FROM cancellations')) {
      queryLog.push('boost-pending');
      return [{ boostPending: '2' }];
    }
    if (sql.includes('FROM cancellations')) {
      queryLog.push('no-departure');
      if (options.noDepartureError) throw options.noDepartureError;
      return [{ count: options.noDepartureCount ?? '5' }];
    }
    if (sql.includes('AT TIME ZONE')) {
      queryLog.push('trend');
      if (options.trendError) throw options.trendError;
      return trendRows;
    }
    if (sql.includes('WITH recent_orders AS')) {
      queryLog.push('recent');
      if (options.recentError) throw options.recentError;
      return recentRows;
    }
    throw new Error('Unexpected dashboard query');
  });
  const orderRepo = {
    createQueryBuilder: vi.fn(() => builder),
    count: vi.fn().mockResolvedValue(999),
    manager: { query },
  };
  const bookingRepo = { count: vi.fn().mockResolvedValue(14) };
  const cancellationRepo = { count: vi.fn().mockResolvedValue(2), manager: { query } };
  const service = new DashboardService(
    bookingRepo as never,
    orderRepo as never,
    {} as never,
    {} as never,
    {} as never,
    cancellationRepo as never,
    {} as never,
    {} as never,
  );
  return { service, query, queryLog, orderRepo, bookingRepo, cancellationRepo, orderCounts, recentRows };
}

describe('DashboardService.getOperationalDashboard', () => {
  beforeEach(() => vi.useFakeTimers({ now: NOW, toFake: ['Date'] }));
  afterEach(() => vi.useRealTimers());

  it('keeps legacy metrics and derives active orders from grouped counts while returning ICT trend and six recent rows', async () => {
    const h = makeHarness();

    const result = await h.service.getOperationalDashboard('sm-1');

    expect(result).toMatchObject({
      asOf: NOW.toISOString(),
      ordersByStatus: h.orderCounts,
      activeOrders: 109,
      matchingBookings: 14,
      pendingCancellations: 2,
      openSupportCases: 10,
      openReplacementCases: 3,
      supportByStatus: { open: 7, inReview: 3, replacementOpen: 2, replacementInReview: 1 },
      noDepartureCancellations7d: 5,
      orderTrend: {
        timeZone: 'Asia/Ho_Chi_Minh',
        fromDate: '2026-11-13',
        toDateExclusive: '2026-12-13',
      },
    });
    expect(result.orderTrend?.points).toHaveLength(30);
    expect(result.orderTrend?.points[0]).toEqual({ date: '2026-11-13', count: 0 });
    expect(result.orderTrend?.points.find((point) => point.date === '2026-12-10')).toEqual({ date: '2026-12-10', count: 4 });
    expect(result.orderTrend?.points.at(-1)).toEqual({ date: '2026-12-12', count: 117 });
    expect(result.recentOrders).toHaveLength(6);
    expect(result.recentOrders?.[0]).toMatchObject({
      id: 'order-1', code: null, status: ServiceOrderStatus.ACCEPTED,
      createdAt: '2026-12-11T17:20:00.000Z', scheduledAt: null,
      serviceName: 'Sửa máy lạnh', customerName: 'Khách fixture', technicianName: null,
    });

    const trendCall = h.query.mock.calls.find(([sql]) => sql.includes('AT TIME ZONE'));
    expect(trendCall?.[0]).toContain('created_at >= $1::timestamptz');
    expect(trendCall?.[0]).toContain('created_at < $2::timestamptz');
    expect(trendCall?.[1]).toEqual(['2026-11-13T00:00:00.000+07:00', '2026-12-13T00:00:00.000+07:00']);
    const noDepartureCall = h.query.mock.calls.find(([sql]) => sql.includes('FROM cancellations') && !sql.includes('boostPending'));
    // 30/12/2026: "pending" is the Boost review rule of the cancellation list, not every unreviewed cancellation.
    const boostCall = h.query.mock.calls.find(([sql]) => sql.includes('AS "boostPending" FROM cancellations'));
    expect(boostCall?.[0]).toContain("c.compensation_status = 'eligible'");
    expect(boostCall?.[0]).toContain('c.reviewed_by_user_id IS NULL');
    expect(h.cancellationRepo.count).not.toHaveBeenCalled();
    expect(noDepartureCall?.[0]).toContain("interval '168 hours'");
    expect(noDepartureCall?.[1]).toEqual([NOW.toISOString(), expect.any(String)]);
    expect(h.orderRepo.count).not.toHaveBeenCalled();
    expect(h.orderRepo.createQueryBuilder).toHaveBeenCalledWith('o');
    expect(h.bookingRepo.count).toHaveBeenCalledWith({
      where: [{ status: BookingStatus.SUBMITTED }, { status: BookingStatus.MATCHING }],
    });
    expect(h.query.mock.calls.find(([sql]) => sql.includes('FROM support_cases'))?.[1]).toEqual([
      SupportCaseStatus.OPEN,
      SupportCaseStatus.IN_REVIEW,
      SupportCaseType.TECHNICIAN_REPLACEMENT,
    ]);
  });

  it('omits support counts when an SM override revokes support:read_all', async () => {
    const h = makeHarness({ permissionOverrides: { 'support:read_all': false } });
    const result = await h.service.getOperationalDashboard('sm-1');

    expect(result).not.toHaveProperty('supportByStatus');
    expect(result).not.toHaveProperty('openSupportCases');
    expect(result).not.toHaveProperty('openReplacementCases');
    expect(h.query).not.toHaveBeenCalledWith(expect.stringContaining('FROM support_cases'), expect.anything());
    expect(result.noDepartureCancellations7d).toBe(5);
  });

  it('keeps Admin role permissions authoritative even if a user-scope override object contains a false value', async () => {
    const h = makeHarness({ role: Role.ADMIN, permissionOverrides: { 'support:read_all': false } });
    const result = await h.service.getOperationalDashboard('admin-1');

    expect(result.openSupportCases).toBe(10);
    expect(result.openReplacementCases).toBe(3);
  });

  it('omits recent order names when the current role lacks the fresh order-read permission', async () => {
    const h = makeHarness({ permissions: ['dashboard:read_operational', 'support:read_all'] });
    const result = await h.service.getOperationalDashboard('sm-1');

    expect(result).not.toHaveProperty('recentOrders');
    expect(result.orderTrend?.points.at(-1)).toEqual({ date: '2026-12-12', count: 117 });
    expect(h.query.mock.calls.some(([sql]) => sql.includes('WITH recent_orders AS'))).toBe(false);
  });

  it('selects six eligible orders before fanout-free assignment projection and preserves completed-order assignee fallback', async () => {
    const h = makeHarness();
    const result = await h.service.getOperationalDashboard('sm-1');
    const recentCall = h.query.mock.calls.find(([sql]) => sql.includes('WITH recent_orders AS'));
    const sql = recentCall?.[0] ?? '';

    expect(result.recentOrders).toHaveLength(6);
    expect(recentCall?.[1]).toEqual([6, ServiceOrderStatus.COMPLETED]);
    expect(sql).toMatch(/WHERE EXISTS \(\s*SELECT 1 FROM bookings eligible_booking\s+WHERE eligible_booking\.id = o\.booking_id\s*\)/);
    expect(sql).toMatch(/ORDER BY o\.created_at DESC, o\.id DESC\s+LIMIT \$1::int/);
    expect(sql).toContain('INNER JOIN bookings b ON b.id = recent_orders.booking_id');
    expect(sql).toContain('LEFT JOIN users customer ON customer.id = b.customer_id');
    expect(sql).toContain('LEFT JOIN LATERAL');
    expect(sql).toContain('(ta.is_active IS TRUE OR recent_orders.status::text = $2)');
    expect(sql).toMatch(/ORDER BY ta\.is_active DESC, ta\.assigned_at DESC, ta\.id DESC\s+LIMIT 1/);
  });

  it('omits support aggregates and personal rows on optional query failures', async () => {
    const h = makeHarness({ supportError: new Error('support query failure'), recentError: new Error('private row query failure') });
    const result = await h.service.getOperationalDashboard('sm-1');
    const json = JSON.stringify(result);

    expect(result).not.toHaveProperty('supportByStatus');
    expect(result).not.toHaveProperty('openSupportCases');
    expect(result).not.toHaveProperty('openReplacementCases');
    expect(result).not.toHaveProperty('recentOrders');
    expect(json).not.toContain('support query failure');
    expect(json).not.toContain('private row query failure');
    expect(json).not.toContain('Khách fixture');
  });

  it('omits a failed trend instead of representing it as a zero-valued chart', async () => {
    const h = makeHarness({ trendError: new Error('trend query failure') });
    const result = await h.service.getOperationalDashboard('sm-1');

    expect(result).not.toHaveProperty('orderTrend');
  });

  it('omits the historical no-departure metric when its optional query fails and preserves a real zero', async () => {
    const failed = await makeHarness({ noDepartureError: new Error('history query failure') }).service.getOperationalDashboard('sm-1');
    const zero = await makeHarness({ noDepartureCount: '0' }).service.getOperationalDashboard('sm-1');

    expect(failed).not.toHaveProperty('noDepartureCancellations7d');
    expect(zero).toHaveProperty('noDepartureCancellations7d', 0);
  });

  it('fails closed when the current actor is no longer allowed to read the operational dashboard', async () => {
    const h = makeHarness({ permissions: ['support:read_all', 'order:read_related'] });

    await expect(h.service.getOperationalDashboard('sm-1')).rejects.toThrow(ForbiddenException);
    expect(h.orderRepo.createQueryBuilder).not.toHaveBeenCalled();
  });

  it('accepts a newly granted dashboard permission from the fresh account snapshot', async () => {
    const h = makeHarness({ permissions: ['dashboard:read_operational'] });

    const result = await h.service.getOperationalDashboard('sm-1');

    expect(result.activeOrders).toBe(109);
    expect(result).not.toHaveProperty('supportByStatus');
    expect(result).not.toHaveProperty('recentOrders');
    expect(h.queryLog.filter((entry) => entry.startsWith('access:'))).toHaveLength(2);
  });

  it('suppresses support and recent orders revoked during the request at the final authorization snapshot', async () => {
    const h = makeHarness({
      accessSnapshots: [
        { permissions: ['dashboard:read_operational', 'support:read_all', 'order:read_related'] },
        { permissions: ['dashboard:read_operational'] },
      ],
    });

    const result = await h.service.getOperationalDashboard('sm-1');

    expect(h.queryLog.at(-1)).toBe('access:2');
    expect(h.queryLog).toContain('support');
    expect(h.queryLog).toContain('recent');
    expect(result).not.toHaveProperty('supportByStatus');
    expect(result).not.toHaveProperty('openSupportCases');
    expect(result).not.toHaveProperty('openReplacementCases');
    expect(result).not.toHaveProperty('recentOrders');
    expect(result.orderTrend).toBeDefined();
  });

  it('rejects the response when dashboard permission is revoked before the final snapshot', async () => {
    const h = makeHarness({
      accessSnapshots: [
        { permissions: ['dashboard:read_operational', 'support:read_all', 'order:read_related'] },
        { permissions: ['support:read_all', 'order:read_related'] },
      ],
    });

    await expect(h.service.getOperationalDashboard('sm-1')).rejects.toThrow(ForbiddenException);
    expect(h.queryLog.at(-1)).toBe('access:2');
    expect(h.queryLog).toContain('recent');
    expect(h.queryLog).toContain('support');
  });

  it('rejects the response when the account becomes inactive before the final snapshot', async () => {
    const h = makeHarness({
      accessSnapshots: [
        { permissions: ['dashboard:read_operational', 'support:read_all', 'order:read_related'] },
        { isActive: false },
      ],
    });

    await expect(h.service.getOperationalDashboard('sm-1')).rejects.toThrow(ForbiddenException);
    expect(h.queryLog.at(-1)).toBe('access:2');
  });

  it('rejects without returning optional fields when final authorization refresh fails', async () => {
    const h = makeHarness({
      finalAccessError: new Error('final authorization query failure'),
    });

    await expect(h.service.getOperationalDashboard('sm-1')).rejects.toThrow(ServiceUnavailableException);
    expect(h.queryLog.at(-1)).toBe('access:2');
    expect(h.queryLog).toContain('recent');
    expect(h.queryLog).toContain('support');
  });

  it('fails closed without returning metrics when fresh authorization cannot be read', async () => {
    const h = makeHarness({ accessError: new Error('authorization query failure') });

    await expect(h.service.getOperationalDashboard('sm-1')).rejects.toThrow(ServiceUnavailableException);
    expect(h.orderRepo.createQueryBuilder).not.toHaveBeenCalled();
  });

  it('rejects actors outside the current active Admin and Service Manager roles', async () => {
    const h = makeHarness({ role: Role.TECHNICIAN });

    await expect(h.service.getOperationalDashboard('tech-1')).rejects.toThrow(ForbiddenException);
    expect(h.orderRepo.createQueryBuilder).not.toHaveBeenCalled();
  });
});
