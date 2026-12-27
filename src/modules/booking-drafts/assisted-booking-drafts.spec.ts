import 'reflect-metadata';
import { describe, expect, it, vi } from 'vitest';
import { PERMISSION_KEY } from '../../common/decorators';
import { ROLES_KEY } from '../../common/decorators/roles.decorator';
import { Role, ServicePricingMode, SupportCaseStatus } from '../../shared/enums';
import { vnDate } from '../bookings/booking-slots';
import { Booking } from '../bookings/entities/booking.entity';
import { Notification } from '../notifications/entities/notification.entity';
import { Service } from '../services/entities/service.entity';
import { SupportCase } from '../support-cases/entities/support-case.entity';
import { Address } from '../users/entities/address.entity';
import { User } from '../users/entities/user.entity';
import { quoteFingerprint, quoteOfBookings } from './assisted-booking-quote';
import { parseAssistedRequest } from './assisted-booking-request';
import { AssistedBookingDraftsController, MyAssistedBookingDraftsController } from './assisted-booking-drafts.controller';
import { ASSISTED_DRAFT_CODES, ASSISTED_DRAFT_TTL_MS, AssistedBookingDraftsService } from './assisted-booking-drafts.service';
import { assistedDraftSummary } from './assisted-draft-summary';
import { invalidateAssistedDraftsForCase } from './assisted-draft-closure';
import { BookingDraftsController } from './booking-drafts.controller';
import { AssistedBookingDraft } from './entities/assisted-booking-draft.entity';

type Row = Record<string, any>;

const SM = { id: '11111111-1111-4111-8111-111111111111', role: Role.SERVICE_MANAGER };
const OTHER_SM = { id: '22222222-2222-4222-8222-222222222222', role: Role.SERVICE_MANAGER };
const CUSTOMER = { id: '33333333-3333-4333-8333-333333333333', role: Role.CUSTOMER };
const CASE_ID = '44444444-4444-4444-8444-444444444444';
const ADDRESS_ID = '55555555-5555-4555-8555-555555555555';
const SERVICE_ID = '66666666-6666-4666-8666-666666666666';
const uuid = (n: number) => `${String(n).padStart(8, '0')}-0000-4000-8000-000000000000`;
const futureDate = () => vnDate(new Date(Date.now() + 3 * 24 * 3600_000));
const request = (extra: Row = {}) => ({ kind: 'booking', data: {
  serviceId: SERVICE_ID, addressId: ADDRESS_ID, mode: 'scheduled', date: futureDate(), slot: 'morning', quantity: 2, ...extra } });

const urgent = (extra: Row = {}) => ({ kind: 'booking', data: { serviceId: SERVICE_ID, addressId: ADDRESS_ID, mode: 'urgent', quantity: 2, ...extra } });

const matches = (row: Row, where: Row = {}) => Object.entries(where).every(([key, value]) => {
  if (value && typeof value === 'object' && '_type' in value) {
    if (value._type === 'lessThanOrEqual') return row[key] <= value._value;
    return true;
  }
  return row[key] === value;
});

function harness(options: { overrides?: Row | null; fixedPrice?: string; assigned?: string | null; caseStatus?: string; category?: string | null; caseType?: string; caseScope?: string | null; roleGrant?: boolean } = {}) {
  const store = new Map<unknown, Row[]>();
  const rows = (entity: unknown) => { if (!store.has(entity)) store.set(entity, []); return store.get(entity)!; };
  rows(SupportCase).push({ id: CASE_ID, status: options.caseStatus ?? SupportCaseStatus.IN_REVIEW, customerId: CUSTOMER.id,
    assignedManagerId: options.assigned === undefined ? SM.id : options.assigned, caseType: options.caseType ?? 'other',
    caseScope: options.caseScope !== undefined ? options.caseScope : options.category === null ? null : 'general',
    supportCategory: options.category === undefined ? 'booking_help' : options.category, workflowVersion: 3 });
  rows(User).push({ id: CUSTOMER.id, role: Role.CUSTOMER, isActive: true, status: 'active', bookingSuspendedUntil: null, fullName: 'Khách' },
    { id: SM.id, role: Role.SERVICE_MANAGER, isActive: true, status: 'active', fullName: 'Quản lý dịch vụ' });
  rows(Address).push({ id: ADDRESS_ID, userId: CUSTOMER.id, label: 'Nhà', line1: 'Số 1', ward: 'P', district: 'Q', province: 'T', isDefault: true });
  const service = { id: SERVICE_ID, code: 'LEGACY-TEST', name: 'Sửa ống nước', isActive: true,
    pricingMode: ServicePricingMode.FIXED_PRICE, fixedPrice: options.fixedPrice ?? '199000.00', scopeDescription: 'Thay một vòi', description: null };
  rows(Service).push(service);
  const overrides = options.overrides === undefined ? {} : options.overrides;
  const sql: string[] = [];
  let seq = 100;
  const tx: Row = {
    queryRunner: { isTransactionActive: true },
    query: vi.fn(async (text: string, params: unknown[] = []) => {
      sql.push(text);
      if (/FROM users WHERE id = \$1 AND is_active/.test(text)) {
        const user = rows(User).find((item) => item.id === params[0] && item.isActive && item.status === 'active');
        return user ? [{ role: user.role }] : [];
      }
      if (/FROM user_scopes/.test(text)) return overrides === null ? [] : [{ overrides }];
      if (/FROM roles r JOIN role_permissions/.test(text)) {
        return [...(options.roleGrant === false ? [] : ['booking:draft_assist']), 'booking:read_all', 'support:read_all', 'support:resolve'].map((code) => ({ code }));
      }
      if (/SELECT id FROM users WHERE id = \$1 FOR UPDATE/.test(text)) return [{ id: params[0] }];
      if (/COUNT\(DISTINCT/.test(text)) return [{ pending: 0 }];
      throw new Error(`unexpected SQL ${text}`);
    }),
    findOne: vi.fn(async (entity: unknown, opts: Row = {}) => rows(entity).find((row) => matches(row, opts.where)) ?? null),
    find: vi.fn(async (entity: unknown, opts: Row = {}) => rows(entity).filter((row) => matches(row, opts.where))),
    findAndCount: vi.fn(async (entity: unknown, opts: Row = {}) => {
      const found = rows(entity).filter((row) => matches(row, opts.where));
      return [found, found.length];
    }),
    count: vi.fn(async (entity: unknown, opts: Row = {}) => rows(entity).filter((row) => matches(row, opts.where)).length),
    create: vi.fn((_entity: unknown, value: Row) => ({ ...value })),
    save: vi.fn(async (entity: unknown, value: Row) => {
      const list = rows(entity);
      if (!value.id) value.id = uuid(++seq);
      const index = list.findIndex((row) => row.id === value.id);
      if (index >= 0) list[index] = { ...value }; else list.push({ ...value });
      return { ...value };
    }),
    update: vi.fn(async (entity: unknown, where: Row, patch: Row) => {
      let affected = 0;
      for (const row of rows(entity).filter((item) => matches(item, where))) {
        for (const [key, value] of Object.entries(patch)) row[key] = typeof value === 'function' ? row[key] + 1 : value;
        affected += 1;
      }
      return { affected };
    }),
    insert: vi.fn(async (entity: unknown, value: Row) => { rows(entity).push(value); }),
  };
  const dataSource = { transaction: vi.fn(async (work: (manager: unknown) => unknown) => work(tx)), manager: tx };
  const createdBooking = (dto: Row): Row => ({ id: uuid(900), serviceId: dto.serviceId, serviceNameSnapshot: service.name,
    pricingModeSnapshot: service.pricingMode, fixedUnitPriceSnapshot: service.fixedPrice, quantity: dto.quantity ?? 1,
    scopeSnapshot: service.scopeDescription, catalogV2PricingSnapshot: null });
  const bookings = { create: vi.fn(async (dto: Row, _customer?: unknown, _group?: unknown) => createdBooking(dto)) };
  const visitGroups = { contact: vi.fn(async () => ({ enabled: false, deviceLimit: 5, hotline: null })), create: vi.fn() };
  const audits: Row[] = [];
  const audit = { logWithManagerStrict: vi.fn(async (_tx: unknown, entry: Row) => { audits.push(entry); }) };
  const chat = {
    appendDraftMessage: vi.fn(async (_tx: unknown, draft: Row, senderId: string, content: string) => ({ caseId: draft.caseId, assistedDraftId: draft.id, senderId, content })),
    publishDraftMessage: vi.fn(async () => undefined), publishDraftChange: vi.fn(),
  };
  const svc = new AssistedBookingDraftsService(dataSource as never, bookings as never, visitGroups as never, audit as never, chat as never);
  return { svc, chat, tx, rows, sql, bookings, audits, service };
}

async function previewAndPropose(h: ReturnType<typeof harness>, commandId = uuid(1), body = request()) {
  const preview = await h.svc.preview({ caseId: CASE_ID, request: body }, SM);
  return h.svc.propose({ caseId: CASE_ID, request: body, commandId, expectedQuoteFingerprint: preview.quote.fingerprint }, SM);
}

describe('D2 assisted request allow-list (DECISIONS_R4 D1)', () => {
  it('accepts a scheduled booking and refuses uploads, AI sessions, free windows and links', () => {
    expect(parseAssistedRequest(request()).kind).toBe('booking');
    for (const extra of [{ photoUploadIds: [uuid(1)] }, { mediaUrls: ['x'] }, { aiSessionId: 'abc' }, { aiDiagnosisId: uuid(2) },
      { preferredStartAt: '2030-01-01T00:00:00Z' }, { mode: 'urgent' }, { mode: 'later' }, { description: 'xem https://evil.example' }, { customerNote: 'a\u0007b' }, { inspectionFeeConsent: { policyVersion: 'IF1-50000' } },
      { guaranteeConsent: { policyVersion: 'BG1-50000-9000' } }]) {
      expect(() => parseAssistedRequest(request(extra))).toThrow();
    }
    expect(() => parseAssistedRequest({ kind: 'visit_group', data: { addressId: ADDRESS_ID, mode: 'scheduled', date: futureDate(),
      slot: 'morning', items: [{ serviceId: SERVICE_ID, photoUploadIds: [uuid(3)] }] } })).toThrow();
  });

  it('SM-01: "Tới ngay" carries no date and no session, for one device or several; a schedule still needs both', () => {
    expect(parseAssistedRequest(urgent()).data).toMatchObject({ mode: 'urgent' });
    expect(parseAssistedRequest({ kind: 'visit_group', data: { addressId: ADDRESS_ID, mode: 'urgent', items: [{ serviceId: SERVICE_ID }] } }).data).toMatchObject({ mode: 'urgent' });
    for (const extra of [{ date: futureDate() }, { slot: 'morning' }, { date: null }]) expect(() => parseAssistedRequest(urgent(extra))).toThrow('không kèm ngày và buổi');
    for (const missing of ['date', 'slot', 'mode']) {
      const body = request();
      delete (body.data as Row)[missing];
      expect(() => parseAssistedRequest(body)).toThrow();
    }
  });

  it('SM-02: only the customer adds photos, by upload id; public links stay refused', () => {
    expect(() => parseAssistedRequest(request({ photoUploadIds: [uuid(1)] }))).toThrow();
    expect(parseAssistedRequest(request({ photoUploadIds: [uuid(1)] }), 'customer').data).toMatchObject({ photoUploadIds: [uuid(1)] });
    expect(() => parseAssistedRequest(request({ mediaUrls: ['x'] }), 'customer')).toThrow();
    expect(() => parseAssistedRequest(request({ guaranteeConsent: { policyVersion: 'BG1-50000-9000' } }), 'customer')).toThrow();
  });
});

describe('D2 quote fingerprint (DECISIONS_R4 D3)', () => {
  it('matches the stored booking snapshot regardless of line order and of numeric strings', () => {
    const lines = [
      { serviceId: 'a', serviceName: 'A', pricingMode: 'fixed_price', unitPriceVnd: 199000, quantity: 2, variantCode: null, scope: 'x' },
      { serviceId: 'b', serviceName: 'B', pricingMode: 'inspection_required', unitPriceVnd: null, quantity: 1, variantCode: null, scope: null },
    ];
    const stored = quoteOfBookings([
      { serviceId: 'b', pricingModeSnapshot: 'inspection_required', fixedUnitPriceSnapshot: null, quantity: 1, scopeSnapshot: null },
      { serviceId: 'a', pricingModeSnapshot: 'fixed_price', fixedUnitPriceSnapshot: '199000.00', quantity: 2, scopeSnapshot: 'x' },
    ] as unknown as Booking[]);
    expect(quoteFingerprint(stored)).toBe(quoteFingerprint(lines));
    expect(quoteFingerprint([{ ...lines[0], unitPriceVnd: 209000 }, lines[1]])).not.toBe(quoteFingerprint(lines));
  });
});

describe('D2 service manager prepares a draft', () => {
  it('stores a pending draft, notifies the customer and writes no booking', async () => {
    const h = harness();
    const result = await previewAndPropose(h);
    expect(result.replayed).toBe(false);
    expect(result.receipt).toMatchObject({ kind: 'ASSISTED_DRAFT_PROPOSED', status: 'PENDING', version: 1, bookingId: null });
    expect(h.bookings.create).not.toHaveBeenCalled();
    expect(h.rows(Booking)).toHaveLength(0);
    expect(h.rows(Notification)[0]).toMatchObject({ userId: CUSTOMER.id, type: 'ASSISTED_BOOKING_DRAFT_PROPOSED', referenceId: CASE_ID });
    const audit = h.audits.find((entry) => entry.action === 'ASSISTED_BOOKING_DRAFT_PROPOSED')!;
    expect(JSON.stringify(audit.after)).not.toMatch(/Số 1|Nhà/);
    const draft = h.rows(AssistedBookingDraft)[0];
    expect(draft.expiresAt.getTime()).toBeLessThanOrEqual(Date.now() + 48 * 3600_000 + 1000);
    expect(draft.quote.lines[0]).toMatchObject({ unitPriceVnd: 199000, quantity: 2, pricingMode: ServicePricingMode.FIXED_PRICE });
  });

  it.each([null, 'other', 'account_login', 'booking_help'])('request 27/12: an open case of category %s, with or without an order, can prepare a draft', async (category) => {
    const h = harness({ category });
    expect((await h.svc.context(CASE_ID, SM)).addresses).toHaveLength(1);
    expect((await previewAndPropose(h)).receipt.status).toBe('PENDING');
  });

  it.each([{ caseScope: 'historical_appeal' }, { caseType: 'technician_delay', category: null }])('a case without a customer chat cannot carry a draft: %o', async (options) => {
    await expect(harness(options).svc.context(CASE_ID, SM)).rejects.toMatchObject({ response: { code: 'SUPPORT_ACTION_UNAVAILABLE' } });
  });

  it('sends the draft as one chat message in the same transaction and publishes it once, not on a replay', async () => {
    const h = harness();
    const first = await previewAndPropose(h);
    await previewAndPropose(h);
    expect(h.chat.appendDraftMessage).toHaveBeenCalledTimes(1);
    expect(h.chat.appendDraftMessage.mock.calls[0][0]).toBe(h.tx);
    expect(h.chat.appendDraftMessage.mock.calls[0][1]).toMatchObject({ id: first.receipt.draftId, caseId: CASE_ID });
    expect(h.chat.publishDraftMessage).toHaveBeenCalledTimes(1);
  });

  it('replays the same command and refuses the same command with another payload', async () => {
    const h = harness();
    const first = await previewAndPropose(h);
    const again = await previewAndPropose(h);
    expect(again.replayed).toBe(true);
    expect(again.receipt.draftId).toBe(first.receipt.draftId);
    await expect(previewAndPropose(h, uuid(1), request({ quantity: 3 }))).rejects.toMatchObject({ response: { code: 'SUPPORT_COMMAND_REUSED' } });
  });

  it('is a role default, also for an account without its own settings; an admin can switch it off', async () => {
    for (const overrides of [{}, null]) {
      expect((await harness({ overrides }).svc.preview({ caseId: CASE_ID, request: request() }, SM)).quote.lines).toHaveLength(1);
    }
    for (const options of [{ overrides: { 'booking:draft_assist': false } }, { roleGrant: false }]) {
      await expect(harness(options).svc.preview({ caseId: CASE_ID, request: request() }, SM)).rejects.toMatchObject({ response: { code: 'RBAC_FORBIDDEN' } });
    }
    expect([...ASSISTED_DRAFT_CODES]).toEqual(['booking:draft_assist', 'booking:read_all', 'support:read_all', 'support:resolve']);
  });

  it('only the service manager in charge, on an open case', async () => {
    await expect(harness({ assigned: OTHER_SM.id }).svc.preview({ caseId: CASE_ID, request: request() }, SM))
      .rejects.toMatchObject({ response: { code: 'SUPPORT_CASE_NOT_OWNER' } });
    await expect(harness({ caseStatus: SupportCaseStatus.RESOLVED }).svc.preview({ caseId: CASE_ID, request: request() }, SM))
      .rejects.toMatchObject({ response: { code: 'SUPPORT_ACTION_UNAVAILABLE' } });
  });

  it('refuses an address that is not the customer\'s and a second pending draft', async () => {
    const h = harness();
    await expect(h.svc.preview({ caseId: CASE_ID, request: request({ addressId: uuid(77) }) }, SM))
      .rejects.toMatchObject({ response: { code: 'OWNERSHIP_DENIED' } });
    await previewAndPropose(h);
    await expect(previewAndPropose(h, uuid(2))).rejects.toMatchObject({ response: { code: 'SUPPORT_ACTION_UNAVAILABLE' } });
  });

  it('refuses a propose whose quote changed after the preview', async () => {
    const h = harness();
    const preview = await h.svc.preview({ caseId: CASE_ID, request: request() }, SM);
    h.service.fixedPrice = '209000.00';
    await expect(h.svc.propose({ caseId: CASE_ID, request: request(), commandId: uuid(1), expectedQuoteFingerprint: preview.quote.fingerprint }, SM))
      .rejects.toMatchObject({ response: { code: 'ASSISTED_DRAFT_QUOTE_CHANGED' } });
    expect(h.rows(AssistedBookingDraft)).toHaveLength(0);
  });
});

describe('D2 customer decides', () => {
  it('accept creates the booking as the customer and replays the same key', async () => {
    const h = harness();
    const proposed = await previewAndPropose(h);
    const fingerprint = h.rows(AssistedBookingDraft)[0].quoteFingerprint;
    const start = h.sql.length;
    const accepted = await h.svc.accept(proposed.receipt.draftId, { operationKey: uuid(5), expectedVersion: 1, quoteFingerprint: fingerprint }, CUSTOMER);
    expect(accepted.receipt).toMatchObject({ kind: 'ASSISTED_DRAFT_ACCEPTED', status: 'ACCEPTED', bookingId: uuid(900) });
    expect(h.bookings.create).toHaveBeenCalledTimes(1);
    expect(h.bookings.create.mock.calls[0][1]).toBe(CUSTOMER);
    // D2 lock order: the customer row first, then the proposer's user_scopes.
    const acceptSql = h.sql.slice(start);
    expect(acceptSql.findIndex((text) => /FROM users WHERE id = \$1 FOR UPDATE/.test(text)))
      .toBeLessThan(acceptSql.findIndex((text) => /FROM user_scopes/.test(text)));
    const replay = await h.svc.accept(proposed.receipt.draftId, { operationKey: uuid(5), expectedVersion: 1, quoteFingerprint: fingerprint }, CUSTOMER);
    expect(replay.replayed).toBe(true);
    expect(replay.receipt.bookingId).toBe(uuid(900));
    expect(h.bookings.create).toHaveBeenCalledTimes(1);
    await expect(h.svc.accept(proposed.receipt.draftId, { operationKey: uuid(5), expectedVersion: 2, quoteFingerprint: fingerprint }, CUSTOMER))
      .rejects.toMatchObject({ response: { code: 'SUPPORT_COMMAND_REUSED' } });
  });

  it('request 27/12: the customer edits, sees the new price, and only the accept books the edited content, once', async () => {
    const h = harness();
    const proposed = await previewAndPropose(h);
    const id = proposed.receipt.draftId;
    const edited = request({ quantity: 3, slot: 'afternoon', description: 'Vòi bếp rỉ nước' });
    const priced = await h.svc.previewMine(id, { request: edited }, CUSTOMER);
    expect(priced.quote.lines[0].quantity).toBe(3);
    expect(h.bookings.create).not.toHaveBeenCalled();
    const body = { operationKey: uuid(20), expectedVersion: 1, quoteFingerprint: priced.quote.fingerprint, request: edited };
    const accepted = await h.svc.accept(id, body, CUSTOMER);
    expect(h.bookings.create.mock.calls[0][0]).toMatchObject({ quantity: 3, slot: 'afternoon', description: 'Vòi bếp rỉ nước' });
    expect(accepted.draft).toMatchObject({ status: 'ACCEPTED', schedule: { slot: 'afternoon' }, quote: { fingerprint: priced.quote.fingerprint } });
    expect((await h.svc.accept(id, body, CUSTOMER)).replayed).toBe(true);
    await expect(h.svc.accept(id, { ...body, operationKey: uuid(21) }, CUSTOMER)).rejects.toMatchObject({ response: { code: 'SUPPORT_ACTION_UNAVAILABLE' } });
    expect(h.bookings.create).toHaveBeenCalledTimes(1);
    expect(h.chat.publishDraftChange).toHaveBeenCalledTimes(1);
    expect(h.audits.at(-1)!.after.editedByCustomer).toBe(true);
  });

  it('SM-01: "Tới ngay" goes through propose, revise, the chat card, preview and accept without a date', async () => {
    const h = harness();
    const proposed = await previewAndPropose(h, uuid(1), urgent() as never);
    const id = proposed.receipt.draftId;
    const none = { mode: 'urgent', date: null, slot: null };
    expect(proposed.draft.schedule).toEqual(none);
    expect(assistedDraftSummary(h.rows(AssistedBookingDraft)[0] as never).schedule).toEqual(none);
    expect(h.rows(AssistedBookingDraft)[0].expiresAt.getTime()).toBeGreaterThan(Date.now() + ASSISTED_DRAFT_TTL_MS - 60_000);
    const fingerprint = proposed.draft.quote.fingerprint;
    // Schedule → now → schedule: each is a new version the customer has to review.
    const scheduled = await h.svc.revise(id, { commandId: uuid(2), expectedVersion: 1, request: request(), expectedQuoteFingerprint: fingerprint }, SM);
    expect(scheduled.draft).toMatchObject({ version: 2, schedule: { mode: 'scheduled', slot: 'morning' } });
    const back = await h.svc.revise(id, { commandId: uuid(3), expectedVersion: 2, request: urgent(), expectedQuoteFingerprint: fingerprint }, SM);
    expect(back.draft).toMatchObject({ version: 3, schedule: none });
    expect((await h.svc.mineDetail(id, CUSTOMER))).toMatchObject({ schedule: none, quoteChanged: false, availability: { slotValid: true } });
    expect((await h.svc.previewMine(id, { request: urgent() }, CUSTOMER)).availability.slotValid).toBe(true);
    expect(h.bookings.create).not.toHaveBeenCalled();
    await expect(h.svc.accept(id, { operationKey: uuid(4), expectedVersion: 1, quoteFingerprint: fingerprint }, CUSTOMER))
      .rejects.toMatchObject({ response: { code: 'SUPPORT_CASE_VERSION_CHANGED' } });
    await h.svc.accept(id, { operationKey: uuid(5), expectedVersion: 3, quoteFingerprint: fingerprint }, CUSTOMER);
    expect(h.bookings.create).toHaveBeenCalledTimes(1);
    expect(h.bookings.create.mock.calls[0][0]).toMatchObject({ mode: 'urgent' });
    expect(h.bookings.create.mock.calls[0][0].date).toBeUndefined();
  });

  it('SM-02: the customer switches to "Tới ngay" and adds a photo; the booking gets it, the draft the manager reads does not', async () => {
    const h = harness();
    const id = (await previewAndPropose(h)).receipt.draftId;
    const edited = urgent({ photoUploadIds: [uuid(40)] });
    const priced = await h.svc.previewMine(id, { request: edited }, CUSTOMER);
    const body = { operationKey: uuid(23), expectedVersion: 1, quoteFingerprint: priced.quote.fingerprint, request: edited };
    const accepted = await h.svc.accept(id, body, CUSTOMER);
    expect(h.bookings.create.mock.calls[0][0]).toMatchObject({ mode: 'urgent', photoUploadIds: [uuid(40)] });
    expect(accepted.draft.schedule).toEqual({ mode: 'urgent', date: null, slot: null });
    expect(JSON.stringify(h.rows(AssistedBookingDraft)[0].request)).not.toContain(uuid(40));
    expect((await h.svc.accept(id, body, CUSTOMER)).replayed).toBe(true);
    expect(h.bookings.create).toHaveBeenCalledTimes(1);
  });

  it('request 27/12: an edit cannot switch the service, use another address or touch someone else\'s draft', async () => {
    const h = harness();
    const id = (await previewAndPropose(h)).receipt.draftId;
    await expect(h.svc.previewMine(id, { request: request({ serviceId: uuid(70) }) }, CUSTOMER)).rejects.toThrow('Không đổi được dịch vụ');
    await expect(h.svc.accept(id, { operationKey: uuid(22), expectedVersion: 1, quoteFingerprint: 'f'.repeat(64), request: request({ serviceId: uuid(70) }) }, CUSTOMER))
      .rejects.toThrow('Không đổi được dịch vụ');
    await expect(h.svc.previewMine(id, { request: request({ addressId: uuid(77) }) }, CUSTOMER)).rejects.toMatchObject({ response: { code: 'OWNERSHIP_DENIED' } });
    await expect(h.svc.previewMine(id, { request: request() }, { id: uuid(55), role: Role.CUSTOMER })).rejects.toThrow('Không tìm thấy');
    expect(h.bookings.create).not.toHaveBeenCalled();
  });

  it('a price change between propose and accept throws the current quote (the transaction rolls back)', async () => {
    const h = harness();
    const proposed = await previewAndPropose(h);
    const fingerprint = h.rows(AssistedBookingDraft)[0].quoteFingerprint;
    h.service.fixedPrice = '249000.00';
    await expect(h.svc.accept(proposed.receipt.draftId, { operationKey: uuid(6), expectedVersion: 1, quoteFingerprint: fingerprint }, CUSTOMER))
      .rejects.toMatchObject({ response: { code: 'ASSISTED_DRAFT_QUOTE_CHANGED' } });
  });

  it('a proposer who lost the permission invalidates the draft instead of booking', async () => {
    const h = harness();
    const proposed = await previewAndPropose(h);
    const draft = h.rows(AssistedBookingDraft)[0];
    const scopes = h.tx.query.getMockImplementation()!;
    h.tx.query.mockImplementation(async (text: string, params: unknown[]) => (/FROM user_scopes/.test(text) ? [{ overrides: { 'booking:draft_assist': false } }] : scopes(text, params)));
    await expect(h.svc.accept(proposed.receipt.draftId, { operationKey: uuid(7), expectedVersion: 1, quoteFingerprint: draft.quoteFingerprint }, CUSTOMER))
      .rejects.toMatchObject({ response: { code: 'SUPPORT_ACTION_UNAVAILABLE' } });
    expect(draft).toMatchObject({ status: 'INVALIDATED', invalidatedReason: 'PROPOSER_REVOKED' });
    expect(h.bookings.create).not.toHaveBeenCalled();
  });

  it('an expired draft is marked EXPIRED and books nothing', async () => {
    const h = harness();
    const proposed = await previewAndPropose(h);
    const draft = h.rows(AssistedBookingDraft)[0];
    draft.expiresAt = new Date(Date.now() - 1000);
    await expect(h.svc.accept(proposed.receipt.draftId, { operationKey: uuid(8), expectedVersion: 1, quoteFingerprint: draft.quoteFingerprint }, CUSTOMER))
      .rejects.toMatchObject({ response: { code: 'SUPPORT_ACTION_UNAVAILABLE' } });
    expect(draft.status).toBe('EXPIRED');
    expect(h.bookings.create).not.toHaveBeenCalled();
  });

  it('another customer cannot see or accept the draft; decline records the note without booking', async () => {
    const h = harness();
    const proposed = await previewAndPropose(h);
    const stranger = { id: uuid(55), role: Role.CUSTOMER };
    await expect(h.svc.mineDetail(proposed.receipt.draftId, stranger)).rejects.toThrow('Không tìm thấy');
    const declined = await h.svc.decline(proposed.receipt.draftId, { operationKey: uuid(9), expectedVersion: 1, note: 'Tôi đổi ý' }, CUSTOMER);
    expect(declined.receipt.status).toBe('DECLINED');
    expect(h.bookings.create).not.toHaveBeenCalled();
    await expect(h.svc.accept(proposed.receipt.draftId, { operationKey: uuid(10), expectedVersion: 2, quoteFingerprint: 'f'.repeat(64) }, CUSTOMER))
      .rejects.toMatchObject({ response: { code: 'SUPPORT_ACTION_UNAVAILABLE' } });
  });

  it('lists the customer\'s own drafts, optionally for one case only', async () => {
    const h = harness();
    await previewAndPropose(h);
    expect((await h.svc.mine({ caseId: CASE_ID }, CUSTOMER)).data).toHaveLength(1);
    expect((await h.svc.mine({ caseId: uuid(88) }, CUSTOMER)).data).toHaveLength(0);
    expect((await h.svc.mine({ caseId: CASE_ID }, { id: uuid(55), role: Role.CUSTOMER })).data).toHaveLength(0);
    expect(h.tx.findAndCount.mock.calls.at(-1)[1].where).toEqual({ customerId: uuid(55), caseId: CASE_ID });
  });

  it('closing the case invalidates pending drafts only', async () => {
    const h = harness();
    await previewAndPropose(h);
    await invalidateAssistedDraftsForCase(h.tx as never, CASE_ID);
    expect(h.rows(AssistedBookingDraft)[0]).toMatchObject({ status: 'INVALIDATED', invalidatedReason: 'CASE_CLOSED', version: 2 });
    h.tx.update.mockClear();
    await invalidateAssistedDraftsForCase(h.tx as never, CASE_ID);
    expect(h.tx.update).not.toHaveBeenCalled();
  });
});

describe('D2 transport', () => {
  it('keeps the personal draft controller customer-only and splits staff and customer routes', () => {
    expect(Reflect.getMetadata(ROLES_KEY, BookingDraftsController)).toEqual([Role.CUSTOMER]);
    expect(Reflect.getMetadata(ROLES_KEY, AssistedBookingDraftsController)).toEqual([Role.SERVICE_MANAGER]);
    expect(Reflect.getMetadata(PERMISSION_KEY, AssistedBookingDraftsController)).toEqual(['booking:draft_assist']);
    expect(Reflect.getMetadata(ROLES_KEY, MyAssistedBookingDraftsController)).toEqual([Role.CUSTOMER]);
    expect(Reflect.getMetadata('path', MyAssistedBookingDraftsController)).toBe('assisted-booking-drafts/mine');
  });
});
