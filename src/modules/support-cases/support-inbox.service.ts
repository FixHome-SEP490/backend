import { scopeView, type SupportCaseScopeView } from './support-case-scope';
import { ForbiddenException, Injectable, Logger, Optional } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { DataSource } from 'typeorm';
import { Role, SupportCaseStatus } from '../../shared/enums';
import { VN_FROM, VN_TO, foldVietnamese } from '../technicians/admin-technicians.service';
import { RbacService } from '../rbac/rbac.service';
import { ProfileReviewService } from '../technician-office-visits/profile-review.service';
import { NEEDS_ACTION_SQL } from '../service-orders/warranty-claims-manager.service';
import { ACTIONABLE_WORK_REASONS, actionableCasesSql, type ActionableWork } from './support-case-actionable';
import { SUPPORT_CHAT_PREVIEW_LENGTH } from './chat/support-case-chat.policy';
import type { SupportChatChannel, SupportChatSenderRole } from './entities/support-case-message.entity';
import type { QuoteDisputeTargetType } from '../booking-guarantee/entities/quote-dispute.entity';
import type { SupportInboxQueryDto } from './dto/support-inbox.dto';
import { unreadAfterCursor } from './chat/read-cursor';

const UUID_TEXT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CASE_CODE = /^[0-9a-f]{8}$/i;
/** The profile review list reads at most this many profiles; at the cap the count is not exact any more. */
export const WORK_SUMMARY_MAX_ITEMS = 12;

/** What the reporter wrote, as shown on one row. */
export const SUPPORT_INBOX_REASON_LENGTH = 160;

export interface SupportInboxActor { id: string; role: string }

export interface SupportInboxRow {
  caseId: string;
  channel: SupportChatChannel;
  caseStatus: SupportCaseStatus;
  assignment: { isMine: boolean; displayName: string | null } | null;
  context: { serviceOrderId: string | null; orderCode: string | null; bookingId: string | null; orderStatus: string | null;
    /** District and province of the booking, never the street address; null without the right to read orders. */
    area: string | null };
  counterpart: { displayName: string | null; role: SupportChatChannel };
  /** N01/L03: what the thread is about; a general case or an appeal has no order flow. */
  subject: {
    scope: SupportCaseScopeView; category: string | null; caseType: string;
    /** SM-04: the quotation or the additional cost in dispute; null on every other case. */
    target: { type: QuoteDisputeTargetType; id: string } | null;
    /** The words of the customer or technician who opened the case; null when a manager or the system wrote it. */
    reasonSnippet: string | null;
  };
  /**
   * SM-04, who has to act: a manager must take the case, its manager, or an admin who was asked. Null when it is closed,
   * or while the customer answers a rebook proposal or a new technician is still to come.
   */
  needs: 'CLAIM' | 'SM' | 'ADMIN' | null;
  /** Null while nobody has written on this thread yet; a message is never made up for it. */
  lastMessage: { id: string; preview: string; createdAt: string; senderRole: SupportChatSenderRole } | null;
  /** When the case was opened. */
  openedAt: string;
  /** No message yet, open and nobody has taken it. */
  isNew: boolean;
  unreadCount: number;
}

export type WorkCounter = { state: 'ok'; count: number } | { state: 'unavailable' } | { state: 'hidden' };
export type WorkItemKind = 'SUPPORT_CASE' | 'PROFILE_REVIEW' | 'RETURN_REQUEST';
export interface WorkItem {
  kind: WorkItemKind;
  refs: Record<string, string | null>;
  label: string;
  reason: string;
  dueAt: string | null;
  updatedAt: string | null;
}

type ProfileReviewRowLike = { technicianId: string; fullName: string; identityVerifiedAt: string | null; stage: string | null };
/** V6 WEB-02: the whole queue page by page (null past the scan limit), the same stage the web cards and filters use. */
interface ProfileReviewLike { scanAll(): Promise<ProfileReviewRowLike[] | null> }

/** A thread nobody has written on, of a case still open that no manager has taken. */
const NEW_CASE_SQL = `(lm.id IS NULL AND c.assigned_manager_id IS NULL AND c.status::text IN ('${SupportCaseStatus.OPEN}', '${SupportCaseStatus.IN_REVIEW}'))`;
/** Where a case without messages shows: the side that opened it, else the customer, else the technician. */
const OPENER_CHANNEL_SQL = `CASE WHEN c.technician_id IS NOT NULL AND (c.customer_id IS NULL OR c.created_by_user_id = c.technician_id) THEN 'technician' ELSE 'customer' END`;

/**
 * SM-04: read for the shown rows only, never for the counts. Every join is LEFT: the dispute of an additional cost has no
 * quotation and must still show.
 */
const DETAIL_JOINS_SQL = `
      LEFT JOIN LATERAL (
        SELECT q.target_type, COALESCE(q.additional_cost_request_id, q.quotation_id) AS target_id, q.customer_reason, q.technician_reason
          FROM quote_disputes q WHERE q.support_case_id = c.id
         ORDER BY q.created_at DESC, q.id DESC LIMIT 1
      ) qd ON true
      LEFT JOIN LATERAL (
        SELECT rp.status FROM support_case_rebook_proposals rp WHERE rp.case_id = c.id
         ORDER BY rp.proposed_at DESC, rp.id DESC LIMIT 1
      ) lp ON true
      LEFT JOIN bookings b ON b.id = COALESCE(c.booking_id, o.booking_id)`;

/** The reporter's own words. A manager's intake note and a text the system wrote are not the reporter's. */
const REPORTER_REASON_SQL = `CASE
                WHEN qd.target_type IS NOT NULL AND c.created_by_user_id = c.technician_id THEN COALESCE(qd.technician_reason, qd.customer_reason)
                WHEN qd.target_type IS NOT NULL THEN COALESCE(qd.customer_reason, qd.technician_reason)
                WHEN c.contact_source IS NULL AND c.created_by_user_id IN (c.customer_id, c.technician_id)
                  THEN COALESCE(NULLIF(btrim(c.description), ''), c.reason)
              END`;

/** Same reading of the case as "Đến lượt bạn" (support-case-actionable.ts), for any manager's case. */
const NEEDS_SQL = `CASE
                WHEN c.status::text NOT IN ('${SupportCaseStatus.OPEN}', '${SupportCaseStatus.IN_REVIEW}') THEN NULL
                WHEN c.assigned_manager_id IS NULL THEN 'CLAIM'
                WHEN c.resolution_code = 'escalate_admin' THEN 'ADMIN'
                WHEN lp.status = 'PENDING' OR (lp.status = 'ACCEPTED' AND c.rebook_service_order_id IS NULL) THEN NULL
                ELSE 'SM'
              END`;

const TARGET_TYPES: readonly QuoteDisputeTargetType[] = ['INITIAL_QUOTATION', 'ADDITIONAL_COST'];

/** One line, cut at a whole character. */
const snippet = (value: unknown): string | null => {
  const text = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
  const chars = [...text];
  if (!chars.length) return null;
  return chars.length > SUPPORT_INBOX_REASON_LENGTH ? `${chars.slice(0, SUPPORT_INBOX_REASON_LENGTH - 1).join('').trimEnd()}…` : text;
};

const iso = (value: unknown): string | null => {
  if (value === null || value === undefined) return null;
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
};

/**
 * V4 B1/B1b (SM Console 21/12/2026): read models only. The inbox lists support chat threads a service manager may
 * read: one row per (case, channel) with a message, and one for the side that opened a case nobody has written on yet
 * (PO 25/12/2026: a quote report must show at once). The work summary counts what is waiting on them.
 * Nothing here marks a thread read, takes a case or changes anything.
 */
@Injectable()
export class SupportInboxService {
  private readonly logger = new Logger(SupportInboxService.name);

  constructor(
    private readonly dataSource: DataSource,
    @Optional() private readonly moduleRef?: ModuleRef,
  ) {}

  private rbac(): Pick<RbacService, 'hasPermission'> | null {
    try {
      return this.moduleRef?.get(RbacService, { strict: false }) ?? null;
    } catch {
      return null;
    }
  }

  private async permitted(actor: SupportInboxActor, code: string): Promise<boolean> {
    const rbac = this.rbac();
    return rbac ? rbac.hasPermission(actor.role, code, actor.id) : false;
  }

  private requireManager(actor: SupportInboxActor): void {
    if (actor?.role !== Role.SERVICE_MANAGER || !actor.id) throw new ForbiddenException('Service manager only');
  }

  /**
   * FROM/WHERE shared by the page and its total. Scope first (threads that exist: a party on that side, not a
   * technician-delay case, a message or the side that opened the case), then the filters. Unread counts only the other side's messages
   * newer than this manager's own cursor on that thread; the unread filter also keeps the new cases.
   */
  private threadSql(actor: SupportInboxActor, query: Partial<SupportInboxQueryDto>, rights: { names: boolean; orders: boolean }) {
    const params: unknown[] = [actor.id];
    const add = (value: unknown) => { params.push(value); return `$${params.length}`; };
    const where = [`ch.party_id IS NOT NULL`, `c.case_type::text <> 'technician_delay'`,
      `(lm.id IS NOT NULL OR ch.channel = ${OPENER_CHANNEL_SQL})`];
    if (query.unreadOnly) where.push(`(un.n > 0 OR ${NEW_CASE_SQL})`);
    if (query.assignee === 'MINE') where.push('c.assigned_manager_id = $1');
    if (query.assignee === 'UNASSIGNED') where.push('c.assigned_manager_id IS NULL');
    if (query.channel) where.push(`ch.channel = ${add(query.channel.toLowerCase())}`);
    if (query.status) where.push(`c.status::text = ${add(query.status)}`);
    const q = (query.q ?? '').replace(/[\u0000-\u001F\u007F]/g, '').trim(); // eslint-disable-line no-control-regex
    if (q) {
      const or: string[] = [];
      const code = q.replace(/^#/, '');
      if (UUID_TEXT.test(code)) or.push(`c.id = ${add(code.toLowerCase())}::uuid`);
      else if (CASE_CODE.test(code)) or.push(`CAST(c.id AS text) LIKE ${add(`${code.toLowerCase()}%`)}`);
      if (rights.orders) or.push(`UPPER(o.code) = UPPER(${add(code)})`);
      const folded = foldVietnamese(q);
      if (rights.names && folded) {
        const pattern = add(`%${folded.replace(/[\\%_]/g, (ch) => '\\' + ch)}%`);
        or.push(`translate(lower(COALESCE(p.full_name, '')), ${add(VN_FROM)}, ${add(VN_TO)}) LIKE ${pattern} ESCAPE '\\'`);
      }
      where.push(or.length ? `(${or.join(' OR ')})` : 'false');
    }
    const build = (extra: string) => `
      FROM support_cases c
      CROSS JOIN LATERAL (VALUES ('customer'::text, c.customer_id), ('technician'::text, c.technician_id)) AS ch(channel, party_id)
      LEFT JOIN LATERAL (
        SELECT m.id, left(m.content, ${SUPPORT_CHAT_PREVIEW_LENGTH}) AS preview, m.created_at, m.sender_role
          FROM support_case_messages m
         WHERE m.case_id = c.id AND m.channel = ch.channel
         ORDER BY m.created_at DESC, m.id DESC LIMIT 1
      ) lm ON true
      LEFT JOIN support_case_chat_reads r ON r.case_id = c.id AND r.channel = ch.channel AND r.user_id = $1
      CROSS JOIN LATERAL (
        SELECT count(*)::int AS n FROM support_case_messages u
         WHERE u.case_id = c.id AND u.channel = ch.channel AND u.sender_role <> 'manager'
           AND ${unreadAfterCursor('u', 'r')}
      ) un
      LEFT JOIN users p ON p.id = ch.party_id
      LEFT JOIN service_orders o ON o.id = c.service_order_id
      LEFT JOIN users am ON am.id = c.assigned_manager_id${extra}
      WHERE ${where.join(' AND ')}`;
    return { from: build(''), pageFrom: build(DETAIL_JOINS_SQL), params, add };
  }

  async inbox(query: SupportInboxQueryDto, actor: SupportInboxActor) {
    this.requireManager(actor);
    const page = query.page ?? 1;
    const limit = Math.min(query.limit ?? 20, 50);
    const [names, orders] = await Promise.all([this.permitted(actor, 'user:read_all'), this.permitted(actor, 'order:read_related')]);
    const { from, pageFrom, params, add } = this.threadSql(actor, query, { names, orders });
    const totalRows: Array<{ total: number }> = await this.dataSource.query(`SELECT count(*)::int AS total ${from}`, [...params]);
    const total = Number(totalRows[0]?.total ?? 0);
    const limitParam = add(limit);
    const offsetParam = add((page - 1) * limit);
    const rows: Array<Record<string, unknown>> = total > (page - 1) * limit ? await this.dataSource.query(
      `SELECT c.id AS case_id, ch.channel, c.status::text AS case_status, c.assigned_manager_id, am.full_name AS manager_name,
              c.service_order_id, c.booking_id, o.code AS order_code, o.status::text AS order_status, p.full_name AS party_name,
              c.case_type::text AS case_type, c.case_scope, c.support_category,
              lm.id AS message_id, lm.preview, lm.created_at AS message_at, lm.sender_role, un.n AS unread,
              c.created_at AS opened_at, ${NEW_CASE_SQL} AS is_new,
              qd.target_type, qd.target_id, ${REPORTER_REASON_SQL} AS reporter_reason, ${NEEDS_SQL} AS needs,
              b.district_name_snapshot AS district_name, b.province_name_snapshot AS province_name
       ${pageFrom}
       ORDER BY COALESCE(lm.created_at, c.created_at) DESC, lm.id DESC NULLS LAST, c.id ASC, ch.channel ASC
       LIMIT ${limitParam} OFFSET ${offsetParam}`, params) : [];
    const data: SupportInboxRow[] = rows.map((row) => ({
      caseId: String(row.case_id),
      channel: row.channel as SupportChatChannel,
      caseStatus: row.case_status as SupportCaseStatus,
      assignment: row.assigned_manager_id
        ? { isMine: row.assigned_manager_id === actor.id, displayName: names ? (row.manager_name as string | null) ?? null : null }
        : null,
      context: {
        serviceOrderId: (row.service_order_id as string | null) ?? null,
        orderCode: orders ? (row.order_code as string | null) ?? null : null,
        bookingId: (row.booking_id as string | null) ?? null,
        orderStatus: orders ? (row.order_status as string | null) ?? null : null,
        area: orders ? [row.district_name, row.province_name].filter(Boolean).join(', ') || null : null,
      },
      counterpart: { displayName: names ? (row.party_name as string | null) ?? null : null, role: row.channel as SupportChatChannel },
      subject: { scope: scopeView(row.case_scope as string | null), category: (row.support_category as string | null) ?? null,
        caseType: String(row.case_type),
        target: row.target_id && TARGET_TYPES.includes(row.target_type as QuoteDisputeTargetType)
          ? { type: row.target_type as QuoteDisputeTargetType, id: String(row.target_id) } : null,
        reasonSnippet: snippet(row.reporter_reason) },
      needs: (row.needs as SupportInboxRow['needs']) ?? null,
      lastMessage: row.message_id ? {
        id: String(row.message_id),
        preview: String(row.preview ?? ''),
        createdAt: iso(row.message_at) ?? '',
        senderRole: row.sender_role as SupportChatSenderRole,
      } : null,
      openedAt: iso(row.opened_at) ?? '',
      isNew: row.is_new === true,
      unreadCount: Number(row.unread ?? 0),
    }));
    return { data, meta: { page, limit, total, totalPages: Math.ceil(total / limit) } };
  }

  /** Each counter on its own: one failing source is `unavailable`, a counter the role may not read is `hidden`. */
  async workSummary(actor: SupportInboxActor) {
    this.requireManager(actor);
    const [canResolve, canCooperation, orders, canWarranty] = await Promise.all([
      this.permitted(actor, 'support:resolve'),
      this.permitted(actor, 'technician_cooperation:read'),
      this.permitted(actor, 'order:read_related'),
      this.permitted(actor, 'support:read_all'),
    ]);
    const guard = async <T>(name: string, work: () => Promise<T>): Promise<T | null> => {
      try {
        return await work();
      } catch (error) {
        // No case text, names or numbers in the log: only which counter failed and the error class.
        this.logger.warn(`work-summary ${name} unavailable: ${(error as Error)?.name ?? 'Error'}`);
        return null;
      }
    };
    const [unread, cases, reviews, returns, warranty] = await Promise.all([
      guard('unreadThreads', () => this.unreadThreads(actor)),
      canResolve ? guard('actionableCases', () => this.actionableCases(actor, orders)) : Promise.resolve(undefined),
      guard('pendingProfileReviews', () => this.pendingProfileReviews()),
      canCooperation ? guard('pendingReturns', () => this.pendingReturns()) : Promise.resolve(undefined),
      canWarranty ? guard('pendingWarrantyClaims', () => this.pendingWarrantyClaims()) : Promise.resolve(undefined),
    ]);
    const counter = (value: { count: number } | null | undefined): WorkCounter =>
      value === undefined ? { state: 'hidden' } : value === null ? { state: 'unavailable' } : { state: 'ok', count: value.count };
    // A capped source is `unavailable`: its items are not exact either, so none of them enter the 12.
    const reviewItems = reviews && !reviews.capped ? reviews.items : [];
    const items = [...(cases?.items ?? []), ...reviewItems, ...(returns?.items ?? [])]
      .sort(compareWorkItems)
      .slice(0, WORK_SUMMARY_MAX_ITEMS);
    return {
      counters: {
        unreadThreads: counter(unread),
        actionableCases: counter(cases),
        pendingProfileReviews: reviews && reviews.capped ? { state: 'unavailable' } as WorkCounter : counter(reviews),
        pendingReturns: counter(returns),
        pendingWarrantyClaims: counter(warranty),
      },
      items,
      generatedAt: new Date().toISOString(),
    };
  }

  /** Threads (not messages) with an unread message from the other side, or new and not taken, across every page. */
  private async unreadThreads(actor: SupportInboxActor): Promise<{ count: number }> {
    const { from, params } = this.threadSql(actor, { unreadOnly: true }, { names: false, orders: false });
    const rows: Array<{ total: number }> = await this.dataSource.query(`SELECT count(*)::int AS total ${from}`, params);
    return { count: Number(rows[0]?.total ?? 0) };
  }

  /**
   * Distinct cases that are this manager's work now (support-case-actionable.ts): the same predicate as
   * `GET /support/cases?actionable=true`, counted over the whole set and read at one `now`.
   */
  private async actionableCases(actor: SupportInboxActor, orders: boolean, now = new Date()): Promise<{ count: number; items: WorkItem[] }> {
    const work = actionableCasesSql('$1', '$2::timestamptz');
    const params = [actor.id, now.toISOString()];
    // One statement, so the count and the items come from the same snapshot.
    const rows: Array<Record<string, unknown>> = await this.dataSource.query(
      `SELECT w.id, w.service_order_id, w.work, w.due_at, w.updated_at, o.code AS order_code, count(*) OVER ()::int AS total
       FROM (${work}) w LEFT JOIN service_orders o ON o.id = w.service_order_id
       ORDER BY w.due_at ASC NULLS LAST, w.updated_at ASC, w.id ASC
       LIMIT ${WORK_SUMMARY_MAX_ITEMS}`, params);
    const items = rows.map((row): WorkItem => {
      const caseId = String(row.id);
      const code = orders && row.order_code ? String(row.order_code) : `#${caseId.slice(0, 8).toUpperCase()}`;
      return {
        kind: 'SUPPORT_CASE',
        refs: { caseId, serviceOrderId: (row.service_order_id as string | null) ?? null },
        label: `Hỗ trợ · ${code}`,
        reason: ACTIONABLE_WORK_REASONS[row.work as ActionableWork] ?? ACTIONABLE_WORK_REASONS.OWNED,
        dueAt: iso(row.due_at),
        updatedAt: iso(row.updated_at),
      };
    });
    return { count: Number(rows[0]?.total ?? 0), items };
  }

  /** The same queue as the profile review page, counted on the stage where a manager decides. */
  private async pendingProfileReviews(): Promise<{ count: number; items: WorkItem[]; capped: boolean }> {
    // The profile review page's own service is the one source of truth for its queue.
    const reviews = this.moduleRef?.get(ProfileReviewService, { strict: false }) as ProfileReviewLike | undefined;
    if (!reviews) throw new Error('ProfileReviewUnavailable');
    const list = await reviews.scanAll();
    // Too large to count exactly: unavailable, never a low number.
    if (!list) return { count: 0, capped: true, items: [] };
    const waiting = list.filter((item) => item.stage === 'profile_review');
    return {
      count: waiting.length,
      capped: false,
      items: waiting.map((item): WorkItem => ({
        kind: 'PROFILE_REVIEW',
        refs: { technicianId: item.technicianId },
        label: `Duyệt hồ sơ · ${item.fullName || 'Kỹ thuật viên'}`,
        reason: 'Hồ sơ chờ duyệt',
        dueAt: null,
        updatedAt: iso(item.identityVerifiedAt),
      })),
    };
  }

  /** Warranty claims waiting for a manager: the same predicate as the queue's "needs me" filter. */
  private async pendingWarrantyClaims(): Promise<{ count: number }> {
    const rows: Array<{ total: number }> = await this.dataSource.query(
      `SELECT count(*)::int AS total FROM warranty_claims claim LEFT JOIN users technician ON technician.id = claim.technician_id WHERE ${NEEDS_ACTION_SQL}`);
    return { count: Number(rows[0]?.total ?? 0) };
  }

  /** Requests still waiting on a decision for the episode in force; NEEDS_INFO, decided or stale ones never count. */
  private async pendingReturns(): Promise<{ count: number; items: WorkItem[] }> {
    const predicate = `
      FROM technician_return_requests rr
      JOIN technician_cooperations tc ON tc.technician_id = rr.technician_id
       AND tc.state = 'EXITED' AND tc.current_episode_id = rr.episode_id
      WHERE rr.status = 'REQUESTED'`;
    const [countRows, rows] = await Promise.all([
      this.dataSource.query(`SELECT count(*)::int AS total ${predicate}`) as Promise<Array<{ total: number }>>,
      this.dataSource.query(
        `SELECT rr.id, rr.technician_id, rr.episode_id, rr.updated_at, u.full_name
         ${predicate.replace('WHERE', 'LEFT JOIN users u ON u.id = rr.technician_id WHERE')}
         ORDER BY rr.created_at ASC, rr.id ASC
         LIMIT ${WORK_SUMMARY_MAX_ITEMS}`) as Promise<Array<Record<string, unknown>>>,
    ]);
    const items = rows.map((row): WorkItem => ({
      kind: 'RETURN_REQUEST',
      refs: { technicianId: String(row.technician_id), episodeId: String(row.episode_id), returnRequestId: String(row.id) },
      label: `Xin quay lại · ${(row.full_name as string | null) || 'Kỹ thuật viên'}`,
      reason: 'Kỹ thuật viên xin hợp tác lại',
      dueAt: null,
      updatedAt: iso(row.updated_at),
    }));
    return { count: Number(countRows[0]?.total ?? 0), items };
  }
}

/** Overdue first, then the nearest due, then the longest waiting, then a stable id order. */
export function compareWorkItems(a: WorkItem, b: WorkItem): number {
  if (a.dueAt !== b.dueAt) {
    if (!a.dueAt) return 1;
    if (!b.dueAt) return -1;
    return a.dueAt < b.dueAt ? -1 : 1;
  }
  if (a.updatedAt !== b.updatedAt) {
    if (!a.updatedAt) return 1;
    if (!b.updatedAt) return -1;
    return a.updatedAt < b.updatedAt ? -1 : 1;
  }
  const ka = `${a.kind}:${Object.values(a.refs).join(':')}`;
  const kb = `${b.kind}:${Object.values(b.refs).join(':')}`;
  return ka < kb ? -1 : ka > kb ? 1 : 0;
}
