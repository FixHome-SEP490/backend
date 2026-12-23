// src/modules/ai-diagnosis/ai-diagnosis.service.ts
import { Injectable, Logger, NotFoundException, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, MoreThan, Repository } from 'typeorm';
import { HttpService } from '@nestjs/axios';
import { ConfigService } from '@nestjs/config';
import { firstValueFrom, timeout } from 'rxjs';
import { AiDiagnosis } from './entities/ai-diagnosis.entity';
import { AiChatSession } from './entities/ai-chat-session.entity';
import { AiChatTurn } from './entities/ai-chat-turn.entity';
import {
  AiTurnInput,
  addDisagreement,
  addFeedback,
  disagreementFrom,
  emptySummary,
  historyFromSummary,
  mergeTurn,
  vnDaysWindowStart,
} from './ai-chat-summary';
import { AI_PAST_JOBS_LIMITS, AiPastJob, pastJobsFromBookings } from './ai-past-jobs';
import { Service } from '../services/entities/service.entity';
import { Booking } from '../bookings/entities/booking.entity';
import { ServiceOrder } from '../service-orders/entities/service-order.entity';
import { TechnicianAssignment } from '../service-orders/entities/technician-assignment.entity';
import { BookingStatus, Role, ServiceOrderStatus } from '../../shared/enums';
import { BusinessConfigService } from '../system-config/business-config.service';
import { AI_TIMEOUT_DEFAULT_MS, AI_TIMEOUT_MAX_MS, AI_TIMEOUT_MIN_MS } from './ai-config-limits';
import {
  AiFeedbackDto,
  AnalyzeDto,
  AskDto,
  AiDeviceSuggestion,
  AiRecommendedService,
  AI_MAX_IMAGES,
} from './dto/ai-contract.dto';

/**
 * Proxy in front of the AI Service.
 *
 * Three jobs, and deliberately nothing else. It forwards the request, resolves
 * the AI's catalogue codes into service ids the app can book, and tells the
 * truth when the AI is not there.
 *
 * It does not invent diagnoses. An earlier version of this file did: when the
 * AI was unreachable it produced named faults and price ranges of its own
 * ("thieu gas R32", 180k-450k) and returned them through the same field as a
 * real answer, flagged only by an `isFallback` boolean that the mobile client
 * never read. Since the GPU box is rented per demo, unreachable was the normal
 * case, so most of what anyone saw was written by that function. It is gone.
 * The business rule it was trying to honour - AI failure must never block a
 * booking - is honoured instead by answering that the assistant is unavailable
 * while leaving every booking route open.
 */
@Injectable()
export class AiDiagnosisService {
  private readonly logger = new Logger(AiDiagnosisService.name);
  private readonly aiServiceUrl: string;

  /**
   * The model's own ceiling is eight seconds; the rest is network to a rented
   * box that may be on another continent. Measured round trips are 0.3 to 2.4
   * seconds, so thirty is slack, not an expectation. The admin sets it as
   * ai.timeout_ms (PO 23/12/2026), kept between 5 and 60 seconds.
   */
  async requestTimeoutMs(): Promise<number> {
    const ms = (await this.businessConfig?.getInt('ai.timeout_ms', AI_TIMEOUT_DEFAULT_MS)) ?? AI_TIMEOUT_DEFAULT_MS;
    return Math.min(AI_TIMEOUT_MAX_MS, Math.max(AI_TIMEOUT_MIN_MS, ms));
  }

  /** code -> service id. The catalogue changes about never; a restart clears it. */
  private serviceIdByCode = new Map<string, string>();
  private serviceCacheLoadedAt = 0;
  private static readonly CACHE_TTL_MS = 5 * 60 * 1000;

  private acknowledgements: Record<string, unknown> | null = null;
  private acknowledgementsLoadedAt = 0;

  constructor(
    @InjectRepository(AiDiagnosis)
    private readonly diagnosisRepo: Repository<AiDiagnosis>,
    @InjectRepository(Service)
    private readonly serviceRepo: Repository<Service>,
    private readonly httpService: HttpService,
    private readonly configService: ConfigService,
    @Optional() @InjectRepository(AiChatSession)
    private readonly sessionRepo?: Repository<AiChatSession>,
    @Optional() @InjectRepository(AiChatTurn)
    private readonly turnRepo?: Repository<AiChatTurn>,
    @Optional() private readonly businessConfig?: BusinessConfigService,
  ) {
    const configured =
      this.configService.get<string>('AI_SERVICE_URL') || 'http://localhost:8000';
    this.aiServiceUrl = configured.replace(/\/+$/, '');
  }

  // ---------------------------------------------------------------- health

  async checkAiServiceHealth(): Promise<{
    status: string;
    available: boolean;
    detail?: Record<string, unknown>;
  }> {
    try {
      const response = await firstValueFrom(
        this.httpService.get(`${this.aiServiceUrl}/health`).pipe(timeout(5000)),
      );
      const body = response.data || {};
      const vlm = body.vlm?.attached === true;
      const detector = body.detector?.attached === true;
      return {
        status: vlm && detector ? 'connected' : 'loading',
        available: vlm && detector,
        detail: {
          vlmAttached: vlm,
          detectorAttached: detector,
          knowledgeChunks: body.knowledge?.chunks ?? null,
        },
      };
    } catch (error) {
      this.logger.warn(`AI Service health check failed: ${this.reason(error)}`);
      return { status: 'unavailable', available: false };
    }
  }

  // --------------------------------------------------------------- analyze

  /**
   * Photo and/or description in, structured advice out.
   *
   * Business rule: AI failure never blocks the booking flow, so this resolves
   * rather than throwing and the caller can always carry on.
   */
  async analyze(dto: AnalyzeDto, actor?: { id: string; role: string }): Promise<Record<string, unknown>> {
    if (dto.bookingId !== undefined) {
      if (typeof dto.bookingId !== 'string' || !dto.bookingId.trim()) {
        throw new NotFoundException('Booking not found');
      }
      if (!actor?.id || actor.role !== Role.CUSTOMER ||
          !await this.diagnosisRepo.manager.findOneBy(Booking, {
            id: dto.bookingId, customerId: actor.id,
          })) {
        throw new NotFoundException('Booking not found');
      }
    }
    const repeated = await this.repeatedTurn(dto.sessionId, dto.clientMessageId, actor);
    if (repeated) return repeated;
    const startedAt = Date.now();
    const images = (dto.images || []).slice(0, AI_MAX_IMAGES);

    let payload: Record<string, unknown>;
    try {
      payload = await this.postToAi(
        '/api/v1/diagnosis/analyze',
        {
          description: dto.description ?? '',
          images,
          sessionId: dto.sessionId,
          categoryHint: dto.categoryHint,
        },
        await this.contextFor(dto.sessionId, actor, true),
      );
    } catch (error) {
      this.logger.warn(`AI analyze unavailable: ${this.reason(error)}`);
      return this.unavailable(dto.sessionId);
    }

    const latencyMs = Date.now() - startedAt;
    const { reply, state, stateVersion } = splitState(await this.attachServiceIds(payload));
    await this.persistIfBooked(dto, reply, latencyMs);
    await this.recordTurn(actor, { text: dto.description, photoCount: images.length }, reply, dto.sessionId, state, stateVersion);
    const result = { ...reply, aiAvailable: true, latencyMs };
    await this.recordTurnRow('analyze', result, dto.clientMessageId, stateVersion, latencyMs);
    return result;
  }

  // ------------------------------------------------------------------- ask

  /** A question with no photo. Answers are prose; `answerVi` is always filled. */
  async ask(dto: AskDto, actor?: { id: string; role: string }): Promise<Record<string, unknown>> {
    try {
      const data = await this.postToAi(
        '/api/v1/chat/ask',
        { question: dto.question, sessionId: dto.sessionId, deviceType: dto.deviceType },
        await this.contextFor(dto.sessionId, actor),
      );
      const enriched = await this.attachServiceIds(data);
      await this.recordTurn(actor, { text: dto.question }, enriched, dto.sessionId);
      return { ...enriched, aiAvailable: true };
    } catch (error) {
      this.logger.warn(`AI ask unavailable: ${this.reason(error)}`);
      return this.unavailable(dto.sessionId);
    }
  }

  // ------------------------------------------------------- session history

  /**
   * POST to the AI Service, with what it may use beyond the message: the
   * conversation so far and the customer's earlier repairs, when there are any.
   *
   * An AI Service older than those fields rejects them with 422. That one case
   * is retried without them, so the two can be deployed in either order.
   */
  private async postToAi(
    path: string,
    body: Record<string, unknown>,
    context: { history?: string[]; pastJobs?: AiPastJob[]; diagnosticState?: Record<string, unknown> | null },
  ): Promise<Record<string, unknown>> {
    const waitMs = await this.requestTimeoutMs();
    const send = async (payload: Record<string, unknown>) => {
      const response = await firstValueFrom(
        this.httpService
          .post<Record<string, unknown>>(`${this.aiServiceUrl}${path}`, payload)
          .pipe(timeout(waitMs)),
      );
      return response.data || {};
    };
    const extras: Record<string, unknown> = {};
    if (context.history?.length) extras.history = context.history;
    if (context.pastJobs?.length) extras.pastJobs = context.pastJobs;
    if (context.diagnosticState) extras.diagnosticState = context.diagnosticState;
    if (!Object.keys(extras).length) return send(body);
    try {
      return await send({ ...body, ...extras });
    } catch (error) {
      const status = (error as { response?: { status?: number } })?.response?.status;
      if (status !== 422) throw error;
      return send(body);
    }
  }

  private async contextFor(
    sessionId: string | undefined,
    actor?: { id: string; role: string },
    withState = false,
  ): Promise<{ history: string[]; pastJobs: AiPastJob[]; diagnosticState?: Record<string, unknown> | null }> {
    const [row, pastJobs] = await Promise.all([this.ownSession(sessionId, actor), this.pastJobsFor(actor)]);
    const history = row ? historyFromSummary(row.summary) : [];
    return { history, pastJobs, diagnosticState: withState ? row?.diagnosticState ?? null : undefined };
  }

  /**
   * The stored session this id names, if this caller may continue it: nothing
   * for a session another customer holds, nothing when it cannot be read.
   */
  private async ownSession(
    sessionId: string | undefined,
    actor?: { id: string; role: string },
  ): Promise<AiChatSession | null> {
    const id = typeof sessionId === 'string' ? sessionId.trim() : '';
    if (!this.sessionRepo || !id || id.length > 128) return null;
    try {
      const row = await this.sessionRepo.findOneBy({ sessionId: id });
      if (!row) return null;
      const customerId = actor?.role === Role.CUSTOMER ? actor.id : null;
      if (row.customerId && row.customerId !== customerId) return null;
      return row;
    } catch (error) {
      this.logger.warn(`AI session not read: ${this.reason(error)}`);
      return null;
    }
  }

  /**
   * The reply already given to this very message (PO 01/11/2026): a retry on a
   * weak connection or a double tap must not diagnose the same words twice and
   * move the conversation on by two turns.
   */
  private async repeatedTurn(
    sessionId: string | undefined,
    clientMessageId: string | undefined,
    actor?: { id: string; role: string },
  ): Promise<Record<string, unknown> | null> {
    if (!this.turnRepo || !clientMessageId) return null;
    try {
      const where = sessionId ? { clientMessageId, sessionId } : { clientMessageId };
      const turn = await this.turnRepo.findOne({ where, order: { createdAt: 'DESC' } });
      if (!turn?.response) return null;
      if (!(await this.ownSession(turn.sessionId, actor))) return null;
      return { ...turn.response, repeated: true };
    } catch (error) {
      this.logger.warn(`AI turn lookup failed: ${this.reason(error)}`);
      return null;
    }
  }

  /** One row per answered message, for repeats and for measuring the assistant. */
  private async recordTurnRow(
    route: 'analyze' | 'ask',
    result: Record<string, unknown>,
    clientMessageId: string | undefined,
    stateVersion: number | null,
    latencyMs: number,
  ): Promise<void> {
    const sessionId = typeof result.sessionId === 'string' ? result.sessionId.trim() : '';
    if (!this.turnRepo || !sessionId || sessionId.length > 128) return;
    const info = (result.modelInfo ?? {}) as Record<string, unknown>;
    try {
      await this.turnRepo.insert({
        sessionId,
        clientMessageId: clientMessageId ?? null,
        route,
        status: typeof result.status === 'string' ? result.status.slice(0, 32) : 'ok',
        stateVersion,
        latencyMs,
        model: typeof info.vlm === 'string' ? info.vlm.slice(0, 160) : null,
        kbVersion: typeof info.knowledgeBaseVersion === 'string' ? info.knowledgeBaseVersion.slice(0, 40) : null,
        response: result,
      });
    } catch (error) {
      this.logger.warn(`AI turn not recorded: ${this.reason(error)}`);
    }
  }

  /**
   * The signed-in customer's own bookings a technician took in the last year,
   * newest first. Nobody else's, nothing for staff or a visitor, and nothing
   * when they cannot be read: like history, this only helps.
   */
  private async pastJobsFor(actor?: { id: string; role: string }): Promise<AiPastJob[]> {
    if (actor?.role !== Role.CUSTOMER || !actor.id) return [];
    try {
      const since = new Date(Date.now() - AI_PAST_JOBS_LIMITS.days * 24 * 60 * 60 * 1000);
      const rows = await this.diagnosisRepo.manager.find(Booking, {
        where: { customerId: actor.id, status: BookingStatus.MATCHED, createdAt: MoreThan(since) },
        relations: { service: true },
        order: { createdAt: 'DESC' },
        take: AI_PAST_JOBS_LIMITS.jobs,
      });
      // Whether each was repaired yet, from its service order: an accepted job
      // still ahead is told as scheduled, never as done.
      const orders = rows.length
        ? await this.diagnosisRepo.manager.find(ServiceOrder, {
          where: { bookingId: In(rows.map((r) => r.id)) },
          select: { bookingId: true, status: true, completedAt: true },
        })
        : [];
      const byBooking = new Map(orders.map((o) => [o.bookingId, o]));
      return pastJobsFromBookings(rows.map((row) => {
        const order = byBooking.get(row.id);
        return Object.assign(row, {
          order: order ? { completed: order.status === ServiceOrderStatus.COMPLETED, completedAt: order.completedAt } : null,
        });
      }));
    } catch (error) {
      this.logger.warn(`Past bookings not read for the AI: ${this.reason(error)}`);
      return [];
    }
  }


  // -------------------------------------------------------------- feedback

  /**
   * "Trả lời này chưa đúng" from the customer, kept on the session so the team
   * can read what went wrong and add it to the AI's test set. Only for a
   * session this server recorded, and never into another customer's.
   */
  async recordFeedback(
    dto: AiFeedbackDto,
    actor?: { id: string; role: string },
  ): Promise<{ recorded: true }> {
    const sessionId = dto.sessionId.trim();
    const row = this.sessionRepo ? await this.sessionRepo.findOneBy({ sessionId }) : null;
    const customerId = actor?.role === Role.CUSTOMER ? actor.id : null;
    if (!row || (row.customerId && row.customerId !== customerId)) {
      throw new NotFoundException('Conversation not found');
    }
    const summary = addFeedback(row.summary ?? emptySummary(), dto.verdict, dto.note, dto.reply);
    await this.sessionRepo!.update(row.id, { summary });
    return { recorded: true };
  }

  /**
   * How the assistant is doing, for the admin page: conversations, how many a
   * customer said were wrong, how many ended in a booking, day by day, and the
   * latest answers marked wrong with what the customer had said.
   */
  async quality(days = 7): Promise<Record<string, unknown>> {
    if (!this.sessionRepo) return { days, totals: null, perDay: [], recentWrong: [] };
    const since = vnDaysWindowStart(days);
    const wrong = `EXISTS (SELECT 1 FROM jsonb_array_elements(coalesce(s.summary->'feedback', '[]'::jsonb)) f WHERE f->>'verdict' = 'wrong')`;
    const right = `EXISTS (SELECT 1 FROM jsonb_array_elements(coalesce(s.summary->'feedback', '[]'::jsonb)) f WHERE f->>'verdict' = 'right')`;
    const [totals] = await this.sessionRepo.query(
      `SELECT count(*)::int AS "sessions",
              coalesce(sum((s.summary->>'turnCount')::int), 0)::int AS "turns",
              count(*) FILTER (WHERE s.customer_id IS NOT NULL)::int AS "signedIn",
              count(*) FILTER (WHERE ${wrong})::int AS "markedWrong",
              count(*) FILTER (WHERE ${right})::int AS "markedRight"
         FROM ai_chat_sessions s WHERE s.created_at >= $1`,
      [since],
    );
    const [booked] = await this.sessionRepo.query(
      `SELECT count(*)::int AS "bookings" FROM bookings WHERE ai_summary IS NOT NULL AND created_at >= $1`,
      [since],
    );
    // Day boundaries are Vietnam midnights, computed here rather than by the
    // database session's time zone; one row per day of the window, today last.
    const perDay = await this.sessionRepo.query(
      `SELECT to_char(d AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM-DD') AS "day",
              (SELECT count(*)::int FROM ai_chat_sessions s
                 WHERE s.created_at >= d AND s.created_at < d + interval '1 day') AS "sessions",
              (SELECT count(*)::int FROM bookings b
                 WHERE b.ai_summary IS NOT NULL AND b.created_at >= d AND b.created_at < d + interval '1 day') AS "bookings",
              (SELECT count(*)::int FROM ai_chat_sessions s
                 WHERE s.created_at >= d AND s.created_at < d + interval '1 day' AND ${wrong}) AS "markedWrong"
         FROM generate_series($1::timestamptz, $1::timestamptz + ($2::int - 1) * interval '1 day', interval '1 day') d
        ORDER BY d`,
      [since, days],
    );
    const recentWrong = await this.sessionRepo.query(
      `SELECT s.session_id AS "sessionId", f->>'at' AS "at", f->>'note' AS "note", f->>'reply' AS "reply",
              left(s.summary->>'customerText', 400) AS "customerText", s.summary->>'deviceName' AS "deviceName",
              coalesce(f->>'source', 'button') AS "source", f->>'kind' AS "kind", f->>'said' AS "said",
              coalesce(f->'rejected', '[]'::jsonb) AS "rejected",
              coalesce(s.summary->'suspectedFaults', '[]'::jsonb) AS "settledOn"
         FROM ai_chat_sessions s, jsonb_array_elements(coalesce(s.summary->'feedback', '[]'::jsonb)) f
        WHERE f->>'verdict' = 'wrong' AND s.created_at >= $1
        ORDER BY f->>'at' DESC LIMIT 20`,
      [since],
    );
    const sessions = totals?.sessions ?? 0;
    const bookings = booked?.bookings ?? 0;
    return {
      days,
      totals: {
        ...totals,
        bookings,
        bookingRate: sessions ? Math.round((1000 * bookings) / sessions) / 10 : null,
        wrongRate: sessions ? Math.round((1000 * (totals?.markedWrong ?? 0)) / sessions) / 10 : null,
      },
      perDay,
      recentWrong,
    };
  }

  // ------------------------------------------------------- session summary

  /**
   * Fold this reply into the conversation's running summary so a booking made
   * from it can tell the technician what was already established. Best effort:
   * the reply has been produced and must reach the customer whatever happens
   * here. A session first held by one signed-in customer is not written by
   * another.
   */
  private async recordTurn(
    actor: { id: string; role: string } | undefined,
    input: AiTurnInput,
    reply: Record<string, unknown>,
    requestedSessionId?: string,
    state: Record<string, unknown> | null = null,
    stateVersion: number | null = null,
  ): Promise<void> {
    const sessionId = typeof reply.sessionId === 'string' ? reply.sessionId.trim() : '';
    if (!this.sessionRepo || !sessionId || sessionId.length > 128) return;
    const customerId = actor?.role === Role.CUSTOMER ? actor.id : null;
    try {
      const existing = await this.sessionRepo.findOneBy({ sessionId });
      if (existing?.customerId && existing.customerId !== customerId) return;
      // The AI handed back a new id because it had lost the old session. The
      // conversation is the same one, so its summary carries over - otherwise
      // the next loss would have nothing to rebuild from, and a booking made
      // now would forget everything said before the restart.
      let base = existing?.summary;
      const previousId = typeof requestedSessionId === 'string' ? requestedSessionId.trim() : '';
      if (!existing && previousId && previousId !== sessionId && previousId.length <= 128) {
        const previous = await this.sessionRepo.findOneBy({ sessionId: previousId });
        if (previous && (!previous.customerId || previous.customerId === customerId)) {
          base = previous.summary;
        }
      }
      let summary = mergeTurn(base ?? emptySummary(), input, reply);
      const disagreement = disagreementFrom(reply);
      if (disagreement) summary = addDisagreement(summary, disagreement, base?.conclusion);
      if (existing) {
        await this.sessionRepo.update(existing.id, { summary, customerId: existing.customerId ?? customerId });
      } else {
        await this.sessionRepo.insert({
          sessionId, customerId, summary,
          ...(state && stateVersion ? { diagnosticState: state, stateVersion } : {}),
        });
      }
      if (existing && state && stateVersion) {
        // Only over an older version: two messages answered out of order must
        // not leave the earlier state on record.
        await this.sessionRepo
          .createQueryBuilder()
          .update(AiChatSession)
          .set({ diagnosticState: state, stateVersion })
          .where('id = :id AND state_version < :version', { id: existing.id, version: stateVersion })
          .execute();
      }
    } catch (error) {
      this.logger.warn(`AI session summary not recorded: ${this.reason(error)}`);
    }
  }

  // ------------------------------------------------------- acknowledgements

  /**
   * The "I am reading it" lines the client shows while the model thinks.
   *
   * The AI ships them grouped by situation - first photo, first text, follow up,
   * price question, before asking back, long wait - so the wait can sound like
   * it belongs to the message that caused it. Passed through untouched; the
   * client chooses the group. Cached, and backed by a local copy, because a
   * spinner with no words is a worse failure than a slightly stale sentence.
   */
  async getAcknowledgements(): Promise<Record<string, unknown>> {
    const fresh =
      Date.now() - this.acknowledgementsLoadedAt < AiDiagnosisService.CACHE_TTL_MS;
    if (this.acknowledgements && fresh) {
      return this.acknowledgements;
    }

    try {
      const response = await firstValueFrom(
        this.httpService
          .get<Record<string, unknown>>(
            `${this.aiServiceUrl}/api/v1/chat/acknowledgements`,
          )
          .pipe(timeout(5000)),
      );
      const body = response.data || {};
      if (body.situations && typeof body.situations === 'object') {
        this.acknowledgements = body;
        this.acknowledgementsLoadedAt = Date.now();
        return body;
      }
    } catch (error) {
      this.logger.warn(`AI acknowledgements unavailable: ${this.reason(error)}`);
    }

    return (
      this.acknowledgements ?? {
        version: 'local-fallback',
        situations: {
          first_text: ['Dạ em nhận được thông tin rồi ạ, anh chị chờ em xem qua một chút nhé.'],
          first_photo: ['Dạ em nhận được ảnh rồi ạ, anh chị chờ em xem qua một chút nhé.'],
          follow_up: ['Dạ vâng, em ghi nhận thêm ạ. Để em xem lại nha.'],
          price_question: ['Dạ vâng, để em tra bảng giá cho anh chị ngay ạ.'],
          general_question: ['Dạ vâng, câu này để em xem lại rồi trả lời anh chị cho kỹ ạ.'],
        },
      }
    );
  }

  // -------------------------------------------------------------- retrieval

  async findById(id: string, actor: { id: string; role: string }): Promise<AiDiagnosis> {
    // A diagnosis may contain unredacted text/images. JWT alone is not authorization.
    return this.diagnosisRepo.manager.transaction(async manager => {
      const denied = () => new NotFoundException('Diagnosis not found');
      const diagnosis = await manager.findOneBy(AiDiagnosis, { id });
      if (!diagnosis) throw denied();
      const booking = await manager.findOne(Booking, {
        where: { id: diagnosis.bookingId }, lock: { mode: 'pessimistic_write' },
      });
      if (!booking) throw denied();
      if (actor.role === Role.ADMIN || actor.role === Role.SERVICE_MANAGER) return diagnosis;
      if (actor.role === Role.CUSTOMER && booking.customerId === actor.id) return diagnosis;
      if (actor.role !== Role.TECHNICIAN || booking.status !== BookingStatus.MATCHED) throw denied();

      const order = await manager.findOne(ServiceOrder, {
        where: { bookingId: booking.id }, lock: { mode: 'pessimistic_write' },
      });
      if (!order || order.status === ServiceOrderStatus.CANCELLED ||
          !await manager.findOneBy(TechnicianAssignment, {
            serviceOrderId: order.id, technicianId: actor.id, isActive: true,
          })) throw denied();
      return diagnosis;
    });
  }

  // ---------------------------------------------------------------- private

  /**
   * The AI names services by catalogue code (AC-01, WM-02...); a booking needs
   * the row id. An unknown or switched-off code yields null rather than
   * throwing, because a missing id should cost the customer one button, not the
   * whole answer.
   *
   * A reply about several appliances (up to three, one visit) also carries
   * `devices[]`, each with its own `service`; those are resolved the same way,
   * so the app can book them together as one visit group.
   */
  private async attachServiceIds(
    payload: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const services = payload.recommendedServices as
      | AiRecommendedService[]
      | undefined;
    const devices = payload.devices as AiDeviceSuggestion[] | undefined;
    const hasServices = Array.isArray(services) && services.length > 0;
    const hasDevices = Array.isArray(devices) && devices.some((device) => device?.service);
    if (!hasServices && !hasDevices) {
      return payload;
    }

    const byCode = await this.loadServiceCodes();
    const withId = (service: AiRecommendedService) => ({
      ...service,
      serviceId: byCode.get(service.serviceCode) ?? null,
    });
    return {
      ...payload,
      ...(hasServices ? { recommendedServices: services.map(withId) } : {}),
      ...(hasDevices
        ? {
            devices: devices.map((device) =>
              device?.service ? { ...device, service: withId(device.service) } : device,
            ),
          }
        : {}),
    };
  }

  private async loadServiceCodes(): Promise<Map<string, string>> {
    const fresh =
      Date.now() - this.serviceCacheLoadedAt < AiDiagnosisService.CACHE_TTL_MS;
    if (this.serviceIdByCode.size > 0 && fresh) {
      return this.serviceIdByCode;
    }

    try {
      const rows = await this.serviceRepo.find({
        where: { isActive: true },
        select: ['id', 'code'],
      });
      const map = new Map<string, string>();
      for (const row of rows) {
        if (row.code) {
          map.set(row.code, row.id);
        }
      }
      if (map.size > 0) {
        this.serviceIdByCode = map;
        this.serviceCacheLoadedAt = Date.now();
      }
    } catch (error) {
      this.logger.warn(`Could not load the service catalogue: ${this.reason(error)}`);
    }

    return this.serviceIdByCode;
  }

  /**
   * Kept only when a booking exists to hang it on.
   *
   * The column is `booking_id uuid NOT NULL`, and the previous version filled it
   * with an all-zero uuid on every single call, so the table accumulated rows
   * belonging to no booking and referring to nothing. A diagnosis is worth
   * keeping because it briefs the technician; with no booking there is no
   * technician, and the chat itself is explicitly not persisted.
   */
  private async persistIfBooked(
    dto: AnalyzeDto,
    payload: Record<string, unknown>,
    latencyMs: number,
  ): Promise<void> {
    if (!dto.bookingId) {
      return;
    }

    try {
      const faults = (payload.suspectedFaults || []) as {
        faultCode?: string;
        nameVi?: string;
        confidence?: number;
      }[];
      const services = (payload.recommendedServices || []) as AiRecommendedService[];
      const price = (payload.priceEstimate || {}) as {
        min?: number;
        max?: number | null;
      };
      const device = payload.device as { deviceType?: string } | null;
      const modelInfo = (payload.modelInfo || {}) as Record<string, unknown>;

      await this.diagnosisRepo.save(
        this.diagnosisRepo.create({
          bookingId: dto.bookingId,
          provider: 'ai_service',
          model: String(modelInfo.vlm ?? 'unknown'),
          possibleIssues: faults.map((fault) => ({
            code: fault.faultCode,
            name: fault.nameVi,
            probability: fault.confidence,
          })),
          possibleCauses: ((payload.suggestedActionsVi || []) as string[]).map(
            (action) => ({ description: action }),
          ),
          urgency: String(payload.urgency ?? 'MEDIUM'),
          priceRangeMin: Number(price.min ?? 0),
          priceRangeMax: Number(price.max ?? 0),
          suggestedServiceId: services[0]?.serviceId ?? null,
          confidence: Number(payload.confidence ?? 0),
          latencyMs,
          rawResponse: {
            deviceType: device?.deviceType ?? null,
            sessionId: payload.sessionId ?? null,
            faultCodes: faults.map((fault) => fault.faultCode),
            serviceCodes: services.map((service) => service.serviceCode),
          },
        }),
      );
    } catch (error) {
      // Losing the audit row must not lose the customer's answer.
      this.logger.warn(`Could not persist the diagnosis: ${this.reason(error)}`);
    }
  }

  /**
   * What we say when the AI is not answering. No faults, no prices, no
   * confidence score - nothing that could be mistaken for a diagnosis. The
   * client shows `messageVi` and keeps every booking path open.
   */
  private unavailable(sessionId?: string): Record<string, unknown> {
    return {
      sessionId: sessionId ?? null,
      status: 'unavailable',
      aiAvailable: false,
      device: null,
      suspectedFaults: [],
      recommendedServices: [],
      suggestedActionsVi: [],
      priceEstimate: null,
      urgency: 'LOW',
      confidence: 0,
      isLowConfidence: true,
      clarification: null,
      messageVi:
        'Trợ lý AI đang tạm thời không kết nối được, nên em chưa chẩn đoán giúp ' +
        'anh/chị lúc này ạ. Anh/chị vẫn đặt thợ bình thường được, thợ FixHome sẽ ' +
        'kiểm tra trực tiếp và báo giá trước khi sửa.',
      answerVi:
        'Trợ lý AI đang tạm thời không kết nối được ạ. Anh/chị vẫn đặt thợ bình ' +
        'thường được, thợ FixHome sẽ kiểm tra trực tiếp và báo giá trước khi sửa.',
      citations: [],
      disclaimerVi:
        'Đây là gợi ý sơ bộ, kết luận cuối cùng thuộc về kỹ thuật viên kiểm tra trực tiếp.',
    };
  }

  private reason(error: unknown): string {
    if (error && typeof error === 'object' && 'message' in error) {
      return String((error as { message: unknown }).message);
    }
    return String(error);
  }
}

/**
 * The AI Service's reply split three ways: the whole diagnostic state and its
 * version, kept here and sent back next turn, and the reply for the client,
 * which carries only the state's `canonical` part. The `engine` part is the AI
 * Service's own record and goes to nobody else.
 */
export function splitState(payload: Record<string, unknown>): {
  reply: Record<string, unknown>;
  state: Record<string, unknown> | null;
  stateVersion: number | null;
} {
  const { diagnosticState, stateVersion, ...rest } = payload as Record<string, unknown> & {
    diagnosticState?: unknown;
    stateVersion?: unknown;
  };
  const state =
    diagnosticState && typeof diagnosticState === 'object' && !Array.isArray(diagnosticState)
      ? (diagnosticState as Record<string, unknown>)
      : null;
  const version =
    typeof stateVersion === 'number' && Number.isInteger(stateVersion) && stateVersion > 0 ? stateVersion : null;
  if (!state || !version) return { reply: rest, state: null, stateVersion: null };
  const canonical = state.canonical && typeof state.canonical === 'object' ? state.canonical : null;
  return { reply: { ...rest, diagnosticState: canonical, stateVersion: version }, state, stateVersion: version };
}
