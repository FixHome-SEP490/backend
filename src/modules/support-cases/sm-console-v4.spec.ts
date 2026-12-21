import 'reflect-metadata';
import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { Equal, IsNull, Or } from 'typeorm';
import { describe, expect, it, vi } from 'vitest';
import { ROLES_KEY } from '../../common/decorators/roles.decorator';
import { PERMISSION_KEY } from '../../common/decorators/require-permission.decorator';
import { Role, SupportCaseStatus, SupportCaseType } from '../../shared/enums';
import { StartReviewDto } from './dto';
import { SupportInboxQueryDto } from './dto/support-inbox.dto';
import { SupportCase } from './entities/support-case.entity';
import { SupportCasesController } from './support-cases.controller';
import { SupportCasesService } from './support-cases.service';
import { compareWorkItems, SupportInboxService, type WorkItem } from './support-inbox.service';
import { RbacService } from '../rbac/rbac.service';
import { ProfileReviewService } from '../technician-office-visits/profile-review.service';

const SM = { id: 'sm-1', role: Role.SERVICE_MANAGER };

// ----------------------------------------------------------------------------------------------- B3 review

const reviewService = (affected = 1) => {
  const supportCase = { id: 'case-1', status: SupportCaseStatus.IN_REVIEW, caseType: SupportCaseType.QUALITY, workflowVersion: 1 } as SupportCase;
  const supportRepository = {
    update: vi.fn().mockResolvedValue({ affected }),
    findOneBy: vi.fn().mockResolvedValue(supportCase),
    findOne: vi.fn().mockResolvedValue(supportCase),
    manager: {},
  };
  const service = new SupportCasesService(
    supportRepository as any, {} as any, {} as any, {} as any, {} as any, {} as any, { log: vi.fn() } as any, {} as any,
  );
  vi.spyOn(service, 'findById').mockResolvedValue({ id: 'case-1' } as any);
  return { service, supportRepository };
};

describe('V4 B3: POST /support/cases/:id/review with an optional expectedVersion', () => {
  it('keeps the old call (no body) exactly as before', async () => {
    const { service, supportRepository } = reviewService();
    await service.startReview('case-1', SM);
    expect(supportRepository.update.mock.calls[0][0]).toEqual(
      { id: 'case-1', status: SupportCaseStatus.OPEN, assignedManagerId: Or(IsNull(), Equal(SM.id)) },
    );
  });

  it('compares the version in the same atomic update, 0 included', async () => {
    const { service, supportRepository } = reviewService();
    await service.startReview('case-1', SM, 0);
    expect(supportRepository.update.mock.calls[0][0]).toEqual(
      { id: 'case-1', status: SupportCaseStatus.OPEN, assignedManagerId: Or(IsNull(), Equal(SM.id)), workflowVersion: 0 },
    );
    expect(supportRepository.update.mock.calls[0][1]).toEqual(expect.objectContaining({
      status: SupportCaseStatus.IN_REVIEW, assignedManagerId: SM.id, workflowVersion: expect.any(Function) }));
  });

  it('answers 409 with the shared conflict copy when the case changed or the other manager won', async () => {
    const { service } = reviewService(0);
    await expect(service.startReview('case-1', SM, 3)).rejects.toThrow(ConflictException);
    await expect(service.startReview('case-1', SM, 3)).rejects.toThrow('Hồ sơ vừa thay đổi. Kiểm tra trạng thái mới trước khi thao tác lại.');
  });

  it('refuses a negative or fractional version and non managers', async () => {
    const { service } = reviewService();
    await expect(service.startReview('case-1', SM, -1)).rejects.toThrow(BadRequestException);
    await expect(service.startReview('case-1', SM, 1.5)).rejects.toThrow(BadRequestException);
    await expect(service.startReview('case-1', { id: 'a', role: Role.ADMIN }, 0)).rejects.toThrow(ForbiddenException);
  });

  it('validates the body: empty and 0 pass, negative and text fail', async () => {
    expect(await validate(plainToInstance(StartReviewDto, {}))).toHaveLength(0);
    expect(await validate(plainToInstance(StartReviewDto, { expectedVersion: 0 }))).toHaveLength(0);
    expect(await validate(plainToInstance(StartReviewDto, { expectedVersion: -1 }))).not.toHaveLength(0);
    expect(await validate(plainToInstance(StartReviewDto, { expectedVersion: '2' }))).not.toHaveLength(0);
  });

  it('the controller passes the version through and keeps 404/409 semantics', async () => {
    const supportCasesService = { startReview: vi.fn().mockResolvedValue({ id: 'case-1' }) };
    const controller = new SupportCasesController(supportCasesService as any, {} as any, {} as any);
    await controller.startReview('case-1', { expectedVersion: 0 }, SM as any);
    await controller.startReview('case-1', undefined as any, SM as any);
    expect(supportCasesService.startReview.mock.calls).toEqual([['case-1', SM, 0], ['case-1', SM, undefined]]);
  });
});

// ------------------------------------------------------------------------------------------------ B1 inbox

type Query = { sql: string; params: unknown[] };

const inboxService = (opts: {
  permissions?: string[];
  total?: number;
  rows?: Array<Record<string, unknown>>;
  fail?: RegExp;
  profileList?: Array<{ technicianId: string; fullName: string; identityVerifiedAt: string | null; stage: string | null }> | Error;
} = {}) => {
  const queries: Query[] = [];
  const permissions = new Set(opts.permissions ?? ['user:read_all', 'order:read_related', 'support:resolve', 'technician_cooperation:read']);
  const dataSource = {
    query: vi.fn(async (sql: string, params: unknown[] = []) => {
      queries.push({ sql, params });
      if (opts.fail && opts.fail.test(sql)) throw new Error('boom');
      if (/count\(/.test(sql) && !/SELECT c\.id AS case_id/.test(sql)) return [{ total: opts.total ?? 0 }];
      return opts.rows ?? [];
    }),
  };
  const rbac = { hasPermission: vi.fn(async (_role: string, code: string) => permissions.has(code)) };
  const reviews = {
    list: vi.fn(async () => {
      if (opts.profileList instanceof Error) throw opts.profileList;
      return opts.profileList ?? [];
    }),
  };
  const moduleRef = {
    get: vi.fn((token: unknown) => {
      if (token === RbacService) return rbac;
      if (token === ProfileReviewService) return reviews;
      throw new Error('unknown provider');
    }),
  };
  return { service: new SupportInboxService(dataSource as any, moduleRef as any), queries, dataSource, rbac, reviews };
};

const query = (value: Record<string, unknown> = {}) => plainToInstance(SupportInboxQueryDto, value);

const row = (over: Record<string, unknown> = {}) => ({
  case_id: 'case-1', channel: 'customer', case_status: 'in_review', assigned_manager_id: 'sm-1', manager_name: 'SM Một',
  service_order_id: 'order-1', booking_id: 'booking-1', order_code: 'FH-3012', order_status: 'en_route', party_name: 'Nguyễn An',
  message_id: 'msg-1', preview: 'Tôi cần đổi kỹ thuật viên', message_at: new Date('2026-12-21T07:02:00Z'), sender_role: 'customer',
  unread: 2, ...over,
});

describe('V4 B1: GET /support/cases/inbox', () => {
  it('is a service-manager read with support:read_all and no-store', () => {
    const handler = SupportCasesController.prototype.inbox;
    expect(Reflect.getMetadata(ROLES_KEY, handler)).toEqual([Role.SERVICE_MANAGER]);
    expect(Reflect.getMetadata(PERMISSION_KEY, handler)).toEqual(['support:read_all']);
    expect(Reflect.getMetadata('__headers__', handler)).toEqual([{ name: 'Cache-Control', value: 'no-store' }]);
  });

  it('validates filters strictly: bounds and enums are 400, values map case-insensitively', async () => {
    expect(await validate(query({ limit: '50', channel: 'technician', assignee: 'mine', unreadOnly: 'true' }))).toHaveLength(0);
    for (const bad of [{ limit: '51' }, { limit: '0' }, { page: '0' }, { channel: 'staff' }, { assignee: 'OTHER' },
      { status: 'closed' }, { unreadOnly: 'yes' }, { q: 'x'.repeat(101) }]) {
      expect(await validate(query(bad))).not.toHaveLength(0);
    }
    const dto = query({ channel: 'technician', assignee: 'unassigned' });
    expect(dto).toMatchObject({ channel: 'TECHNICIAN', assignee: 'UNASSIGNED', page: 1, limit: 20, unreadOnly: false });
  });

  it('pages one row per (case, channel) in a stable order and maps only allowed fields', async () => {
    const { service, queries } = inboxService({
      total: 3,
      rows: [row(), row({ channel: 'technician', party_name: 'KTV Minh', message_id: 'msg-0', unread: 1, sender_role: 'technician' })],
    });
    const result = await service.inbox(query({ limit: '2' }), SM);
    expect(result.meta).toEqual({ page: 1, limit: 2, total: 3, totalPages: 2 });
    expect(result.data[0]).toEqual({
      caseId: 'case-1', channel: 'customer', caseStatus: 'in_review',
      assignment: { isMine: true, displayName: 'SM Một' },
      context: { serviceOrderId: 'order-1', orderCode: 'FH-3012', bookingId: 'booking-1', orderStatus: 'en_route' },
      counterpart: { displayName: 'Nguyễn An', role: 'customer' },
      lastMessage: { id: 'msg-1', preview: 'Tôi cần đổi kỹ thuật viên', createdAt: '2026-12-21T07:02:00.000Z', senderRole: 'customer' },
      unreadCount: 2,
    });
    expect(result.data[1]).toMatchObject({ caseId: 'case-1', channel: 'technician', counterpart: { role: 'technician' }, unreadCount: 1 });
    const page = queries.find(q => /SELECT c\.id AS case_id/.test(q.sql))!;
    // Tie-break makes paging stable: newest message, then message id, then case and channel.
    expect(page.sql).toMatch(/ORDER BY lm\.created_at DESC, lm\.id DESC, c\.id ASC, ch\.channel ASC/);
    expect(page.sql).toMatch(/LIMIT \$\d+ OFFSET \$\d+/);
    // Scope before filters: real party on that side, no technician-delay case, threads with a message only.
    expect(page.sql).toMatch(/ch\.party_id IS NOT NULL/);
    expect(page.sql).toMatch(/c\.case_type::text <> 'technician_delay'/);
    expect(page.sql).toMatch(/JOIN LATERAL \(\s*SELECT m\.id/);
    // Unread: the other side's messages newer than this manager's own cursor; listing never writes a cursor.
    expect(page.sql).toMatch(/u\.sender_role <> 'manager'/);
    expect(page.sql).toMatch(/r\.user_id = \$1/);
    expect(page.params[0]).toBe('sm-1');
    expect(queries.every(q => !/\b(INSERT|UPDATE|DELETE)\b/i.test(q.sql))).toBe(true);
    // No raw phone, address or KYC in the select list.
    expect(page.sql).not.toMatch(/phone|address|identity|evidence/i);
  });

  it('applies the filters with parameters, never string-built', async () => {
    const { service, queries } = inboxService({ total: 0 });
    await service.inbox(query({ unreadOnly: 'true', assignee: 'MINE', channel: 'TECHNICIAN', status: 'open', q: "50%_'x" }), SM);
    const count = queries[0];
    expect(count.sql).toMatch(/un\.n > 0/);
    expect(count.sql).toMatch(/c\.assigned_manager_id = \$1/);
    expect(count.sql).toMatch(/ch\.channel = \$2/);
    expect(count.sql).toMatch(/c\.status::text = \$3/);
    expect(count.params.slice(1, 3)).toEqual(['technician', 'open']);
    expect(count.sql).not.toContain("50%_'x");
    expect(count.params).toContain("%50\\%\\_'x%");
    // An empty page past the end skips the row query.
    expect(queries).toHaveLength(1);
  });

  it('hides names and order fields the manager may not read, and drops them from the text search', async () => {
    const { service, queries } = inboxService({ permissions: [], total: 1, rows: [row()] });
    const result = await service.inbox(query({ q: 'Nguyễn' }), SM);
    expect(result.data[0].counterpart.displayName).toBeNull();
    expect(result.data[0].assignment).toEqual({ isMine: true, displayName: null });
    expect(result.data[0].context).toEqual({ serviceOrderId: 'order-1', orderCode: null, bookingId: 'booking-1', orderStatus: null });
    expect(queries[0].sql).toMatch(/\(false\)|AND false/);
  });

  it('finds the case code and full case id exactly', async () => {
    const { service, queries } = inboxService({ permissions: [], total: 0 });
    await service.inbox(query({ q: '#ABCD1234' }), SM);
    expect(queries[0].params).toContain('abcd1234%');
    await service.inbox(query({ q: '0f8fad5b-d9cb-469f-a165-70867728950e' }), SM);
    expect(queries[1].sql).toMatch(/c\.id = \$2::uuid/);
  });

  it('refuses anyone but a service manager', async () => {
    const { service } = inboxService();
    await expect(service.inbox(query(), { id: 'a', role: Role.ADMIN })).rejects.toThrow(ForbiddenException);
    await expect(service.workSummary({ id: 'c', role: Role.CUSTOMER })).rejects.toThrow(ForbiddenException);
  });
});

// ----------------------------------------------------------------------------------------- B1b work summary

describe('V4 B1b: GET /support/cases/work-summary', () => {
  it('is a service-manager read with support:read_all and no-store', () => {
    const handler = SupportCasesController.prototype.workSummary;
    expect(Reflect.getMetadata(ROLES_KEY, handler)).toEqual([Role.SERVICE_MANAGER]);
    expect(Reflect.getMetadata(PERMISSION_KEY, handler)).toEqual(['support:read_all']);
  });

  it('counts every source across the whole set and returns short items', async () => {
    const { service, queries } = inboxService({
      total: 4,
      rows: [{ id: 'case-9', service_order_id: 'order-9', assigned_manager_id: null, resolution_code: null,
        respond_by: new Date('2026-12-21T01:00:00Z'), updated_at: new Date('2026-12-20T01:00:00Z'), order_code: 'FH-3012' }],
      profileList: [
        { technicianId: 't-1', fullName: 'KTV Một', identityVerifiedAt: '2026-12-19T00:00:00.000Z', stage: 'profile_review' },
        { technicianId: 't-2', fullName: 'KTV Hai', identityVerifiedAt: '2026-12-19T00:00:00.000Z', stage: 'visit_scheduled' },
      ],
    });
    const summary = await service.workSummary(SM);
    expect(summary.counters).toEqual({
      unreadThreads: { state: 'ok', count: 4 },
      actionableCases: { state: 'ok', count: 4 },
      pendingProfileReviews: { state: 'ok', count: 1 },
      pendingReturns: { state: 'ok', count: 4 },
    });
    expect(summary.items[0]).toEqual({ kind: 'SUPPORT_CASE', refs: { caseId: 'case-9', serviceOrderId: 'order-9' },
      label: 'Hỗ trợ · FH-3012', reason: 'Chưa có người phụ trách', dueAt: '2026-12-21T01:00:00.000Z', updatedAt: '2026-12-20T01:00:00.000Z' });
    expect(summary.items.length).toBeLessThanOrEqual(12);
    const actionable = queries.find(q => /resolution_code IS DISTINCT FROM 'escalate_admin'/.test(q.sql))!;
    // Unclaimed open cases, or this manager's own; never terminal, other managers', or only waiting on others.
    expect(actionable.sql).toMatch(/c\.assigned_manager_id IS NULL AND c\.status::text = 'open'\) OR c\.assigned_manager_id = \$1/);
    expect(actionable.sql).toMatch(/rp\.status = 'PENDING'/);
    expect(actionable.sql).toMatch(/count\(DISTINCT c\.id\)/);
    const returns = queries.find(q => /technician_return_requests/.test(q.sql))!;
    expect(returns.sql).toMatch(/rr\.status = 'REQUESTED'/);
    expect(returns.sql).toMatch(/tc\.state = 'EXITED' AND tc\.current_episode_id = rr\.episode_id/);
    const unread = queries.find(q => /un\.n > 0/.test(q.sql))!;
    expect(unread.sql).toMatch(/SELECT count\(\*\)::int AS total/);
    expect(queries.every(q => !/\b(INSERT|UPDATE|DELETE)\b/i.test(q.sql))).toBe(true);
  });

  it('hides counters the role may not read and marks a failing source unavailable without hiding the rest', async () => {
    const { service } = inboxService({ permissions: [], total: 2, profileList: new Error('down') });
    const summary = await service.workSummary(SM);
    expect(summary.counters).toEqual({
      unreadThreads: { state: 'ok', count: 2 },
      actionableCases: { state: 'hidden' },
      pendingProfileReviews: { state: 'unavailable' },
      pendingReturns: { state: 'hidden' },
    });
    const failing = inboxService({ fail: /un\.n > 0/, total: 1 });
    expect((await failing.service.workSummary(SM)).counters.unreadThreads).toEqual({ state: 'unavailable' });
  });

  it('marks the profile review count unavailable when its list reaches the page cap', async () => {
    const many = Array.from({ length: 200 }, (_, i) => ({ technicianId: `t-${i}`, fullName: 'KTV', identityVerifiedAt: null, stage: 'profile_review' }));
    const { service } = inboxService({ profileList: many });
    expect((await service.workSummary(SM)).counters.pendingProfileReviews).toEqual({ state: 'unavailable' });
  });

  it('orders items: overdue, nearest due, longest waiting, then id', () => {
    const item = (id: string, dueAt: string | null, updatedAt: string | null): WorkItem =>
      ({ kind: 'SUPPORT_CASE', refs: { caseId: id }, label: id, reason: '', dueAt, updatedAt });
    const sorted = [
      item('d', null, '2026-12-01T00:00:00Z'), item('c', '2026-12-25T00:00:00Z', null), item('a', '2026-12-01T00:00:00Z', null),
      item('e', null, null), item('b', '2026-12-25T00:00:00Z', '2026-12-02T00:00:00Z'),
    ].sort(compareWorkItems).map(i => i.refs.caseId);
    expect(sorted).toEqual(['a', 'b', 'c', 'd', 'e']);
  });
});
