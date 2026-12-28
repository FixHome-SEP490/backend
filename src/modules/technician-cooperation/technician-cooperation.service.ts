import { createHash } from 'crypto';
import { ForbiddenException, Injectable, Logger, NotFoundException, Optional } from '@nestjs/common';
import { DataSource, In, type EntityManager } from 'typeorm';
import { BusinessException } from '../../common/exceptions/business.exception';
import { ErrorCodes } from '../../shared/constants';
import { Role } from '../../shared/enums';
import { AuditLogService } from '../audit-log/audit-log.service';
import { NotificationsService } from '../notifications/notifications.service';
import { User } from '../users/entities/user.entity';
import { Wallet } from '../wallet/entities/wallet.entity';
import { RETURN_STATUSES } from './cooperation.dto';
import type { CooperationCountsQueryDto, CooperationListQueryDto, ExitConfirmDto, ExitPreviewDto, ObligationListQueryDto, ReturnDecisionDto, ReturnRequestDto } from './cooperation.dto';
import { listObligations, obligationsClear, quoteReserve, readCooperationConfig, readObligations } from './cooperation-reads';
import { COOPERATION_POLICY_VERSION, COOPERATION_TERMS, EXIT_PREVIEW_TTL_MS, type ExitConfigSnapshot, type ObligationSnapshot, type ReserveQuote } from './cooperation.types';
import { TechnicianCooperation } from './entities/technician-cooperation.entity';
import { TechnicianExitEpisode } from './entities/technician-exit-episode.entity';
import { TechnicianExitPreview } from './entities/technician-exit-preview.entity';
import { TechnicianReturnRequest } from './entities/technician-return-request.entity';
import { TechnicianSecurityReserve, type ReserveState } from './entities/technician-security-reserve.entity';
import { TechnicianSandboxLedgerEntry } from './entities/technician-sandbox-ledger-entry.entity';
import { TechnicianSecurityHold, type HoldLedger } from './entities/technician-security-hold.entity';
import { attachSecurityHold, findSharedHold, holdsOf, settleSecurityHold, type SecurityHoldView } from './security-hold';

type Actor = { id: string; role: string };

const sha = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const fail = (code: keyof typeof ErrorCodes, message: string): never => { throw new BusinessException(ErrorCodes[code], message); };
const OPEN_RETURN: TechnicianReturnRequest['status'][] = ['REQUESTED', 'NEEDS_INFO'];

/**
 * What decides whether a confirmation still means what the technician saw: the reason, the terms, the config values (not
 * their timestamps), the obligation counts (not when they were read) and the reserve outcome (not the exact balance).
 */
const meaningOf = (technicianId: string, reasonCode: string, reasonText: string | null, policyVersion: string,
  config: ExitConfigSnapshot, obligations: ObligationSnapshot, quote: ReserveQuote, sharedHold: SharedHold | null = null) => sha({
  technicianId, reasonCode, reasonText, policyVersion,
  config: { exitEnabled: config.exitEnabled, reserveAmountVnd: config.reserveAmountVnd, reserveLive: config.reserveLive,
    reserveSandbox: config.reserveSandbox === true },
  obligations: { o: obligations.activeOrders, w: obligations.activeWarranties, c: obligations.openClaims },
  reserve: { status: quote.status, amount: quote.amountVnd, sufficient: quote.sufficient },
  // L06: the HELD hold the exit would share; a hold released (or replaced) between preview and confirm makes the preview stale.
  // Only present when there is one, so a preview without a hold keeps the meaning it had before.
  ...(sharedHold ? { sharedHold: { id: sharedHold.id, amount: sharedHold.amountVnd } } : {}),
});

/** L06, FH-13: the technician's HELD hold an exit would share, as the preview shows it (`ledger` LIVE = real money). */
type SharedHold = { id: string; amountVnd: number; ledger: HoldLedger };

export interface ExitReceiptDto {
  episodeId: string;
  receiptNo: string;
  confirmedAt: string;
  reasonCode: string;
  reasonText: string | null;
  policyVersion: string;
  obligationsAtConfirm: ObligationSnapshot;
  obligationsClearedAt: string | null;
  endedAt: string | null;
  reserve: { state: ReserveState; amountVnd: number; live: boolean; quoteStatus: ReserveQuote['status']; heldAt: string | null; releasedAt: string | null;
    /** The shared hold this exit uses, null otherwise. `live` / `sandbox` follow that hold's ledger. */
    holdId: string | null; sandbox: boolean } | null;
}

export interface ReturnRequestView {
  id: string;
  episodeId: string;
  status: TechnicianReturnRequest['status'];
  reason: string;
  publicNote: string | null;
  createdAt: string;
  decidedAt: string | null;
  version: number;
}

/**
 * V3 C (approved 21/12/2026). A technician stops cooperating in two steps (preview, then confirm with a server receipt)
 * and may ask to come back; a service manager decides. From the confirmation on, no path hands the technician new work
 * (technicianEligibility). Old orders, warranties and chats go on. The security reserve is display only unless
 * technician.cooperation_reserve_live is on, and is never deducted. Lock order of every write: User → cooperation →
 * Wallet (live) → hold → reserve/request; a withdrawal takes the same User → Wallet, then reads the holds under the wallet
 * lock, so an exit and a withdrawal never use the same money; the work-handing paths lock User before eligibility, so a confirmation and an accept serialize.
 */
@Injectable()
export class TechnicianCooperationService {
  private readonly logger = new Logger(TechnicianCooperationService.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly auditLogService: AuditLogService,
    @Optional() private readonly notifications?: NotificationsService,
  ) {}

  // ── Technician ────────────────────────────────────────────────────────────

  /** State, current receipt, return request and what the app may offer. Readable whatever the flags. */
  async getMine(technicianId: string) {
    const manager = this.dataSource.manager;
    const config = await readCooperationConfig(manager);
    const cooperation = await manager.findOneBy(TechnicianCooperation, { technicianId });
    const state = cooperation?.state ?? 'ACTIVE';
    const episodes = await manager.find(TechnicianExitEpisode, { where: { technicianId }, order: { confirmedAt: 'DESC' }, take: 20 });
    const current = cooperation?.currentEpisodeId ? episodes.find((e) => e.id === cooperation.currentEpisodeId) ?? null : null;
    const request = current ? await manager.findOne(TechnicianReturnRequest, { where: { episodeId: current.id }, order: { createdAt: 'DESC' } }) : null;
    let currentObligations: ObligationSnapshot | null = null;
    if (current) {
      try { currentObligations = await readObligations(manager, technicianId, new Date(), current.confirmedAt); } catch (error) {
        this.logger.warn(`obligation read failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    const openRequest = !!request && OPEN_RETURN.includes(request.status);
    return {
      state,
      version: cooperation?.version ?? 0,
      policyVersion: COOPERATION_POLICY_VERSION,
      terms: COOPERATION_TERMS,
      exitEnabled: config.exitEnabled,
      canStartExit: config.exitEnabled && state === 'ACTIVE',
      canRequestReturn: state === 'EXITED' && !!current && (!request || request.status === 'REJECTED' || request.status === 'NEEDS_INFO'),
      currentReceipt: current ? await this.receiptOf(manager, current) : null,
      currentObligations,
      returnRequest: request ? this.requestView(request) : null,
      hasOpenReturnRequest: openRequest,
      // FINAL F11: two different amounts the app shows apart: the balance needed to take jobs, and the security hold.
      jobMinimumBalanceVnd: await this.jobMinimumBalance(manager),
      securityHold: await this.currentHold(manager, technicianId),
      pastReceipts: episodes.filter((e) => e.id !== current?.id)
        .map((e) => ({ episodeId: e.id, receiptNo: e.receiptNo, confirmedAt: e.confirmedAt.toISOString(), endedAt: e.endedAt?.toISOString() ?? null })),
    };
  }

  /**
   * SM-07: the obligations behind the counts of getMine. Counts and page are read in one snapshot with one observed time
   * and one exit scope, so they agree. A read error propagates (the app says it could not load), never an empty list.
   */
  async obligations(technicianId: string, query: ObligationListQueryDto) {
    const page = query.page ?? 1;
    const limit = query.limit ?? 10;
    return this.dataSource.transaction('REPEATABLE READ', async (manager) => {
      const cooperation = await manager.findOneBy(TechnicianCooperation, { technicianId });
      const episode = cooperation?.currentEpisodeId ? await manager.findOneBy(TechnicianExitEpisode, { id: cooperation.currentEpisodeId }) : null;
      const cutoff = episode?.confirmedAt ?? null;
      const now = new Date();
      const counts = await readObligations(manager, technicianId, now, cutoff);
      const data = await listObligations(manager, technicianId, now, cutoff, { kind: query.kind, page, limit });
      const total = query.kind === 'ORDER' ? counts.activeOrders : query.kind === 'WARRANTY' ? counts.activeWarranties
        : query.kind === 'CLAIM' ? counts.openClaims : counts.activeOrders + counts.activeWarranties + counts.openClaims;
      return { data, meta: { total, page, limit, totalPages: Math.ceil(total / limit), obligations: counts,
        episodeId: episode?.id ?? null, obligationsClearedAt: episode?.obligationsClearedAt?.toISOString() ?? null } };
    });
  }

  /** Step 1: what happens if the technician stops now. No effect; expires after 15 minutes. */
  async preview(technicianId: string, dto: ExitPreviewDto) {
    const manager = this.dataSource.manager;
    const config = await readCooperationConfig(manager);
    if (!config.exitEnabled) fail('COOPERATION_EXIT_DISABLED', 'Chức năng dừng hợp tác chưa mở.');
    if ((await manager.findOneBy(TechnicianCooperation, { technicianId }))?.state === 'EXITED') {
      fail('COOPERATION_ALREADY_EXITED', 'Bạn đã dừng hợp tác trước đó.');
    }
    const reasonText = dto.reasonText?.trim() || null;
    const obligations = await readObligations(manager, technicianId);
    const wallet = (config.reserveLive || config.reserveSandbox) && config.reserveAmountVnd > 0 ? await manager.findOneBy(Wallet, { technicianId }) : null;
    const quote = await quoteReserve(manager, technicianId, config, wallet);
    const sharedHold = await this.sharedHold(manager, technicianId, config, false);
    const now = new Date();
    const preview = await manager.save(TechnicianExitPreview, manager.create(TechnicianExitPreview, {
      technicianId, reasonCode: dto.reasonCode, reasonText, policyVersion: COOPERATION_POLICY_VERSION,
      configSnapshot: config, obligationSnapshot: obligations, reserveQuote: quote,
      fingerprint: meaningOf(technicianId, dto.reasonCode, reasonText, COOPERATION_POLICY_VERSION, config, obligations, quote, sharedHold),
      expiresAt: new Date(now.getTime() + EXIT_PREVIEW_TTL_MS),
    }));
    return {
      previewId: preview.id, expiresAt: preview.expiresAt.toISOString(), policyVersion: COOPERATION_POLICY_VERSION,
      terms: COOPERATION_TERMS, reasonCode: dto.reasonCode, reasonText, obligations,
      // L06: sharedHold is the hold this exit would point at instead of holding anything new (null when none).
      reserve: { ...this.publicQuote(quote), sharedHold },
    };
  }

  /**
   * Step 2: the technician confirms. One requestId = one receipt (resent: same receipt, replayed). A preview that expired
   * or no longer means the same (a job accepted in between, a config change) is refused: preview again.
   */
  async confirm(technicianId: string, dto: ExitConfirmDto): Promise<{ receipt: ExitReceiptDto; replayed: boolean }> {
    const requestFingerprint = sha({ technicianId, previewId: dto.previewId, policy: dto.acceptedPolicyVersion });
    return this.dataSource.transaction(async (manager) => {
      const user = await manager.findOne(User, { where: { id: technicianId }, lock: { mode: 'pessimistic_write' } });
      if (!user || user.role !== Role.TECHNICIAN) throw new ForbiddenException('Technician account required');
      const prior = await manager.findOneBy(TechnicianExitEpisode, { requestId: dto.requestId });
      if (prior) {
        if (prior.technicianId !== technicianId || prior.requestFingerprint !== requestFingerprint) {
          fail('COOPERATION_COMMAND_REUSED', 'Mã yêu cầu đã được dùng cho một thao tác khác.');
        }
        return { replayed: true, receipt: await this.receiptOf(manager, prior) };
      }
      const cooperation = await this.lockCooperation(manager, technicianId);
      if (cooperation.state === 'EXITED') fail('COOPERATION_ALREADY_EXITED', 'Bạn đã dừng hợp tác trước đó.');
      const config = await readCooperationConfig(manager);
      if (!config.exitEnabled) fail('COOPERATION_EXIT_DISABLED', 'Chức năng dừng hợp tác chưa mở.');
      const preview = await manager.findOneBy(TechnicianExitPreview, { id: dto.previewId });
      const now = new Date();
      if (!preview || preview.technicianId !== technicianId || preview.expiresAt <= now
        || preview.policyVersion !== COOPERATION_POLICY_VERSION || dto.acceptedPolicyVersion !== COOPERATION_POLICY_VERSION) {
        fail('COOPERATION_PREVIEW_STALE', dto.acceptedPolicyVersion !== COOPERATION_POLICY_VERSION
          ? 'Điều khoản đã được cập nhật. Vui lòng đọc lại trước khi xác nhận.'
          : 'Bản xem trước đã hết hạn. Vui lòng xem lại trước khi xác nhận.');
      }
      // Live: the wallet row is locked, so no withdrawal can take the money being held. FINAL F11 sandbox: read only, never locked or written.
      const wallet = config.reserveLive && config.reserveAmountVnd > 0
        ? await manager.findOne(Wallet, { where: { technicianId }, lock: { mode: 'pessimistic_write' } })
        : config.reserveSandbox && config.reserveAmountVnd > 0 ? await manager.findOneBy(Wallet, { technicianId }) : null;
      const obligations = await readObligations(manager, technicianId, now);
      const quote = await quoteReserve(manager, technicianId, config, wallet);
      // Locked here (after the wallet, as attachSecurityHold would), so the hold compared is the one the exit then shares.
      const sharedHold = await this.sharedHold(manager, technicianId, config, true);
      if (meaningOf(technicianId, preview!.reasonCode, preview!.reasonText, COOPERATION_POLICY_VERSION, config, obligations, quote, sharedHold) !== preview!.fingerprint) {
        fail('COOPERATION_PREVIEW_STALE', 'Thông tin đã thay đổi so với bản xem trước. Vui lòng xem lại trước khi xác nhận.');
      }
      const [{ seq }] = await manager.query(`SELECT nextval('technician_exit_receipt_seq')::bigint AS seq`) as Array<{ seq: string }>;
      const receiptNo = `EXIT-${now.getUTCFullYear()}-${String(seq).padStart(6, '0')}`;
      const episode = await manager.save(TechnicianExitEpisode, manager.create(TechnicianExitEpisode, {
        technicianId, previewId: preview!.id, requestId: dto.requestId, requestFingerprint,
        reasonCode: preview!.reasonCode, reasonText: preview!.reasonText, policyVersion: COOPERATION_POLICY_VERSION,
        configSnapshot: config, obligationSnapshot: obligations, receiptNo, confirmedAt: now,
        obligationsClearedAt: null, endedAt: null, endedByReturnRequestId: null,
      }));
      // Share the technician's HELD hold, or open one (LIVE, or SANDBOX with live off) when enough to spare.
      const hold = await attachSecurityHold(manager, { technicianId, requestId: dto.requestId, quote, live: config.reserveLive,
        sandbox: config.reserveSandbox === true, now });
      // Short or wallet not readable: OWNER_REVIEW (no debt, never blocks the exit, D02). Nothing to hold: NONE.
      const reserveState: ReserveState = hold ? 'HELD' : quote.status === 'NOT_APPLIED' ? 'NONE' : 'OWNER_REVIEW';
      // The receipt says which money is held: the shared hold's ledger, not the switches of this moment.
      const receiptQuote: ReserveQuote = hold ? { ...quote, live: hold.ledger === 'LIVE', sandbox: hold.ledger === 'SANDBOX' } : quote;
      await manager.save(TechnicianSecurityReserve, manager.create(TechnicianSecurityReserve, {
        episodeId: episode.id, technicianId, walletId: hold?.ledger === 'SANDBOX' ? null : wallet?.id ?? null, holdId: hold?.holdId ?? null,
        state: reserveState, amountVnd: hold ? hold.amountVnd : quote.amountVnd, quote: receiptQuote,
        heldAt: reserveState === 'HELD' ? now : null, releasedAt: null, releaseReason: null, version: 0,
      }));
      const version = cooperation.version + 1;
      await manager.update(TechnicianCooperation, { technicianId }, { state: 'EXITED', currentEpisodeId: episode.id, version });
      await this.auditLogService.logWithManagerStrict(manager, { actorUserId: technicianId, actorRole: Role.TECHNICIAN,
        action: 'TECHNICIAN_COOPERATION_EXITED', resourceType: 'technician_cooperation', resourceId: technicianId,
        before: { state: 'ACTIVE', version: cooperation.version },
        after: { state: 'EXITED', version, episodeId: episode.id, receiptNo, requestId: dto.requestId, obligations, reserveState,
          reserveAmountVnd: hold ? hold.amountVnd : quote.amountVnd, holdId: hold?.holdId ?? null, holdLedger: hold?.ledger ?? null } });
      return { replayed: false, receipt: await this.receiptOf(manager, episode) };
    });
  }

  /** A receipt the technician owns (after logging in again). */
  async receipt(technicianId: string, episodeId: string): Promise<ExitReceiptDto> {
    const episode = await this.dataSource.manager.findOneBy(TechnicianExitEpisode, { id: episodeId });
    if (!episode || episode.technicianId !== technicianId) throw new NotFoundException('Không tìm thấy biên nhận');
    return this.receiptOf(this.dataSource.manager, episode);
  }

  /**
   * Ask to come back on the current exit. One open request per exit; a request a manager sent back (NEEDS_INFO) is
   * answered by sending again, which reopens it with the new reason. A rejected one can be followed by a new request.
   */
  async requestReturn(technicianId: string, dto: ReturnRequestDto): Promise<{ request: ReturnRequestView; replayed: boolean }> {
    const reason = dto.reason.trim();
    // L06: the optional guards join the fingerprint only when sent, so an older app's resend still replays. null counts
    // as not sent, exactly like a missing field.
    const episodeGuard = dto.episodeId ?? null;
    const versionGuard = dto.expectedVersion ?? null;
    const requestGuard = dto.returnRequestId ?? null;
    const guarded = episodeGuard !== null || versionGuard !== null || requestGuard !== null;
    const fingerprint = sha(guarded
      ? { technicianId, reason, episodeId: episodeGuard, expectedVersion: versionGuard, ...(requestGuard !== null ? { returnRequestId: requestGuard } : {}) }
      : { technicianId, reason });
    return this.dataSource.transaction(async (manager) => {
      await manager.findOne(User, { where: { id: technicianId }, lock: { mode: 'pessimistic_write' } });
      const prior = await manager.findOneBy(TechnicianReturnRequest, { requestId: dto.requestId });
      if (prior) {
        if (prior.technicianId !== technicianId || prior.requestFingerprint !== fingerprint) {
          fail('COOPERATION_COMMAND_REUSED', 'Mã yêu cầu đã được dùng cho một thao tác khác.');
        }
        return { replayed: true, request: this.requestView(prior) };
      }
      const cooperation = await this.lockCooperation(manager, technicianId);
      if (cooperation.state !== 'EXITED' || !cooperation.currentEpisodeId) {
        // L06 (b): a guarded call comes from an app that showed an exit; it ended meanwhile (approved while typing).
        if (guarded) fail('COOPERATION_VERSION_CHANGED', 'Lần dừng hợp tác này đã kết thúc. Vui lòng tải lại.');
        fail('COOPERATION_RETURN_OPEN', 'Bạn đang hợp tác với FixHome, không cần gửi yêu cầu quay lại.');
      }
      // L06 (b): what the app showed must still hold. A manager who decided while the technician was typing an answer to
      // NEEDS_INFO would otherwise turn that answer into a new request; refuse it and let the app reload.
      if (episodeGuard !== null && episodeGuard !== cooperation.currentEpisodeId) {
        fail('COOPERATION_VERSION_CHANGED', 'Lần dừng hợp tác này không còn hiệu lực. Vui lòng tải lại.');
      }
      // Every new request in an exit starts at version 0, so a version alone could match another request than the one
      // shown: the id the app showed is compared too when sent.
      if (guarded) {
        const latest = await manager.findOne(TechnicianReturnRequest, {
          where: { episodeId: cooperation.currentEpisodeId! }, order: { createdAt: 'DESC', id: 'DESC' }, lock: { mode: 'pessimistic_write' } });
        if (versionGuard !== null || requestGuard !== null) {
          if (!latest || (requestGuard !== null && latest.id !== requestGuard) || (versionGuard !== null && latest.version !== versionGuard)) {
            fail('COOPERATION_VERSION_CHANGED', 'Yêu cầu quay lại vừa được FixHome cập nhật. Vui lòng tải lại trước khi gửi.');
          }
        } else if (latest && (OPEN_RETURN as readonly string[]).includes(latest.status)) {
          // Review L06-1: only episodeId means the app showed no request in this exit. An open one exists (sent from
          // another device, or asked for more information meanwhile): never reopen or overwrite it from a stale screen.
          fail('COOPERATION_VERSION_CHANGED', 'Yêu cầu quay lại vừa được cập nhật. Vui lòng tải lại trước khi gửi.');
        }
      }
      const open = await manager.findOne(TechnicianReturnRequest, {
        where: { episodeId: cooperation.currentEpisodeId!, status: In(OPEN_RETURN) }, lock: { mode: 'pessimistic_write' } });
      if (open?.status === 'REQUESTED') fail('COOPERATION_RETURN_OPEN', 'Bạn đã gửi yêu cầu quay lại. Vui lòng chờ FixHome xem xét.');
      let saved: TechnicianReturnRequest;
      if (open) {
        const next = { status: 'REQUESTED' as const, reason, requestId: dto.requestId, requestFingerprint: fingerprint, version: open.version + 1 };
        await manager.update(TechnicianReturnRequest, { id: open.id }, next);
        saved = { ...open, ...next, updatedAt: new Date() };
      } else {
        saved = await manager.save(TechnicianReturnRequest, manager.create(TechnicianReturnRequest, {
          episodeId: cooperation.currentEpisodeId!, technicianId, requestId: dto.requestId, requestFingerprint: fingerprint,
          status: 'REQUESTED', reason, publicNote: null, internalNote: null, decidedBy: null, decidedAt: null,
          decisionCommandId: null, decisionFingerprint: null, version: 0,
        }));
      }
      await this.auditLogService.logWithManagerStrict(manager, { actorUserId: technicianId, actorRole: Role.TECHNICIAN,
        action: 'TECHNICIAN_RETURN_REQUESTED', resourceType: 'technician_return_request', resourceId: saved.id,
        after: { episodeId: saved.episodeId, requestId: dto.requestId, resubmitted: !!open, version: saved.version } });
      return { replayed: false, request: this.requestView(saved) };
    });
  }

  // ── Service manager ───────────────────────────────────────────────────────

  private listSource(query: CooperationCountsQueryDto, options: { contactSearch?: boolean }): { base: string; params: unknown[] } {
    const params: unknown[] = [];
    const where: string[] = [];
    if (query.state === 'EXITED') where.push('e.ended_at IS NULL');
    if (query.state === 'RETURNED') where.push('e.ended_at IS NOT NULL');
    if (query.returnStatus === 'NONE') where.push('r.id IS NULL');
    else if (query.returnStatus) { params.push(query.returnStatus); where.push(`r.status = $${params.length}`); }
    if (query.search?.trim()) {
      params.push(`%${query.search.trim().replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
      const columns = options.contactSearch ? ['u.full_name', 'u.email', 'u.phone_number'] : ['u.full_name'];
      where.push(`(${columns.map((column) => `${column} ILIKE $${params.length}`).join(' OR ')})`);
    }
    const base = `
      FROM (SELECT DISTINCT ON (technician_id) * FROM technician_exit_episodes ORDER BY technician_id, confirmed_at DESC) e
      JOIN users u ON u.id = e.technician_id
      LEFT JOIN LATERAL (SELECT * FROM technician_return_requests rr WHERE rr.episode_id = e.id ORDER BY rr.created_at DESC LIMIT 1) r ON true
      LEFT JOIN technician_security_reserves s ON s.episode_id = e.id
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''}`;
    return { base, params };
  }

  /**
   * One row per technician (latest exit), newest first; filters by exit state and return request status. The search matches
   * the name only; `contactSearch` (admins) adds phone and email, which a manager must not be able to guess here (D4).
   */
  async list(query: CooperationListQueryDto, options: { contactSearch?: boolean } = {}) {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const { base, params } = this.listSource(query, options);
    const [{ total }] = await this.dataSource.query(`SELECT count(*)::int AS total ${base}`, params) as Array<{ total: number }>;
    const rows = await this.dataSource.query(
      `SELECT e.technician_id AS "technicianId", u.full_name AS "fullName", e.id AS "episodeId", e.receipt_no AS "receiptNo",
              e.confirmed_at AS "confirmedAt", e.ended_at AS "endedAt", e.reason_code AS "reasonCode",
              e.obligation_snapshot AS "obligationsAtConfirm", e.obligations_cleared_at AS "obligationsClearedAt",
              r.id AS "returnRequestId", r.status AS "returnStatus", r.created_at AS "returnRequestedAt", r.version AS "returnVersion",
              s.state AS "reserveState", s.amount_vnd AS "reserveAmountVnd"
       ${base} ORDER BY COALESCE(r.created_at, e.confirmed_at) DESC, e.id DESC
       LIMIT $${params.length + 1} OFFSET $${params.length + 2}`, [...params, limit, (page - 1) * limit]) as Array<Record<string, unknown>>;
    return {
      data: rows.map((r) => ({ ...r, reserveAmountVnd: r.reserveAmountVnd == null ? null : Number(r.reserveAmountVnd),
        returnVersion: r.returnVersion == null ? null : Number(r.returnVersion) })),
      // The response interceptor keeps only data and meta of an envelope, so paging goes in meta (like the other lists).
      meta: { total, page, limit, totalPages: Math.max(1, Math.ceil(total / limit)) },
    };
  }

  /**
   * FH-10: the cards above that list, over every page and with the same filters. A group follows the search and the other
   * group's filter but not its own, so each card says how many rows clicking it shows.
   */
  async counts(query: CooperationCountsQueryDto, options: { contactSearch?: boolean } = {}) {
    const read = async (without: 'state' | 'returnStatus', cards: ReadonlyArray<readonly [string, string]>) => {
      const { base, params } = this.listSource({ ...query, [without]: undefined }, options);
      const columns = cards.map(([key, condition]) => `, count(*) FILTER (WHERE ${condition})::int AS "${key}"`).join('');
      const [row] = await this.dataSource.query(`SELECT count(*)::int AS "all"${columns} ${base}`, params) as Array<Record<string, number>>;
      return Object.fromEntries(['all', ...cards.map(([key]) => key)].map((key) => [key, Number(row?.[key] ?? 0)]));
    };
    const [state, returnStatus] = await Promise.all([
      read('state', [['EXITED', 'e.ended_at IS NULL'], ['RETURNED', 'e.ended_at IS NOT NULL']]),
      read('returnStatus', RETURN_STATUSES.map((status) => [status, status === 'NONE' ? 'r.id IS NULL' : `r.status = '${status}'`] as const)),
    ]);
    return { data: { state, returnStatus } };
  }

  /** Everything about one technician's exits, read only: episodes, reserves, return requests (with internal notes), live obligations. */
  async detail(technicianId: string) {
    const manager = this.dataSource.manager;
    const user = await manager.findOne(User, { where: { id: technicianId }, select: { id: true, fullName: true, role: true } });
    if (!user || user.role !== Role.TECHNICIAN) throw new NotFoundException('Không tìm thấy kỹ thuật viên');
    const cooperation = await manager.findOneBy(TechnicianCooperation, { technicianId });
    const episodes = await manager.find(TechnicianExitEpisode, { where: { technicianId }, order: { confirmedAt: 'DESC' } });
    const requests = episodes.length ? await manager.find(TechnicianReturnRequest, { where: { episodeId: In(episodes.map((e) => e.id)) }, order: { createdAt: 'DESC' } }) : [];
    let currentObligations: ObligationSnapshot | null = null;
    // V6 COOP-03: the current exit's own orders; an ACTIVE technician has none (null, not "clear").
    const current = cooperation?.currentEpisodeId ? episodes.find((e) => e.id === cooperation.currentEpisodeId) ?? null : null;
    if (current) {
      try { currentObligations = await readObligations(manager, technicianId, new Date(), current.confirmedAt); } catch { currentObligations = null; }
    }
    return {
      technicianId, fullName: user.fullName, state: cooperation?.state ?? 'ACTIVE', version: cooperation?.version ?? 0,
      currentEpisodeId: cooperation?.currentEpisodeId ?? null, currentObligations,
      episodes: await Promise.all(episodes.map(async (e) => ({
        ...(await this.receiptOf(manager, e)),
        returnRequests: requests.filter((r) => r.episodeId === e.id).map((r) => ({ ...this.requestView(r), internalNote: r.internalNote, decidedBy: r.decidedBy })),
      }))),
      // FINAL F11: every security hold with the exits sharing it, why it is still held and when that was last checked.
      securityHolds: await holdsOf(manager, technicianId),
    };
  }

  /**
   * Admin, read only: the hold and release of one security hold. Sandbox: its ledger lines. LIVE has no ledger lines and
   * no wallet transaction (the balance never moves), so the two events are read from the hold itself.
   */
  async holdLedger(holdId: string) {
    const manager = this.dataSource.manager;
    const hold = await manager.findOneBy(TechnicianSecurityHold, { id: holdId });
    if (!hold) throw new NotFoundException('Không tìm thấy khoản bảo đảm');
    if (hold.ledger === 'LIVE') {
      const event = (kind: 'HOLD' | 'RELEASE', key: string, at: Date) => ({ id: `${hold.id}:${kind}`, kind, amountVnd: Number(hold.amountVnd),
        idempotencyKey: key, createdAt: new Date(at).toISOString() });
      return { holdId, ledger: hold.ledger, state: hold.state, entries: [event('HOLD', hold.holdKey, hold.heldAt),
        ...(hold.releasedAt ? [event('RELEASE', hold.releaseKey ?? '', hold.releasedAt)] : [])] };
    }
    const entries = await manager.find(TechnicianSandboxLedgerEntry, { where: { holdId }, order: { createdAt: 'ASC' } });
    return {
      holdId, ledger: hold.ledger, state: hold.state,
      entries: entries.map((e) => ({ id: e.id, kind: e.kind, amountVnd: Number(e.amountVnd), idempotencyKey: e.idempotencyKey,
        createdAt: new Date(e.createdAt).toISOString() })),
    };
  }

  /**
   * A manager decides an open return request (REQUESTED, or NEEDS_INFO). APPROVE ends the exit and makes the technician
   * ACTIVE again; KYC, suspensions and account status are untouched, old invitations do not come back and the reserve
   * keeps its state (no automatic release, D03). Two managers at once: one wins, the other gets 409 and reloads.
   */
  async decide(requestId: string, dto: ReturnDecisionDto, actor: Actor): Promise<{ request: ReturnRequestView; replayed: boolean }> {
    if (actor?.role !== Role.SERVICE_MANAGER) throw new ForbiddenException('Service manager required');
    const publicNote = dto.publicNote?.trim() || null;
    const internalNote = dto.internalNote?.trim() || null;
    const fingerprint = sha({ requestId, decision: dto.decision, publicNote, internalNote });
    const reference = await this.dataSource.manager.findOneBy(TechnicianReturnRequest, { id: requestId });
    if (!reference) throw new NotFoundException('Không tìm thấy yêu cầu quay lại');
    const outcome = await this.dataSource.transaction(async (manager) => {
      await manager.findOne(User, { where: { id: reference.technicianId }, lock: { mode: 'pessimistic_write' } });
      const prior = await manager.findOneBy(TechnicianReturnRequest, { decisionCommandId: dto.commandId });
      if (prior) {
        if (prior.id !== requestId || prior.decidedBy !== actor.id || prior.decisionFingerprint !== fingerprint) {
          fail('COOPERATION_COMMAND_REUSED', 'Mã lệnh đã được dùng cho một thao tác khác.');
        }
        return { replayed: true, request: prior };
      }
      const cooperation = await this.lockCooperation(manager, reference.technicianId);
      const request = await manager.findOne(TechnicianReturnRequest, { where: { id: requestId }, lock: { mode: 'pessimistic_write' } });
      if (!request || request.version !== dto.expectedVersion || !OPEN_RETURN.includes(request.status)
        || (request.status === 'NEEDS_INFO' && dto.decision === 'NEEDS_INFO')) {
        fail('COOPERATION_VERSION_CHANGED', 'Yêu cầu vừa được cập nhật hoặc đã được xử lý. Vui lòng tải lại.');
      }
      if (cooperation.state !== 'EXITED' || cooperation.currentEpisodeId !== request!.episodeId) {
        fail('COOPERATION_VERSION_CHANGED', 'Lần dừng hợp tác này không còn hiệu lực. Vui lòng tải lại.');
      }
      const now = new Date();
      const status = dto.decision === 'APPROVE' ? 'APPROVED' : dto.decision === 'REJECT' ? 'REJECTED' : 'NEEDS_INFO';
      const next = { status: status as TechnicianReturnRequest['status'], publicNote, internalNote, decidedBy: actor.id, decidedAt: now,
        decisionCommandId: dto.commandId, decisionFingerprint: fingerprint, version: request!.version + 1 };
      await manager.update(TechnicianReturnRequest, { id: requestId }, next);
      if (status === 'APPROVED') {
        await manager.update(TechnicianExitEpisode, { id: request!.episodeId }, { endedAt: now, endedByReturnRequestId: requestId });
        await manager.update(TechnicianCooperation, { technicianId: reference.technicianId },
          { state: 'ACTIVE', currentEpisodeId: null, version: cooperation.version + 1 });
      }
      await this.auditLogService.logWithManagerStrict(manager, { actorUserId: actor.id, actorRole: actor.role,
        action: `TECHNICIAN_RETURN_${status}`, resourceType: 'technician_return_request', resourceId: requestId,
        before: { status: request!.status, version: request!.version },
        after: { status, version: next.version, commandId: dto.commandId, episodeId: request!.episodeId, technicianId: reference.technicianId } });
      return { replayed: false, request: { ...request!, ...next } };
    });
    if (!outcome.replayed) await this.notifyDecision(outcome.request);
    return { replayed: outcome.replayed, request: this.requestView(outcome.request) };
  }

  // ── Reconciliation (C04) ─────────────────────────────────────────────────

  /**
   * Marks exits whose old obligations are all over (read successfully) and releases a HELD reserve exactly once. A read
   * that fails leaves the exit as it is. Idempotent: run by the background job and safe to run again.
   */
  async reconcile(limit = 50, now = new Date()): Promise<{ cleared: number; released: number }> {
    const pending = await this.nextPendingEpisodes(limit);
    let cleared = 0; let released = 0;
    for (const episode of pending) {
      try {
        const done = await this.dataSource.transaction(async (manager) => {
          const locked = await manager.findOne(TechnicianExitEpisode, { where: { id: episode.id }, lock: { mode: 'pessimistic_write' } });
          if (!locked || locked.obligationsClearedAt) return null;
          // Not locked: the episode lock covers this row, and with a shared hold the order is episode → hold → every reserve of
          // that hold, so two runs on two exits of one hold wait for each other instead of deadlocking.
          const reserve = await manager.findOneBy(TechnicianSecurityReserve, { episodeId: locked.id });
          let clear: boolean;
          try {
            clear = obligationsClear(await readObligations(manager, locked.technicianId, now, locked.confirmedAt));
          } catch (error) {
            // FINAL F11: a shared hold records the failed read (pending_reason, last_checked_at); the exit stays pending.
            if (!reserve?.holdId) throw error;
            await this.settleHold(manager, reserve.holdId, now);
            return null;
          }
          if (!clear) {
            if (reserve?.holdId) await this.settleHold(manager, reserve.holdId, now);
            return null;
          }
          await manager.update(TechnicianExitEpisode, { id: locked.id }, { obligationsClearedAt: now });
          let releasedNow = false;
          if (reserve?.holdId) {
            // FINAL F11: the hold is released only when every exit sharing it is clear (union of their orders).
            releasedNow = (await this.settleHold(manager, reserve.holdId, now)) === 'RELEASED';
          } else if (reserve?.state === 'HELD') {
            await manager.update(TechnicianSecurityReserve, { id: reserve.id, state: 'HELD' },
              { state: 'RELEASED', releasedAt: now, releaseReason: 'OBLIGATIONS_CLEARED', version: reserve.version + 1 });
            releasedNow = true;
          }
          await this.auditLogService.logWithManagerStrict(manager, { actorUserId: null, actorRole: 'system',
            action: 'TECHNICIAN_EXIT_OBLIGATIONS_CLEARED', resourceType: 'technician_exit_episode', resourceId: locked.id,
            after: { technicianId: locked.technicianId, reserveReleased: releasedNow } });
          return { releasedNow };
        });
        if (done) { cleared += 1; if (done.releasedNow) released += 1; }
      } catch (error) {
        this.logger.warn(`reconcile ${episode.id} skipped: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    // FINAL F11: a HELD hold whose exits are all marked clear (its last check failed, or it was checked before the last
    // one cleared) is looked at again here, oldest check first, so it can never stay held with nothing pending.
    const orphans = await this.dataSource.query(
      `SELECT h.id FROM technician_security_holds h
        WHERE h.state = 'HELD' AND NOT EXISTS (SELECT 1 FROM technician_security_reserves r
          JOIN technician_exit_episodes e ON e.id = r.episode_id WHERE r.hold_id = h.id AND e.obligations_cleared_at IS NULL)
        ORDER BY h.last_checked_at ASC NULLS FIRST, h.id ASC LIMIT $1`, [limit]) as Array<{ id: string }>;
    for (const { id } of orphans) {
      try {
        if ((await this.dataSource.transaction((manager) => this.settleHold(manager, id, now))) === 'RELEASED') released += 1;
      } catch (error) {
        this.logger.warn(`reconcile hold ${id} skipped: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return { cleared, released };
  }

  // ── helpers ───────────────────────────────────────────────────────────────

  /** One settle step; a release is audited in the same transaction. Never looks at the switches: a hold made live is released even after live is turned off. */
  private async settleHold(manager: EntityManager, holdId: string, now: Date): Promise<'RELEASED' | 'PENDING' | null> {
    const outcome = await settleSecurityHold(manager, holdId, now);
    if (outcome === 'RELEASED') {
      const hold = await manager.findOneBy(TechnicianSecurityHold, { id: holdId });
      await this.auditLogService.logWithManagerStrict(manager, { actorUserId: null, actorRole: 'system',
        action: 'TECHNICIAN_SECURITY_HOLD_RELEASED', resourceType: 'technician_security_hold', resourceId: holdId,
        after: { technicianId: hold?.technicianId ?? null, ledger: hold?.ledger ?? null, amountVnd: hold ? Number(hold.amountVnd) : null } });
    }
    return outcome;
  }

  /** Where the next reconcile run starts (keyset on confirmed_at, id). In memory: a restart starts again from the oldest. */
  private reconcileAfter: { at: Date; id: string } | null = null;

  /**
   * V6 COOP-02: round robin over the exits not yet cleared, `limit` at a time, oldest first from where the last run
   * stopped; past the end it wraps to the oldest. Exits that keep their obligations for a long time no longer hide newer
   * ones that are ready. No schema change: the keyset is (confirmed_at, id).
   */
  private async nextPendingEpisodes(limit: number): Promise<Array<{ id: string; confirmedAt: Date }>> {
    const page = (after: { at: Date; id: string } | null, take: number) => this.dataSource.manager.query(
      `SELECT id, confirmed_at AS "confirmedAt" FROM technician_exit_episodes
        WHERE obligations_cleared_at IS NULL
          AND ($1::timestamptz IS NULL OR (confirmed_at, id) > ($1::timestamptz, $2::uuid))
        ORDER BY confirmed_at ASC, id ASC LIMIT $3`,
      [after?.at ?? null, after?.id ?? null, take]) as Promise<Array<{ id: string; confirmedAt: Date }>>;
    const after = this.reconcileAfter;
    const rows = await page(after, limit);
    if (after && rows.length < limit) {
      const seen = new Set(rows.map((r) => r.id));
      rows.push(...(await page(null, limit)).filter((r) => !seen.has(r.id)).slice(0, limit - rows.length));
    }
    const last = rows.at(-1);
    this.reconcileAfter = rows.length === limit && last ? { at: new Date(last.confirmedAt), id: last.id } : null;
    return rows;
  }

  /** The technician's cooperation row, created ACTIVE if missing, then locked. The caller already holds the User lock. */
  private async lockCooperation(manager: EntityManager, technicianId: string): Promise<TechnicianCooperation> {
    await manager.query(
      `INSERT INTO technician_cooperations (technician_id, state, version) VALUES ($1, 'ACTIVE', 0) ON CONFLICT (technician_id) DO NOTHING`,
      [technicianId]);
    const row = await manager.findOne(TechnicianCooperation, { where: { technicianId }, lock: { mode: 'pessimistic_write' } });
    if (!row) throw new Error('Cooperation row missing after insert');
    return row;
  }

  private async receiptOf(manager: EntityManager, e: TechnicianExitEpisode): Promise<ExitReceiptDto> {
    const reserve = await manager.findOneBy(TechnicianSecurityReserve, { episodeId: e.id });
    return {
      episodeId: e.id, receiptNo: e.receiptNo, confirmedAt: e.confirmedAt.toISOString(), reasonCode: e.reasonCode,
      reasonText: e.reasonText, policyVersion: e.policyVersion, obligationsAtConfirm: e.obligationSnapshot,
      obligationsClearedAt: e.obligationsClearedAt?.toISOString() ?? null, endedAt: e.endedAt?.toISOString() ?? null,
      reserve: reserve ? { state: reserve.state, amountVnd: Number(reserve.amountVnd), live: !!reserve.quote?.live,
        quoteStatus: reserve.quote?.status ?? 'NOT_APPLIED', heldAt: reserve.heldAt ? new Date(reserve.heldAt).toISOString() : null,
        releasedAt: reserve.releasedAt ? new Date(reserve.releasedAt).toISOString() : null,
        holdId: reserve.holdId ?? null, sandbox: reserve.quote?.sandbox === true } : null,
    };
  }

  /** wallet.minimum_balance: what a technician must keep to take jobs (never the security hold). */
  private async jobMinimumBalance(manager: EntityManager): Promise<number> {
    const [row] = await manager.query(`SELECT value FROM system_configs WHERE key = 'wallet.minimum_balance'`) as Array<{ value: string }>;
    const value = Number(row?.value ?? 200000);
    return Number.isFinite(value) && value >= 0 ? value : 200000;
  }

  /** L06, FH-13: the HELD hold an exit would share now (attachSecurityHold's rule). Locked inside a confirmation. */
  private async sharedHold(manager: EntityManager, technicianId: string, config: ExitConfigSnapshot, lock: boolean): Promise<SharedHold | null> {
    const hold = await findSharedHold(manager, technicianId, config.reserveLive, lock);
    return hold ? { id: hold.id, amountVnd: Number(hold.amountVnd), ledger: hold.ledger } : null;
  }

  /** The technician's HELD hold (real money first), else the latest one (null if none). */
  private async currentHold(manager: EntityManager, technicianId: string): Promise<SecurityHoldView | null> {
    const holds = await holdsOf(manager, technicianId);
    const held = holds.filter((h) => h.state === 'HELD');
    return held.find((h) => h.ledger === 'LIVE') ?? held[0] ?? holds[0] ?? null;
  }

  private requestView(r: TechnicianReturnRequest): ReturnRequestView {
    return { id: r.id, episodeId: r.episodeId, status: r.status, reason: r.reason, publicNote: r.publicNote,
      createdAt: new Date(r.createdAt).toISOString(), decidedAt: r.decidedAt ? new Date(r.decidedAt).toISOString() : null, version: r.version };
  }

  /** The technician sees the reserve outcome, not the balance breakdown. `sandbox` lets the client label a test hold as fake money (L06). */
  private publicQuote(q: ReserveQuote) {
    return { status: q.status, amountVnd: q.amountVnd, live: q.live, sufficient: q.sufficient, sandbox: q.sandbox === true };
  }

  private async notifyDecision(r: TechnicianReturnRequest): Promise<void> {
    if (!this.notifications) return;
    const text = r.status === 'APPROVED'
      ? { title: 'Yêu cầu quay lại đã được duyệt', message: 'Bạn có thể nhận việc mới với FixHome như trước.' }
      : r.status === 'REJECTED'
        ? { title: 'Yêu cầu quay lại chưa được duyệt', message: r.publicNote ?? 'FixHome chưa duyệt yêu cầu quay lại của bạn.' }
        : { title: 'FixHome cần bạn bổ sung thông tin', message: r.publicNote ?? 'Vui lòng bổ sung thông tin cho yêu cầu quay lại.' };
    try {
      await this.notifications.createNotification({ userId: r.technicianId, ...text, type: 'TECHNICIAN_RETURN_DECIDED',
        referenceId: r.episodeId, referenceType: 'TECHNICIAN_COOPERATION' });
    } catch (error) {
      this.logger.warn(`return decision notice failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
