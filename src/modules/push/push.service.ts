// src/modules/push/push.service.ts
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NotificationRow, PushMessage, groupNotificationPushes, oneSignalRequest } from './push-payload';

export const ONESIGNAL_DEFAULT_URL = 'https://api.onesignal.com/notifications?c=push';
/** A push is a courtesy: the request never holds anything up for longer than this. */
export const PUSH_TIMEOUT_MS = 5_000;

type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal }) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}>;

/**
 * Phone notifications through OneSignal (PO 28/11/2026). A device is tied to an account by
 * OneSignal's external_id, which the app sets to the user id after sign-in, so no table or
 * column stores tokens.
 *
 * Every method is best effort and never throws: callers run after their write has committed
 * and must not slow down or fail because a push did not go out. Without ONESIGNAL_APP_ID and
 * ONESIGNAL_REST_API_KEY nothing is sent and one line is logged at start-up.
 */
@Injectable()
export class PushService {
  private readonly logger = new Logger(PushService.name);
  private readonly appId: string;
  private readonly apiKey: string;
  private readonly url: string;
  private fetchImpl: FetchLike = (url, init) => fetch(url, init) as never;

  constructor(config: ConfigService) {
    this.appId = (config.get<string>('ONESIGNAL_APP_ID') ?? '').trim();
    this.apiKey = (config.get<string>('ONESIGNAL_REST_API_KEY') ?? '').trim();
    this.url = (config.get<string>('ONESIGNAL_API_URL') ?? '').trim() || ONESIGNAL_DEFAULT_URL;
    if (!this.enabled) this.logger.log('Push notifications off: ONESIGNAL_APP_ID or ONESIGNAL_REST_API_KEY is not set');
  }

  get enabled(): boolean {
    return !!this.appId && !!this.apiKey;
  }

  /** Tests swap the network for a fake. */
  useFetch(fetchImpl: FetchLike): void {
    this.fetchImpl = fetchImpl;
  }

  /**
   * Sends one push to these accounts and tells whether OneSignal had a device for at least one
   * of them. false on any failure, on no key, and when nobody has the app signed in.
   */
  async send(push: PushMessage, userIds: string[]): Promise<boolean> {
    const ids = [...new Set(userIds.filter((id) => typeof id === 'string' && id.length > 0))];
    if (!this.enabled || ids.length === 0) return false;
    try {
      const response = await this.fetchImpl(this.url, {
        method: 'POST',
        headers: {
          Authorization: `Key ${this.apiKey}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify(oneSignalRequest(this.appId, push, ids)),
        signal: AbortSignal.timeout(PUSH_TIMEOUT_MS),
      });
      const json = (await response.json().catch(() => ({}))) as { id?: unknown; errors?: unknown };
      if (!response.ok) {
        // Never log the request: it carries the key in its headers. The status and OneSignal's reason are enough.
        this.logger.warn(`Push (${push.data.kind}) refused by OneSignal: HTTP ${response.status} ${describeErrors(json.errors)}`);
        return false;
      }
      // An empty id means no recipient had a subscribed device (signed out, web only, no app).
      return typeof json.id === 'string' && json.id.length > 0;
    } catch (error) {
      this.logger.warn(`Push (${push.data.kind}) not sent: ${(error as Error)?.name === 'TimeoutError' ? 'timed out' : (error as Error)?.message}`);
      return false;
    }
  }

  /** Fire and forget: for callers that never wait on the outcome. */
  dispatch(push: PushMessage, userIds: string[]): void {
    if (!this.enabled) return;
    void this.send(push, userIds);
  }

  /** The notices the realtime listener just read after commit, grouped so identical ones share a request. */
  dispatchNotifications(rows: NotificationRow[]): void {
    if (!this.enabled || rows.length === 0) return;
    for (const { push, userIds } of groupNotificationPushes(rows)) this.dispatch(push, userIds);
  }
}

function describeErrors(errors: unknown): string {
  if (!errors) return '';
  try {
    return JSON.stringify(errors).slice(0, 300);
  } catch {
    return '';
  }
}
