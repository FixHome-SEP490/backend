import 'reflect-metadata';
import { BadRequestException, NotFoundException, ServiceUnavailableException, ValidationPipe } from '@nestjs/common';
import { QueryFailedError } from 'typeorm';
import { describe, expect, it, vi } from 'vitest';
import { PERMISSION_KEY } from '../../../common/decorators/require-permission.decorator';
import { ROLES_KEY } from '../../../common/decorators/roles.decorator';
import { Role, SupportCaseStatus, SupportCaseType } from '../../../shared/enums';
import { ChatAttachmentStorage } from '../../messaging/chat-attachment-storage.service';
import { SendSupportChatImageDto } from '../dto/support-case-chat.dto';
import { SupportCase } from '../entities/support-case.entity';
import { SupportCaseMessage } from '../entities/support-case-message.entity';
import { SupportCaseChatController } from './support-case-chat.controller';
import { SupportCaseChatService } from './support-case-chat.service';

// SM-04 (SM UAT 27/12/2026): photos on the two support threads, under the same rules as text.

const CASE_ID = '33333333-3333-4333-8333-333333333333';
const OTHER_CASE = '44444444-4444-4444-8444-444444444444';
const CUSTOMER = { id: 'customer-1', role: Role.CUSTOMER };
const TECHNICIAN = { id: 'tech-1', role: Role.TECHNICIAN };
const SM = { id: 'manager-1', role: Role.SERVICE_MANAGER };
const OTHER_SM = { id: 'manager-2', role: Role.SERVICE_MANAGER };
const ADMIN = { id: 'admin-1', role: Role.ADMIN };
const STRANGER = { id: 'customer-9', role: Role.CUSTOMER };

const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(60, 1)]);
const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypisom'), Buffer.alloc(60)]);
const file = (buffer: Buffer = JPEG, mimetype = 'image/jpeg') => ({ buffer, mimetype, size: buffer.length });

const supportCase = (overrides: Partial<SupportCase> = {}) => ({
  id: CASE_ID, status: SupportCaseStatus.IN_REVIEW, caseType: SupportCaseType.QUALITY,
  customerId: CUSTOMER.id, technicianId: TECHNICIAN.id, assignedManagerId: SM.id, ...overrides,
}) as SupportCase;

const photo = (overrides: Partial<SupportCaseMessage> = {}) => ({
  id: 'photo-1', caseId: CASE_ID, channel: 'customer', senderId: CUSTOMER.id, senderRole: 'customer', content: 'Đã gửi ảnh',
  clientMessageId: 'c-1', createdAt: new Date(), attachmentKind: 'image', attachmentMime: 'image/jpeg', attachmentSize: JPEG.length,
  attachmentRef: `cloudinary://chat-media/image/fixhome/chat-media/${CASE_ID}/x`, ...overrides,
}) as SupportCaseMessage;

function setup(current: SupportCase = supportCase(), messages: SupportCaseMessage[] = []) {
  const state = { current };
  const matches = (row: object, where: object) => Object.entries(where).every(([key, value]) => (row as Record<string, unknown>)[key] === value);
  const manager = {
    findOne: vi.fn(async (entity: unknown, options: { where: Record<string, unknown> }) => {
      if (entity === SupportCase) return state.current.id === options.where.id ? state.current : null;
      return null;
    }),
    findOneBy: vi.fn(async (entity: unknown, where: Record<string, unknown>) =>
      (entity === SupportCaseMessage ? messages.find((row) => matches(row, where)) ?? null : null)),
    find: vi.fn(async () => []),
    create: vi.fn((_entity: unknown, data: object) => ({ ...data })),
    save: vi.fn(async (_entity: unknown, data: object) => {
      const saved = { ...data, id: `m${messages.length + 1}`, createdAt: new Date() } as SupportCaseMessage;
      messages.push(saved);
      return saved;
    }),
    count: vi.fn(async () => 0),
    query: vi.fn(async () => [{ n: 1 }]),
    createQueryBuilder: vi.fn(() => {
      let bound: { messageId?: string; caseId?: string; channel?: string } = {};
      const qb = {
        addSelect: () => qb,
        where: (_sql: string, params: typeof bound) => { bound = params; return qb; },
        getOne: async () => messages.find((row) => matches(row, { id: bound.messageId, caseId: bound.caseId, channel: bound.channel })) ?? null,
      };
      return qb;
    }),
  };
  const dataSource = { manager, transaction: vi.fn(async (work: (tx: unknown) => unknown) => work(manager)) };
  const storage = {
    inspect: vi.fn(new ChatAttachmentStorage(null).inspect.bind(new ChatAttachmentStorage(null))),
    upload: vi.fn(async (id: string) => `cloudinary://chat-media/image/fixhome/chat-media/${id}/new`),
    download: vi.fn(async () => ({ buffer: JPEG, mimeType: 'image/jpeg' })),
    discard: vi.fn(async () => undefined),
  };
  const gateway = { emitToCase: vi.fn(), emitToUser: vi.fn() };
  const notifications = { createNotification: vi.fn(async () => undefined) };
  const service = new SupportCaseChatService(dataSource as never, notifications as never, gateway as never, storage as never);
  return { service, storage, gateway, notifications, manager, messages, state };
}

describe('SM-04: sending a photo', () => {
  it('stores one private photo per message and shows it to both sides without a link', async () => {
    const t = setup();
    const result = await t.service.sendImage(CASE_ID, 'customer', CUSTOMER, 'c-1', file());
    expect(result).toMatchObject({ duplicate: false, message: { mine: true, content: 'Đã gửi ảnh', attachment: { kind: 'image', mimeType: 'image/jpeg' } } });
    expect(t.storage.upload).toHaveBeenCalledWith(CASE_ID, 'image', expect.objectContaining({ size: JPEG.length }));
    expect(t.messages[0]).toMatchObject({ channel: 'customer', attachmentKind: 'image', attachmentSize: JPEG.length, attachmentRef: expect.stringContaining(CASE_ID) });
    const sent = JSON.stringify([result, t.gateway.emitToCase.mock.calls, t.gateway.emitToUser.mock.calls, t.notifications.createNotification.mock.calls]);
    expect(sent).not.toMatch(/cloudinary|https?:|attachmentRef/);
    expect(t.gateway.emitToCase.mock.calls[0][2]).toMatchObject({ channel: 'customer', message: { attachment: { kind: 'image' } } });
    expect(t.gateway.emitToUser.mock.calls.map((call) => call[0])).toEqual([CUSTOMER.id]);
  });

  it('gives the technician thread its own photos: the customer hears nothing', async () => {
    const t = setup();
    await t.service.sendImage(CASE_ID, 'technician', SM, 'c-1', file());
    expect(t.gateway.emitToUser.mock.calls.map((call) => call[0])).toEqual([TECHNICIAN.id]);
    expect(t.gateway.emitToUser.mock.calls[0][2]).toMatchObject({ message: { senderName: 'FixHome', senderId: null } });
  });

  it('answers a retry with the stored photo and uploads nothing again, even after the case closed', async () => {
    const t = setup(supportCase({ status: SupportCaseStatus.RESOLVED }), [photo()]);
    const result = await t.service.sendImage(CASE_ID, 'customer', CUSTOMER, 'c-1', file());
    expect(result).toMatchObject({ duplicate: true, message: { id: 'photo-1', attachment: { kind: 'image' } } });
    expect(t.storage.upload).not.toHaveBeenCalled();
    expect(t.gateway.emitToCase).not.toHaveBeenCalled();
    expect(t.messages).toHaveLength(1);
  });

  it('keeps the first photo when two tries overlap and removes the second file', async () => {
    const t = setup();
    t.storage.upload.mockImplementation(async (id: string) => { t.messages.push(photo()); return `cloudinary://chat-media/image/fixhome/chat-media/${id}/late`; });
    const result = await t.service.sendImage(CASE_ID, 'customer', CUSTOMER, 'c-1', file());
    expect(result).toMatchObject({ duplicate: true, message: { id: 'photo-1' } });
    expect(t.storage.discard).toHaveBeenCalledWith(expect.stringContaining('/late'), CASE_ID);
    expect(t.messages).toHaveLength(1);
  });

  it('keeps the first photo when the database itself refuses the second row', async () => {
    const t = setup();
    t.manager.save.mockImplementation(async () => {
      t.messages.push(photo());
      throw Object.assign(new QueryFailedError('INSERT', [], new Error('duplicate')), { driverError: { code: '23505', constraint: 'uq_support_case_messages_client' } });
    });
    await expect(t.service.sendImage(CASE_ID, 'customer', CUSTOMER, 'c-1', file())).resolves.toMatchObject({ duplicate: true, message: { id: 'photo-1' } });
    expect(t.storage.discard).toHaveBeenCalledTimes(1);
  });

  it('refuses one id for two different things: another photo, or a text and a photo', async () => {
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(40)]);
    const reused = { status: 409, response: { code: 'SUPPORT_CHAT_CLIENT_ID_REUSED' } };
    await expect(setup(supportCase(), [photo()]).service.sendImage(CASE_ID, 'customer', CUSTOMER, 'c-1', file(png, 'image/png'))).rejects.toMatchObject(reused);
    const text = photo({ attachmentKind: null, attachmentMime: null, attachmentSize: null, attachmentRef: null });
    await expect(setup(supportCase(), [text]).service.sendImage(CASE_ID, 'customer', CUSTOMER, 'c-1', file())).rejects.toMatchObject(reused);
    await expect(setup(supportCase(), [photo()]).service.send(CASE_ID, 'customer', CUSTOMER, { content: 'Đã gửi ảnh', clientMessageId: 'c-1' })).rejects.toMatchObject(reused);
  });

  it('stores no file for a closed case, another manager, an admin or a case nobody holds', async () => {
    const refused = async (current: SupportCase, actor: { id: string; role: string }, reason: string) => {
      const t = setup(current);
      await expect(t.service.sendImage(CASE_ID, 'customer', actor, 'c-1', file()))
        .rejects.toMatchObject({ status: 403, response: { code: 'SUPPORT_CHAT_READ_ONLY', details: { reason } } });
      expect(t.storage.upload).not.toHaveBeenCalled();
      expect(t.messages).toHaveLength(0);
    };
    await refused(supportCase({ status: SupportCaseStatus.RESOLVED }), CUSTOMER, 'case_closed');
    await refused(supportCase({ status: SupportCaseStatus.REJECTED }), SM, 'case_closed');
    await refused(supportCase(), OTHER_SM, 'not_your_case');
    await refused(supportCase(), ADMIN, 'admin_read_only');
    await refused(supportCase({ status: SupportCaseStatus.OPEN, assignedManagerId: null }), SM, 'unclaimed');
  });

  it('refuses and removes the file when the case closes during the upload', async () => {
    const t = setup();
    t.storage.upload.mockImplementation(async () => { t.state.current = supportCase({ status: SupportCaseStatus.RESOLVED }); return 'cloudinary://chat-media/image/late'; });
    await expect(t.service.sendImage(CASE_ID, 'customer', CUSTOMER, 'c-1', file())).rejects.toMatchObject({ status: 403 });
    expect(t.storage.discard).toHaveBeenCalledWith('cloudinary://chat-media/image/late', CASE_ID);
    expect(t.messages).toHaveLength(0);
  });

  it('keeps the file when the save fails for an unknown reason: the row may already be there', async () => {
    const t = setup();
    t.manager.save.mockRejectedValue(new Error('connection lost'));
    await expect(t.service.sendImage(CASE_ID, 'customer', CUSTOMER, 'c-1', file())).rejects.toThrow('connection lost');
    expect(t.storage.discard).not.toHaveBeenCalled();
  });

  it('takes photos only: no video, no empty file, no missing file, nothing over 10 MB', async () => {
    const big = Buffer.concat([JPEG, Buffer.alloc(10 * 1024 * 1024)]);
    for (const bad of [file(MP4, 'video/mp4'), file(Buffer.from('<svg/>'), 'image/png'), file(Buffer.alloc(0)), undefined, file(big)]) {
      const t = setup();
      await expect(t.service.sendImage(CASE_ID, 'customer', CUSTOMER, 'c-1', bad)).rejects.toBeInstanceOf(BadRequestException);
      expect(t.storage.upload).not.toHaveBeenCalled();
    }
  });

  it('says storage is unavailable, and leaves nothing behind, when the upload fails; the same id then works', async () => {
    const t = setup();
    t.storage.upload.mockRejectedValueOnce(new ServiceUnavailableException('down'));
    await expect(t.service.sendImage(CASE_ID, 'customer', CUSTOMER, 'c-1', file())).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(t.messages).toHaveLength(0);
    await expect(t.service.sendImage(CASE_ID, 'customer', CUSTOMER, 'c-1', file())).resolves.toMatchObject({ duplicate: false });
  });
});

describe('SM-04: reading a photo', () => {
  const both = () => [photo({ id: 'c-photo' }), photo({ id: 't-photo', channel: 'technician', senderId: TECHNICIAN.id, senderRole: 'technician' }),
    photo({ id: 'text', attachmentKind: null, attachmentRef: null }), photo({ id: 'foreign', caseId: OTHER_CASE })];

  it('serves each side the photos of its own thread, and staff both', async () => {
    const t = setup(supportCase(), both());
    await expect(t.service.imageContent(CASE_ID, 'customer', CUSTOMER, 'c-photo')).resolves.toMatchObject({ mimeType: 'image/jpeg' });
    await expect(t.service.imageContent(CASE_ID, 'technician', TECHNICIAN, 't-photo')).resolves.toBeTruthy();
    for (const staff of [SM, OTHER_SM, ADMIN]) {
      await expect(t.service.imageContent(CASE_ID, 'customer', staff, 'c-photo')).resolves.toBeTruthy();
      await expect(t.service.imageContent(CASE_ID, 'technician', staff, 't-photo')).resolves.toBeTruthy();
    }
  });

  it('never serves the other thread, whichever way it is asked for', async () => {
    const t = setup(supportCase(), both());
    const denied: Array<[string, { id: string; role: string }, string]> = [
      ['technician', CUSTOMER, 't-photo'], // the other thread itself
      ['customer', CUSTOMER, 't-photo'], // the other thread's photo through my own thread
      ['customer', TECHNICIAN, 'c-photo'], ['technician', TECHNICIAN, 'c-photo'],
      ['customer', STRANGER, 'c-photo'],
      ['customer', SM, 't-photo'], ['nonsense', SM, 'c-photo'],
      ['customer', SM, 'foreign'], ['customer', CUSTOMER, 'text'], ['customer', CUSTOMER, 'missing'],
    ];
    for (const [channel, actor, id] of denied) {
      await expect(t.service.imageContent(CASE_ID, channel, actor, id)).rejects.toBeInstanceOf(NotFoundException);
    }
    expect(t.storage.download).not.toHaveBeenCalled();
  });

  it('still shows the photos of a closed case', async () => {
    const t = setup(supportCase({ status: SupportCaseStatus.RESOLVED }), both());
    await expect(t.service.imageContent(CASE_ID, 'customer', CUSTOMER, 'c-photo')).resolves.toMatchObject({ buffer: JPEG });
  });
});

describe('SM-04: photo routes', () => {
  const proto = SupportCaseChatController.prototype;

  it('ask for the same rights as the text routes', () => {
    for (const [image, text] of [[proto.mineSendImage, proto.mineSend], [proto.sendImage, proto.send], [proto.mineImage, proto.mineMessages], [proto.image, proto.messages]]) {
      expect(Reflect.getMetadata(ROLES_KEY, image)).toEqual(Reflect.getMetadata(ROLES_KEY, text));
      expect(Reflect.getMetadata(PERMISSION_KEY, image)).toEqual(Reflect.getMetadata(PERMISSION_KEY, text));
    }
    expect(Reflect.getMetadata('path', proto.mineSendImage)).toBe('mine/:id/chat/attachments');
    expect(Reflect.getMetadata('path', proto.sendImage)).toBe(':id/chat/:channel/attachments');
    expect(Reflect.getMetadata('path', proto.mineImage)).toBe('mine/:id/chat/messages/:messageId/attachment');
    expect(Reflect.getMetadata('path', proto.image)).toBe(':id/chat/:channel/messages/:messageId/attachment');
  });

  it('requires a retry id with the photo', async () => {
    const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true });
    const meta = { type: 'body' as const, metatype: SendSupportChatImageDto };
    await expect(pipe.transform({ clientMessageId: 'abc-1' }, meta)).resolves.toMatchObject({ clientMessageId: 'abc-1' });
    await expect(pipe.transform({}, meta)).rejects.toBeTruthy();
    await expect(pipe.transform({ clientMessageId: 'a b' }, meta)).rejects.toBeTruthy();
  });

  it('picks the thread of a customer or technician itself and sends private, uncached bytes', async () => {
    const chat = { partyChannel: vi.fn(async () => 'technician'), imageContent: vi.fn(async () => ({ buffer: JPEG, mimeType: 'image/jpeg' })) };
    const headers: Record<string, string> = {};
    const response = { setHeader: (name: string, value: string) => { headers[name] = value; }, status: vi.fn(), end: vi.fn() };
    await new SupportCaseChatController(chat as never).mineImage(CASE_ID, 'photo', TECHNICIAN, response as never);
    expect(chat.imageContent).toHaveBeenCalledWith(CASE_ID, 'technician', TECHNICIAN, 'photo');
    expect(headers).toMatchObject({ 'Cache-Control': 'private, no-store, max-age=0', 'X-Content-Type-Options': 'nosniff', 'Content-Type': 'image/jpeg' });
    expect(response.end).toHaveBeenCalledWith(JPEG);
  });
});
