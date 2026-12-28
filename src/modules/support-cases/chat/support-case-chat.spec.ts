import 'reflect-metadata';
import { assistedDraftSummary } from '../../booking-drafts/assisted-draft-summary';
import { NotFoundException, ValidationPipe } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import { ROLES_KEY } from '../../../common/decorators/roles.decorator';
import { PERMISSION_KEY } from '../../../common/decorators/require-permission.decorator';
import { Role, SupportCaseStatus, SupportCaseType } from '../../../shared/enums';
import { SendSupportChatMessageDto } from '../dto/support-case-chat.dto';
import { SupportCase } from '../entities/support-case.entity';
import { SupportCaseChatRead } from '../entities/support-case-chat-read.entity';
import { SupportCaseMessage } from '../entities/support-case-message.entity';
import { SupportCaseChatController } from './support-case-chat.controller';
import { partyChannelFor, supportChatChannels, supportChatReadOnlyReason } from './support-case-chat.policy';
import { SupportCaseChatService, supportChatNotice, toMessageView } from './support-case-chat.service';
import { MOVE_READ_CURSOR_SQL, unreadAfterCursor } from './read-cursor';

// NOT RUN in this change (static checks only); written to be run by CI.

const CASE_ID = '33333333-3333-4333-8333-333333333333';
const CUSTOMER = { id: 'customer-1', role: Role.CUSTOMER };
const TECH_OLD = { id: 'tech-old', role: Role.TECHNICIAN };
const TECH_NEW = { id: 'tech-new', role: Role.TECHNICIAN };
const SM = { id: 'manager-1', role: Role.SERVICE_MANAGER };
const OTHER_SM = { id: 'manager-2', role: Role.SERVICE_MANAGER };
const ADMIN = { id: 'admin-1', role: Role.ADMIN };
const STRANGER = { id: 'customer-9', role: Role.CUSTOMER };

const openCase = (overrides: Partial<SupportCase> = {}): SupportCase => ({
  id: CASE_ID,
  status: SupportCaseStatus.IN_REVIEW,
  caseType: SupportCaseType.QUALITY,
  customerId: CUSTOMER.id,
  technicianId: TECH_OLD.id,
  assignedManagerId: SM.id,
  ...overrides,
}) as SupportCase;

const staff = (a: { id: string; role: string }) => ({ ...a, staff: true });
const party = (a: { id: string; role: string }) => ({ ...a, staff: false });

describe('support case chat policy', () => {
  it('keeps the two threads apart: each party reaches only its own', () => {
    const c = openCase();
    expect(supportChatChannels(c)).toEqual(['customer', 'technician']);
    expect(partyChannelFor(c, party(CUSTOMER))).toBe('customer');
    expect(partyChannelFor(c, party(TECH_OLD))).toBe('technician');
    expect(partyChannelFor(c, party(STRANGER))).toBeNull();
  });

  it('gives a replacement technician nothing on the case of the technician they replaced', () => {
    // technicianId is written once when the case is created; the new technician is never on the old case.
    const c = openCase({ status: SupportCaseStatus.RESOLVED });
    expect(partyChannelFor(c, party(TECH_NEW))).toBeNull();
    expect(partyChannelFor(c, party(TECH_OLD))).toBe('technician');
    expect(supportChatReadOnlyReason(c, party(TECH_OLD))).toBe('case_closed');
  });

  it('has no technician thread without a technician and no thread at all on a technician delay case', () => {
    expect(supportChatChannels(openCase({ technicianId: null }))).toEqual(['customer']);
    expect(supportChatChannels(openCase({ caseType: SupportCaseType.TECHNICIAN_DELAY }))).toEqual([]);
  });

  it('lets only the manager holding an open case write', () => {
    expect(supportChatReadOnlyReason(openCase(), staff(SM))).toBeNull();
    expect(supportChatReadOnlyReason(openCase(), staff(OTHER_SM))).toBe('not_your_case');
    expect(supportChatReadOnlyReason(openCase(), staff(ADMIN))).toBe('admin_read_only');
    expect(supportChatReadOnlyReason(openCase({ status: SupportCaseStatus.OPEN, assignedManagerId: null }), staff(SM))).toBe('unclaimed');
    expect(supportChatReadOnlyReason(openCase({ status: SupportCaseStatus.OPEN, assignedManagerId: null }), party(CUSTOMER))).toBeNull();
    expect(supportChatReadOnlyReason(openCase({ status: SupportCaseStatus.REJECTED }), staff(SM))).toBe('case_closed');
  });
});

describe('support case chat message view', () => {
  const message = {
    id: 'm1', caseId: CASE_ID, channel: 'customer', senderId: SM.id, senderRole: 'manager',
    content: 'Chào anh', clientMessageId: 'c1', createdAt: new Date('2026-12-18T03:00:00Z'),
  } as SupportCaseMessage;
  const names = new Map([[SM.id, 'Nguyễn Quản Lý']]);

  it('hides the manager from the customer and technician', () => {
    const view = toMessageView(message, { id: CUSTOMER.id, staff: false }, names);
    expect(view).toMatchObject({ senderId: null, senderName: 'FixHome', mine: false, clientMessageId: null });
  });

  it('shows staff who wrote it', () => {
    expect(toMessageView(message, { id: SM.id, staff: true }, names)).toMatchObject({
      senderId: SM.id, senderName: 'Nguyễn Quản Lý', mine: true, clientMessageId: 'c1',
    });
  });

  it('never puts the message text into the notification', () => {
    const notice = supportChatNotice('manager', 'customer');
    expect(`${notice.title} ${notice.message}`).not.toContain('Chào anh');
  });
});

// --------------------------------------------------------------------- service

function fakeDataSource(c: SupportCase | null, messages: SupportCaseMessage[] = []) {
  const reads: SupportCaseChatRead[] = [];
  const matches = (row: Record<string, unknown>, where: Record<string, unknown>) =>
    Object.entries(where).every(([k, v]) => row[k] === v);
  const manager: any = {
    findOne: vi.fn(async (entity: unknown, options: { where: Record<string, unknown> }) => {
      if (entity === SupportCase) return c && c.id === options.where.id ? c : null;
      if (entity === SupportCaseMessage) return messages.filter(m => matches(m as never, options.where)).at(-1) ?? null;
      return null;
    }),
    findOneBy: vi.fn(async (entity: unknown, where: Record<string, unknown>) => {
      if (entity === SupportCaseMessage) return messages.find(m => matches(m as never, where)) ?? null;
      if (entity === SupportCaseChatRead) return reads.find(r => matches(r as never, where)) ?? null;
      return null;
    }),
    find: vi.fn(async () => []),
    create: vi.fn((_e: unknown, data: Record<string, unknown>) => ({ ...data })),
    save: vi.fn(async (_e: unknown, data: Record<string, unknown>) => {
      const saved = { ...data, id: `m${messages.length + 1}`, createdAt: new Date() } as SupportCaseMessage;
      messages.push(saved);
      return saved;
    }),
    // Unread count (the SQL compares the stored cursor): every message; cursor upsert: through a message, its own time.
    query: vi.fn(async (sql: string, params: unknown[]) => {
      if (sql.includes('count(*)')) return [{ n: messages.length }];
      const seen = params[4] ? messages.find(m => m.id === params[4]) : null;
      return [{ last_read_at: seen?.createdAt ?? params[3], last_read_message_id: seen?.id ?? null }];
    }),
    createQueryBuilder: vi.fn(() => {
      const qb: any = {
        where: () => qb, andWhere: () => qb, orderBy: () => qb, addOrderBy: () => qb, take: () => qb,
        getCount: async () => messages.length, getMany: async () => [...messages].reverse(),
      };
      return qb;
    }),
  };
  const dataSource: any = { manager, transaction: vi.fn(async (work: (tx: unknown) => unknown) => work(manager)) };
  return { dataSource, manager, messages, reads };
}

const gateway = () => ({ emitToCase: vi.fn(), emitToUser: vi.fn() });
const notifications = () => ({ createNotification: vi.fn(async () => undefined) });

describe('SupportCaseChatService.send', () => {
  it('stores a manager message on the customer thread, tells the customer once and hides the manager', async () => {
    const { dataSource, messages } = fakeDataSource(openCase());
    const gw = gateway();
    const notes = notifications();
    const service = new SupportCaseChatService(dataSource, notes as never, gw as never);
    const result = await service.send(CASE_ID, 'customer', SM, { content: 'Chào chị', clientMessageId: 'c-1' });
    expect(result.duplicate).toBe(false);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({ channel: 'customer', senderRole: 'manager' });
    expect(gw.emitToUser).toHaveBeenCalledWith(CUSTOMER.id, 'support-chat:message', expect.objectContaining({
      message: expect.objectContaining({ senderId: null, senderName: 'FixHome' }),
    }));
    expect(gw.emitToUser).not.toHaveBeenCalledWith(TECH_OLD.id, expect.anything(), expect.anything());
    expect(gw.emitToCase).toHaveBeenCalledWith(CASE_ID, 'support-chat:message', expect.objectContaining({
      message: expect.objectContaining({ senderId: SM.id, mine: false, clientMessageId: 'c-1' }),
    }));
    expect(notes.createNotification).toHaveBeenCalledWith(expect.objectContaining({
      userId: CUSTOMER.id, type: 'SUPPORT_CHAT_MESSAGE', referenceType: 'SUPPORT_CASE', referenceId: CASE_ID,
    }));
  });

  it('returns the stored message for a retry and stores nothing new', async () => {
    const prior = { id: 'm1', caseId: CASE_ID, channel: 'customer', senderId: CUSTOMER.id, senderRole: 'customer',
      content: 'Máy vẫn hỏng', clientMessageId: 'c-1', createdAt: new Date() } as SupportCaseMessage;
    const { dataSource, messages } = fakeDataSource(openCase(), [prior]);
    const gw = gateway();
    const service = new SupportCaseChatService(dataSource, notifications() as never, gw as never);
    const result = await service.send(CASE_ID, 'customer', CUSTOMER, { content: 'Máy vẫn hỏng', clientMessageId: 'c-1' });
    expect(result).toMatchObject({ duplicate: true, message: { id: 'm1', mine: true } });
    expect(messages).toHaveLength(1);
    expect(gw.emitToUser).not.toHaveBeenCalled();
  });

  it('refuses a reused clientMessageId with different text', async () => {
    const prior = { id: 'm1', caseId: CASE_ID, channel: 'customer', senderId: CUSTOMER.id, senderRole: 'customer',
      content: 'Một', clientMessageId: 'c-1', createdAt: new Date() } as SupportCaseMessage;
    const { dataSource } = fakeDataSource(openCase(), [prior]);
    const service = new SupportCaseChatService(dataSource);
    await expect(service.send(CASE_ID, 'customer', CUSTOMER, { content: 'Hai', clientMessageId: 'c-1' }))
      .rejects.toMatchObject({ status: 409, response: { code: 'SUPPORT_CHAT_CLIENT_ID_REUSED' } });
  });

  it('refuses to write on a closed case', async () => {
    const { dataSource, messages } = fakeDataSource(openCase({ status: SupportCaseStatus.RESOLVED }));
    const service = new SupportCaseChatService(dataSource);
    await expect(service.send(CASE_ID, 'customer', CUSTOMER, { content: 'Còn đó không', clientMessageId: 'c-2' }))
      .rejects.toMatchObject({ status: 403, response: { code: 'SUPPORT_CHAT_READ_ONLY', details: { reason: 'case_closed' } } });
    expect(messages).toHaveLength(0);
  });

  it('refuses another manager and an admin', async () => {
    for (const actor of [OTHER_SM, ADMIN]) {
      const { dataSource } = fakeDataSource(openCase());
      await expect(new SupportCaseChatService(dataSource).send(CASE_ID, 'customer', actor, { content: 'x', clientMessageId: 'c-3' }))
        .rejects.toMatchObject({ status: 403 });
    }
  });

  it('gives outsiders the same 404 as a missing case', async () => {
    const { dataSource } = fakeDataSource(openCase());
    const service = new SupportCaseChatService(dataSource);
    await expect(service.send(CASE_ID, 'customer', STRANGER, { content: 'x', clientMessageId: 'c-4' })).rejects.toBeInstanceOf(NotFoundException);
    await expect(service.listMessages(CASE_ID, 'technician', TECH_NEW, {})).rejects.toBeInstanceOf(NotFoundException);
    await expect(service.listMessages(CASE_ID, 'customer', TECH_OLD, {})).rejects.toBeInstanceOf(NotFoundException);
    await expect(service.listMessages(CASE_ID, 'nonsense', SM, {})).rejects.toBeInstanceOf(NotFoundException);
  });

  it('notifies nobody when a customer writes on a case no manager holds yet', async () => {
    const { dataSource } = fakeDataSource(openCase({ status: SupportCaseStatus.OPEN, assignedManagerId: null }));
    const notes = notifications();
    await new SupportCaseChatService(dataSource, notes as never, gateway() as never)
      .send(CASE_ID, 'customer', CUSTOMER, { content: 'Có ai không', clientMessageId: 'c-5' });
    expect(notes.createNotification).not.toHaveBeenCalled();
  });
});

describe('SupportCaseChatService.markRead', () => {
  const seenAt = new Date('2026-12-21T07:00:00.000Z');
  const msg = (id: string, channel: string, createdAt: Date) => ({ id, caseId: CASE_ID, channel, senderRole: 'customer', createdAt }) as SupportCaseMessage;
  const make = () => {
    const f = fakeDataSource(openCase(), [msg('seen-1', 'customer', seenAt), msg('other-thread', 'technician', seenAt)]);
    return { ...f, service: new SupportCaseChatService(f.dataSource, undefined, undefined) };
  };

  it('moves the cursor to the newest message the reader saw, not to the server clock', async () => {
    const { service, manager } = make();
    const result = await service.markRead(CASE_ID, 'customer', SM, 'seen-1');
    expect(result).toEqual({ lastReadAt: seenAt, lastReadMessageId: 'seen-1' });
    // V6 CHAT-01: the cursor is set from the message row in SQL (time with microseconds, and its id), never a JS date.
    const [sql, params] = manager.query.mock.calls.at(-1)!;
    expect(params).toEqual([CASE_ID, 'customer', SM.id, expect.any(Date), 'seen-1']);
    expect(sql).toContain('LEFT JOIN support_case_messages m ON m.id = $5::uuid');
    expect(sql).toContain('last_read_message_id');
  });

  it('refuses a message of another thread as the same 404 as a missing case', async () => {
    const { service, manager } = make();
    await expect(service.markRead(CASE_ID, 'customer', SM, 'other-thread')).rejects.toBeInstanceOf(NotFoundException);
    await expect(service.markRead(CASE_ID, 'customer', SM, 'nope')).rejects.toBeInstanceOf(NotFoundException);
    expect(manager.query).not.toHaveBeenCalled();
  });

  it('still reads the whole thread now when an older app sends no message id', async () => {
    const { service } = make();
    const before = Date.now();
    const result = await service.markRead(CASE_ID, 'customer', SM);
    expect(result.lastReadAt.getTime()).toBeGreaterThanOrEqual(before);
    expect(result.lastReadMessageId).toBeNull();
  });

  it('does not count sending as reading the other side', async () => {
    const { service, manager } = make();
    await service.send(CASE_ID, 'customer', SM, { content: 'Chào chị', clientMessageId: 'c-9' });
    expect(manager.query.mock.calls.filter(([sql]: [string]) => sql.includes('INSERT INTO support_case_chat_reads'))).toHaveLength(0);
  });
});

describe('FINAL F06: the channel names the message each read mark stops at', () => {
  it('gives the customer the manager mark (time and message id) and its own, null ids for a mark of an older app', async () => {
    const f = fakeDataSource(openCase(), []);
    f.reads.push({ caseId: CASE_ID, channel: 'customer', userId: SM.id, lastReadAt: new Date('2026-12-23T01:00:00Z'), lastReadMessageId: 'm-7' } as never);
    f.reads.push({ caseId: CASE_ID, channel: 'customer', userId: CUSTOMER.id, lastReadAt: new Date('2026-12-23T00:00:00Z'), lastReadMessageId: null } as never);
    const [view] = await new SupportCaseChatService(f.dataSource, undefined, undefined).listChannels(CASE_ID, CUSTOMER);
    expect(view).toMatchObject({ counterpartLastReadMessageId: 'm-7', counterpartLastReadAt: new Date('2026-12-23T01:00:00Z'),
      lastReadMessageId: null, lastReadAt: new Date('2026-12-23T00:00:00Z') });
  });
});

describe('support case chat request contract', () => {
  const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true });
  const meta = { type: 'body' as const, metatype: SendSupportChatMessageDto };

  it('trims text and requires a clientMessageId', async () => {
    await expect(pipe.transform({ content: '  Chào  ', clientMessageId: 'abc_1-2' }, meta)).resolves.toMatchObject({ content: 'Chào' });
    await expect(pipe.transform({ content: 'Chào' }, meta)).rejects.toBeTruthy();
    await expect(pipe.transform({ content: '   ', clientMessageId: 'a' }, meta)).rejects.toBeTruthy();
    await expect(pipe.transform({ content: 'x'.repeat(2001), clientMessageId: 'a' }, meta)).rejects.toBeTruthy();
    await expect(pipe.transform({ content: 'x', clientMessageId: 'has space' }, meta)).rejects.toBeTruthy();
  });

  it('lets only managers send on staff routes and only the parties on mine routes', () => {
    const proto = SupportCaseChatController.prototype;
    expect(Reflect.getMetadata(ROLES_KEY, proto.send)).toEqual([Role.SERVICE_MANAGER]);
    expect(Reflect.getMetadata(PERMISSION_KEY, proto.send)).toEqual(['support:resolve']);
    expect(Reflect.getMetadata(ROLES_KEY, proto.messages)).toEqual([Role.SERVICE_MANAGER, Role.ADMIN]);
    expect(Reflect.getMetadata(PERMISSION_KEY, proto.messages)).toEqual(['support:read_all']);
    expect(Reflect.getMetadata(ROLES_KEY, proto.mineSend)).toEqual([Role.CUSTOMER, Role.TECHNICIAN]);
    expect(Reflect.getMetadata(PERMISSION_KEY, proto.mineSend)).toEqual(['order:read_related', 'profile:read_own']);
  });
});

describe('V6 CHAT-01 read cursor SQL', () => {
  it('one predicate: later time, or the same time and a larger id when the cursor names a message', () => {
    const sql = unreadAfterCursor('m', 'r');
    expect(sql).toContain('r.last_read_at IS NULL');
    expect(sql).toContain('m.created_at > r.last_read_at');
    expect(sql).toContain('m.created_at = r.last_read_at AND r.last_read_message_id IS NOT NULL AND m.id > r.last_read_message_id');
  });

  it('moves only forward by (time, id); a NULL id ranks after every message of that instant', () => {
    expect(MOVE_READ_CURSOR_SQL).toContain("COALESCE(EXCLUDED.last_read_message_id, 'ffffffff-ffff-ffff-ffff-ffffffffffff'::uuid)");
    expect(MOVE_READ_CURSOR_SQL.match(/THEN EXCLUDED\./g)).toHaveLength(2);
  });
});

describe('request 27/12/2026: a message can carry a booking draft', () => {
  it('shows the draft as it is now, to both sides, and null on an ordinary message', () => {
    const row = {
      id: 'd-1', caseId: 'c-1', status: 'PENDING', version: 1, kind: 'booking', quote: { lines: [], computedAt: 'x' }, quoteFingerprint: 'f',
      request: { kind: 'booking', data: { addressId: 'secret-address', date: '2026-12-30', slot: 'morning' } }, contextNote: null,
      expiresAt: new Date(Date.now() - 1000), bookingId: null, visitGroupId: null,
    };
    const drafts = new Map([['d-1', assistedDraftSummary(row as never)]]);
    const message = { id: 'm', caseId: 'c-1', channel: 'customer', senderId: 's', senderRole: 'manager', content: 'x', clientMessageId: 'draft:d-1:1', createdAt: new Date() };
    const view = toMessageView({ ...message, assistedDraftId: 'd-1' } as never, { id: 'u', staff: false }, new Map(), drafts);
    expect(view.assistedDraft).toMatchObject({ id: 'd-1', status: 'EXPIRED', schedule: { date: '2026-12-30', slot: 'morning' } });
    expect(JSON.stringify(view)).not.toContain('secret-address');
    expect(toMessageView(message as never, { id: 'u', staff: true }, new Map(), drafts).assistedDraft).toBeNull();
  });
});
