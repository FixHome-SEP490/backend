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
import { QuerySupportCasesDto } from './dto/query-support-cases.dto';
import { ACTIONABLE_WORK_REASONS, actionableCasesSql } from './support-case-actionable';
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
    const controller = new SupportCasesController(supportCasesService as any, {} as any, {} as any, {} as any);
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
  /** The whole queue; null = past the scan limit (unavailable). */
  profileList?: Array<{ technicianId: string; fullName: string; identityVerifiedAt: string | null; stage: string | null }> | Error | null;
} = {}) => {
  const queries: Query[] = [];
  const permissions = new Set(opts.permissions ?? ['user:read_all', 'order:read_related', 'support:resolve', 'support:read_all', 'technician_cooperation:read']);
  const dataSource = {
    query: vi.fn(async (sql: string, params: unknown[] = []) => {
      queries.push({ sql, params });
      if (opts.fail && opts.fail.test(sql)) throw new Error('boom');
      if (/count\(\*\) OVER \(\)/.test(sql)) return (opts.rows ?? []).map(r => ({ ...r, total: opts.total ?? 0 }));
      if (/count\(/.test(sql) && !/SELECT c\.id AS case_id/.test(sql)) return [{ total: opts.total ?? 0 }];
      return opts.rows ?? [];
    }),
  };
  const rbac = { hasPermission: vi.fn(async (_role: string, code: string) => permissions.has(code)) };
  const reviews = {
    scanAll: vi.fn(async () => {
      if (opts.profileList instanceof Error) throw opts.profileList;
      return opts.profileList === undefined ? [] : opts.profileList;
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
  service_order_id: 'order-1', booking_id: 'booking-1', order_code: 'FH-3012', order_status: 'en_route', party_name: 'Nguyễn An', case_type: 'quality', case_scope: null, support_category: null,
  message_id: 'msg-1', preview: 'Tôi cần đổi kỹ thuật viên', message_at: new Date('2026-12-21T07:02:00Z'), sender_role: 'customer',
  opened_at: new Date('2026-12-21T07:00:00Z'), is_new: false, unread: 2,
  target_type: null, target_id: null, reporter_reason: 'Máy lạnh  chảy nước\nsau khi sửa', needs: 'SM', district_name: 'Quận 7', province_name: 'TP. Hồ Chí Minh', ...over,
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
      context: { serviceOrderId: 'order-1', orderCode: 'FH-3012', bookingId: 'booking-1', orderStatus: 'en_route', area: 'Quận 7, TP. Hồ Chí Minh' },
      counterpart: { displayName: 'Nguyễn An', role: 'customer' },
      subject: { scope: 'ORDER', category: null, caseType: 'quality', target: null, reasonSnippet: 'Máy lạnh chảy nước sau khi sửa' },
      needs: 'SM',
      lastMessage: { id: 'msg-1', preview: 'Tôi cần đổi kỹ thuật viên', createdAt: '2026-12-21T07:02:00.000Z', senderRole: 'customer' },
      openedAt: '2026-12-21T07:00:00.000Z', isNew: false,
      unreadCount: 2,
    });
    expect(result.data[1]).toMatchObject({ caseId: 'case-1', channel: 'technician', counterpart: { role: 'technician' }, unreadCount: 1 });
    const page = queries.find(q => /SELECT c\.id AS case_id/.test(q.sql))!;
    // Tie-break makes paging stable: newest message, then message id, then case and channel.
    expect(page.sql).toMatch(/ORDER BY COALESCE\(lm\.created_at, c\.created_at\) DESC, lm\.id DESC NULLS LAST, c\.id ASC, ch\.channel ASC/);
    expect(page.sql).toMatch(/LIMIT \$\d+ OFFSET \$\d+/);
    // Scope before filters: real party on that side, no technician-delay case, a message or the side that opened the case.
    expect(page.sql).toMatch(/ch\.party_id IS NOT NULL/);
    expect(page.sql).toMatch(/c\.case_type::text <> 'technician_delay'/);
    expect(page.sql).toMatch(/LEFT JOIN LATERAL \(\s*SELECT m\.id/);
    expect(page.sql).toMatch(/lm\.id IS NOT NULL OR ch\.channel = CASE WHEN/);
    // Unread: the other side's messages newer than this manager's own cursor; listing never writes a cursor.
    expect(page.sql).toMatch(/u\.sender_role <> 'manager'/);
    expect(page.sql).toMatch(/r\.user_id = \$1/);
    expect(page.params[0]).toBe('sm-1');
    expect(queries.every(q => !/\b(INSERT|UPDATE|DELETE)\b/i.test(q.sql))).toBe(true);
    // No raw phone, address or KYC in the select list.
    expect(page.sql).not.toMatch(/phone|address|identity|evidence/i);
  });

  it('FH-02: a case nobody has written on is a new row without a made-up message', async () => {
    const { service } = inboxService({ total: 1, rows: [row({ case_type: 'quote_dispute', assigned_manager_id: null, case_status: 'open', message_id: null,
      preview: null, message_at: null, sender_role: null, unread: 0, is_new: true })] });
    const [item] = (await service.inbox(query(), SM)).data;
    expect(item).toMatchObject({ caseId: 'case-1', channel: 'customer', lastMessage: null, openedAt: '2026-12-21T07:00:00.000Z', isNew: true, unreadCount: 0, assignment: null });
  });

  it('SM-04: tells an additional cost from the first quotation, with the reporter words and who must act, before any message', async () => {
    const waiting = { case_type: 'quote_dispute', assigned_manager_id: null, case_status: 'open', message_id: null, preview: null, message_at: null,
      sender_role: null, unread: 0, is_new: true, needs: 'CLAIM', reporter_reason: 'Giá cao hơn thợ khác' };
    const { service, queries } = inboxService({ total: 2, rows: [
      row({ ...waiting, target_type: 'INITIAL_QUOTATION', target_id: 'quote-1' }),
      row({ ...waiting, case_id: 'case-2', target_type: 'ADDITIONAL_COST', target_id: 'cost-1', reporter_reason: 'x'.repeat(300) }),
    ] });
    const { data } = await service.inbox(query(), SM);
    expect(data[0]).toMatchObject({ lastMessage: null, needs: 'CLAIM',
      subject: { target: { type: 'INITIAL_QUOTATION', id: 'quote-1' }, reasonSnippet: 'Giá cao hơn thợ khác' } });
    expect(data[1].subject.target).toEqual({ type: 'ADDITIONAL_COST', id: 'cost-1' });
    expect(data[1].subject.reasonSnippet).toHaveLength(160);
    const count = queries.find(q => /count\(\*\)::int AS total/.test(q.sql))!;
    const page = queries.find(q => /SELECT c\.id AS case_id/.test(q.sql))!;
    // An additional cost has no quotation: the row must not depend on one. The total never pays for the extra reads.
    expect(page.sql).not.toMatch(/JOIN quotations/);
    expect(page.sql.match(/(?<!LEFT )JOIN (LATERAL \(\s*SELECT|quote_disputes|bookings)/g) ?? []).toEqual(['JOIN LATERAL (\n        SELECT']);
    expect(count.sql).not.toMatch(/quote_disputes|bookings b/);
    // Only the reporter's words: a manager's intake and the internal decision texts are never read here.
    expect(page.sql).toMatch(/c\.contact_source IS NULL AND c\.created_by_user_id IN \(c\.customer_id, c\.technician_id\)/);
    expect(page.sql).not.toMatch(/resolution_reason|responsibility_reason|conclusion_text|private_note/);
  });

  it('SM-04: shows the area only to a manager who may read orders, and a photo as words', async () => {
    const { service } = inboxService({ total: 1, permissions: ['support:read_all'], rows: [row({ preview: 'Đã gửi ảnh' })] });
    const [item] = (await service.inbox(query(), SM)).data;
    expect(item.context.area).toBeNull();
    expect(item.lastMessage?.preview).toBe('Đã gửi ảnh');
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
    expect(result.data[0].context).toEqual({ serviceOrderId: 'order-1', orderCode: null, bookingId: 'booking-1', orderStatus: null, area: null });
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
      rows: [{ id: 'case-9', service_order_id: 'order-9', work: 'UNCLAIMED',
        due_at: new Date('2026-12-21T01:00:00Z'), updated_at: new Date('2026-12-20T01:00:00Z'), order_code: 'FH-3012' }],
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
      pendingWarrantyClaims: { state: 'ok', count: 4 },
    });
    expect(queries.find(q => /FROM warranty_claims claim/.test(q.sql))!.sql).toMatch(/claim\.decline_review = 'pending'/);
    expect(summary.items[0]).toEqual({ kind: 'SUPPORT_CASE', refs: { caseId: 'case-9', serviceOrderId: 'order-9' },
      label: 'Hỗ trợ · FH-3012', reason: 'Chưa có người phụ trách', dueAt: '2026-12-21T01:00:00.000Z', updatedAt: '2026-12-20T01:00:00.000Z' });
    expect(summary.items.length).toBeLessThanOrEqual(12);
    const actionable = queries.find(q => /scoped\.work IS NOT NULL/.test(q.sql))!;
    // Unclaimed open cases, or this manager's own; never terminal, other managers', or only waiting on others.
    expect(actionable.sql).toMatch(/c\.assigned_manager_id IS NULL AND c\.status::text = 'open'\) OR c\.assigned_manager_id = \$1/);
    // Count and items in one statement over the whole set, at one bound time.
    expect(actionable.sql).toMatch(/count\(\*\) OVER \(\)::int AS total/);
    expect(actionable.params).toEqual([SM.id, expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/)]);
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
      pendingWarrantyClaims: { state: 'hidden' },
    });
    const failing = inboxService({ fail: /un\.n > 0/, total: 1 });
    expect((await failing.service.workSummary(SM)).counters.unreadThreads).toEqual({ state: 'unavailable' });
  });

  it('V6 WEB-02: counts the whole queue past 200 rows on the stage the web filter uses; unavailable past the scan limit', async () => {
    const many = Array.from({ length: 250 }, (_, i) => ({ technicianId: `t-${i}`, fullName: 'KTV', identityVerifiedAt: null,
      stage: i % 5 === 0 ? 'visit_scheduled' : 'profile_review' }));
    const { service } = inboxService({ profileList: many });
    expect((await service.workSummary(SM)).counters.pendingProfileReviews).toEqual({ state: 'ok', count: 200 });
    const { service: over } = inboxService({ profileList: null });
    expect((await over.workSummary(SM)).counters.pendingProfileReviews).toEqual({ state: 'unavailable' });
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

// ------------------------------------------------------------------------------------------ V4b B1 actionable

describe('V4b B1: one "Đến lượt bạn" predicate', () => {
  const sql = actionableCasesSql('$1', '$2::timestamptz');
  const branch = (work: string) => new RegExp(`THEN '${work}'`);

  it('scopes to open unclaimed cases or the actor\'s own open/in-review cases, nothing terminal or of another manager', () => {
    expect(sql).toMatch(/c\.status::text IN \('open', 'in_review'\)/);
    expect(sql).toMatch(/\(c\.assigned_manager_id IS NULL AND c\.status::text = 'open'\) OR c\.assigned_manager_id = \$1/);
    expect(sql).toMatch(/WHERE scoped\.work IS NOT NULL/);
    expect(sql).not.toMatch(/\b(INSERT|UPDATE|DELETE)\b/i);
  });

  it('does not count cases only waiting on an admin, a customer decision, a new schedule or a technician', () => {
    expect(sql).toMatch(/WHEN c\.resolution_code = 'escalate_admin' THEN NULL/);
    expect(sql).toMatch(/WHEN lp\.status = 'PENDING' THEN NULL/);
    // Accepted without a real new order: the customer still picks a time or the technician still takes it.
    expect(sql).toMatch(/WHEN lp\.status = 'ACCEPTED' THEN NULL/);
    // The proposal in force is the latest one, as the workbench reads it; an invalidated latest one means none.
    expect(sql).toMatch(/ORDER BY rp\.proposed_at DESC, rp\.id DESC LIMIT 1/);
  });

  it('marks REBOOKED only with an order that exists and no open safety pause on the case order', () => {
    expect(sql).toMatch(/LEFT JOIN service_orders nro ON nro\.id = c\.rebook_service_order_id/);
    expect(sql).toMatch(/lp\.status = 'ACCEPTED' AND nro\.id IS NOT NULL AND NOT EXISTS \(SELECT 1 FROM support_case_safety_pauses sp/);
    expect(sql.indexOf("THEN 'REBOOKED'")).toBeLessThan(sql.indexOf("WHEN lp.status = 'ACCEPTED' THEN NULL"));
  });

  it('takes the callback from the latest call per side, only the actor\'s own request, due at the bound time', () => {
    expect(sql).toMatch(/SELECT DISTINCT ON \(a\.party\)/);
    expect(sql).toMatch(/ORDER BY a\.party, a\.recorded_at DESC, a\.id DESC/);
    expect(sql).toMatch(/last\.outcome = 'CALLBACK_REQUESTED' AND last\.callback_at IS NOT NULL AND last\.recorded_by = \$1/);
    expect(sql).toMatch(/cb\.due_at <= \$2::timestamptz THEN 'CALLBACK_DUE'/);
    // A due callback is a reason to call even while an admin is reviewing; it grants nothing else.
    expect(sql.indexOf("THEN 'CALLBACK_DUE'")).toBeLessThan(sql.indexOf("'escalate_admin' THEN NULL"));
    // Its deadline is the callback, never the case-wide respond_by.
    expect(sql).toMatch(/WHEN c\.assigned_manager_id IS NOT NULL AND cb\.due_at IS NOT NULL THEN cb\.due_at ELSE c\.respond_by/);
  });

  it('has one Vietnamese reason per kind of work', () => {
    for (const work of ['UNCLAIMED', 'ASSIGNED_OPEN', 'CALLBACK_DUE', 'ADMIN_RESPONDED', 'ADMIN_RESULT', 'REBOOKED', 'CUSTOMER_DECLINED', 'OWNED']) {
      expect(sql).toMatch(work === 'OWNED' ? /ELSE 'OWNED'/ : branch(work));
      expect(ACTIONABLE_WORK_REASONS[work as keyof typeof ACTIONABLE_WORK_REASONS]).toBeTruthy();
    }
  });

  it('offers Close after an admin answer only when the case can really be closed', () => {
    const closable = sql.slice(sql.indexOf("c.resolution_code = 'admin_responded' AND NOT c.hold_completion"), sql.indexOf("THEN 'ADMIN_RESPONDED'"));
    expect(closable).toMatch(/NOT c\.hold_completion/);
    expect(closable).toMatch(/c\.reason_class IS NOT NULL OR c\.interruption_command_id IS NOT NULL/);
    expect(closable).toMatch(/NOT IN \('PENDING', 'ACCEPTED'\)/);
    expect(closable).toMatch(/support_case_safety_pauses[\s\S]*released_at IS NULL/);
    // Any other admin answer is a result to read.
    expect(sql).toMatch(/WHEN c\.resolution_code = 'admin_responded' THEN 'ADMIN_RESULT'/);
  });

  it('work-summary items carry the reason of each row and its due time', async () => {
    const { service } = inboxService({
      total: 3,
      rows: [
        { id: 'case-a', service_order_id: null, work: 'CALLBACK_DUE', due_at: new Date('2026-12-21T02:00:00Z'), updated_at: null, order_code: null },
        { id: 'case-b', service_order_id: 'order-b', work: 'REBOOKED', due_at: null, updated_at: null, order_code: 'FH-1' },
        { id: 'case-c', service_order_id: null, work: 'CUSTOMER_DECLINED', due_at: null, updated_at: null, order_code: null },
      ],
    });
    const summary = await service.workSummary(SM);
    expect(summary.counters.actionableCases).toEqual({ state: 'ok', count: 3 });
    const cases = summary.items.filter(i => i.kind === 'SUPPORT_CASE');
    expect(cases.map(i => [i.refs.caseId, i.reason, i.dueAt])).toEqual([
      ['case-a', 'Đến hạn gọi lại', '2026-12-21T02:00:00.000Z'],
      ['case-b', 'Đã có đơn mới, xác nhận và đóng hồ sơ', null],
      ['case-c', 'Khách chưa đồng ý phương án, liên hệ lại khách', null],
    ]);
    expect(cases[0].label).toBe('Hỗ trợ · #CASE-A');
  });

  it('keeps a capped profile review source out of the 12 items, without hiding the other sources', async () => {
    const { service } = inboxService({ profileList: null, total: 1,
      rows: [{ id: 'case-1', service_order_id: null, work: 'OWNED', due_at: null, updated_at: null, order_code: null }] });
    const summary = await service.workSummary(SM);
    expect(summary.counters.pendingProfileReviews).toEqual({ state: 'unavailable' });
    expect(summary.items.some(i => i.kind === 'PROFILE_REVIEW')).toBe(false);
    expect(summary.items.some(i => i.kind === 'SUPPORT_CASE')).toBe(true);
  });
});

const listService = (permissions: string[] = ['support:read_all', 'support:resolve']) => {
  const qb = {
    andWhere: vi.fn().mockReturnThis(), orderBy: vi.fn().mockReturnThis(), addOrderBy: vi.fn().mockReturnThis(),
    skip: vi.fn().mockReturnThis(), take: vi.fn().mockReturnThis(), getManyAndCount: vi.fn().mockResolvedValue([[], 7]),
  };
  const supportRepository = { createQueryBuilder: vi.fn(() => qb), manager: { query: vi.fn(), find: vi.fn().mockResolvedValue([]) } };
  const rbac = { hasPermission: vi.fn(async (_role: string, code: string) => permissions.includes(code)) };
  const moduleRef = { get: vi.fn(() => rbac) };
  const service = new SupportCasesService(supportRepository as any, {} as any, { find: vi.fn().mockResolvedValue([]) } as any,
    {} as any, {} as any, {} as any, { log: vi.fn() } as any, moduleRef as any);
  return { service, qb };
};

describe('V4b B1: GET /support/cases?actionable=true', () => {
  const parse = async (value: unknown) => {
    const dto = plainToInstance(QuerySupportCasesDto, { actionable: value });
    return { dto, errors: await validate(dto) };
  };

  it('parses the flag strictly: "false" is false, unknown text is a 400', async () => {
    expect((await parse('true')).dto.actionable).toBe(true);
    expect((await parse('1')).dto.actionable).toBe(true);
    expect((await parse('false')).dto.actionable).toBe(false);
    expect((await parse('0')).dto.actionable).toBe(false);
    expect((await parse('yes')).errors.length).toBeGreaterThan(0);
    expect((await parse('')).errors.length).toBeGreaterThan(0);
    expect((await parse(undefined)).errors).toEqual([]);
  });

  it('applies the shared predicate before paging with the session actor and echoes the scope', async () => {
    const { service, qb } = listService();
    const result = await service.findAll(plainToInstance(QuerySupportCasesDto, { actionable: 'true', page: 2, limit: 10 }), SM);
    const [where, params] = qb.andWhere.mock.calls.find(([text]) => /scoped\.work IS NOT NULL/.test(text))!;
    expect(where).toMatch(/^supportCase\.id IN \(SELECT w\.id FROM \(/);
    expect(where).toMatch(/c\.assigned_manager_id = :actionableActor/);
    expect(params).toEqual({ actionableActor: SM.id, actionableNow: expect.any(String) });
    expect(qb.skip).toHaveBeenCalledWith(10);
    expect(result).toEqual(expect.objectContaining({ total: 7, appliedScope: 'actionable' }));
  });

  it('keeps the old list when the flag is false or absent', async () => {
    for (const value of [undefined, 'false']) {
      const { service, qb } = listService();
      const result = await service.findAll(plainToInstance(QuerySupportCasesDto, value === undefined ? {} : { actionable: value }), SM);
      expect(qb.andWhere.mock.calls.some(([text]) => /scoped\.work/.test(text))).toBe(false);
      expect(result).not.toHaveProperty('appliedScope');
    }
  });

  it('is refused to an admin, or a manager without support:resolve, and never silently widened', async () => {
    const admin = listService();
    await expect(admin.service.findAll(plainToInstance(QuerySupportCasesDto, { actionable: 'true' }), { id: 'admin-1', role: Role.ADMIN }))
      .rejects.toThrow(ForbiddenException);
    const readOnly = listService(['support:read_all']);
    await expect(readOnly.service.findAll(plainToInstance(QuerySupportCasesDto, { actionable: 'true' }), SM)).rejects.toThrow(ForbiddenException);
    expect(readOnly.qb.getManyAndCount).not.toHaveBeenCalled();
  });

  it('the controller echoes meta.appliedScope only when the service applied it', async () => {
    const service = { findAll: vi.fn() };
    const controller = new SupportCasesController(service as any, {} as any, {} as any, {} as any);
    service.findAll.mockResolvedValueOnce({ data: [], total: 0, appliedScope: 'actionable' });
    expect((await controller.findAll({ page: 1, limit: 20 } as any, SM)).meta).toEqual({ page: 1, limit: 20, total: 0, totalPages: 0, appliedScope: 'actionable' });
    service.findAll.mockResolvedValueOnce({ data: [], total: 0 });
    expect((await controller.findAll({ page: 1, limit: 20 } as any, SM)).meta).toEqual({ page: 1, limit: 20, total: 0, totalPages: 0 });
  });
});
