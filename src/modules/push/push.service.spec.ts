import { describe, expect, it, vi } from 'vitest';
import { ONESIGNAL_DEFAULT_URL, PushService } from './push.service';
import { chatPush, notificationPush } from './push-payload';

const KEY = 'test-rest-key';
const config = (values: Record<string, string | undefined>) => ({ get: (name: string) => values[name] }) as never;
const configured = () => new PushService(config({ ONESIGNAL_APP_ID: 'app-1', ONESIGNAL_REST_API_KEY: KEY }));
const PUSH = chatPush({ senderName: 'A', conversationId: 'c', messageId: 'm', content: 'xin chào' });

function fakeFetch(status: number, json: unknown) {
  return vi.fn(async (_url: string, _init: { headers: Record<string, string>; body: string }) => ({ ok: status >= 200 && status < 300, status, json: async () => json }));
}

describe('PushService', () => {
  it('is off and sends nothing without both settings', async () => {
    for (const values of [{}, { ONESIGNAL_APP_ID: 'app-1' }, { ONESIGNAL_REST_API_KEY: KEY }, { ONESIGNAL_APP_ID: ' ', ONESIGNAL_REST_API_KEY: ' ' }]) {
      const service = new PushService(config(values));
      const fetch = fakeFetch(200, { id: 'x' });
      service.useFetch(fetch as never);
      expect(service.enabled).toBe(false);
      await expect(service.send(PUSH, ['u1'])).resolves.toBe(false);
      service.dispatch(PUSH, ['u1']);
      service.dispatchNotifications([{ id: 'n', user_id: 'u1', title: 't', message: 'm', type: 'INFO', reference_id: null, reference_type: null }]);
      expect(fetch).not.toHaveBeenCalled();
    }
  });

  it('posts one request with the key in the header and the accounts as external ids', async () => {
    const service = configured();
    const fetch = fakeFetch(200, { id: 'notif-1' });
    service.useFetch(fetch as never);

    await expect(service.send(PUSH, ['u1', 'u1', '', 'u2'])).resolves.toBe(true);

    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0];
    expect(url).toBe(ONESIGNAL_DEFAULT_URL);
    expect(init.headers.Authorization).toBe(`Key ${KEY}`);
    const body = JSON.parse(init.body);
    expect(body.app_id).toBe('app-1');
    expect(body.include_aliases).toEqual({ external_id: ['u1', 'u2'] });
    // The key never travels in the body.
    expect(init.body).not.toContain(KEY);
  });

  it('reports false when nobody has a subscribed phone', async () => {
    const service = configured();
    service.useFetch(fakeFetch(200, { id: '', errors: { invalid_aliases: { external_id: ['u1'] } } }) as never);
    await expect(service.send(PUSH, ['u1'])).resolves.toBe(false);
  });

  it('never throws: refused, network error and timeout all come back as false', async () => {
    const service = configured();
    service.useFetch(fakeFetch(400, { errors: ['bad'] }) as never);
    await expect(service.send(PUSH, ['u1'])).resolves.toBe(false);

    service.useFetch((async () => { throw new Error('ECONNRESET'); }) as never);
    await expect(service.send(PUSH, ['u1'])).resolves.toBe(false);

    service.useFetch((async () => { throw Object.assign(new Error('aborted'), { name: 'TimeoutError' }); }) as never);
    await expect(service.send(PUSH, ['u1'])).resolves.toBe(false);

    service.useFetch((async () => ({ ok: true, status: 200, json: async () => { throw new Error('not json'); } })) as never);
    await expect(service.send(PUSH, ['u1'])).resolves.toBe(false);
  });

  it('sends nothing for an empty recipient list', async () => {
    const service = configured();
    const fetch = fakeFetch(200, { id: 'x' });
    service.useFetch(fetch as never);
    await expect(service.send(PUSH, [])).resolves.toBe(false);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('dispatch does not wait on OneSignal and swallows its failure', async () => {
    const service = configured();
    let release!: () => void;
    const fetch = vi.fn(() => new Promise((resolve) => { release = () => resolve({ ok: false, status: 500, json: async () => ({}) }); }));
    service.useFetch(fetch as never);

    expect(service.dispatch(PUSH, ['u1'])).toBeUndefined();
    expect(fetch).toHaveBeenCalledTimes(1);
    release();
    await new Promise((r) => setTimeout(r, 0));
  });

  it('groups identical notices into one request and keeps different ones apart', async () => {
    const service = configured();
    const fetch = fakeFetch(200, { id: 'x' });
    service.useFetch(fetch as never);
    const same = { title: 'Thông báo', message: 'Bảo trì tối nay', type: 'SYSTEM_BROADCAST', reference_id: null, reference_type: null };

    service.dispatchNotifications([
      { id: 'a', user_id: 'u1', ...same },
      { id: 'b', user_id: 'u2', ...same },
      { id: 'c', user_id: 'u3', title: 'Đơn đã huỷ', message: 'Đơn FH-1 đã huỷ', type: 'ORDER_CANCELLED', reference_id: 'o1', reference_type: 'SERVICE_ORDER' },
    ]);

    expect(fetch).toHaveBeenCalledTimes(2);
    const bodies = fetch.mock.calls.map(([, init]) => JSON.parse(init.body));
    expect(bodies[0].include_aliases.external_id).toEqual(['u1', 'u2']);
    expect(bodies[1].include_aliases.external_id).toEqual(['u3']);
    expect(bodies[1].data).toEqual(notificationPush({ id: 'c', user_id: 'u3', title: 'Đơn đã huỷ', message: 'Đơn FH-1 đã huỷ', type: 'ORDER_CANCELLED', reference_id: 'o1', reference_type: 'SERVICE_ORDER' }).data);
  });
});
