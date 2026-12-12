import { INestApplication } from '@nestjs/common';
import { DataSource } from 'typeorm';
import request from 'supertest';
import { randomUUID } from 'crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';

type Session = { accessToken: string; user: { id: string; email: string } };
type Context = { app: INestApplication; db: DataSource; register: () => Promise<Session>; admin: Session; password: string };

/**
 * SEP-184: limits on every route, temporary blocks, login lockout, the AI
 * allowance, the captcha on the web and the admin security page, over real
 * HTTP, JWT and PostgreSQL.
 */
export function registerSecurityCases(context: () => Context) {
  describe('SEP-184 basic protection against spam and guessing', () => {
    const http = () => request(context().app.getHttpServer());
    const as = (s: Session) => ({ Authorization: `Bearer ${s.accessToken}` });
    const code = (r: request.Response) => r.body?.error?.code;
    const heavyRoutes = (id: string) => [
      `/api/v1/bookings/${id}/technician-candidates`,
      `/api/v1/bookings/${id}/available-slots`,
      `/api/v1/visit-groups/${id}/technician-candidates`,
      `/api/v1/service-orders/${id}/warranty-claims/available-slots`,
    ];

    afterEach(() => {
      delete process.env.AI_DAILY_ASK;
    });

    it('lets a customer sort and pick technicians 30 times a minute, then asks them to slow down', async () => {
      const customer = await context().register();
      const other = await context().register();
      const route = `/api/v1/bookings/${randomUUID()}/technician-candidates`;
      for (let i = 0; i < 30; i++) {
        const r = await http().get(route).set(as(customer));
        expect(r.status, JSON.stringify(r.body)).not.toBe(429);
      }
      const refused = await http().get(route).set(as(customer));
      expect(refused.status).toBe(429);
      expect(code(refused)).toBe('RATE_LIMITED');
      expect(refused.headers['retry-after']).toBeDefined();
      // Another customer, from the same address, is not affected; nor is reading something else.
      expect((await http().get(route).set(as(other))).status).not.toBe(429);
      expect((await http().get('/api/v1/auth/me').set(as(customer))).status).toBe(200);
    });

    it('blocks an account that keeps hitting limits on every route, lets others through, and an admin can release it', async () => {
      const spammer = await context().register();
      const bystander = await context().register();
      const id = randomUUID();
      for (let i = 0; i < 30; i++) await http().get(heavyRoutes(id)[0]).set(as(spammer));
      // Each further heavy route is refused: one strike per route.
      for (const route of [...heavyRoutes(id), `/api/v1/bookings/${id}/matching/extend`]) {
        const method = route.endsWith('extend') ? 'post' : 'get';
        expect((await http()[method](route).set(as(spammer))).status).toBe(429);
      }
      const me = await http().get('/api/v1/auth/me').set(as(spammer));
      expect(me.status).toBe(429);
      expect(code(me)).toBe('TEMPORARILY_BLOCKED');
      expect(me.body.error.message).toContain('tạm khoá');
      expect((await http().get('/api/v1/auth/me').set(as(bystander))).status).toBe(200);

      const admin = context().admin;
      const blocks = await http().get('/api/v1/admin/security/blocks').set(as(admin)).expect(200);
      const row = blocks.body.data.find((b: { subject: string }) => b.subject === `user:${spammer.user.id}`);
      expect(row).toMatchObject({ kind: 'account', user: { id: spammer.user.id } });

      await http().post('/api/v1/admin/security/blocks/release').query({ subject: `user:${spammer.user.id}` }).set(as(admin)).expect(200);
      expect((await http().get('/api/v1/auth/me').set(as(spammer))).status).toBe(200);

      // The security monitor writes its audit rows without waiting (fire and forget), so the last one can land after the response.
      await vi.waitFor(async () => {
        const audit = await context().db.query(
          `SELECT action FROM audit_logs WHERE resource_type = 'security' AND resource_id = $1 ORDER BY created_at`,
          [`user:${spammer.user.id}`],
        );
        expect(audit.map((a: { action: string }) => a.action)).toEqual(
          expect.arrayContaining(['SECURITY_TEMP_BLOCKED', 'SECURITY_ADMIN_UNBLOCK']),
        );
      }, { timeout: 5000, interval: 100 });
    });

    it('locks a login after 5 wrong passwords, even with the right one, and only for that account', async () => {
      const victim = await context().register();
      const neighbour = await context().register();
      for (let i = 0; i < 5; i++) {
        await http().post('/api/v1/auth/login').send({ identifier: victim.user.email, password: 'WrongPassword1!' }).expect(401);
      }
      const locked = await http().post('/api/v1/auth/login').send({ identifier: victim.user.email, password: context().password });
      expect(locked.status).toBe(429);
      expect(code(locked)).toBe('LOGIN_LOCKED');
      await http().post('/api/v1/auth/login').send({ identifier: neighbour.user.email, password: context().password }).expect(200);
    });

    it('asks the web for a captcha on sign-up only when a secret is configured, and never the mobile app', async () => {
      const body = () => ({ email: `${randomUUID()}@example.test`, password: context().password, fullName: 'Captcha Test' });
      process.env.TURNSTILE_SECRET = '2x0000000000000000000000000000000AA';
      try {
        const web = await http().post('/api/v1/auth/register').set('X-Client', 'web').send(body());
        expect(web.status).toBe(400);
        expect(code(web)).toBe('CAPTCHA_REQUIRED');
        await http().post('/api/v1/auth/register').send(body()).expect(201);
      } finally {
        delete process.env.TURNSTILE_SECRET;
      }
      await http().post('/api/v1/auth/register').set('X-Client', 'web').send(body()).expect(201);
    });

    it("stops a customer's questions to the assistant at the day's allowance, with its own code", async () => {
      process.env.AI_DAILY_ASK = '2';
      const customer = await context().register();
      for (let i = 0; i < 2; i++) {
        const r = await http().post('/api/v1/ai/chat/ask').set(as(customer)).send({ question: 'máy lạnh không mát' });
        expect(r.status, JSON.stringify(r.body)).not.toBe(429);
      }
      const refused = await http().post('/api/v1/ai/chat/ask').set(as(customer)).send({ question: 'máy lạnh không mát' });
      expect(refused.status).toBe(429);
      expect(code(refused)).toBe('AI_DAILY_QUOTA');
      // The allowance is not a strike: the rest of the app still works.
      expect((await http().get('/api/v1/auth/me').set(as(customer))).status).toBe(200);
    });

    it('shows the security page to an admin only', async () => {
      const customer = await context().register();
      await http().get('/api/v1/auth/me').set(as(customer)).expect(200);
      expect((await http().get('/api/v1/admin/security/overview').set(as(customer))).status).toBe(403);
      const overview = await http().get('/api/v1/admin/security/overview').set(as(context().admin)).expect(200);
      expect(overview.body.data.last24h.requests).toBeGreaterThan(0);
      for (const view of ['timeseries?hours=1', 'events', 'errors', 'top?by=route']) {
        await http().get(`/api/v1/admin/security/${view}`).set(as(context().admin)).expect(200);
      }
      await http().post('/api/v1/admin/security/blocks/release').query({ subject: 'nonsense' }).set(as(context().admin)).expect(400);
    });

    it('never limits health checks', async () => {
      for (let i = 0; i < 700; i++) {
        const r = await http().get('/health');
        if (r.status !== 200) throw new Error(`health answered ${r.status} on call ${i + 1}`);
      }
    }, 60000);
  });
}
