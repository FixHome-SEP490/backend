import { BadRequestException, Injectable, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { DataSource, LessThanOrEqual, QueryFailedError, type EntityManager } from 'typeorm';
import { BusinessException } from '../../common/exceptions/business.exception';
import { ErrorCodes } from '../../shared/constants';
import { Role, SupportCaseStatus } from '../../shared/enums';
import { AuditLogService } from '../audit-log/audit-log.service';
import { slotWindow, resolveBookingWindow, type BookingSlot } from '../bookings/booking-slots';
import { Booking } from '../bookings/entities/booking.entity';
import { BookingsService } from '../bookings/bookings.service';
import { checkPendingVisitQuota, lockPendingVisitCustomer } from '../bookings/pending-visit-quota';
import { SERVICE_AREA_PAUSED_MESSAGE, customerAddressOptions } from '../bookings/service-area-gate';
import { Notification } from '../notifications/entities/notification.entity';
import { hasFreshServiceManagerPermissions } from '../rbac/fresh-account-permissions';
import { SupportCaseChatService } from '../support-cases/chat/support-case-chat.service';
import { supportChatChannels } from '../support-cases/chat/support-case-chat.policy';
import type { SupportCaseMessage } from '../support-cases/entities/support-case-message.entity';
import { SupportCase } from '../support-cases/entities/support-case.entity';
import { User } from '../users/entities/user.entity';
import { VisitGroupsService } from '../visit-groups/visit-groups.service';
import { computeAssistedQuote, quoteFingerprint, quoteOfBookings, type AssistedQuote } from './assisted-booking-quote';
import { assertPlainStaffText, parseAssistedRequest, withoutUploads, type AssistedRequest } from './assisted-booking-request';
import { assistedDraftSchedule } from './assisted-draft-summary';
import type {
  AcceptAssistedDraftDto, DeclineAssistedDraftDto, PreviewAssistedDraftDto, PreviewMyAssistedDraftDto, ProposeAssistedDraftDto, QueryMyAssistedDraftsDto,
  ReviseAssistedDraftDto, WithdrawAssistedDraftDto,
} from './assisted-booking-draft.dto';
import { AssistedBookingDraft } from './entities/assisted-booking-draft.entity';

/** DECISIONS_R4 D14: all four, read fresh in the transaction. `booking:draft_assist` is a role default since 27/12/2026. */
export const ASSISTED_DRAFT_CODES = ['booking:draft_assist', 'booking:read_all', 'support:read_all', 'support:resolve'] as const;
/** DECISIONS_R4 D9: a draft lives until its session starts, at most 48 hours. */
export const ASSISTED_DRAFT_TTL_MS = 48 * 60 * 60 * 1000;
const TRANSIENT_SQLSTATES = new Set(['40P01', '40001', '55P03']);
const OPEN_CASE = [SupportCaseStatus.OPEN, SupportCaseStatus.IN_REVIEW];

type Actor = { id: string; role: string };
type Ended = { ended: 'EXPIRED' | 'INVALIDATED'; reason: string };
type Receipt = {
  kind: 'ASSISTED_DRAFT_PROPOSED' | 'ASSISTED_DRAFT_REVISED' | 'ASSISTED_DRAFT_WITHDRAWN' | 'ASSISTED_DRAFT_ACCEPTED' | 'ASSISTED_DRAFT_DECLINED';
  draftId: string; caseId: string; status: string; version: number;
  bookingId: string | null; visitGroupId: string | null; at: string;
};

const sha = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const sqlState = (error: unknown) => (error as { driverError?: { code?: string } })?.driverError?.code ?? (error as { code?: string })?.code;
const unavailable = (message: string) => new BusinessException(ErrorCodes.SUPPORT_ACTION_UNAVAILABLE, message);
const reused = () => new BusinessException(ErrorCodes.SUPPORT_COMMAND_REUSED, 'Mã lệnh đã được dùng cho một thao tác khác.');
const changed = () => new BusinessException(ErrorCodes.SUPPORT_CASE_VERSION_CHANGED, 'Bản nháp đã thay đổi. Vui lòng tải lại.');

/**
 * D2 (SM UAT closure 23/12/2026, DECISIONS_R4 D1–D14): the service manager in charge of a support case prepares a booking
 * request for that case's customer. Preparing never writes a booking, an order, a payment, or the customer's own draft; only
 * the customer's accept creates the booking, through the unchanged create flow with the customer as the actor.
 * Lock order (D2): customer users FOR UPDATE (accept only) → staff users / user_scopes FOR SHARE → support_cases FOR UPDATE
 * → draft FOR UPDATE → the create flow. "Availability" is slot validity, an open area and the pending-visit quota; it is not
 * any technician's free time (D13).
 */
@Injectable()
export class AssistedBookingDraftsService {
  private readonly logger = new Logger(AssistedBookingDraftsService.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly bookings: BookingsService,
    private readonly visitGroups: VisitGroupsService,
    private readonly auditLogService: AuditLogService,
    private readonly chat: SupportCaseChatService,
  ) {}

  // ---------------------------------------------------------------- service manager

  /** What the form needs: the customer's own saved addresses (owner-filtered) and whether a new visit is possible. */
  async context(caseId: string, actor: Actor) {
    return this.run(async (tx) => {
      await this.assertStaff(tx, actor);
      const supportCase = await this.ownedCase(tx, caseId, actor, false);
      const customerId = supportCase.customerId!;
      const customer = await this.activeCustomer(tx, customerId);
      const addresses = await customerAddressOptions(tx, customerId);
      return {
        caseId, workflowVersion: supportCase.workflowVersion,
        addresses: addresses.map(({ id, label, text, isDefault, areaPaused }) => ({ id, label, text, isDefault, areaPaused })),
        pendingVisitQuotaOk: await checkPendingVisitQuota(tx, customerId, null, false),
        customerSuspended: !!customer.bookingSuspendedUntil && customer.bookingSuspendedUntil.getTime() > Date.now(),
        visitGroupEnabled: (await this.visitGroups.contact()).enabled,
        ttlHours: ASSISTED_DRAFT_TTL_MS / 3_600_000,
      };
    });
  }

  async listForCase(caseId: string, actor: Actor) {
    return this.run(async (tx) => {
      await this.assertStaff(tx, actor);
      await this.ownedCase(tx, caseId, actor, false);
      const rows = await tx.find(AssistedBookingDraft, { where: { caseId }, order: { createdAt: 'DESC' }, take: 20 });
      return rows.map((row) => this.view(row, actor));
    });
  }

  /** No write: the quote and the checks a propose would run now. */
  async preview(dto: PreviewAssistedDraftDto, actor: Actor) {
    const request = parseAssistedRequest(dto.request);
    return this.run(async (tx) => {
      await this.assertStaff(tx, actor);
      const supportCase = await this.ownedCase(tx, dto.caseId, actor, false);
      return this.evaluate(tx, supportCase.customerId!, request);
    });
  }

  async propose(dto: ProposeAssistedDraftDto, actor: Actor) {
    const request = parseAssistedRequest(dto.request);
    const contextNote = dto.contextNote === undefined ? null : assertPlainStaffText(dto.contextNote, 500);
    const fingerprint = sha({ action: 'propose', caseId: dto.caseId, request: dto.request, contextNote, quote: dto.expectedQuoteFingerprint });
    let message: SupportCaseMessage | null = null;
    const outcome = await this.run(async (tx) => {
      await this.assertStaff(tx, actor);
      const earlier = await tx.findOne(AssistedBookingDraft, { where: { proposeCommandId: dto.commandId } });
      if (earlier) {
        if (earlier.proposedBy !== actor.id || earlier.proposeFingerprint !== fingerprint) throw reused();
        return { receipt: this.receipt('ASSISTED_DRAFT_PROPOSED', earlier, earlier.createdAt), draft: this.view(earlier, actor), replayed: true };
      }
      const supportCase = await this.ownedCase(tx, dto.caseId, actor, true);
      const customerId = supportCase.customerId!;
      await this.expireDue(tx, dto.caseId);
      if (await tx.count(AssistedBookingDraft, { where: { caseId: dto.caseId, status: 'PENDING' } })) {
        throw unavailable('Hồ sơ đã có một bản nháp đặt lịch đang chờ khách. Sửa hoặc rút bản đó trước.');
      }
      const evaluated = await this.evaluate(tx, customerId, request, true);
      if (evaluated.quote.fingerprint !== dto.expectedQuoteFingerprint) this.quoteChanged(evaluated.quote, null);
      const now = new Date();
      const draft = await tx.save(AssistedBookingDraft, tx.create(AssistedBookingDraft, {
        caseId: dto.caseId, customerId, proposedBy: actor.id, status: 'PENDING', version: 1, kind: request.kind,
        request: dto.request as AssistedBookingDraft['request'], quote: evaluated.quote, quoteFingerprint: evaluated.quote.fingerprint,
        contextNote, proposeCommandId: dto.commandId, proposeFingerprint: fingerprint, reviseCommandId: null, reviseFingerprint: null,
        expiresAt: this.expiry(request, now), decidedBy: null, decidedAt: null, decisionOperationKey: null, decisionFingerprint: null,
        declineNote: null, invalidatedReason: null, bookingId: null, visitGroupId: null, createdAt: now, updatedAt: now,
      }));
      await this.audit(tx, actor, 'ASSISTED_BOOKING_DRAFT_PROPOSED', draft, dto.commandId, request);
      await tx.insert(Notification, { userId: customerId, title: 'FixHome gửi bản nháp đặt lịch',
        message: 'FixHome gửi bản nháp đặt lịch để bạn xem và xác nhận. Chưa có lịch nào được tạo.',
        type: 'ASSISTED_BOOKING_DRAFT_PROPOSED', referenceType: 'SUPPORT_CASE', referenceId: dto.caseId, isRead: false });
      message = await this.chat.appendDraftMessage(tx, draft, actor.id,
        'FixHome gửi bạn đơn nháp đặt dịch vụ. Chưa tạo đơn cho đến khi bạn xác nhận.');
      return { receipt: this.receipt('ASSISTED_DRAFT_PROPOSED', draft, now), draft: this.view(draft, actor), replayed: false };
    });
    if (message) await this.chat.publishDraftMessage(message);
    return outcome;
  }

  /** D11: the service manager revises a waiting draft, which bumps the version; the customer's own edits travel with accept. */
  async revise(draftId: string, dto: ReviseAssistedDraftDto, actor: Actor) {
    const request = parseAssistedRequest(dto.request);
    const contextNote = dto.contextNote === undefined ? null : assertPlainStaffText(dto.contextNote, 500);
    const fingerprint = sha({ action: 'revise', draftId, version: dto.expectedVersion, request: dto.request, contextNote,
      quote: dto.expectedQuoteFingerprint });
    let message: SupportCaseMessage | null = null;
    let revised: AssistedBookingDraft | null = null;
    const outcome = await this.run(async (tx) => {
      await this.assertStaff(tx, actor);
      const draft = await this.draftForStaff(tx, draftId, actor);
      if (draft.reviseCommandId === dto.commandId) {
        if (draft.reviseFingerprint !== fingerprint) throw reused();
        return { receipt: this.receipt('ASSISTED_DRAFT_REVISED', draft, draft.updatedAt), draft: this.view(draft, actor), replayed: true };
      }
      const ended = await this.endIfStale(tx, draft, actor);
      if (ended) return ended;
      if (draft.version !== dto.expectedVersion) throw changed();
      if (request.kind !== draft.kind) throw unavailable('Không đổi loại bản nháp (một thiết bị / nhiều thiết bị); rút và soạn lại.');
      const evaluated = await this.evaluate(tx, draft.customerId, request, true);
      if (evaluated.quote.fingerprint !== dto.expectedQuoteFingerprint) this.quoteChanged(evaluated.quote, draft.version);
      const now = new Date();
      Object.assign(draft, { version: draft.version + 1, request: dto.request, quote: evaluated.quote,
        quoteFingerprint: evaluated.quote.fingerprint, contextNote, reviseCommandId: dto.commandId, reviseFingerprint: fingerprint,
        expiresAt: this.expiry(request, now), updatedAt: now });
      const saved = await tx.save(AssistedBookingDraft, draft);
      await this.audit(tx, actor, 'ASSISTED_BOOKING_DRAFT_REVISED', saved, dto.commandId, request);
      await tx.insert(Notification, { userId: draft.customerId, title: 'Bản nháp đặt lịch đã được cập nhật',
        message: 'FixHome đã cập nhật bản nháp đặt lịch. Vui lòng xem lại trước khi xác nhận. Chưa có lịch nào được tạo.',
        type: 'ASSISTED_BOOKING_DRAFT_REVISED', referenceType: 'SUPPORT_CASE', referenceId: draft.caseId, isRead: false });
      message = await this.chat.appendDraftMessage(tx, saved, actor.id,
        'FixHome đã cập nhật đơn nháp đặt dịch vụ. Chưa tạo đơn cho đến khi bạn xác nhận.');
      revised = saved;
      return { receipt: this.receipt('ASSISTED_DRAFT_REVISED', saved, now), draft: this.view(saved, actor), replayed: false };
    });
    if (message) await this.chat.publishDraftMessage(message);
    if (revised) this.chat.publishDraftChange(revised);
    return this.finish(outcome);
  }

  async withdraw(draftId: string, dto: WithdrawAssistedDraftDto, actor: Actor) {
    const fingerprint = sha({ action: 'withdraw', draftId });
    let changedDraft: AssistedBookingDraft | null = null;
    const outcome = await this.run(async (tx) => {
      if (actor.role !== Role.SERVICE_MANAGER) throw this.denied();
      const replay = await this.decisionReplay(tx, dto.commandId, fingerprint, actor.id, 'ASSISTED_DRAFT_WITHDRAWN');
      if (replay) return replay;
      const draft = await this.draftForStaff(tx, draftId, actor, false);
      if (draft.status !== 'PENDING') throw unavailable('Bản nháp không còn chờ khách.');
      const now = new Date();
      Object.assign(draft, { status: 'WITHDRAWN', version: draft.version + 1, decidedBy: actor.id, decidedAt: now,
        decisionOperationKey: dto.commandId, decisionFingerprint: fingerprint, updatedAt: now });
      const saved = await tx.save(AssistedBookingDraft, draft);
      await this.audit(tx, actor, 'ASSISTED_BOOKING_DRAFT_WITHDRAWN', saved, dto.commandId, null);
      await tx.insert(Notification, { userId: draft.customerId, title: 'Bản nháp đặt lịch đã được rút lại',
        message: 'FixHome đã rút bản nháp đặt lịch. Không có lịch nào được tạo.',
        type: 'ASSISTED_BOOKING_DRAFT_WITHDRAWN', referenceType: 'SUPPORT_CASE', referenceId: draft.caseId, isRead: false });
      changedDraft = saved;
      return { receipt: this.receipt('ASSISTED_DRAFT_WITHDRAWN', saved, now), draft: this.view(saved, actor), replayed: false };
    });
    if (changedDraft) this.chat.publishDraftChange(changedDraft);
    return this.finish(outcome);
  }

  // ---------------------------------------------------------------- customer

  async mine(query: QueryMyAssistedDraftsDto, customer: Actor) {
    this.assertCustomer(customer);
    const page = query.page ?? 1;
    const limit = Math.min(query.limit ?? 20, 50);
    const [rows, total] = await this.dataSource.manager.findAndCount(AssistedBookingDraft, {
      where: { customerId: customer.id, ...(query.status ? { status: query.status } : {}), ...(query.caseId ? { caseId: query.caseId } : {}) },
      order: { createdAt: 'DESC' }, skip: (page - 1) * limit, take: limit,
    });
    return { data: rows.map((row) => this.view(row, customer)), meta: { page, limit, total, totalPages: Math.ceil(total / limit) } };
  }

  /** D4: the stored quote is what the service manager saw; the current one is recomputed here without locks. */
  async mineDetail(draftId: string, customer: Actor) {
    this.assertCustomer(customer);
    const manager = this.dataSource.manager;
    const draft = await manager.findOne(AssistedBookingDraft, { where: { id: draftId, customerId: customer.id } });
    if (!draft) throw new NotFoundException('Không tìm thấy bản nháp đặt lịch.');
    const view = this.view(draft, customer);
    const proposer = await manager.findOne(User, { where: { id: draft.proposedBy }, select: ['id', 'fullName'] });
    const address = await this.addressOf(manager, draft);
    if (view.status !== 'PENDING') return { ...view, address, proposedByName: proposer?.fullName ?? null, currentQuote: null, quoteChanged: false };
    let currentQuote: (AssistedQuote & { fingerprint: string }) | null = null;
    let availability: Awaited<ReturnType<AssistedBookingDraftsService['evaluate']>>['availability'] | null = null;
    try {
      const evaluated = await this.evaluate(manager, customer.id, parseAssistedRequest(draft.request), false, false);
      currentQuote = evaluated.quote;
      availability = evaluated.availability;
    } catch (error) {
      this.logger.debug(`Assisted draft ${draft.id} quote unavailable: ${(error as Error).message}`);
    }
    return { ...view, address, proposedByName: proposer?.fullName ?? null, currentQuote, availability,
      quoteChanged: !currentQuote || currentQuote.fingerprint !== draft.quoteFingerprint };
  }

  /** request 27/12/2026: the customer changes the address, day, quantity or description before confirming; nothing is written. */
  async previewMine(draftId: string, dto: PreviewMyAssistedDraftDto, customer: Actor) {
    this.assertCustomer(customer);
    const request = parseAssistedRequest(dto.request, 'customer');
    const manager = this.dataSource.manager;
    const draft = await manager.findOne(AssistedBookingDraft, { where: { id: draftId, customerId: customer.id } });
    if (!draft) throw new NotFoundException('Không tìm thấy bản nháp đặt lịch.');
    if (this.view(draft, customer).status !== 'PENDING') throw unavailable('Bản nháp không còn chờ xác nhận.');
    this.assertSameServices(draft, request);
    return this.evaluate(manager, customer.id, request);
  }

  /** The customer edits what FixHome prepared; another service is a new request, so the case still tells what was agreed. */
  private assertSameServices(draft: AssistedBookingDraft, request: AssistedRequest): void {
    const services = (value: AssistedRequest) => JSON.stringify((value.kind === 'booking' ? [value.data.serviceId]
      : value.data.items.map((item) => item.serviceId)).map((id) => id.toLowerCase()).sort());
    if (request.kind !== draft.kind || services(request) !== services(draft.request as unknown as AssistedRequest)) {
      throw new BadRequestException('Không đổi được dịch vụ trong đơn nháp này. Hãy nhắn FixHome để soạn lại.');
    }
  }

  async accept(draftId: string, dto: AcceptAssistedDraftDto, customer: Actor) {
    this.assertCustomer(customer);
    const edited = dto.request === undefined ? null : parseAssistedRequest(dto.request, 'customer');
    let changedDraft: AssistedBookingDraft | null = null;
    const fingerprint = sha({ action: 'accept', draftId, version: dto.expectedVersion, quote: dto.quoteFingerprint,
      ...(dto.guaranteeConsent ? { guarantee: dto.guaranteeConsent.policyVersion } : {}),
      ...(dto.inspectionFeeConsent ? { inspectionFee: dto.inspectionFeeConsent.policyVersion } : {}), ...(edited ? { request: dto.request } : {}) });
    const outcome = await this.run(async (tx) => {
      await lockPendingVisitCustomer(tx, customer.id);
      const replay = await this.decisionReplay(tx, dto.operationKey, fingerprint, customer.id, 'ASSISTED_DRAFT_ACCEPTED');
      if (replay) return replay;
      const draft = await this.draftForCustomer(tx, draftId, customer);
      if (draft.status !== 'PENDING') throw unavailable('Bản nháp không còn chờ xác nhận.');
      if (draft.version !== dto.expectedVersion) throw changed();
      const ended = await this.endIfStale(tx, draft, null);
      if (ended) return ended;
      if (edited) this.assertSameServices(draft, edited);
      const request = edited ?? parseAssistedRequest(draft.request);
      const editedQuote = edited ? await computeAssistedQuote(tx, edited) : null;
      let bookingId: string | null = null;
      let visitGroupId: string | null = null;
      let created: Booking[];
      // Both flows read the policies themselves: a guarantee replaces the fee, and only devices to be inspected freeze fee terms.
      const consents = {
        ...(dto.guaranteeConsent ? { guaranteeConsent: dto.guaranteeConsent } : {}),
        ...(dto.inspectionFeeConsent ? { inspectionFeeConsent: dto.inspectionFeeConsent } : {}),
      };
      if (request.kind === 'booking') {
        const booking = await this.bookings.create({ ...request.data, ...consents }, customer, { manager: tx, visitGroupId: null }, { applyInspectionFee: true });
        bookingId = booking.id;
        created = [booking];
      } else {
        const group = await this.visitGroups.create({ ...request.data, ...consents }, customer, tx, { applyInspectionFee: true });
        visitGroupId = group.id;
        created = await tx.find(Booking, { where: { visitGroupId: group.id } });
      }
      // D3: what was actually stored decides. A different price or scope rolls the whole accept back.
      const stored = quoteOfBookings(created);
      if (quoteFingerprint(stored) !== dto.quoteFingerprint) {
        this.quoteChanged({ lines: stored, computedAt: new Date().toISOString(), fingerprint: quoteFingerprint(stored) }, draft.version);
      }
      const now = new Date();
      // Both sides then read what the customer confirmed, not what was first proposed.
      if (edited && editedQuote) Object.assign(draft, { request: withoutUploads(dto.request!), quote: editedQuote, quoteFingerprint: dto.quoteFingerprint });
      Object.assign(draft, { status: 'ACCEPTED', version: draft.version + 1, decidedBy: customer.id, decidedAt: now,
        decisionOperationKey: dto.operationKey, decisionFingerprint: fingerprint, bookingId, visitGroupId, updatedAt: now });
      const saved = await tx.save(AssistedBookingDraft, draft);
      await this.auditLogService.logWithManagerStrict(tx, { actorUserId: customer.id, actorRole: customer.role,
        action: 'ASSISTED_BOOKING_DRAFT_ACCEPTED', resourceType: 'support_case', resourceId: draft.caseId,
        after: { draftId: draft.id, version: saved.version, kind: draft.kind, bookingId, visitGroupId, proposedBy: draft.proposedBy,
          operationKey: dto.operationKey, quoteFingerprint: dto.quoteFingerprint, editedByCustomer: !!edited } });
      await tx.insert(Notification, { userId: draft.proposedBy, title: 'Khách đã xác nhận bản nháp đặt lịch',
        message: 'Khách đã xác nhận bản nháp đặt lịch. Yêu cầu đặt lịch đã được tạo và đi theo luồng ghép thợ bình thường.',
        type: 'ASSISTED_BOOKING_DRAFT_ACCEPTED', referenceType: 'SUPPORT_CASE', referenceId: draft.caseId, isRead: false });
      changedDraft = saved;
      return { receipt: this.receipt('ASSISTED_DRAFT_ACCEPTED', saved, now), draft: this.view(saved, customer), replayed: false };
    });
    if (changedDraft) this.chat.publishDraftChange(changedDraft);
    return this.finish(outcome);
  }

  async decline(draftId: string, dto: DeclineAssistedDraftDto, customer: Actor) {
    this.assertCustomer(customer);
    const note = dto.note === undefined ? null : assertPlainStaffText(dto.note, 500);
    const fingerprint = sha({ action: 'decline', draftId, version: dto.expectedVersion, note });
    let changedDraft: AssistedBookingDraft | null = null;
    const outcome = await this.run(async (tx) => {
      await lockPendingVisitCustomer(tx, customer.id);
      const replay = await this.decisionReplay(tx, dto.operationKey, fingerprint, customer.id, 'ASSISTED_DRAFT_DECLINED');
      if (replay) return replay;
      const draft = await this.draftForCustomer(tx, draftId, customer);
      if (draft.status !== 'PENDING') throw unavailable('Bản nháp không còn chờ xác nhận.');
      if (draft.version !== dto.expectedVersion) throw changed();
      const now = new Date();
      Object.assign(draft, { status: 'DECLINED', version: draft.version + 1, decidedBy: customer.id, decidedAt: now,
        decisionOperationKey: dto.operationKey, decisionFingerprint: fingerprint, declineNote: note, updatedAt: now });
      const saved = await tx.save(AssistedBookingDraft, draft);
      await this.auditLogService.logWithManagerStrict(tx, { actorUserId: customer.id, actorRole: customer.role,
        action: 'ASSISTED_BOOKING_DRAFT_DECLINED', resourceType: 'support_case', resourceId: draft.caseId,
        after: { draftId: draft.id, version: saved.version, operationKey: dto.operationKey, withNote: note !== null } });
      await tx.insert(Notification, { userId: draft.proposedBy, title: 'Khách chưa đồng ý bản nháp đặt lịch',
        message: 'Khách đã từ chối bản nháp đặt lịch. Xem ghi chú của khách trong hồ sơ hỗ trợ.',
        type: 'ASSISTED_BOOKING_DRAFT_DECLINED', referenceType: 'SUPPORT_CASE', referenceId: draft.caseId, isRead: false });
      changedDraft = saved;
      return { receipt: this.receipt('ASSISTED_DRAFT_DECLINED', saved, now), draft: this.view(saved, customer), replayed: false };
    });
    if (changedDraft) this.chat.publishDraftChange(changedDraft);
    return this.finish(outcome);
  }

  // ---------------------------------------------------------------- shared

  private async assertStaff(tx: EntityManager, actor: Actor): Promise<void> {
    if (actor.role !== Role.SERVICE_MANAGER || !await hasFreshServiceManagerPermissions(tx, actor.id, ASSISTED_DRAFT_CODES, { roleDefaults: true })) {
      throw this.denied();
    }
  }

  private denied() {
    return new BusinessException(ErrorCodes.RBAC_FORBIDDEN, 'Tài khoản đang bị tắt quyền soạn đơn hộ khách. Liên hệ Admin để bật lại.');
  }

  private assertCustomer(customer: Actor): void {
    if (!customer || customer.role !== Role.CUSTOMER) throw new BusinessException(ErrorCodes.RBAC_FORBIDDEN, 'Chỉ khách hàng xác nhận bản nháp.');
  }

  /** D10, request 27/12/2026: any open case whose customer can chat, with or without an order, owned by this service manager. */
  private async ownedCase(tx: EntityManager, caseId: string, actor: Actor, lock: boolean): Promise<SupportCase> {
    const supportCase = await tx.findOne(SupportCase, { where: { id: caseId }, ...(lock ? { lock: { mode: 'pessimistic_write' as const } } : {}) });
    if (!supportCase) throw new NotFoundException(`Support case ${caseId} not found`);
    if (supportCase.assignedManagerId !== actor.id) {
      throw new BusinessException(ErrorCodes.SUPPORT_CASE_NOT_OWNER, 'Chỉ quản lý đang phụ trách hồ sơ mới soạn bản nháp đặt lịch.');
    }
    if (!OPEN_CASE.includes(supportCase.status)) throw unavailable('Hồ sơ đã kết thúc.');
    // The draft travels in the customer's chat, so a case without that thread (appeal, technician delay) has nowhere to send it.
    if (supportCase.caseScope === 'historical_appeal' || !supportChatChannels(supportCase).includes('customer')) {
      throw unavailable('Hồ sơ này không có khách hàng để gửi bản nháp đặt lịch.');
    }
    return supportCase;
  }

  private async activeCustomer(tx: EntityManager, customerId: string): Promise<User> {
    const customer = await tx.findOne(User, { where: { id: customerId } });
    if (!customer || customer.role !== Role.CUSTOMER || customer.isActive !== true || String(customer.status) !== 'active') {
      throw unavailable('Tài khoản khách không còn hoạt động.');
    }
    return customer;
  }

  /**
   * D5/D12/D13: address owned by the case's customer and not in a paused area, a valid future session, the visit-group
   * switch, the quota and the read-only quote. `strict` refuses what a propose may not store; a preview only reports it.
   */
  private async evaluate(tx: EntityManager, customerId: string, request: AssistedRequest, strict = false, checkCustomer = true) {
    const customer = checkCustomer ? await this.activeCustomer(tx, customerId) : null;
    const addressId = request.data.addressId;
    const address = (await customerAddressOptions(tx, customerId)).find((option) => option.id === addressId);
    if (!address) throw new BusinessException(ErrorCodes.OWNERSHIP_DENIED, 'Địa chỉ không thuộc khách của hồ sơ.');
    const window = resolveBookingWindow(request.data, new Date(), 0);
    const slotValid = !('error' in window);
    if (request.kind === 'visit_group' && strict && !(await this.visitGroups.contact()).enabled) {
      throw new BusinessException(ErrorCodes.FEATURE_DISABLED, 'Đặt nhiều thiết bị trong một lượt chưa mở.');
    }
    if (strict && !slotValid) throw new BusinessException(ErrorCodes.VALIDATION_FAILED, (window as { error: string }).error);
    if (strict && address.areaPaused) throw new BusinessException(ErrorCodes.SERVICE_AREA_PAUSED, SERVICE_AREA_PAUSED_MESSAGE, { addressId });
    const quote = await computeAssistedQuote(tx, request);
    return {
      quote: { ...quote, fingerprint: quoteFingerprint(quote.lines) },
      availability: {
        slotValid, areaPaused: address.areaPaused,
        pendingVisitQuotaOk: await checkPendingVisitQuota(tx, customerId, null, false),
        customerSuspended: !!customer?.bookingSuspendedUntil && customer.bookingSuspendedUntil.getTime() > Date.now(),
      },
    };
  }

  /** D9: until the session starts (or ends, for an evening already under way), never past 48 hours. "Tới ngay" has no session. */
  private expiry(request: AssistedRequest, now: Date): Date {
    const cap = now.getTime() + ASSISTED_DRAFT_TTL_MS;
    const window = request.data.mode === 'urgent' ? null : slotWindow(request.data.date!, request.data.slot as BookingSlot);
    if (!window) return new Date(cap);
    const edge = window.start.getTime() > now.getTime() ? window.start.getTime() : window.end.getTime();
    return new Date(Math.min(edge, cap));
  }

  /** D9: lazily, under the case lock, before a new draft is stored. */
  private async expireDue(tx: EntityManager, caseId: string): Promise<void> {
    const now = new Date();
    await tx.update(AssistedBookingDraft, { caseId, status: 'PENDING', expiresAt: LessThanOrEqual(now) },
      { status: 'EXPIRED', decidedAt: now, updatedAt: now, version: () => 'version + 1' });
  }

  private async draftForStaff(tx: EntityManager, draftId: string, actor: Actor, requireOpen = true): Promise<AssistedBookingDraft> {
    const peek = await tx.findOne(AssistedBookingDraft, { where: { id: draftId }, select: ['id', 'caseId'] });
    if (!peek) throw new NotFoundException('Không tìm thấy bản nháp đặt lịch.');
    const supportCase = await tx.findOne(SupportCase, { where: { id: peek.caseId }, lock: { mode: 'pessimistic_write' } });
    const draft = await tx.findOne(AssistedBookingDraft, { where: { id: draftId }, lock: { mode: 'pessimistic_write' } });
    if (!supportCase || !draft) throw new NotFoundException('Không tìm thấy bản nháp đặt lịch.');
    if (draft.proposedBy !== actor.id) {
      throw new BusinessException(ErrorCodes.SUPPORT_CASE_NOT_OWNER, 'Chỉ người soạn bản nháp mới sửa hoặc rút được.');
    }
    if (requireOpen && draft.status !== 'PENDING') throw unavailable('Bản nháp không còn chờ khách.');
    return draft;
  }

  /** Lock order D2: customer (already held) → case → draft. Someone else's draft reads as not found. */
  private async draftForCustomer(tx: EntityManager, draftId: string, customer: Actor): Promise<AssistedBookingDraft> {
    const peek = await tx.findOne(AssistedBookingDraft, { where: { id: draftId, customerId: customer.id }, select: ['id', 'caseId'] });
    if (!peek) throw new NotFoundException('Không tìm thấy bản nháp đặt lịch.');
    await tx.findOne(SupportCase, { where: { id: peek.caseId }, lock: { mode: 'pessimistic_write' } });
    const draft = await tx.findOne(AssistedBookingDraft, { where: { id: draftId, customerId: customer.id }, lock: { mode: 'pessimistic_write' } });
    if (!draft) throw new NotFoundException('Không tìm thấy bản nháp đặt lịch.');
    return draft;
  }

  /**
   * D2/D7: an expired draft, a closed or reassigned case, or a proposer who lost the permission ends the draft. It is
   * written before anything else happens in this transaction (no booking exists yet), then the caller gets a 409.
   */
  private async endIfStale(tx: EntityManager, draft: AssistedBookingDraft, actor: Actor | null): Promise<Ended | null> {
    const now = new Date();
    let ended: Ended | null = null;
    if (draft.expiresAt.getTime() <= now.getTime()) ended = { ended: 'EXPIRED', reason: 'EXPIRED' };
    else {
      const supportCase = await tx.findOne(SupportCase, { where: { id: draft.caseId } });
      if (!supportCase || !OPEN_CASE.includes(supportCase.status)) ended = { ended: 'INVALIDATED', reason: 'CASE_CLOSED' };
      else if (supportCase.assignedManagerId !== draft.proposedBy) ended = { ended: 'INVALIDATED', reason: 'CASE_REASSIGNED' };
      else if (supportCase.customerId !== draft.customerId) ended = { ended: 'INVALIDATED', reason: 'CUSTOMER_CHANGED' };
      else if (!actor && !await hasFreshServiceManagerPermissions(tx, draft.proposedBy, ASSISTED_DRAFT_CODES, { roleDefaults: true })) {
        ended = { ended: 'INVALIDATED', reason: 'PROPOSER_REVOKED' };
      }
    }
    if (!ended) return null;
    await tx.update(AssistedBookingDraft, { id: draft.id, status: 'PENDING' }, {
      status: ended.ended, invalidatedReason: ended.ended === 'INVALIDATED' ? ended.reason : null, decidedAt: now,
      version: draft.version + 1, updatedAt: now });
    await this.auditLogService.logWithManagerStrict(tx, { actorUserId: actor?.id ?? draft.customerId,
      actorRole: actor?.role ?? Role.CUSTOMER, action: `ASSISTED_BOOKING_DRAFT_${ended.ended}`, resourceType: 'support_case',
      resourceId: draft.caseId, after: { draftId: draft.id, reason: ended.reason, version: draft.version + 1 } });
    return ended;
  }

  /** D8: a decision key is looked up across every draft; the same key with other content is a reuse. */
  private async decisionReplay(tx: EntityManager, key: string, fingerprint: string, actorId: string, kind: Receipt['kind']) {
    const earlier = await tx.findOne(AssistedBookingDraft, { where: { decisionOperationKey: key } });
    if (!earlier) return null;
    if (earlier.decidedBy !== actorId || earlier.decisionFingerprint !== fingerprint) throw reused();
    return { receipt: this.receipt(kind, earlier, earlier.decidedAt ?? earlier.updatedAt), draft: this.view(earlier, { id: actorId, role: '' }), replayed: true };
  }

  private quoteChanged(quote: AssistedQuote & { fingerprint: string }, version: number | null): never {
    throw new BusinessException(ErrorCodes.ASSISTED_DRAFT_QUOTE_CHANGED,
      'Giá hoặc phạm vi công việc đã thay đổi, vui lòng xem lại trước khi xác nhận.', { version, quote });
  }

  private async audit(tx: EntityManager, actor: Actor, action: string, draft: AssistedBookingDraft, commandId: string,
    request: AssistedRequest | null): Promise<void> {
    // D6: ids and fingerprints only, never address text, phone numbers or notes.
    const serviceIds = request ? (request.kind === 'booking' ? [request.data.serviceId] : request.data.items.map((item) => item.serviceId)) : undefined;
    await this.auditLogService.logWithManagerStrict(tx, { actorUserId: actor.id, actorRole: actor.role, action,
      resourceType: 'support_case', resourceId: draft.caseId,
      after: { draftId: draft.id, caseId: draft.caseId, customerId: draft.customerId, version: draft.version, kind: draft.kind,
        ...(serviceIds ? { serviceIds } : {}), quoteFingerprint: draft.quoteFingerprint, commandId, expiresAt: draft.expiresAt.toISOString() } });
  }

  private async addressOf(manager: EntityManager, draft: AssistedBookingDraft) {
    const addressId = (draft.request?.data as { addressId?: string } | undefined)?.addressId;
    if (!addressId) return null;
    const option = (await customerAddressOptions(manager, draft.customerId)).find((item) => item.id === addressId);
    return option ? { id: option.id, label: option.label, text: option.text, areaPaused: option.areaPaused } : null;
  }

  private view(row: AssistedBookingDraft, actor: Actor) {
    const expired = row.status === 'PENDING' && row.expiresAt.getTime() <= Date.now();
    const status = expired ? 'EXPIRED' : row.status;
    const live = status === 'PENDING';
    return {
      id: row.id, caseId: row.caseId, status, version: row.version, kind: row.kind,
      schedule: assistedDraftSchedule(row),
      request: row.request, quote: { ...row.quote, fingerprint: row.quoteFingerprint }, contextNote: row.contextNote,
      proposedBy: row.proposedBy, expiresAt: row.expiresAt.toISOString(), createdAt: row.createdAt?.toISOString?.() ?? null,
      decidedAt: row.decidedAt ? row.decidedAt.toISOString() : null, declineNote: row.declineNote,
      invalidatedReason: expired ? null : row.invalidatedReason, bookingId: row.bookingId, visitGroupId: row.visitGroupId,
      capabilities: {
        canRevise: live && row.proposedBy === actor.id, canWithdraw: live && row.proposedBy === actor.id,
        canAccept: live && row.customerId === actor.id, canDecline: live && row.customerId === actor.id,
      },
    };
  }

  private receipt(kind: Receipt['kind'], row: AssistedBookingDraft, at: Date): Receipt {
    return { kind, draftId: row.id, caseId: row.caseId, status: row.status, version: row.version,
      bookingId: row.bookingId, visitGroupId: row.visitGroupId, at: at.toISOString() };
  }

  private async finish<T extends object>(outcome: T | Ended): Promise<T> {
    if ('ended' in outcome) {
      throw unavailable(outcome.ended === 'EXPIRED' ? 'Bản nháp đã hết hạn. Vui lòng liên hệ FixHome để soạn lại.'
        : 'Bản nháp không còn hiệu lực vì hồ sơ hỗ trợ đã thay đổi. Vui lòng liên hệ FixHome.');
    }
    return outcome;
  }

  private async run<T>(work: (tx: EntityManager) => Promise<T>): Promise<T> {
    try {
      return await this.dataSource.transaction(work);
    } catch (error) {
      if (error instanceof QueryFailedError && TRANSIENT_SQLSTATES.has(String(sqlState(error)))) {
        throw new ServiceUnavailableException('Hệ thống đang bận, vui lòng thử lại với cùng mã lệnh.');
      }
      const constraint = (error as { driverError?: { constraint?: string } })?.driverError?.constraint;
      if (sqlState(error) === '23505' && (constraint === 'uq_assisted_booking_drafts_propose' || constraint === 'uq_assisted_booking_drafts_decision')) {
        throw reused();
      }
      if (sqlState(error) === '23505' && constraint === 'uq_assisted_booking_drafts_pending') {
        throw unavailable('Hồ sơ đã có một bản nháp đặt lịch đang chờ khách.');
      }
      throw error;
    }
  }
}
