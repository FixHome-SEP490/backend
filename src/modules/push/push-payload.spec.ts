import { describe, expect, it } from 'vitest';
import {
  CALL_PUSH_TTL_SECONDS,
  MAX_ALIASES_PER_REQUEST,
  PUSH_CHANNELS,
  callEndedPush,
  callPush,
  chatPush,
  clip,
  groupNotificationPushes,
  notificationPush,
  oneSignalRequest,
  type NotificationRow,
} from './push-payload';

const U1 = '11111111-1111-4111-8111-111111111111';
const U2 = '22222222-2222-4222-8222-222222222222';
const ORDER = '33333333-3333-4333-8333-333333333333';
const CONV = '44444444-4444-4444-8444-444444444444';

const row = (over: Partial<NotificationRow> = {}): NotificationRow => ({
  id: 'n1',
  user_id: U1,
  title: 'Báo giá mới',
  message: 'Kỹ thuật viên đã gửi báo giá cho đơn FH-1.',
  type: 'QUOTATION_SUBMITTED',
  reference_id: ORDER,
  reference_type: 'SERVICE_ORDER',
  ...over,
});

describe('clip', () => {
  it('flattens line breaks and control characters into one line', () => {
    expect(clip('Dòng 1\n\tDòng 2\u0007', 50)).toBe('Dòng 1 Dòng 2');
  });

  it('cuts long text with an ellipsis and keeps emoji whole', () => {
    const out = clip(`${'a'.repeat(10)}😀😀😀`, 12);
    expect(out).toBe(`${'a'.repeat(10)}😀…`);
    expect([...out]).toHaveLength(12);
  });

  it('treats null and empty as empty', () => {
    expect(clip(null, 10)).toBe('');
    expect(clip('   ', 10)).toBe('');
  });
});

describe('notificationPush', () => {
  it('carries what the app needs to open the notice, on the system channel, high priority', () => {
    const push = notificationPush(row());
    expect(push).toEqual({
      title: 'Báo giá mới',
      body: 'Kỹ thuật viên đã gửi báo giá cho đơn FH-1.',
      channel: PUSH_CHANNELS.system,
      highPriority: true,
      data: { kind: 'notification', notificationId: 'n1', type: 'QUOTATION_SUBMITTED', referenceId: ORDER, referenceType: 'SERVICE_ORDER' },
    });
  });

  it('puts a missed call on the message channel with high priority', () => {
    const push = notificationPush(row({ type: 'CALL_MISSED', reference_type: 'conversation', reference_id: CONV }));
    expect(push.channel).toBe(PUSH_CHANNELS.message);
    expect(push.highPriority).toBe(true);
  });

  it('never sends an empty heading or body', () => {
    const push = notificationPush(row({ title: '', message: '  ', type: '' }));
    expect(push.title).toBe('FixHome');
    expect(push.body).toBe('Bạn có thông báo mới.');
    expect(push.data).toMatchObject({ type: 'INFO' });
  });
});

describe('chatPush', () => {
  it('names the sender and shows the text', () => {
    expect(chatPush({ senderName: 'Thợ Một', conversationId: CONV, messageId: 'm1', content: 'Em tới trong 10 phút' })).toEqual({
      title: 'Thợ Một',
      body: 'Em tới trong 10 phút',
      channel: PUSH_CHANNELS.message,
      highPriority: true,
      data: { kind: 'chat', conversationId: CONV, messageId: 'm1' },
    });
  });

  it('says a photo or a video was sent when there is no caption', () => {
    expect(chatPush({ senderName: 'A', conversationId: CONV, messageId: 'm', content: '', attachmentKind: 'image' }).body).toBe('Đã gửi một ảnh');
    expect(chatPush({ senderName: 'A', conversationId: CONV, messageId: 'm', content: '', attachmentKind: 'video' }).body).toBe('Đã gửi một video');
  });

  it('falls back to neutral words without a name or content', () => {
    const push = chatPush({ senderName: null, conversationId: CONV, messageId: 'm', content: null });
    expect(push.title).toBe('Tin nhắn mới');
    expect(push.body).toBe('Bạn có tin nhắn mới.');
  });
});

describe('callPush', () => {
  it('rings on the call channel and expires with the ringing', () => {
    expect(callPush({ callerName: 'Khách Một', conversationId: CONV, callId: 'c1' })).toEqual({
      title: 'Cuộc gọi đến',
      body: 'Khách Một đang gọi cho bạn. Chạm để nghe máy.',
      channel: PUSH_CHANNELS.call,
      highPriority: true,
      ttlSeconds: CALL_PUSH_TTL_SECONDS,
      data: { kind: 'call', conversationId: CONV, callId: 'c1', callerName: 'Khách Một' },
    });
  });
});

describe('groupNotificationPushes', () => {
  it('keeps a notice for one person as its own push with its id', () => {
    const out = groupNotificationPushes([row(), row({ id: 'n2', user_id: U2, title: 'Khác' })]);
    expect(out).toHaveLength(2);
    expect(out[0]).toMatchObject({ userIds: [U1], push: { data: { notificationId: 'n1' } } });
    expect(out[1]).toMatchObject({ userIds: [U2], push: { data: { notificationId: 'n2' } } });
  });

  it('sends identical notices for many people in one request without picking one row id', () => {
    const out = groupNotificationPushes([row({ id: 'a', type: 'SYSTEM_BROADCAST', reference_id: null, reference_type: null }), row({ id: 'b', user_id: U2, type: 'SYSTEM_BROADCAST', reference_id: null, reference_type: null })]);
    expect(out).toHaveLength(1);
    expect(out[0].userIds).toEqual([U1, U2]);
    expect(out[0].push.data).toMatchObject({ kind: 'notification', notificationId: '', type: 'SYSTEM_BROADCAST' });
  });

  it('splits a broadcast larger than OneSignal accepts per request', () => {
    const rows = Array.from({ length: MAX_ALIASES_PER_REQUEST + 5 }, (_, i) => row({ id: `n${i}`, user_id: `user-${i}`, type: 'SYSTEM_BROADCAST' }));
    const out = groupNotificationPushes(rows);
    expect(out.map((g) => g.userIds.length)).toEqual([MAX_ALIASES_PER_REQUEST, 5]);
  });

  it('skips rows without an owner', () => {
    expect(groupNotificationPushes([row({ user_id: '' })])).toEqual([]);
  });
});

describe('oneSignalRequest', () => {
  it('targets accounts by external_id and names the app channel', () => {
    const body = oneSignalRequest('app-1', notificationPush(row()), [U1]);
    expect(body).toEqual({
      app_id: 'app-1',
      target_channel: 'push',
      include_aliases: { external_id: [U1] },
      headings: { en: 'Báo giá mới', vi: 'Báo giá mới' },
      contents: { en: 'Kỹ thuật viên đã gửi báo giá cho đơn FH-1.', vi: 'Kỹ thuật viên đã gửi báo giá cho đơn FH-1.' },
      data: { kind: 'notification', notificationId: 'n1', type: 'QUOTATION_SUBMITTED', referenceId: ORDER, referenceType: 'SERVICE_ORDER' },
      existing_android_channel_id: 'fh_updates',
      priority: 10,
    });
  });

  it('groups chat by thread and makes a call push short-lived and replaceable', () => {
    const chat = oneSignalRequest('app-1', chatPush({ senderName: 'A', conversationId: CONV, messageId: 'm', content: 'x' }), [U1]);
    expect(chat).toMatchObject({ android_group: `conv-${CONV}`, priority: 10, existing_android_channel_id: 'fh_messages' });
    expect(chat).not.toHaveProperty('ttl');
    const call = oneSignalRequest('app-1', callPush({ callerName: 'A', conversationId: CONV, callId: 'c1' }), [U1]);
    expect(call).toMatchObject({ ttl: 45, collapse_id: 'call-c1', priority: 10, existing_android_channel_id: 'fh_calls' });
  });

  it('gives a call its own group, apart from the thread messages, so the app can clear it alone', () => {
    const call = oneSignalRequest('app-1', callPush({ callerName: 'A', conversationId: CONV, callId: 'c1' }), [U1]);
    expect(call.android_group).toBe('call-c1');
    expect(call.android_group).not.toBe(`conv-${CONV}`);
  });

  it('sends the stop-ringing push in the same group and collapse id as the call it ends', () => {
    const end = oneSignalRequest('app-1', callEndedPush({ conversationId: CONV, callId: 'c1' }), [U1]);
    expect(end).toMatchObject({
      android_group: 'call-c1',
      collapse_id: 'call-c1',
      ttl: CALL_PUSH_TTL_SECONDS,
      priority: 10,
      existing_android_channel_id: 'fh_calls',
      data: { kind: 'call_end', conversationId: CONV, callId: 'c1' },
    });
  });
});
