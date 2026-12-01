// src/modules/push/push-payload.ts
/**
 * What a phone shows for each kind of push, and the OneSignal request that carries it.
 * Pure functions: no I/O, so every rule here is unit tested (push-payload.spec.ts).
 *
 * The mobile app creates these Android channels itself (plugins/with-notification-channels.js),
 * so the request names them with `existing_android_channel_id` and nothing has to be set up in
 * the OneSignal dashboard. Keep the ids in step with the app.
 */
export const PUSH_CHANNELS = {
  /** Incoming calls: ringtone, highest importance. */
  call: 'fh_calls',
  /** Chat messages and missed calls. */
  message: 'fh_messages',
  /** Every other notice the backend writes (orders, invitations, quotes, wallet...): heads-up like chat.
   *  Was fh_system (default importance, no banner) until 29/11/2026; an app without the new channel
   *  falls back to OneSignal's own channel, so nothing is lost while phones update. */
  system: 'fh_updates',
} as const;
export type PushChannel = (typeof PUSH_CHANNELS)[keyof typeof PUSH_CHANNELS];

/** A ringing call is useless after it stopped ringing (RINGING_TIMEOUT_MS = 45 s). */
export const CALL_PUSH_TTL_SECONDS = 45;
/** OneSignal accepts at most this many aliases in one request. */
export const MAX_ALIASES_PER_REQUEST = 2000;
const MAX_TITLE = 80;
const MAX_BODY = 240;

/**
 * What the app reads when the push is tapped. `kind` decides the screen:
 * notification -> the role's notification feed opens that notice, chat -> the thread,
 * call -> the thread (the call screen shows by itself while it still rings).
 * call_end -> nothing to open: it tells the phone to stop ringing for that call (the app discards it).
 */
export type PushData =
  | { kind: 'notification'; notificationId: string; type: string; referenceId: string | null; referenceType: string | null }
  | { kind: 'chat'; conversationId: string; messageId: string }
  | { kind: 'call'; conversationId: string; callId: string; callerName: string }
  | { kind: 'call_end'; conversationId: string; callId: string };

export interface PushMessage {
  title: string;
  body: string;
  channel: PushChannel;
  data: PushData;
  /** Seconds the push service keeps trying; unset = OneSignal default. */
  ttlSeconds?: number;
  /** High priority wakes a phone in Doze; every push FixHome sends is user-visible and timely. */
  highPriority: boolean;
}

/** A notifications row as the realtime listener already reads it after commit. */
export interface NotificationRow {
  id: string;
  user_id: string;
  title: string;
  message: string;
  type: string;
  reference_id: string | null;
  reference_type: string | null;
}

/** One line, no control characters, cut at a word-ish boundary with an ellipsis. */
export function clip(text: string | null | undefined, max: number): string {
  const flat = String(text ?? '')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (flat.length <= max) return flat;
  return `${[...flat].slice(0, max - 1).join('').trimEnd()}…`;
}

export function notificationPush(row: NotificationRow): PushMessage {
  const type = (row.type || 'INFO').toUpperCase();
  const isCall = type === 'CALL_MISSED';
  return {
    title: clip(row.title, MAX_TITLE) || 'FixHome',
    body: clip(row.message, MAX_BODY) || 'Bạn có thông báo mới.',
    channel: isCall ? PUSH_CHANNELS.message : PUSH_CHANNELS.system,
    // Every notice is shown as a banner (29/11/2026), so it is sent high priority too: a phone in
    // Doze would otherwise get an order or quote update late.
    highPriority: true,
    data: {
      kind: 'notification',
      notificationId: row.id,
      type,
      referenceId: row.reference_id ?? null,
      referenceType: row.reference_type ?? null,
    },
  };
}

export interface ChatPushInput {
  senderName: string | null | undefined;
  conversationId: string;
  messageId: string;
  content: string | null | undefined;
  attachmentKind?: 'image' | 'video' | null;
}

export function chatPush(input: ChatPushInput): PushMessage {
  const text = clip(input.content, MAX_BODY);
  const media = input.attachmentKind === 'video' ? 'Đã gửi một video' : input.attachmentKind === 'image' ? 'Đã gửi một ảnh' : '';
  return {
    title: clip(input.senderName, MAX_TITLE) || 'Tin nhắn mới',
    body: text || media || 'Bạn có tin nhắn mới.',
    channel: PUSH_CHANNELS.message,
    highPriority: true,
    data: { kind: 'chat', conversationId: input.conversationId, messageId: input.messageId },
  };
}

export function callPush(input: { callerName: string | null | undefined; conversationId: string; callId: string }): PushMessage {
  const name = clip(input.callerName, MAX_TITLE) || 'Một người';
  return {
    title: 'Cuộc gọi đến',
    body: `${name} đang gọi cho bạn. Chạm để nghe máy.`,
    channel: PUSH_CHANNELS.call,
    highPriority: true,
    ttlSeconds: CALL_PUSH_TTL_SECONDS,
    // The app draws its own ringing call notification from this, with the caller's name on it.
    data: { kind: 'call', conversationId: input.conversationId, callId: input.callId, callerName: name },
  };
}

/**
 * Sent to the person rung once a call stops ringing without them answering on the phone (the caller
 * hung up or dropped off, nobody answered, or they picked up somewhere else). The app turns an
 * incoming-call push into a ringing call notification that only it can take down, so a closed app
 * needs this to stop ringing at once instead of at the 45 s timeout. The app never shows it; the
 * text is only for an old build that would, and it replaces the ringing notice there (same collapse id).
 */
export function callEndedPush(input: { conversationId: string; callId: string }): PushMessage {
  return {
    title: 'Cuộc gọi đã kết thúc',
    body: 'Người gọi đã dừng cuộc gọi.',
    channel: PUSH_CHANNELS.call,
    highPriority: true,
    ttlSeconds: CALL_PUSH_TTL_SECONDS,
    data: { kind: 'call_end', conversationId: input.conversationId, callId: input.callId },
  };
}

/**
 * Rows that read the same (a broadcast, or one event told to several people) become one push
 * to all their owners, so an INSERT ... SELECT for every user costs a handful of requests, not one
 * per person. Each notice keeps its own id in `data` only when it went to one person; a shared
 * push opens the feed without picking a row, which every recipient has anyway.
 */
export function groupNotificationPushes(rows: NotificationRow[]): Array<{ push: PushMessage; userIds: string[] }> {
  const groups = new Map<string, { rows: NotificationRow[] }>();
  for (const row of rows) {
    if (!row?.user_id) continue;
    const key = [row.type, row.title, row.message, row.reference_id ?? '', row.reference_type ?? ''].join('\u0001');
    const group = groups.get(key) ?? { rows: [] };
    group.rows.push(row);
    groups.set(key, group);
  }
  const out: Array<{ push: PushMessage; userIds: string[] }> = [];
  for (const { rows: same } of groups.values()) {
    const userIds = [...new Set(same.map((r) => r.user_id))];
    if (userIds.length === 1) {
      out.push({ push: notificationPush(same[0]), userIds });
      continue;
    }
    const push = notificationPush(same[0]);
    if (push.data.kind === 'notification') push.data = { ...push.data, notificationId: '' };
    for (let i = 0; i < userIds.length; i += MAX_ALIASES_PER_REQUEST) {
      out.push({ push, userIds: userIds.slice(i, i + MAX_ALIASES_PER_REQUEST) });
    }
  }
  return out;
}

/** The body of POST https://api.onesignal.com/notifications for one push to these accounts. */
export function oneSignalRequest(appId: string, push: PushMessage, userIds: string[]): Record<string, unknown> {
  const body: Record<string, unknown> = {
    app_id: appId,
    target_channel: 'push',
    include_aliases: { external_id: userIds },
    headings: { en: push.title, vi: push.title },
    contents: { en: push.body, vi: push.body },
    data: push.data,
    existing_android_channel_id: push.channel,
    priority: push.highPriority ? 10 : 5,
  };
  if (push.ttlSeconds) body.ttl = push.ttlSeconds;
  // Several messages in one thread stack under one heading instead of filling the shade.
  if (push.data.kind === 'chat') body.android_group = `conv-${push.data.conversationId}`;
  if (push.data.kind === 'call' || push.data.kind === 'call_end') {
    // A call has its own group so the app can clear it once the call is answered, declined or over
    // without touching the thread's messages. A later push for the same call replaces the earlier one.
    body.android_group = `call-${push.data.callId}`.slice(0, 64);
    body.collapse_id = `call-${push.data.callId}`.slice(0, 64);
  }
  return body;
}
