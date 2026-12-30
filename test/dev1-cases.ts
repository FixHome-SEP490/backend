import { INestApplication } from '@nestjs/common';
import { DataSource } from 'typeorm';
import request from 'supertest';
import { randomUUID } from 'crypto';
import { createRequire } from 'module';
import { resolve } from 'path';
import { getStorageToken, ThrottlerStorageService } from '@nestjs/throttler';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { NO_DEPARTURE_CANCEL_REASON } from '../src/modules/service-orders/no-departure';
import { kycBucket } from './kyc-bucket';

type Session = { accessToken: string; user: { id: string } };
type Context = { app: INestApplication; db: DataSource; register: () => Promise<Session>; provisionTechnician: () => Promise<Session> };
const runtimeRequire = createRequire(resolve('package.json'));
const unwrap = (body: any): any => body?.data !== undefined ? unwrap(body.data) : body;
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');

/** Real HTTP/JWT/RBAC/Postgres; only the external Supabase transport is mocked. */
export function registerDev1Cases(context: () => Context) {
  describe('DEV1 booking and order business regression', () => {
    let storage: any;
    // These cases walk orders booked two days ahead; setting out opens one hour before
    // the appointment (PO 08/10/2026), so the window is widened here and the rule itself
    // has its own case below.
    const setDepartEarlyMinutes = async (minutes: number) => {
      const { BusinessConfigService } = runtimeRequire('./dist/modules/system-config/business-config.service.js');
      await context().db.query(`UPDATE "system_configs" SET "value" = $1 WHERE "key" = 'order.depart_early_minutes'`, [String(minutes)]);
      context().app.get(BusinessConfigService).invalidateCache();
    };
    beforeAll(async () => {
      await setDepartEarlyMinutes(100000);
      const { OrderEvidenceStorage } = runtimeRequire('./dist/modules/media/order-evidence-storage.service.js');
      storage = context().app.get(OrderEvidenceStorage);
      vi.spyOn(storage, 'upload').mockImplementation(async (order: any, owner: any) => `storage://test/${order}/${owner}/${randomUUID()}`);
      vi.spyOn(storage, 'signedUrl').mockResolvedValue('https://storage.example.test/signed-test-object');
    });
    afterAll(() => vi.restoreAllMocks());
    const post = (path: string, session: Session, body: object = {}) => request(context().app.getHttpServer()).post(`/api/v1${path}`).set('Authorization', `Bearer ${session.accessToken}`).send(body);
    const get = (path: string, session: Session) => request(context().app.getHttpServer()).get(`/api/v1${path}`).set('Authorization', `Bearer ${session.accessToken}`);
    const patch = (path: string, session: Session, body: object = {}) => request(context().app.getHttpServer()).patch(`/api/v1${path}`).set('Authorization', `Bearer ${session.accessToken}`).send(body);
    const save = (entity: string, data: object) => context().db.getRepository(entity).save(data);
    const denied = (response: request.Response) => expect(response.status, JSON.stringify(response.body)).toBeGreaterThanOrEqual(400);
    // CI 882: /auth/register allows 5 a minute and the spec only clears the throttle before each it(), so a case that
    // builds several fixtures ran into 429. Each fixture starts from clear counters, as a fresh it() would.
    const clearThrottles = () => {
      const throttles = context().app.get<ThrottlerStorageService>(getStorageToken());
      throttles.onApplicationShutdown();
      throttles.storage.clear();
      runtimeRequire('./dist/modules/security/security-monitor.js').securityMonitor.reset();
      runtimeRequire('./dist/modules/security/login-attempts.js').loginAttempts.reset();
    };
    async function fixture(pricingMode = 'fixed_price') {
      clearThrottles();
      const { db, register, provisionTechnician } = context();
      const owner = await register(), outsider = await register();
      const tech = await provisionTechnician(), spare = await provisionTechnician();
      const category = await save('ServiceCategory', { name: 'DEV1 fixture', code: randomUUID() });
      const service = await save('Service', { categoryId: category.id, name: 'Repair fixture', code: randomUUID(), pricingMode, fixedPrice: pricingMode === 'fixed_price' ? 200000 : null, scopeDescription: 'Fixture scope', unit: 'job' });
      const address = await save('Address', { userId: owner.user.id, line1: '1 Test Street', district: 'D1', province: 'P1', lat: 10.77, lng: 106.69 });
      for (const actor of [tech, spare]) {
        // Synthetic balance in this E2E's private schema, as in the custody fixture;
        // satisfy #42 without calling a top-up/payment provider or weakening eligibility.
        await save('Wallet', { technicianId: actor.user.id, balance: 1000000 });
        const profile = await db.getRepository('TechnicianProfile').findOneByOrFail({ userId: actor.user.id });
        // This fixture represents a technician eligible for work after final approval.
        await db.getRepository('TechnicianProfile').update(profile.id, {
          verificationStatus: 'verified',
          onboardingStatus: 'approved',
          isAvailable: true,
        });
        await save('TechnicianSkill', { technicianId: profile.id, serviceId: service.id, listedLaborPrice: 100000, verificationStatus: 'verified' });
        await save('Address', { userId: actor.user.id, line1: 'Tech shop', district: 'D1', province: 'P1', lat: 10.77, lng: 106.69, isDefault: true });
        for (let dayOfWeek = 0; dayOfWeek < 7; dayOfWeek++) await save('TechnicianSchedule', { technicianId: profile.id, dayOfWeek, startTime: '08:00', endTime: '18:00' });
      }
      const start = new Date(); start.setUTCDate(start.getUTCDate() + 2); start.setUTCHours(1, 0, 0, 0);
      const body = { serviceId: service.id, addressId: address.id, description: 'Repair the fixture', quantity: 2, preferredStartAt: start.toISOString(), preferredEndAt: new Date(+start + 3600000).toISOString() };
      const create = async () => { const response = await post('/bookings', owner, body); expect(response.status, JSON.stringify(response.body)).toBe(201); return unwrap(response.body); };
      return { owner, outsider, tech, spare, service, address, body, create };
    }
    /** What the manager's screen showed when they pressed cancel. */
    const seen = async (orderId: string, manager: Session) => {
      const order = unwrap((await get(`/service-orders/${orderId}`, manager).expect(200)).body);
      return { expectedAssignmentId: order.activeAssignmentId as string | null, expectedStatus: order.status as string };
    };
    async function accept(f: Awaited<ReturnType<typeof fixture>>, booking?: any) {
      booking ??= await f.create();
      await post(`/bookings/${booking.id}/shortlist`, f.owner, { technicianIds: [f.tech.user.id, f.spare.user.id] }).expect(201);
      const invitation = await context().db.getRepository('BookingInvitation').findOneByOrFail({ bookingId: booking.id, status: 'pending' });
      const result = unwrap((await post(`/invitations/${invitation.id}/respond`, f.tech, { action: 'ACCEPT' }).expect(200)).body);
      return { order: result.serviceOrder, invitation, booking };
    }
    const evidence = (orderId: string, actor: Session, type: string) => request(context().app.getHttpServer()).post(`/api/v1/service-orders/${orderId}/evidence`).set('Authorization', `Bearer ${actor.accessToken}`).field('type', type).attach('file', png, { filename: 'evidence.png', contentType: 'image/png' });
    async function arrived(orderId: string, actor: Session) {
      await post(`/service-orders/${orderId}/en-route`, actor).expect(200);
      const result = unwrap((await post(`/service-orders/${orderId}/check-in`, actor, { lat: 10.77, lng: 106.69, accuracyMeters: 5 }).expect(200)).body);
      expect(result.result).toBe('valid');
      // Check-in is the GPS fix plus the technician's face (PO 11/10/2026).
      await evidence(orderId, actor, 'checkin_face').expect(201);
      await evidence(orderId, actor, 'before').expect(201);
    }

    it("tells the AI a signed-in customer's own earlier repairs, and nobody else's", async () => {
      const { AiDiagnosisService } = runtimeRequire('./dist/modules/ai-diagnosis/ai-diagnosis.service.js');
      const { of } = runtimeRequire('rxjs');
      const http = (context().app.get(AiDiagnosisService) as any).httpService;
      const sent: Array<Record<string, any>> = [];
      const spy = vi.spyOn(http, 'post').mockImplementation(((_url: string, body: Record<string, any>) => {
        sent.push(body);
        return of({ data: { sessionId: `ai-${randomUUID()}`, status: 'ok', answerVi: 'Dạ.', recommendedServices: [] } });
      }) as any);
      try {
        const f = await fixture();
        const { booking } = await accept(f);
        await f.create(); // still waiting for a technician: not a repair yet
        const vnDay = new Date(new Date(booking.preferredStartAt).getTime() + 7 * 3600000).toISOString().slice(0, 10);
        await post('/ai/chat/ask', f.owner, { question: 'máy lạnh không mát' }).expect(200);
        expect(sent[0].pastJobs).toEqual([{ serviceVi: 'Repair fixture', date: vnDay, status: 'SCHEDULED' }]);
        await post('/ai/diagnoses', f.owner, { description: 'máy lạnh không mát' }).expect(200);
        expect(sent[1].pastJobs).toEqual([{ serviceVi: 'Repair fixture', date: vnDay, status: 'SCHEDULED' }]);
        expect(JSON.stringify(sent[0])).not.toContain('1 Test Street');
        await post('/ai/chat/ask', f.outsider, { question: 'máy lạnh không mát' }).expect(200);
        expect(sent[2]).not.toHaveProperty('pastJobs');
        await post('/ai/chat/ask', f.tech, { question: 'máy lạnh không mát' }).expect(200);
        expect(sent[3]).not.toHaveProperty('pastJobs');
      } finally {
        spy.mockRestore();
      }
    });

    it('order lists read the page in bulk and show each order exactly as its detail does', async () => {
      const f = await fixture();
      const started = await accept(f);
      await arrived(started.order.id, f.tech);
      // Same technician, the next day: a session already booked would refuse the invitation.
      const nextDay = (iso: string) => new Date(Date.parse(iso) + 86400000).toISOString();
      const later = await post('/bookings', f.owner, { ...f.body, preferredStartAt: nextDay(f.body.preferredStartAt), preferredEndAt: nextDay(f.body.preferredEndAt) });
      expect(later.status, JSON.stringify(later.body)).toBe(201);
      const waiting = await accept(f, unwrap(later.body));
      // A booking past matching is answered from one read, still the full booking with its order.
      const booked = unwrap((await get(`/bookings/${waiting.booking.id}`, f.owner).expect(200)).body);
      expect(booked).toMatchObject({ id: waiting.booking.id, status: 'matched', serviceOrderId: waiting.order.id });
      expect(booked.addressTextSnapshot).toContain('1 Test Street');
      expect(unwrap((await get(`/bookings/${waiting.booking.id}`, f.tech).expect(200)).body)).toMatchObject({ id: waiting.booking.id, serviceOrderId: waiting.order.id });
      denied(await get(`/bookings/${waiting.booking.id}`, f.outsider));
      for (const actor of [f.owner, f.tech]) {
        const list = unwrap((await get('/service-orders/my?page=1&pageSize=20', actor).expect(200)).body);
        for (const id of [started.order.id, waiting.order.id]) {
          const detail = unwrap((await get(`/service-orders/${id}`, actor).expect(200)).body);
          expect(list.find((row: { id: string }) => row.id === id)).toEqual(detail);
        }
      }
      const detail = unwrap((await get(`/service-orders/${started.order.id}`, f.owner).expect(200)).body);
      expect(detail).toMatchObject({ arrivalVerified: true, beforeEvidenceCount: 1, afterEvidenceCount: 0, technician: { id: f.tech.user.id } });
      expect(detail.timeline.length).toBeGreaterThan(1);
    });

    it('validates booking DTO, address ownership, snapshots and creates no pre-Accept order', async () => {
      const f = await fixture();
      for (const changes of [{ preferredEndAt: undefined }, { quantity: 0 }, { quantity: 1.5 }, { preferredStartAt: '2020-01-01T00:00:00Z' }, { status: 'matched' }]) denied(await post('/bookings', f.owner, { ...f.body, ...changes }));
      denied(await post('/bookings', f.outsider, f.body));
      denied(await post('/bookings', f.tech, f.body));
      const b = await f.create();
      expect(b.fixedUnitPriceSnapshot).toBe('200000.00');
      expect(await context().db.getRepository('ServiceOrder').count({ where: { bookingId: b.id } })).toBe(0);
      await context().db.getRepository('Address').update(f.address.id, { line1: 'Changed later' });
      const read = unwrap((await get(`/bookings/${b.id}`, f.owner).expect(200)).body);
      expect(read.addressTextSnapshot).toContain('1 Test Street');
      denied(await get(`/bookings/${b.id}`, f.outsider));
      denied(await post(`/bookings/${b.id}/shortlist`, f.owner, { technicianIds: [f.tech.user.id, f.tech.user.id] }));
    });

    it('tells the customer over HTTP that an address outside every technician area is out of coverage (bug 41)', async () => {
      const f = await fixture(), db = context().db;
      // A verified technician with the skill but no work address is never matched anywhere; it must not hide the reason.
      const unplaced = await context().provisionTechnician();
      const unplacedProfile = await db.getRepository('TechnicianProfile').findOneByOrFail({ userId: unplaced.user.id });
      await db.getRepository('TechnicianProfile').update(unplacedProfile.id, { verificationStatus: 'verified', isAvailable: true });
      await save('TechnicianSkill', { technicianId: unplacedProfile.id, serviceId: f.service.id, listedLaborPrice: 100000, verificationStatus: 'verified' });
      const hanoi = await save('Address', { userId: f.owner.user.id, line1: '12 Phố Huế', district: 'Hai Bà Trưng', province: 'Hà Nội', lat: 21.0136, lng: 105.8512 });
      const far = unwrap((await post('/bookings', f.owner, { ...f.body, addressId: hanoi.id }).expect(201)).body);

      const diagnosed = await get(`/bookings/${far.id}/technician-candidates?diagnostics=1`, f.owner).expect(200);
      expect(diagnosed.body).toMatchObject({ success: true, data: [], meta: { emptyReason: 'OUTSIDE_COVERAGE' } });
      // Mobile reads the old shape: a plain list in data and nothing else.
      const legacy = await get(`/bookings/${far.id}/technician-candidates`, f.owner).expect(200);
      expect(legacy.body.data).toEqual([]);
      expect(legacy.body).not.toHaveProperty('meta');
      expect(legacy.body).not.toHaveProperty('emptyReason');

      // In the area the list is filled and no reason is given.
      const near = await f.create();
      const listed = await get(`/bookings/${near.id}/technician-candidates?diagnostics=1`, f.owner).expect(200);
      expect(listed.body.data.map((c: any) => c.userId).sort()).toEqual([f.tech.user.id, f.spare.user.id].sort());
      // The owner's own address rides in meta, for the "technicians near you" map.
      expect(listed.body.meta).toEqual({ emptyReason: null, customerLocation: { lat: expect.any(Number), lng: expect.any(Number) } });
      // Somebody else's booking is still refused before any technician is read.
      denied(await get(`/bookings/${far.id}/technician-candidates?diagnostics=1`, f.outsider));
    });

    it('reads a technician profile with each relation in its own query, complete and without duplicates (PO 14/10/2026)', async () => {
      const f = await fixture();
      const profile = await context().db.getRepository('TechnicianProfile').findOneByOrFail({ userId: f.tech.user.id });
      const category = await save('ServiceCategory', { name: 'Join fixture', code: randomUUID() });
      for (let i = 0; i < 2; i++) {
        const extra = await save('Service', { categoryId: category.id, name: `Join ${i}`, code: randomUUID(), pricingMode: 'fixed_price', fixedPrice: 100000, scopeDescription: 'x', unit: 'job' });
        await save('TechnicianSkill', { technicianId: profile.id, serviceId: extra.id, listedLaborPrice: 100000, verificationStatus: 'verified' });
      }
      for (let i = 0; i < 4; i++) await save('TechnicianServiceArea', { technicianId: profile.id, provinceCode: 'P1', districtCode: `D${i}` });
      for (let i = 0; i < 2; i++) await save('TechnicianTimeOff', { technicianId: profile.id, startAt: new Date(Date.now() + (i + 10) * 86400000), endAt: new Date(Date.now() + (i + 10.5) * 86400000), reason: `off ${i}` });
      // Joined in one statement this would be 3 skills x 4 areas x 7 schedule rows x 2 days off = 168 rows.
      const read = unwrap((await get('/technicians/me/profile', f.tech).expect(200)).body);
      expect(read.skills).toHaveLength(3);
      expect(read.skills.every((s: any) => s.service?.id)).toBe(true);
      expect(read.serviceAreas.map((a: any) => a.districtCode).sort()).toEqual(['D0', 'D1', 'D2', 'D3']);
      expect(read.schedules).toHaveLength(7);
      expect(read.timeOffs).toHaveLength(2);
    });

    it('answers a too-long day-off reason with 400, never 500, and keeps the 255-character limit of the column', async () => {
      const f = await fixture();
      const startAt = new Date(Date.now() + 20 * 86400000).toISOString(), endAt = new Date(Date.now() + 21 * 86400000).toISOString();
      const tooLong = await post('/technicians/me/time-off', f.tech, { startAt, endAt, reason: 'a'.repeat(256) });
      expect(tooLong.status, JSON.stringify(tooLong.body)).toBe(400);
      const atLimit = await post('/technicians/me/time-off', f.tech, { startAt, endAt, reason: 'a'.repeat(255) });
      expect(atLimit.status, JSON.stringify(atLimit.body)).toBe(201);
    });

    it('refuses a day off over an accepted job or over a day off already declared (bug 444)', async () => {
      const f = await fixture();
      const { order, booking } = await accept(f);
      const window = await context().db.getRepository('Booking').findOneByOrFail({ id: booking.id });
      const over = await post('/technicians/me/time-off', f.tech, {
        startAt: new Date(new Date(window.preferredStartAt).getTime() - 3600000).toISOString(),
        endAt: new Date(new Date(window.preferredEndAt).getTime() + 3600000).toISOString() });
      expect(over.status, JSON.stringify(over.body)).toBe(400);
      expect(JSON.stringify(over.body)).toContain(order.code);
      const startAt = new Date(Date.now() + 30 * 86400000).toISOString(), endAt = new Date(Date.now() + 31 * 86400000).toISOString();
      expect((await post('/technicians/me/time-off', f.tech, { startAt, endAt })).status).toBe(201);
      const twice = await post('/technicians/me/time-off', f.tech, {
        startAt: new Date(Date.now() + 30.5 * 86400000).toISOString(), endAt: new Date(Date.now() + 32 * 86400000).toISOString() });
      expect(twice.status, JSON.stringify(twice.body)).toBe(400);
      expect(await context().db.getRepository('TechnicianTimeOff').count({ where: { technicianId: (await context().db.getRepository('TechnicianProfile').findOneByOrFail({ userId: f.tech.user.id })).id } })).toBe(1);
    });

    it('lists conversations with only the counterpart fields the thread list shows (PO 14/10/2026)', async () => {
      const f = await fixture();
      const b = await f.create();
      await context().db.getRepository('User').update(f.tech.user.id, { fullName: 'Thợ Trò Chuyện' });
      await context().db.getRepository('User').update(f.owner.user.id, { fullName: 'Khách Trò Chuyện' });
      const older = await save('Conversation', { bookingId: b.id, customerId: f.owner.user.id, technicianId: f.tech.user.id, serviceNameSnapshot: 'Repair fixture', lastMessageAt: new Date(Date.now() - 60000), lastMessagePreview: 'cũ' });
      const newer = await save('Conversation', { bookingId: b.id, customerId: f.owner.user.id, technicianId: f.spare.user.id, serviceNameSnapshot: 'Repair fixture', lastMessageAt: new Date(), lastMessagePreview: 'mới' });
      // PO 24/12/2026 (S5): before an order exists only a technician with a live invitation has an open thread.
      await context().db.getRepository('Booking').update(b.id, { status: 'matching' });
      const invited = await save('BookingInvitation', { bookingId: b.id, technicianId: f.tech.user.id, status: 'pending', expiresAt: new Date(Date.now() + 600000) });
      const mine = unwrap((await get('/conversations', f.owner).expect(200)).body);
      expect(mine.map((c: any) => c.id)).toEqual([newer.id, older.id]);
      expect(mine[1]).toMatchObject({ bookingId: b.id, serviceName: 'Repair fixture', lastMessagePreview: 'cũ', status: 'active', canSend: true });
      expect(mine[0]).toMatchObject({ status: 'active', canSend: false });
      expect(mine[1].counterpart).toEqual({ id: f.tech.user.id, fullName: 'Thợ Trò Chuyện', avatarUrl: null, role: 'technician' });
      expect(JSON.stringify(mine)).not.toMatch(/email|phone|password/i);
      const theirs = unwrap((await get('/conversations', f.tech).expect(200)).body);
      expect(theirs).toHaveLength(1);
      expect(theirs[0].counterpart).toMatchObject({ id: f.owner.user.id, fullName: 'Khách Trò Chuyện' });
      // PO 18/10/2026: threads about the same service with the same person are told apart by the order code.
      expect(mine[1].orderCode).toBeNull();
      await context().db.getRepository('BookingInvitation').update(invited.id, { status: 'expired' });
      const { order } = await accept(f);
      const withOrder = unwrap((await get('/conversations', f.owner).expect(200)).body).find((c: any) => c.serviceOrderId === order.id);
      expect(withOrder?.orderCode).toBe(order.code);
      expect(unwrap((await get(`/conversations/${withOrder.id}`, f.tech).expect(200)).body).orderCode).toBe(order.code);
    });

    it('resets reputation every period on the real database, skipping recent and locked accounts (PO 14/10/2026)', async () => {
      const { ReputationService } = runtimeRequire('./dist/modules/reputation/reputation.service.js');
      const service = context().app.get(ReputationService);
      const [due, recent, locked] = [await context().register(), await context().register(), await context().register()];
      const db = context().db;
      await db.query(`UPDATE users SET reputation_points = 60, reputation_period_start = now() - interval '3 months' WHERE id = $1`, [due.user.id]);
      await db.query(`UPDATE users SET reputation_points = 70, reputation_period_start = now() - interval '10 days' WHERE id = $1`, [recent.user.id]);
      await db.query(`UPDATE users SET reputation_points = 50, reputation_period_start = now() - interval '3 months', status = 'locked' WHERE id = $1`, [locked.user.id]);
      // Before 14/10/2026 this threw "invalid input syntax for type integer: NaN" on every run.
      await expect(service.resetSweep()).resolves.toBeGreaterThanOrEqual(1);
      const points = async (id: string) => Number((await db.query('SELECT reputation_points FROM users WHERE id = $1', [id]))[0].reputation_points);
      expect(await points(due.user.id)).toBe(100);
      expect(await points(recent.user.id)).toBe(70);
      expect(await points(locked.user.id)).toBe(50);
      const [event] = await db.query(`SELECT kind, delta, points_after FROM reputation_events WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1`, [due.user.id]);
      expect(event).toMatchObject({ kind: 'reset', delta: 40, points_after: 100 });
      // A second run finds nothing due and writes nothing.
      await expect(service.resetSweep()).resolves.toBe(0);
    });

    it('writes one clean address line and reads old repeated lines back tidied (PO 12/10/2026)', async () => {
      const f = await fixture();
      // What the map search saved: postcode, country and the ward again inside line1.
      await context().db.getRepository('Address').update(f.address.id, { line1: 'Đường Vành Đai KTX Khu B, 700000 Phường Đông Hòa, Việt Nam', ward: 'Phường Đông Hòa' });
      const b = await f.create();
      expect(b.addressTextSnapshot).toBe('Đường Vành Đai KTX Khu B, Phường Đông Hòa, D1, P1');
      // A snapshot saved before the fix is not rewritten, only read back tidied.
      const old = 'Đường Vành Đai KTX Khu B, 700000 Phường Đông Hòa, Việt Nam, Phường Đông Hòa, Phường Đông Hòa, TP. Hồ Chí Minh';
      await context().db.query('UPDATE bookings SET address_text_snapshot = $1 WHERE id = $2', [old, b.id]);
      const read = unwrap((await get(`/bookings/${b.id}`, f.owner).expect(200)).body);
      expect(read.addressTextSnapshot).toBe('Đường Vành Đai KTX Khu B, Phường Đông Hòa, TP. Hồ Chí Minh');
      const [stored] = await context().db.query('SELECT address_text_snapshot FROM bookings WHERE id = $1', [b.id]);
      expect(stored.address_text_snapshot).toBe(old);
    });

    it('serializes duplicate Accept and rejects overlapping assignments across bookings', async () => {
      const f = await fixture(), b = await f.create(), b2 = await f.create();
      for (const booking of [b, b2]) await post(`/bookings/${booking.id}/shortlist`, f.owner, { technicianIds: [f.tech.user.id, f.spare.user.id] }).expect(201);
      const invitations = await context().db.getRepository('BookingInvitation').find({ where: { technicianId: f.tech.user.id, status: 'pending' } });
      const results = await Promise.all(invitations.map(i => post(`/invitations/${i.id}/respond`, f.tech, { action: 'ACCEPT' })));
      expect(results.filter(r => r.status === 200)).toHaveLength(1);
      const accepted = invitations[results.findIndex(r => r.status === 200)];
      const repeat = await Promise.all([1, 2].map(() => post(`/invitations/${accepted.id}/respond`, f.tech, { action: 'ACCEPT' }).expect(200)));
      expect(unwrap(repeat[0].body).serviceOrder.id).toBe(unwrap(repeat[1].body).serviceOrder.id);
      expect(await context().db.getRepository('TechnicianAssignment').count({ where: { technicianId: f.tech.user.id, isActive: true } })).toBe(1);
    });

    it('declines without strikes, expires sequential invitations and permits fresh reselection of whoever did not decline', async () => {
      const f = await fixture(), b = await f.create(), repo = context().db.getRepository('BookingInvitation');
      await post(`/bookings/${b.id}/shortlist`, f.owner, { technicianIds: [f.tech.user.id, f.spare.user.id] }).expect(201);
      const waiting = unwrap((await get(`/bookings/${b.id}`, f.owner).expect(200)).body).invitations;
      expect(waiting.map((item: any) => item.technician.id).sort()).toEqual([f.tech.user.id, f.spare.user.id].sort());
      const first = await repo.findOneByOrFail({ bookingId: b.id, status: 'pending' });
      denied(await post(`/invitations/${first.id}/respond`, f.spare, { action: 'ACCEPT' }));
      await post(`/invitations/${first.id}/respond`, f.tech, { action: 'DECLINE' }).expect(200);
      const second = await repo.findOneByOrFail({ bookingId: b.id, status: 'pending' });
      expect(second.technicianId).toBe(f.spare.user.id);
      await repo.update(second.id, { expiresAt: new Date(Date.now() - 1000) });
      expect(unwrap((await get(`/bookings/${b.id}`, f.owner).expect(200)).body).status).toBe('closed');
      // A technician who declined this booking is not offered it again; one whose invitation only expired is.
      await post(`/bookings/${b.id}/shortlist`, f.owner, { technicianIds: [f.tech.user.id, f.spare.user.id] }).expect(409);
      await post(`/bookings/${b.id}/shortlist`, f.owner, { technicianIds: [f.spare.user.id] }).expect(201);
      expect(await repo.count({ where: { bookingId: b.id } })).toBe(3);
      expect(await context().db.getRepository('CancellationStrike').count({ where: { userId: f.tech.user.id } })).toBe(0);
    });

    it('rematches before-arrival withdrawal on the same order and preserves assignment history', async () => {
      const f = await fixture(), booking = await f.create();
      await post(`/bookings/${booking.id}/shortlist`, f.owner, { technicianIds: [f.tech.user.id, f.spare.user.id] }).expect(201);
      const repo = context().db.getRepository('BookingInvitation');
      const first = await repo.findOneByOrFail({ bookingId: booking.id, status: 'pending' });
      const order = unwrap((await post(`/invitations/${first.id}/respond`, f.tech, { action: 'ACCEPT' }).expect(200)).body).serviceOrder;
      await post(`/service-orders/${order.id}/cancel`, f.tech, { reason: 'Unable to travel' }).expect(200);
      const next = await repo.findOneByOrFail({ bookingId: booking.id, status: 'pending' });
      expect(next.technicianId).toBe(f.spare.user.id);
      const replacement = unwrap((await post(`/invitations/${next.id}/respond`, f.spare, { action: 'ACCEPT' }).expect(200)).body).serviceOrder;
      expect(replacement.id).toBe(order.id);
      const assignments = await context().db.getRepository('TechnicianAssignment').find({ where: { serviceOrderId: order.id } });
      expect(assignments).toHaveLength(2);
      expect(assignments.filter(a => a.isActive)).toHaveLength(1);
      denied(await post(`/service-orders/${order.id}/en-route`, f.tech));
      await post(`/service-orders/${order.id}/en-route`, f.spare).expect(200);
    });

    it('costs reputation points when a customer or technician cancels a held order, never for staff (PO 08/10/2026)', async () => {
      const f = await fixture(), db = context().db;
      const points = async (userId: string) => Number((await db.query('SELECT reputation_points FROM users WHERE id = $1', [userId]))[0].reputation_points);
      // Customer cancels an order a technician holds: -10, recorded with the cancellation.
      const first = await accept(f);
      await post(`/service-orders/${first.order.id}/cancel`, f.owner, { reason: 'Đổi ý' }).expect(200);
      expect(await points(f.owner.user.id)).toBe(90);
      const [event] = await db.query('SELECT kind, delta, points_after, cancellation_id, service_order_id FROM reputation_events WHERE user_id = $1', [f.owner.user.id]);
      expect(event).toMatchObject({ kind: 'violation', delta: -10, points_after: 90, service_order_id: first.order.id });
      expect(event.cancellation_id).toBeTruthy();
      expect(unwrap((await get('/users/me', f.owner).expect(200)).body).reputationPoints).toBe(90);
      const mine = unwrap((await get('/reputation/me', f.owner).expect(200)).body);
      expect(mine).toMatchObject({ points: 90, suspendedUntil: null, locked: false });
      expect(mine.events).toHaveLength(1);
      expect(new Date(mine.resetsAt).getTime()).toBeGreaterThan(Date.now());
      // Technician withdraws before arrival: -10 for the technician, the customer keeps 90.
      const second = await accept(f);
      await post(`/service-orders/${second.order.id}/cancel`, f.tech, { reason: 'Kẹt xe' }).expect(200);
      expect(await points(f.tech.user.id)).toBe(90);
      expect(await points(f.owner.user.id)).toBe(90);
      // Staff cancellations cost nobody points.
      const manager = await context().register();
      await db.query('UPDATE users SET role = $1 WHERE id = $2', ['service_manager', manager.user.id]);
      const third = await accept(f, await f.create());
      // R-2 (retest 14/11): staff need a 10-character reason, as the SM web asks.
      const short = await post(`/service-orders/${third.order.id}/cancel`, manager, { reason: '  abc  ' });
      expect(short.status, JSON.stringify(short.body)).toBe(422);
      expect(JSON.stringify(short.body)).toContain('10 ký tự');
      await post(`/service-orders/${third.order.id}/cancel`, manager, { reason: 'Khách nhờ huỷ hộ', ...await seen(third.order.id, manager) }).expect(200);
      expect(await points(f.owner.user.id)).toBe(90);
      // The review list shows what each cancellation cost; violations are no longer confirmed by hand (PO 09/10/2026).
      const cancellations = unwrap((await get('/cancellations?pageSize=100', manager).expect(200)).body);
      const costOf = (orderId: string) => cancellations.find((c: any) => c.serviceOrderId === orderId)?.reputationDelta;
      expect(costOf(first.order.id)).toBe(-10);
      expect(costOf(second.order.id)).toBe(-10);
      expect(costOf(third.order.id)).toBeNull();
      const customerCancel = cancellations.find((c: any) => c.serviceOrderId === first.order.id);
      expect((await post(`/cancellations/${customerCancel.id}/review`, manager, { confirmViolation: true })).status).toBe(422);
    });

    it('N01: a customer or technician opens a general case with no order, sees it in mine/threads, and replays safely (SM UAT 23/12/2026)', async () => {
      const f = await fixture();
      const requestId = randomUUID();
      const body = { requestId, category: 'account_login', message: 'Tôi không đăng nhập được bằng số mới' };
      const created = await post('/support/cases/general', f.owner, body);
      expect(created.status, JSON.stringify(created.body)).toBe(201);
      const item = unwrap(created.body);
      expect(item).toMatchObject({ scope: 'GENERAL', category: 'account_login', caseType: 'other', serviceOrderId: null, bookingId: null, canFollowUp: false });
      expect(item.firstMessageId).toBeTruthy();
      expect(created.body.meta).toMatchObject({ replayed: false });
      const again = await post('/support/cases/general', f.owner, body).expect(201);
      expect(unwrap(again.body).id).toBe(item.id);
      expect(again.body.meta).toMatchObject({ replayed: true });
      // E5: the same request id with other content, or from another account, is refused.
      expect((await post('/support/cases/general', f.owner, { ...body, message: 'Một nội dung khác hẳn ban đầu' })).status).toBe(409);
      expect((await post('/support/cases/general', f.outsider, body)).status).toBe(409);
      // Order fields are not part of the body.
      expect((await post('/support/cases/general', f.owner, { ...body, requestId: randomUUID(), serviceOrderId: randomUUID() })).status).toBe(400);
      // E6: mine/threads is its own route, not an id for mine/:id.
      const threads = await get('/support/cases/mine/threads?scope=GENERAL', f.owner).expect(200);
      expect(threads.body.data).toEqual([expect.objectContaining({ caseId: item.id, scope: 'GENERAL', channel: 'customer', unreadCount: 0,
        lastMessage: expect.objectContaining({ id: item.firstMessageId, mine: true }) })]);
      await get(`/support/cases/mine/${item.id}`, f.owner).expect(200);
      expect((await get(`/support/cases/mine/${item.id}`, f.outsider)).status).toBe(404);
      const tech = await post('/support/cases/general', f.tech, { ...body, requestId: randomUUID(), category: 'wallet_payment' }).expect(201);
      expect(unwrap(tech.body)).toMatchObject({ scope: 'GENERAL', category: 'wallet_payment' });
      // E4: at most 3 open general cases per account.
      for (let i = 0; i < 2; i++) await post('/support/cases/general', f.owner, { ...body, requestId: randomUUID() }).expect(201);
      const capped = await post('/support/cases/general', f.owner, { ...body, requestId: randomUUID() });
      expect(capped.status).toBe(409);
      expect(capped.body.error.code).toBe('SUPPORT_OPEN_CASE_LIMIT');
    }, 60000);

    it('request 27/12: a support request without an order → the manager sends a draft in the chat → the customer edits and confirms → one real booking', async () => {
      const f = await fixture();
      const manager = await context().register();
      await context().db.query('UPDATE users SET role = $1 WHERE id = $2', ['service_manager', manager.user.id]);
      const item = unwrap((await post('/support/cases/general', f.owner, { requestId: randomUUID(), category: 'other', message: 'Nhờ FixHome đặt giúp thợ' }).expect(201)).body);
      const day = new Date(Date.now() + 7 * 3600000 + 4 * 86400000).toISOString().slice(0, 10);
      const draftRequest = { kind: 'booking', data: { serviceId: f.service.id, addressId: f.address.id, mode: 'scheduled', date: day, slot: 'morning', description: 'Máy không chạy' } };
      // Not in charge yet: refused. Then the manager takes the case; no per-account setting is needed.
      const early = await get(`/assisted-booking-drafts/context?caseId=${item.id}`, manager);
      expect(early.status).toBe(409);
      expect(early.body.error.code).toBe('SUPPORT_CASE_NOT_OWNER');
      await post(`/support/cases/${item.id}/review`, manager).expect(200);
      const priced = await post('/assisted-booking-drafts/preview', manager, { caseId: item.id, request: draftRequest });
      expect(priced.status, JSON.stringify(priced.body)).toBe(200);
      const propose = { caseId: item.id, commandId: randomUUID(), request: draftRequest, expectedQuoteFingerprint: unwrap(priced.body).quote.fingerprint };
      const sent = await post('/assisted-booking-drafts', manager, propose);
      expect(sent.status, JSON.stringify(sent.body)).toBe(201);
      await post('/assisted-booking-drafts', manager, propose).expect(201);
      const draftId = sent.body.data.draft.id;
      const cards = async (path: string, who: Session) => (await get(path, who).expect(200)).body.data.filter((m: any) => m.assistedDraft?.id === draftId);
      const mineChat = `/support/cases/mine/${item.id}/chat/messages`;
      expect(await cards(mineChat, f.owner)).toEqual([expect.objectContaining({ senderRole: 'manager', assistedDraft: expect.objectContaining({ status: 'PENDING', bookingId: null }) })]);
      expect(unwrap((await get('/bookings/my', f.owner).expect(200)).body)).toHaveLength(0);

      const edited = { kind: 'booking', data: { ...draftRequest.data, slot: 'afternoon', quantity: 2 } };
      expect((await post(`/assisted-booking-drafts/mine/${draftId}/preview`, f.outsider, { request: edited })).status).toBe(404);
      const repriced = await post(`/assisted-booking-drafts/mine/${draftId}/preview`, f.owner, { request: edited });
      expect(repriced.status, JSON.stringify(repriced.body)).toBe(200);
      const accept = { operationKey: randomUUID(), expectedVersion: 1, quoteFingerprint: unwrap(repriced.body).quote.fingerprint, request: edited };
      const [first, second] = await Promise.all([post(`/assisted-booking-drafts/mine/${draftId}/accept`, f.owner, accept), post(`/assisted-booking-drafts/mine/${draftId}/accept`, f.owner, accept)]);
      expect([first.status, second.status], JSON.stringify([first.body, second.body])).toEqual([200, 200]);
      const bookingId = first.body.data.receipt.bookingId;
      expect(second.body.data.receipt.bookingId).toBe(bookingId);
      denied(await post(`/assisted-booking-drafts/mine/${draftId}/accept`, f.owner, { ...accept, operationKey: randomUUID() }));

      const mine = unwrap((await get('/bookings/my', f.owner).expect(200)).body);
      expect(mine.map((row: any) => row.id)).toEqual([bookingId]);
      expect(mine[0].quantity).toBe(2);
      expect(unwrap((await get(`/bookings/${bookingId}`, manager).expect(200)).body).id).toBe(bookingId);
      for (const [path, who] of [[mineChat, f.owner], [`/support/cases/${item.id}/chat/customer/messages`, manager]] as const) {
        expect((await cards(path, who))[0].assistedDraft).toMatchObject({ status: 'ACCEPTED', bookingId, schedule: { slot: 'afternoon' } });
      }
    }, 60000);

    it('SM-01/SM-02 27/12: an urgent draft → the customer confirms with nothing but "Tới ngay" → one urgent booking', async () => {
      const f = await fixture();
      const manager = await context().register();
      await context().db.query('UPDATE users SET role = $1 WHERE id = $2', ['service_manager', manager.user.id]);
      const item = unwrap((await post('/support/cases/general', f.owner, { requestId: randomUUID(), category: 'other', message: 'Nhờ FixHome cho thợ tới ngay' }).expect(201)).body);
      await post(`/support/cases/${item.id}/review`, manager).expect(200);
      const request = { kind: 'booking', data: { serviceId: f.service.id, addressId: f.address.id, mode: 'urgent', description: 'Máy không chạy' } };
      const dated = { kind: 'booking', data: { ...request.data, date: '2030-01-01', slot: 'morning' } };
      expect((await post('/assisted-booking-drafts/preview', manager, { caseId: item.id, request: dated })).status).toBe(400);
      const priced = await post('/assisted-booking-drafts/preview', manager, { caseId: item.id, request });
      expect(priced.status, JSON.stringify(priced.body)).toBe(200);
      const sent = await post('/assisted-booking-drafts', manager, { caseId: item.id, commandId: randomUUID(), request,
        expectedQuoteFingerprint: unwrap(priced.body).quote.fingerprint });
      expect(sent.status, JSON.stringify(sent.body)).toBe(201);
      const draftId = sent.body.data.draft.id;
      const detail = unwrap((await get(`/assisted-booking-drafts/mine/${draftId}`, f.owner).expect(200)).body);
      expect(detail.schedule).toEqual({ mode: 'urgent', date: null, slot: null });
      const accept = { operationKey: randomUUID(), expectedVersion: detail.version, quoteFingerprint: detail.currentQuote.fingerprint, request };
      const [first, second] = await Promise.all([post(`/assisted-booking-drafts/mine/${draftId}/accept`, f.owner, accept), post(`/assisted-booking-drafts/mine/${draftId}/accept`, f.owner, accept)]);
      expect([first.status, second.status], JSON.stringify([first.body, second.body])).toEqual([200, 200]);
      const mine = unwrap((await get('/bookings/my', f.owner).expect(200)).body);
      expect(mine.map((row: any) => [row.id, row.bookingMode, row.slot ?? null])).toEqual([[first.body.data.receipt.bookingId, 'urgent', null]]);
    }, 60000);

    it('L03: a technician who no longer holds a cancelled order appeals it; the customer never sees the appeal (SM UAT 23/12/2026)', async () => {
      const f = await fixture();
      const { order } = await accept(f);
      const photo = 'https://res.cloudinary.com/demo/image/upload/v17/fixhome/media/appeal.jpg';
      const body = { requestId: randomUUID(), serviceOrderId: order.id, reason: 'Tôi đã đến đúng giờ nhưng đơn bị hủy', evidenceRefs: [photo] };
      // While the order is live it is not an appeal.
      expect((await post('/support/cases/historical-appeals', f.tech, body)).status).toBe(409);
      await post(`/service-orders/${order.id}/cancel`, f.owner, { reason: 'Đổi ý' }).expect(200);
      const created = await post('/support/cases/historical-appeals', f.tech, body);
      expect(created.status, JSON.stringify(created.body)).toBe(201);
      const appeal = unwrap(created.body);
      expect(appeal).toMatchObject({ scope: 'HISTORICAL_APPEAL', caseType: 'cancellation_review', serviceOrderId: order.id, bookingId: null, reused: false });
      const second = await post('/support/cases/historical-appeals', f.tech, { ...body, requestId: randomUUID() }).expect(201);
      expect(unwrap(second.body)).toMatchObject({ id: appeal.id, reused: true });
      expect((await get(`/support/cases/mine/${appeal.id}`, f.owner)).status).toBe(404);
      // The photos reach the manager's detail; the same request id with other photos is refused.
      const manager = await context().register();
      await context().db.query('UPDATE users SET role = $1 WHERE id = $2', ['service_manager', manager.user.id]);
      expect(unwrap((await get(`/support/cases/${appeal.id}`, manager).expect(200)).body)).toMatchObject({ scope: 'HISTORICAL_APPEAL', evidenceRefs: [photo] });
      expect((await post('/support/cases/historical-appeals', f.tech, { ...body, evidenceRefs: undefined })).status).toBe(409);
      expect((await post('/support/cases/historical-appeals', f.tech, { ...body, requestId: randomUUID(), evidenceRefs: ['https://evil.test/a.jpg'] })).status).toBe(400);
      // A technician who never held the order gets the same answer as for a missing one.
      expect((await post('/support/cases/historical-appeals', f.spare, { ...body, requestId: randomUUID() })).status).toBe(404);
      expect((await post('/support/cases/historical-appeals', f.owner, { ...body, requestId: randomUUID() })).status).toBe(403);
      const row = await context().db.query('SELECT customer_id, booking_id, case_scope FROM support_cases WHERE id = $1', [appeal.id]);
      expect(row[0]).toEqual({ customer_id: null, booking_id: null, case_scope: 'historical_appeal' });
    }, 60000);

    it('the "Đã đóng" card equals the list behind it, for every scope and topic', async () => {
      const f = await fixture(), db = context().db;
      const manager = await context().register();
      await db.query('UPDATE users SET role = $1 WHERE id = $2', ['service_manager', manager.user.id]);
      const { order } = await accept(f);
      await post(`/service-orders/${order.id}/cancel`, f.owner, { reason: 'Đổi ý' }).expect(200);
      const appeal = unwrap((await post('/support/cases/historical-appeals', f.tech, {
        requestId: randomUUID(), serviceOrderId: order.id, reason: 'Tôi đã đến đúng giờ nhưng đơn bị hủy' }).expect(201)).body);
      const general = async (category: string) => unwrap((await post('/support/cases/general', f.owner, {
        requestId: randomUUID(), category, message: 'Nhờ hỗ trợ giúp tôi việc này' }).expect(201)).body);
      const wallet = await general('wallet_payment');
      const app = await general('app_issue');
      await general('wallet_payment');
      // Only the stored status matters to these reads; the table requires a closing time on a closed case.
      await db.query("UPDATE support_cases SET status = 'resolved', resolved_at = now() WHERE id = $1", [wallet.id]);
      await db.query("UPDATE support_cases SET status = 'rejected', resolved_at = now() WHERE id = ANY($1::uuid[])", [[app.id, appeal.id]]);
      const list = async (query: string) => (await get(`/support/cases?${query}`, manager).expect(200)).body;
      const counts = async (query: string) => unwrap((await get(`/support/cases/counts?${query}`, manager).expect(200)).body);
      for (const query of ['', 'scope=ORDER', 'scope=GENERAL', 'scope=HISTORICAL_APPEAL', 'category=wallet_payment', 'scope=GENERAL&category=app_issue']) {
        const n = await counts(query);
        expect((await list(`${query}&statusGroup=closed`)).meta.total, query).toBe(n.closed);
        expect((await list(query)).meta.total, query).toBe(n.total);
      }
      const ids = async (query: string) => (await list(`${query}&limit=100`)).data.map((item: { id: string }) => item.id);
      expect(await ids('statusGroup=closed&scope=HISTORICAL_APPEAL')).toContain(appeal.id);
      expect(await ids('statusGroup=closed&category=wallet_payment')).toContain(wallet.id);
      expect(await ids('statusGroup=closed&category=wallet_payment')).not.toContain(app.id);
      expect(await ids('scope=ORDER')).not.toContain(appeal.id);
      for (const path of ['/support/cases', '/support/cases/counts']) {
        expect((await get(`${path}?status=open&statusGroup=closed`, manager)).status).toBe(400);
        expect((await get(`${path}?scope=general`, manager)).status).toBe(400);
      }
    }, 60000);

    it('L02: previews a cancellation exactly as it then happens and keeps every technician who held the order (SM UAT 23/12/2026)', async () => {
      const f = await fixture(), db = context().db;
      const manager = await context().register();
      await db.query('UPDATE users SET role = $1 WHERE id = $2', ['service_manager', manager.user.id]);
      const preview = async (orderId: string, session: Session) => unwrap((await get(`/service-orders/${orderId}/cancel-preview`, session).expect(200)).body);
      const lastEvent = async (userId: string) => (await db.query('SELECT delta, points_after FROM reputation_events WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1', [userId]))[0];
      const pointsOf = async (userId: string) => Number((await db.query('SELECT reputation_points FROM users WHERE id = $1', [userId]))[0].reputation_points);
      const eventsOf = async (userId: string) => (await db.query('SELECT COUNT(*)::int n FROM reputation_events WHERE user_id = $1', [userId]))[0].n;

      // The technician withdraws before arrival: the preview shows their deduction and the withdrawal writes exactly that.
      const { order, booking } = await accept(f);
      const [first] = await db.query('SELECT id FROM technician_assignments WHERE service_order_id = $1 AND is_active', [order.id]);
      const techView = await preview(order.id, f.tech);
      expect(techView).toMatchObject({ allowed: true, technicianHolds: true, penalty: { penaltyKnown: true, applies: true, subject: 'technician', rule: 'TECHNICIAN_WITHDRAWAL' } });
      expect(techView.penalty.pointsBefore).toBe(await pointsOf(f.tech.user.id));
      await post(`/service-orders/${order.id}/cancel`, f.tech, { reason: 'Kẹt xe không tới kịp', previewToken: techView.previewToken }).expect(200);
      expect(await lastEvent(f.tech.user.id)).toMatchObject({ delta: techView.penalty.delta, points_after: techView.penalty.pointsAfter });
      expect(await db.query('SELECT technician_assignment_id, assignment_recorded FROM cancellations WHERE service_order_id = $1', [order.id]))
        .toEqual([{ technician_assignment_id: first.id, assignment_recorded: true }]);

      // The spare technician takes the order; the customer's preview names the rule and the points, staff see no points.
      const next = await db.getRepository('BookingInvitation').findOneByOrFail({ bookingId: booking.id, status: 'pending' });
      await post(`/invitations/${next.id}/respond`, f.spare, { action: 'ACCEPT' }).expect(200);
      const [second] = await db.query('SELECT id FROM technician_assignments WHERE service_order_id = $1 AND is_active', [order.id]);
      const ownerView = await preview(order.id, f.owner);
      expect(ownerView).toMatchObject({ allowed: true, technicianHolds: true, snapshot: null, priorityBoostIfOnBehalf: null,
        // L02 review: the assignment id is staff-only; the customer's copy names none.
        orders: [{ orderId: order.id, activeAssignmentId: null }],
        penalty: { penaltyKnown: true, applies: true, subject: 'customer', rule: 'CUSTOMER_CANCEL_HELD_ORDER', pointsBefore: 100, delta: -10, pointsAfter: 90 },
        waivers: [{ code: 'DELAY_NOTICE_CANCEL', available: false, orderId: null }] });
      expect(await preview(order.id, manager)).toMatchObject({ penalty: { applies: false, rule: 'STAFF_CANCEL_NO_POINTS' }, snapshot: await seen(order.id, manager),
        orders: [{ orderId: order.id, activeAssignmentId: second.id }], waivers: [] });
      // A stranger, and the technician who left, read nothing; a malformed token is refused.
      denied(await get(`/service-orders/${order.id}/cancel-preview`, f.outsider));
      denied(await get(`/service-orders/${order.id}/cancel-preview`, f.tech));
      denied(await post(`/service-orders/${order.id}/cancel`, f.owner, { reason: 'Đổi ý', previewToken: 'not-a-token' }));

      // The points moved since the preview: 409, nothing written. The fresh preview is then honoured exactly.
      await db.query('UPDATE users SET reputation_points = 95 WHERE id = $1', [f.owner.user.id]);
      const stale = await post(`/service-orders/${order.id}/cancel`, f.owner, { reason: 'Đổi ý', previewToken: ownerView.previewToken });
      expect(stale.status, JSON.stringify(stale.body)).toBe(409);
      expect(stale.body.error.code).toBe('CANCEL_PREVIEW_STALE');
      expect((await db.query('SELECT status FROM service_orders WHERE id = $1', [order.id]))[0].status).toBe('accepted');
      expect((await db.query('SELECT COUNT(*)::int n FROM cancellations WHERE service_order_id = $1', [order.id]))[0].n).toBe(1);
      expect(await eventsOf(f.owner.user.id)).toBe(0);
      const again = await preview(order.id, f.owner);
      expect(again.penalty).toMatchObject({ pointsBefore: 95, delta: -10, pointsAfter: 85 });
      await post(`/service-orders/${order.id}/cancel`, f.owner, { reason: 'Đổi ý', previewToken: again.previewToken }).expect(200);
      expect(await lastEvent(f.owner.user.id)).toMatchObject({ delta: again.penalty.delta, points_after: again.penalty.pointsAfter });
      expect(await pointsOf(f.owner.user.id)).toBe(85);

      // Both technicians stay on record, oldest first; each cancellation names the one it ended. Names and ids only.
      const history = unwrap((await get(`/service-orders/${order.id}/assignment-history`, manager).expect(200)).body);
      expect(history).toMatchObject({ orderId: order.id, status: 'cancelled', currentAssignmentId: null });
      expect(history.assignments.map((a: any) => [a.id, a.technician.id, a.isActive])).toEqual([[first.id, f.tech.user.id, false], [second.id, f.spare.user.id, false]]);
      expect(history.cancellations.map((c: any) => [c.actor, c.assignmentAtCancel.status, c.assignmentAtCancel.technicianId]))
        .toEqual([['technician', 'recorded', f.tech.user.id], ['customer', 'recorded', f.spare.user.id]]);
      const contacts = await db.query('SELECT email, phone_number FROM users WHERE id = ANY($1)', [[f.owner.user.id, f.tech.user.id, f.spare.user.id]]);
      const text = JSON.stringify(history);
      for (const value of [...contacts.flatMap((u: any) => [u.email, u.phone_number]).filter(Boolean), f.address.line1]) expect(text).not.toContain(value);
      for (const session of [f.owner, f.tech, f.spare, f.outsider]) denied(await get(`/service-orders/${order.id}/assignment-history`, session));

      // An older row that never recorded its assignment reads as no history, never guessed from timestamps.
      const [legacy] = await db.query(`INSERT INTO cancellations (service_order_id, actor, actor_user_id, reason, state_at_cancel) VALUES ($1, 'customer', $2, 'Dữ liệu cũ', 'accepted') RETURNING id`, [order.id, f.owner.user.id]);
      const listed = (await get('/cancellations?pageSize=100&actor=customer', manager).expect(200)).body;
      const rows = unwrap(listed);
      expect(rows.every((r: any) => r.actor === 'customer')).toBe(true);
      expect(rows.find((r: any) => r.id === legacy.id).technicianAtCancel).toEqual({ status: 'not_recorded', assignmentId: null, technicianId: null, technicianName: null, assignedAt: null, unassignedAt: null });
      expect(rows.find((r: any) => r.serviceOrderId === order.id && r.reason === 'Đổi ý').technicianAtCancel).toMatchObject({ status: 'recorded', assignmentId: second.id, technicianId: f.spare.user.id });
      expect(unwrap((await get(`/service-orders/${order.id}/assignment-history`, manager).expect(200)).body).cancellations.at(-1).assignmentAtCancel.status).toBe('not_recorded');

      // The mini cards count the whole list before paging, by the same rules as the filters.
      const counts = listed.meta.counts;
      expect(listed.meta.total).toBe(counts.byActor.customer);
      const [truth] = await db.query(`SELECT COUNT(*)::int AS "all", COUNT(*) FILTER (WHERE actor = 'customer')::int AS customer, COUNT(*) FILTER (WHERE actor = 'technician')::int AS technician FROM cancellations`);
      expect(counts).toMatchObject({ all: truth.all, byActor: { customer: truth.customer, technician: truth.technician } });
      expect(Object.values(counts.byActor as Record<string, number>).reduce((a, b) => a + b, 0)).toBe(counts.all);
      const pending = (await get('/cancellations?pageSize=100&boostPending=true', manager).expect(200)).body;
      expect(pending.meta.total).toBe(pending.meta.counts.boostReviewPending);
      // 30/12/2026: the dashboard row reads the same number as the Boost tab, not every unreviewed cancellation.
      expect(unwrap((await get('/dashboard/operations', manager).expect(200)).body).pendingCancellations).toBe(pending.meta.counts.boostReviewPending);
      expect(unwrap(pending).every((r: any) => r.boostEligible === true)).toBe(true);
      denied(await get('/cancellations?actor=nobody', manager));
    });

    /** Shared probes for the L02 review cases: the preview's verdict, the state a refusal must leave untouched. */
    function l02Kit(f: Awaited<ReturnType<typeof fixture>>, manager?: Session) {
      const db = context().db;
      const preview = async (orderId: string, session: Session) => unwrap((await get(`/service-orders/${orderId}/cancel-preview`, session).expect(200)).body);
      const state = async (orderId: string) => ({
        order: (await db.query('SELECT status, payment_status FROM service_orders WHERE id = $1', [orderId]))[0],
        booking: (await db.query('SELECT b.status FROM bookings b JOIN service_orders o ON o.booking_id = b.id WHERE o.id = $1', [orderId]))[0],
        cancellations: (await db.query('SELECT COUNT(*)::int n FROM cancellations WHERE service_order_id = $1', [orderId]))[0].n,
        active: (await db.query('SELECT id FROM technician_assignments WHERE service_order_id = $1 AND is_active', [orderId])).map((r: any) => r.id),
        events: (await db.query('SELECT COUNT(*)::int n FROM reputation_events WHERE service_order_id = $1', [orderId]))[0].n,
      });
      /** The preview's verdict, then the real command without a token: allowed exactly when the command succeeds. */
      const parity = async (orderId: string, session: Session, reason = 'Lý do huỷ đơn kiểm thử parity') => {
        const view = await preview(orderId, session);
        const before = await state(orderId);
        const staff = manager !== undefined && session === manager;
        const response = await post(`/service-orders/${orderId}/cancel`, session, { reason, ...(staff ? view.snapshot : {}) });
        expect(response.status < 300, JSON.stringify({ blockedReason: view.blockedReason, status: response.status, body: response.body })).toBe(view.allowed);
        if (!view.allowed) expect(await state(orderId)).toEqual(before);
        return view;
      };
      return { db, preview, state, parity };
    }

    // CI 883: one case per fixture with its own time budget; one long case outran the 5 s default and kept registering
    // in the background into the next case's throttle window.
    it('L02 review: per actor and status the real cancel does what the preview allowed, and a refusal writes nothing', async () => {
      const f = await fixture();
      const manager = await context().register();
      const { db, parity } = l02Kit(f, manager);
      await db.query('UPDATE users SET role = $1 WHERE id = $2', ['service_manager', manager.user.id]);
      const atDoor = async (orderId: string) => {
        await post(`/service-orders/${orderId}/en-route`, f.tech).expect(200);
        expect(unwrap((await post(`/service-orders/${orderId}/check-in`, f.tech, { lat: 10.77, lng: 106.69, accuracyMeters: 5 }).expect(200)).body).result).toBe('valid');
        await evidence(orderId, f.tech, 'checkin_face').expect(201);
      };

      // Accepted: staff may cancel, at no points.
      const accepted = await accept(f);
      expect(await parity(accepted.order.id, manager)).toMatchObject({ allowed: true, blockedReason: null, penalty: { rule: 'STAFF_CANCEL_NO_POINTS' } });

      // At the door: the technician is refused (arrived), the customer may cancel and loses the previewed points.
      const door = await accept(f);
      await atDoor(door.order.id);
      expect(await parity(door.order.id, f.tech)).toMatchObject({ allowed: false, blockedReason: 'TECHNICIAN_ARRIVED' });
      const customerView = await parity(door.order.id, f.owner);
      expect(customerView).toMatchObject({ allowed: true, penalty: { applies: true, rule: 'CUSTOMER_CANCEL_HELD_ORDER' } });
      expect((await db.query('SELECT delta FROM reputation_events WHERE service_order_id = $1', [door.order.id]))[0].delta).toBe(customerView.penalty.delta);

      // On the way, not arrived: the technician withdraws and a replacement is invited.
      const road = await accept(f);
      await post(`/service-orders/${road.order.id}/en-route`, f.tech).expect(200);
      expect(await parity(road.order.id, f.tech)).toMatchObject({ allowed: true, penalty: { applies: true, rule: 'TECHNICIAN_WITHDRAWAL' } });

      // Under repair: everybody is refused, each with its own reason, and nothing is written.
      const repair = await accept(f);
      await arrived(repair.order.id, f.tech);
      await post(`/service-orders/${repair.order.id}/start-repair`, f.tech).expect(200);
      expect(await parity(repair.order.id, f.owner)).toMatchObject({ allowed: false, blockedReason: 'CUSTOMER_UNDER_REPAIR' });
      expect(await parity(repair.order.id, manager)).toMatchObject({ allowed: false, blockedReason: 'STAFF_UNDER_REPAIR_USE_RESOLVE' });
      expect(await parity(repair.order.id, f.tech)).toMatchObject({ allowed: false, blockedReason: 'TECHNICIAN_ARRIVED' });
    }, 60000);

    it('L02 review: a lone technician withdrawing from a paid order is sent to a manager; unpaid, the same withdrawal closes the order', async () => {
      // (Two active assignments cannot exist here: uq_active_assignment; the staff MULTIPLE_ACTIVE_ASSIGNMENTS refusal is
      // covered by the unit test.)
      const g = await fixture();
      const { db, parity, state } = l02Kit(g);
      const lone = await g.create();
      await post(`/bookings/${lone.id}/shortlist`, g.owner, { technicianIds: [g.tech.user.id] }).expect(201);
      const invitation = await db.getRepository('BookingInvitation').findOneByOrFail({ bookingId: lone.id, status: 'pending' });
      const paid = unwrap((await post(`/invitations/${invitation.id}/respond`, g.tech, { action: 'ACCEPT' }).expect(200)).body).serviceOrder;
      await db.query(`UPDATE service_orders SET payment_status = 'paid' WHERE id = $1`, [paid.id]);
      expect(await parity(paid.id, g.tech)).toMatchObject({ allowed: false, blockedReason: 'MANAGER_REVIEW_REQUIRED', penalty: { applies: false } });
      await db.query(`UPDATE service_orders SET payment_status = 'unpaid' WHERE id = $1`, [paid.id]);
      expect(await parity(paid.id, g.tech)).toMatchObject({ allowed: true, penalty: { rule: 'TECHNICIAN_WITHDRAWAL' } });
      expect((await state(paid.id)).order.status).toBe('cancelled');
    }, 60000);

    it('L02 review: a token never confirms a refused preview, while the same command without a token still withdraws', async () => {
      // Review L02-1: with a replacement waiting, the bare command would still withdraw from a paid order (the rematch
      // decides); the preview cannot know that, so it sends the technician to a manager, and a confirm carrying its
      // token is refused (409) with nothing written: no withdrawal, no points.
      const h = await fixture();
      const { db, preview, state } = l02Kit(h);
      const rematch = await accept(h);
      await db.query(`UPDATE service_orders SET payment_status = 'paid' WHERE id = $1`, [rematch.order.id]);
      const refusedView = await preview(rematch.order.id, h.tech);
      expect(refusedView).toMatchObject({ allowed: false, blockedReason: 'MANAGER_REVIEW_REQUIRED', penalty: { applies: false } });
      const untouched = await state(rematch.order.id);
      const confirm = await post(`/service-orders/${rematch.order.id}/cancel`, h.tech, { reason: 'Kẹt việc đột xuất', previewToken: refusedView.previewToken });
      expect(confirm.status, JSON.stringify(confirm.body)).toBe(409);
      expect(confirm.body.error.code).toBe('CANCEL_PREVIEW_STALE');
      expect(await state(rematch.order.id)).toEqual(untouched);
      expect((await db.query('SELECT COUNT(*)::int n FROM reputation_events WHERE user_id = $1', [h.tech.user.id]))[0].n).toBe(0);
      // Only the token path is stricter: the same command without a token still withdraws (the rematch decides).
      const bare = await post(`/service-orders/${rematch.order.id}/cancel`, h.tech, { reason: 'Kẹt việc đột xuất' });
      expect(bare.status < 300, JSON.stringify(bare.body)).toBe(true);
      expect((await state(rematch.order.id)).active).not.toContain(untouched.active[0]);
      expect((await db.query(`SELECT COUNT(*)::int n FROM audit_logs WHERE action = 'TECHNICIAN_WITHDRAWAL_REMATCH' AND resource_id = $1`, [rematch.order.id]))[0].n).toBe(1);
      expect((await db.query('SELECT COUNT(*)::int n FROM reputation_events WHERE user_id = $1', [h.tech.user.id]))[0].n).toBe(1);
    }, 60000);

    it('L02 review: a rejected quotation records the assignment it ends, and stays outside the Priority Boost', async () => {
      const f = await fixture('inspection_required'), db = context().db;
      const manager = await context().register();
      await db.query('UPDATE users SET role = $1 WHERE id = $2', ['service_manager', manager.user.id]);
      const { order } = await accept(f), path = `/service-orders/${order.id}`;
      await arrived(order.id, f.tech);
      const [held] = await db.query('SELECT id FROM technician_assignments WHERE service_order_id = $1 AND is_active', [order.id]);
      const quote = unwrap((await post(path + '/quotations', f.tech, { items: [{ type: 'labor', description: 'Diagnosis and repair', quantity: 1, unitPrice: 100000, warrantyDays: 30 }] }).expect(201)).body);
      await post(`/quotations/${quote.id}/decision`, f.owner, { action: 'REJECT' }).expect(200);
      expect(await db.query('SELECT actor, state_at_cancel, compensation_status, technician_assignment_id, assignment_recorded FROM cancellations WHERE service_order_id = $1', [order.id]))
        .toEqual([{ actor: 'customer', state_at_cancel: 'en_route', compensation_status: 'not_eligible', technician_assignment_id: held.id, assignment_recorded: true }]);
      expect(await db.query('SELECT COUNT(*)::int n FROM technician_assignments WHERE service_order_id = $1 AND is_active', [order.id])).toEqual([{ n: 0 }]);
      const row = unwrap((await get('/cancellations?pageSize=100', manager).expect(200)).body).find((c: any) => c.serviceOrderId === order.id);
      expect(row).toMatchObject({ boostEligible: false, technicianAtCancel: { status: 'recorded', assignmentId: held.id, technicianId: f.tech.user.id } });
      expect(unwrap((await get('/cancellations?pageSize=100&boostPending=true', manager).expect(200)).body).some((c: any) => c.serviceOrderId === order.id)).toBe(false);
    }, 60000);

    it('SM-05 28/12: the finance trace tells where the guarantee of a cancelled order went, to staff who may read it, and reading moves nothing', async () => {
      const db = context().db;
      const { BusinessConfigService } = runtimeRequire('./dist/modules/system-config/business-config.service.js');
      const wanted: Record<string, string> = { 'booking_guarantee.enabled': 'true', 'booking_guarantee.cohort': 'all', 'booking_guarantee.amount_vnd': '50000', 'booking_guarantee.technician_share_bps': '9000' };
      const seeded: Array<{ key: string; value: string }> = await db.query('SELECT key, value FROM system_configs WHERE key = ANY($1)', [Object.keys(wanted)]);
      expect(seeded).toHaveLength(4);
      const configure = async (values: Array<{ key: string; value: string }>) => {
        for (const { key, value } of values) await db.query('UPDATE system_configs SET value = $2 WHERE key = $1', [key, value]);
        context().app.get(BusinessConfigService).invalidateCache();
      };
      const staff = async (role: string) => {
        const session = await context().register();
        await db.query('UPDATE users SET role = $1 WHERE id = $2', [role, session.user.id]);
        return session;
      };
      /** A real request up to the quotation the customer refuses; the technician's visit is over HTTP like any other. */
      const refused = async (f: Awaited<ReturnType<typeof fixture>>, consent: object) => {
        const booked = await post('/bookings', f.owner, { ...f.body, ...consent });
        expect(booked.status, JSON.stringify(booked.body)).toBe(201);
        const { order } = await accept(f, unwrap(booked.body));
        await arrived(order.id, f.tech);
        const quote = unwrap((await post(`/service-orders/${order.id}/quotations`, f.tech, { items: [{ type: 'labor', description: 'Diagnosis and repair', quantity: 1, unitPrice: 300000, warrantyDays: 30 }] }).expect(201)).body);
        await post(`/quotations/${quote.id}/decision`, f.owner, { action: 'REJECT', reason: 'Giá cao hơn dự kiến' }).expect(200);
        return order.id as string;
      };
      try {
        await configure(Object.entries(wanted).map(([key, value]) => ({ key, value })));
        const f = await fixture('inspection_required');
        await db.query('INSERT INTO customer_wallets (user_id, balance) VALUES ($1, $2)', [f.owner.user.id, 50000]);
        const policy = unwrap((await get('/booking-guarantee/policy', f.owner).expect(200)).body);
        expect(policy).toMatchObject({ offered: true, amountVnd: 50000 });
        const orderId = await refused(f, { guaranteeConsent: { policyVersion: policy.policyVersion } });
        clearThrottles();
        const manager = await staff('service_manager'), narrowed = await staff('service_manager'), admin = await staff('admin');
        const path = `/service-orders/${orderId}/finance-trace`;
        const trace = async (session: Session, of = path) => unwrap((await get(of, session).expect(200)).body);

        const waiting = await trace(manager);
        expect(waiting).toMatchObject({ orderStatus: 'cancelled', invoice: null, dataAvailability: { guaranteeAvailable: true } });
        expect(waiting.guarantee).toMatchObject({ scope: 'BOOKING', status: 'REVIEW_PENDING', amountVnd: 50000, settledAt: null, releasedVnd: 0, retainedVnd: 0, supportCaseId: expect.any(String) });
        expect(waiting.guarantee.ledger).toEqual([expect.objectContaining({ side: 'CUSTOMER', kind: 'HOLD', amountVnd: 50000 })]);
        const caseId = waiting.guarantee.supportCaseId as string;
        await post(`/support/cases/${caseId}/review`, manager, {}).expect(200);
        await post(`/support/cases/${caseId}/quote-dispute/decision`, manager, { requestId: randomUUID(), decision: 'REASONABLE', reason: 'Báo giá đúng với tình trạng thiết bị' }).expect(200);

        // Only this customer, technician, order and case: background jobs may touch other fixtures meanwhile.
        const money = async () => (await db.query(`SELECT (SELECT count(*) FROM customer_wallet_transactions t WHERE t.wallet_id = cw.id)::int AS customer_entries, cw.balance::text AS customer_balance,
          (SELECT count(*) FROM wallet_transactions t WHERE t.wallet_id = tw.id)::int AS technician_entries, tw.balance::text AS technician_balance,
          (SELECT count(*) FROM invoices i WHERE i.service_order_id = $1)::int AS invoices, (SELECT row_to_json(g)::text FROM booking_guarantees g WHERE g.support_case_id = $2) AS guarantee,
          (SELECT row_to_json(o)::text FROM service_orders o WHERE o.id = $1) AS "order", (SELECT row_to_json(c)::text FROM support_cases c WHERE c.id = $2) AS "case"
          FROM customer_wallets cw, wallets tw WHERE cw.user_id = $3 AND tw.technician_id = $4`, [orderId, caseId, f.owner.user.id, f.tech.user.id]))[0];
        const before = await money(), kept = await trace(manager);
        expect(before).toMatchObject({ customer_entries: 1, customer_balance: '0', technician_entries: 1, technician_balance: '1045000', invoices: 0, guarantee: expect.any(String) });
        expect(kept.invoice).toBeNull();
        expect(kept.guarantee).toMatchObject({ status: 'RETAINED', amountVnd: 50000, retainedVnd: 50000, releasedVnd: 0, appliedVnd: 0, technicianShareVnd: 45000, platformShareVnd: 5000,
          technicianShareBps: 9000, reasonText: 'Báo giá đúng với tình trạng thiết bị', supportCaseId: caseId, settledAt: expect.any(String) });
        expect(kept.guarantee.ledger.map((e: any) => [e.side, e.kind, e.amountVnd])).toEqual([['CUSTOMER', 'HOLD', 50000], ['TECHNICIAN', 'COMPENSATION', 45000]]);
        for (let i = 0; i < 3; i += 1) expect((await trace(manager)).guarantee).toEqual(kept.guarantee);
        // Bug 469 (PO 30/12/2026): the technician's earnings show the kept share as its own line.
        const earned = unwrap((await get('/technicians/me/earnings', f.tech).expect(200)).body);
        expect(earned).toMatchObject({ totalCompletedOrders: 0, totalNet: 0, guaranteeCompensation: { count: 1, amount: 45000 }, inspectionFees: { count: 0, net: 0 }, totalNetWithOther: 45000 });
        expect(earned.otherEarnings).toEqual([expect.objectContaining({ kind: 'GUARANTEE_COMPENSATION', referenceId: orderId, gross: 50000, platformFee: 5000, net: 45000 })]);
        expect((await trace(admin)).guarantee).toEqual(kept.guarantee);

        // Who may not read it learns nothing, and one account loses the case, not the money, with support:read_all off.
        await request(context().app.getHttpServer()).get(`/api/v1${path}`).expect(401);
        for (const session of [f.owner, f.tech, f.outsider]) {
          const refusal = await get(path, session);
          expect(refusal.status).toBe(403);
          expect(JSON.stringify(refusal.body)).not.toMatch(/guarantee|50000|45000/);
        }
        await request(context().app.getHttpServer()).put(`/api/v1/admin/rbac/service-manager/accounts/${narrowed.user.id}/permissions/support:read_all`)
          .set('Authorization', `Bearer ${admin.accessToken}`).send({ granted: false }).expect(200);
        const plain = await trace(narrowed);
        expect(plain.guarantee).toEqual({ ...kept.guarantee, supportCaseId: null });
        expect(plain.refunds).toMatchObject({ supportCasesAvailable: false, supportCases: [] });
        expect(JSON.stringify(plain)).not.toContain(caseId);
        expect((await trace(manager)).guarantee).toEqual(kept.guarantee);
        expect(await money()).toEqual(before);

        // Never chosen: null, and said to be read.
        const none = await trace(manager, `/service-orders/${await refused(await fixture('inspection_required'), {})}/finance-trace`);
        expect(none).toMatchObject({ orderStatus: 'cancelled', invoice: null, guarantee: null, dataAvailability: { guaranteeAvailable: true } });
      } finally {
        await configure(seeded);
      }
    }, 120000);

    it('lets a manager cancel at the customer request and grant the Priority Boost only after check-in (PO 09/12/2026)', async () => {
      const f = await fixture(), db = context().db;
      const manager = await context().register();
      await db.query('UPDATE users SET role = $1 WHERE id = $2', ['service_manager', manager.user.id]);
      // At the door: valid check-in and face, before any repair photo, so the order is still EN_ROUTE
      // (a repair started is closed through resolve-interruption, not this endpoint).
      const atDoor = async (orderId: string) => {
        await post(`/service-orders/${orderId}/en-route`, f.tech).expect(200);
        expect(unwrap((await post(`/service-orders/${orderId}/check-in`, f.tech, { lat: 10.77, lng: 106.69, accuracyMeters: 5 }).expect(200)).body).result).toBe('valid');
        await evidence(orderId, f.tech, 'checkin_face').expect(201);
      };
      const rowOf = async (orderId: string) => unwrap((await get('/cancellations?pageSize=100', manager).expect(200)).body).find((c: any) => c.serviceOrderId === orderId);
      // Before the technician arrives: recorded for the customer, but no Boost to grant.
      const early = await accept(f);
      await post(`/service-orders/${early.order.id}/cancel`, manager, { reason: 'Khách gọi nhờ huỷ đơn', ...await seen(early.order.id, manager), onBehalfOfCustomer: true }).expect(200);
      const earlyRow = await rowOf(early.order.id);
      expect(earlyRow).toMatchObject({ actor: 'service_manager', compensationStatus: 'not_eligible', boostEligible: false });
      expect(earlyRow.reason).toBe('Theo yêu cầu của khách: Khách gọi nhờ huỷ đơn');
      expect((await post(`/cancellations/${earlyRow.id}/review`, manager, { grantPriorityBoost: true })).status).toBe(422);
      // After a valid check-in: the manager may grant the Boost, once.
      const late = await accept(f);
      await atDoor(late.order.id);
      await post(`/service-orders/${late.order.id}/cancel`, manager, { reason: 'Khách gọi nhờ huỷ đơn', ...await seen(late.order.id, manager), onBehalfOfCustomer: true }).expect(200);
      const lateRow = await rowOf(late.order.id);
      expect(lateRow).toMatchObject({ actor: 'service_manager', actorUserId: manager.user.id, compensationStatus: 'eligible', boostEligible: true, reputationDelta: null });
      await post(`/cancellations/${lateRow.id}/review`, manager, { grantPriorityBoost: true }).expect(200);
      const [profile] = await db.query('SELECT priority_boost_until FROM technician_profiles WHERE user_id = $1', [f.tech.user.id]);
      expect(new Date(profile.priority_boost_until).getTime()).toBeGreaterThan(Date.now());
      expect(await rowOf(late.order.id)).toMatchObject({ compensationStatus: 'granted', boostEligible: false });
      expect((await post(`/cancellations/${lateRow.id}/review`, manager, { grantPriorityBoost: true })).status).toBe(422);
      // A plain staff cancellation after check-in stays without a Boost.
      const plain = await accept(f);
      await atDoor(plain.order.id);
      await post(`/service-orders/${plain.order.id}/cancel`, manager, { reason: 'Lý do vận hành của FixHome', ...await seen(plain.order.id, manager) }).expect(200);
      expect(await rowOf(plain.order.id)).toMatchObject({ compensationStatus: 'not_eligible', boostEligible: false, reason: 'Lý do vận hành của FixHome' });
    });

    it('refuses a manager cancellation confirmed on an older assignment, and replays a finished one quietly', async () => {
      const f = await fixture(), db = context().db;
      const manager = f.outsider;
      await db.query('UPDATE users SET role = $1 WHERE id = $2', ['service_manager', manager.user.id]);
      const { order } = await accept(f);
      const snapshot = await seen(order.id, manager);
      expect(snapshot.expectedAssignmentId).toMatch(/^[0-9a-f-]{36}$/);
      expect(unwrap((await get(`/service-orders/${order.id}`, f.owner).expect(200)).body)).not.toHaveProperty('activeAssignmentId');
      const reason = 'Khách gọi nhờ huỷ đơn';
      const cancel = (body: object) => post(`/service-orders/${order.id}/cancel`, manager, { reason, ...body });
      expect((await cancel({})).status).toBe(422);
      expect((await cancel({ expectedStatus: snapshot.expectedStatus })).status).toBe(422);
      // The same technician leaves and comes back: another assignment, so the old screen no longer counts.
      await db.query('UPDATE technician_assignments SET is_active = false, unassigned_at = now() WHERE id = $1', [snapshot.expectedAssignmentId]);
      await db.query(`INSERT INTO arrival_check_ins (service_order_id, technician_id, lat, lng, accuracy_meters, result, checked_in_at)
        SELECT service_order_id, technician_id, 10.77, 106.69, 5, 'valid', assigned_at FROM technician_assignments WHERE id = $1`, [snapshot.expectedAssignmentId]);
      await db.query('INSERT INTO technician_assignments (service_order_id, technician_id, is_active) VALUES ($1, $2, true)', [order.id, f.tech.user.id]);
      for (const stale of [snapshot, { ...snapshot, expectedAssignmentId: null }, { ...await seen(order.id, manager), expectedStatus: 'en_route' }]) {
        const refused = await cancel(stale);
        expect(refused.status, JSON.stringify(refused.body)).toBe(409);
        expect(JSON.stringify(refused.body)).toContain('CONFLICT');
      }
      expect((await db.query('SELECT status FROM service_orders WHERE id = $1', [order.id]))[0].status).toBe('accepted');
      const told = async () => (await db.query(`SELECT COUNT(*)::int n FROM notifications WHERE reference_id = $1 AND type = 'ORDER_CANCELLED'`, [order.id]))[0].n;
      expect(await told()).toBe(0);
      const fresh = await seen(order.id, manager);
      expect(unwrap((await get(`/service-orders/${order.id}`, manager).expect(200)).body).arrivalVerified).toBe(false);
      await cancel({ ...fresh, onBehalfOfCustomer: true }).expect(200);
      await expect.poll(told).toBe(2);
      await cancel(fresh).expect(200);
      const rows = await db.query('SELECT technician_assignment_id, compensation_status FROM cancellations WHERE service_order_id = $1', [order.id]);
      // The check-in of the earlier turn earns the new one nothing.
      expect(rows).toEqual([{ technician_assignment_id: fresh.expectedAssignmentId, compensation_status: 'not_eligible' }]);
      expect(await told()).toBe(2);
    });

    it('grants one Boost when two reviewers decide the same cancellation at once', async () => {
      const f = await fixture(), db = context().db;
      const reviewers = [f.outsider, f.spare];
      const { order } = await accept(f);
      // Only after the accept: the shortlist needs the spare to still be a technician.
      await db.query('UPDATE users SET role = $1 WHERE id = ANY($2)', ['service_manager', reviewers.map(r => r.user.id)]);
      await post(`/service-orders/${order.id}/en-route`, f.tech).expect(200);
      await post(`/service-orders/${order.id}/check-in`, f.tech, { lat: 10.77, lng: 106.69, accuracyMeters: 5 }).expect(200);
      await post(`/service-orders/${order.id}/cancel`, reviewers[0], { reason: 'Khách gọi nhờ huỷ đơn', onBehalfOfCustomer: true, ...await seen(order.id, reviewers[0]) }).expect(200);
      const [row] = await db.query('SELECT id FROM cancellations WHERE service_order_id = $1', [order.id]);
      const answers = await Promise.all(reviewers.map(r => post(`/cancellations/${row.id}/review`, r, { grantPriorityBoost: true }).then(res => res.status)));
      expect(answers.sort()).toEqual([200, 422]);
      expect((await db.query(`SELECT COUNT(*)::int n FROM audit_logs WHERE action = 'CANCELLATION_REVIEW' AND resource_id = $1`, [row.id]))[0].n).toBe(1);
    });

    it('keeps an order whose customer agreed to wait until the agreed time, then warns and cancels as usual', async () => {
      const f = await fixture(), db = context().db;
      const { ServiceOrdersService } = runtimeRequire('./dist/modules/service-orders/service-orders.service.js');
      const orders = context().app.get(ServiceOrdersService);
      const { order, booking } = await accept(f);
      const at = (minutes: number) => new Date(Date.now() + minutes * 60_000);
      const state = async () => (await db.query('SELECT status, departure_warned_at, delay_wait_until FROM service_orders WHERE id = $1', [order.id]))[0];
      const bookingId = booking?.id ?? (await db.query('SELECT booking_id FROM service_orders WHERE id = $1', [order.id]))[0].booking_id;
      // Forty minutes past the appointment, already warned, with a one-hour delay notice waiting for an answer.
      await db.query('UPDATE bookings SET preferred_start_at = $2, preferred_end_at = $3 WHERE id = $1', [bookingId, at(-40), at(200)]);
      await db.query(`UPDATE technician_assignments SET assigned_at = $2 WHERE service_order_id = $1`, [order.id, at(-600)]);
      await db.query(`UPDATE service_orders SET departure_warned_at = $2, delay_notice_minutes = 60, delay_noticed_at = $3, delay_reason_code = 'repair_longer' WHERE id = $1`, [order.id, at(-30), at(-60)]);
      // The customer's answer and the sweep race for the same rows; whoever is second sees the other's result.
      await post(`/service-orders/${order.id}/delay-decision`, f.owner, { decision: 'wait' }).expect(200);
      const agreed = await state();
      expect(Math.round((new Date(agreed.delay_wait_until).getTime() - Date.now()) / 60_000)).toBe(20);
      await Promise.all([orders.sweepDepartures(), orders.sweepDepartures()]);
      expect(await state()).toMatchObject({ status: 'accepted', departure_warned_at: null });
      await post(`/service-orders/${order.id}/delay-decision`, f.owner, { decision: 'wait' }).expect(200);
      expect((await state()).delay_wait_until).toEqual(agreed.delay_wait_until);
      expect((await post(`/service-orders/${order.id}/delay-decision`, f.owner, { decision: 'cancel' })).status).toBe(409);
      // The agreed time passes: a fresh warning first, the cancellation only after its own ten minutes.
      await db.query('UPDATE service_orders SET delay_wait_until = $2 WHERE id = $1', [order.id, at(-1)]);
      await orders.sweepDepartures();
      expect((await state()).status).toBe('accepted');
      expect((await state()).departure_warned_at).not.toBeNull();
      await db.query('UPDATE service_orders SET departure_warned_at = $2 WHERE id = $1', [order.id, at(-11)]);
      await orders.sweepDepartures();
      expect((await state()).status).toBe('cancelled');
    });

    it('a cancelled visit with no device left reads as cancelled, never as a live request (28/12)', async () => {
      const f = await fixture(), db = context().db;
      const { BusinessConfigService } = runtimeRequire('./dist/modules/system-config/business-config.service.js');
      const setGroups = async (on: boolean) => {
        await db.query(`UPDATE "system_configs" SET "value" = $1 WHERE "key" = 'visit_group.enabled'`, [String(on)]);
        context().app.get(BusinessConfigService).invalidateCache();
      };
      try {
        await setGroups(true);
        const [row] = await db.query(
          `INSERT INTO visit_groups (customer_id, address_id, booking_mode, status, preferred_start_at, preferred_end_at, idempotency_key)
           VALUES ($1, $2, 'urgent', 'cancelled', now() - interval '30 days', now() - interval '30 days' + interval '2 hours', $3) RETURNING id`,
          [f.owner.user.id, f.address.id, `empty-${Date.now()}`]);
        const page = async (status?: string) => unwrap((await get(`/visit-groups/my-page?page=1&pageSize=50${status ? `&status=${status}` : ''}`, f.owner).expect(200)).body) as any;
        const rows = (p: any) => (Array.isArray(p) ? p : p.data ?? p.items ?? []) as any[];
        expect(rows(await page()).find((g) => g.id === row.id)?.status).toBe('cancelled');
        expect(rows(await page('no_technician')).some((g) => g.id === row.id)).toBe(false);
        expect(rows(await page('cancelled')).some((g) => g.id === row.id)).toBe(true);
      } finally {
        await setGroups(false);
      }
    });

    it('warns and cancels a visit nobody set out for as one, and never splits one whose devices diverged', async () => {
      const f = await fixture(), db = context().db;
      const { BusinessConfigService } = runtimeRequire('./dist/modules/system-config/business-config.service.js');
      const { ServiceOrdersService } = runtimeRequire('./dist/modules/service-orders/service-orders.service.js');
      const orders = context().app.get(ServiceOrdersService);
      const setGroups = async (on: boolean) => {
        await db.query(`UPDATE "system_configs" SET "value" = $1 WHERE "key" = 'visit_group.enabled'`, [String(on)]);
        context().app.get(BusinessConfigService).invalidateCache();
      };
      const manager = f.outsider;
      await db.query('UPDATE users SET role = $1 WHERE id = $2', ['service_manager', manager.user.id]);
      const day = new Date(Date.now() + 7 * 3600000 + 2 * 86400000).toISOString().slice(0, 10);
      const at = (minutes: number) => new Date(Date.now() + minutes * 60_000);
      const visit = async () => {
        const group = unwrap((await post('/visit-groups', f.owner, { addressId: f.address.id, mode: 'scheduled', date: day, slot: 'morning',
          items: [{ serviceId: f.service.id, description: 'Máy kêu to' }, { serviceId: f.service.id, description: 'Không lạnh' }] }).expect(201)).body);
        await post(`/visit-groups/${group.id}/shortlist`, f.owner, { technicianIds: [f.tech.user.id] }).expect(201);
        const [invitation] = unwrap((await get('/invitations/my', f.tech).expect(200)).body);
        await post(`/invitations/${invitation.id}/respond`, f.tech, { action: 'ACCEPT' }).expect(200);
        const ids: string[] = (await db.query('SELECT o.id FROM service_orders o JOIN bookings b ON b.id = o.booking_id WHERE b.visit_group_id = $1 ORDER BY o.id', [group.id])).map((o: any) => o.id);
        await db.query('UPDATE bookings SET preferred_start_at = $2, preferred_end_at = $3 WHERE visit_group_id = $1', [group.id, at(-40), at(200)]);
        await db.query('UPDATE technician_assignments SET assigned_at = $2 WHERE service_order_id = ANY($1)', [ids, at(-600)]);
        return { group, ids };
      };
      const statuses = async (ids: string[]) => (await db.query('SELECT status FROM service_orders WHERE id = ANY($1) ORDER BY id', [ids])).map((o: any) => o.status);
      const violations = async () => (await db.query('SELECT COUNT(*)::int n FROM reputation_events WHERE user_id = $1', [f.tech.user.id]))[0].n;
      try {
        await setGroups(true);
        const split = await visit();
        await db.query(`UPDATE service_orders SET status = 'completed', payment_status = 'paid' WHERE id = $1`, [split.ids[0]]);
        await db.query('UPDATE service_orders SET departure_warned_at = $2 WHERE id = $1', [split.ids[1], at(-30)]);
        await orders.sweepDepartures();
        await orders.sweepDepartures();
        expect(await statuses(split.ids)).toEqual(['completed', 'accepted']);
        expect((await db.query(`SELECT COUNT(*)::int n FROM notifications WHERE user_id = $1 AND type = 'VISIT_DEPARTURE_NEEDS_REVIEW'`, [manager.user.id]))[0].n).toBe(1);
        await db.query(`UPDATE service_orders SET status = 'cancelled' WHERE id = ANY($1)`, [split.ids]);
        await db.query(`UPDATE technician_assignments SET is_active = false WHERE service_order_id = ANY($1)`, [split.ids]);
        await db.query(`UPDATE bookings SET status = 'cancelled' WHERE visit_group_id = $1`, [split.group.id]);

        // The technician reported one device late: the customer cancels the whole visit and keeps their points.
        const late = await visit();
        const owned = async () => (await db.query('SELECT reputation_points p, (SELECT COUNT(*)::int FROM reputation_events e WHERE e.user_id = u.id) n FROM users u WHERE id = $1', [f.owner.user.id]))[0];
        const kept = await owned();
        expect((await post(`/service-orders/${late.ids[0]}/delay-decision`, f.owner, { decision: 'cancel' })).status).toBe(409);
        expect(await statuses(late.ids)).toEqual(['accepted', 'accepted']);
        await db.query(`UPDATE service_orders SET delay_notice_minutes = 60, delay_noticed_at = now(), delay_reason_code = 'other' WHERE id = $1`, [late.ids[0]]);
        await post(`/service-orders/${late.ids[0]}/delay-decision`, f.owner, { decision: 'cancel' }).expect(200);
        await post(`/service-orders/${late.ids[0]}/delay-decision`, f.owner, { decision: 'cancel' }).expect(200);
        expect(await statuses(late.ids)).toEqual(['cancelled', 'cancelled']);
        expect((await db.query('SELECT status FROM visit_groups WHERE id = $1', [late.group.id]))[0].status).toBe('cancelled');
        expect((await db.query('SELECT COUNT(*)::int n FROM technician_assignments WHERE service_order_id = ANY($1) AND is_active', [late.ids]))[0].n).toBe(0);
        expect(await owned()).toEqual(kept);

        const { ids } = await visit();
        // One device alone can neither be switched nor released.
        await db.query(`UPDATE service_orders SET delay_notice_minutes = 60, delay_noticed_at = now(), delay_reason_code = 'other' WHERE id = $1`, [ids[0]]);
        expect((await post(`/service-orders/${ids[0]}/delay-decision`, f.owner, { decision: 'switch' })).status).toBe(409);
        expect((await db.query('SELECT delay_decision FROM service_orders WHERE id = $1', [ids[0]]))[0].delay_decision).toBeNull();
        await orders.sweepDepartures();
        await expect.poll(async () => (await db.query(`SELECT COUNT(*)::int n FROM notifications WHERE user_id = $1 AND type = 'ORDER_DEPARTURE_WARNING' AND reference_id = ANY($2)`, [f.owner.user.id, ids]))[0].n).toBe(1);
        const before = await violations();
        await db.query('UPDATE service_orders SET departure_warned_at = $2 WHERE id = ANY($1)', [ids, at(-11)]);
        await Promise.all([orders.sweepDepartures(), orders.sweepDepartures()]);
        expect(await statuses(ids)).toEqual(['cancelled', 'cancelled']);
        expect(await violations()).toBe(before + 1);
      } finally {
        await setGroups(false);
      }
    });

    it('bans a customer below 70 points and lets only staff read and adjust the score (PO 08/10/2026)', async () => {
      const f = await fixture(), db = context().db;
      const points = async (userId: string) => Number((await db.query('SELECT reputation_points FROM users WHERE id = $1', [userId]))[0].reputation_points);
      const manager = await context().register();
      await db.query('UPDATE users SET role = $1 WHERE id = $2', ['service_manager', manager.user.id]);
      // Below 70 the customer cannot book for 72 hours.
      await db.query('UPDATE users SET reputation_points = 70 WHERE id = $1', [f.owner.user.id]);
      const fourth = await accept(f);
      await post(`/service-orders/${fourth.order.id}/cancel`, f.owner, { reason: 'Đổi ý lần nữa' }).expect(200);
      expect(await points(f.owner.user.id)).toBe(60);
      const [{ booking_suspended_until: until }] = await db.query('SELECT booking_suspended_until FROM users WHERE id = $1', [f.owner.user.id]);
      expect(Math.round((new Date(until).getTime() - Date.now()) / 3600000)).toBe(72);
      denied(await post('/bookings', f.owner, f.body));
      expect(unwrap((await get('/reputation/me', f.owner).expect(200)).body).suspendedUntil).toBeTruthy();
      denied(await get('/reputation/me', manager));
      // Staff see the lowest scores first, read why, and adjust with a reason; others cannot.
      denied(await get('/reputation', f.owner));
      denied(await post(`/reputation/${f.owner.user.id}/adjust`, f.tech, { delta: 10, reason: 'Tự cộng điểm' }));
      const page = (await get('/reputation?role=customer&pageSize=50', manager).expect(200)).body;
      expect(page.meta).toMatchObject({ page: 1, limit: 50 });
      expect(page.meta.total).toBeGreaterThanOrEqual(1);
      const listed = unwrap(page);
      expect(listed.find((row: any) => row.id === f.owner.user.id)?.reputationPoints).toBe(60);
      expect(unwrap((await get(`/reputation/${f.owner.user.id}/events`, manager).expect(200)).body)).toHaveLength(1);
      denied(await post(`/reputation/${f.owner.user.id}/adjust`, manager, { delta: 0, reason: 'Không đổi gì' }));
      denied(await post(`/reputation/${f.owner.user.id}/adjust`, manager, { delta: 10, reason: '' }));
      denied(await post(`/reputation/${manager.user.id}/adjust`, manager, { delta: -10, reason: 'Trừ điểm quản lý' }));
      const adjusted = unwrap((await post(`/reputation/${f.owner.user.id}/adjust`, manager, { delta: 20, reason: 'Thợ đến trễ nên khách huỷ' }).expect(200)).body);
      expect(adjusted.points).toBe(80);
      expect((await db.query('SELECT booking_suspended_until FROM users WHERE id = $1', [f.owner.user.id]))[0].booking_suspended_until).toBeNull();
      await post('/bookings', f.owner, f.body).expect(201);
    });

    it('bans by the penalty steps the admin sets, and refuses steps out of order (PO 23/12/2026)', async () => {
      const f = await fixture(), db = context().db;
      const admin = await context().register();
      await db.query('UPDATE users SET role = $1 WHERE id = $2', ['admin', admin.user.id]);
      const setKey = (key: string, value: string) => patch(`/admin/config/${key}`, admin, { value });
      try {
        await setKey('reputation.penalty_1_hours', '24').expect(200);
        // The second step may not reach the first; a ban may not get shorter as the score falls; the bad value is not stored.
        expect((await setKey('reputation.penalty_2_below_points', '70').expect(400)).body.error.message).toContain('giảm dần');
        expect((await setKey('reputation.penalty_2_hours', '12').expect(400)).body.error.message).toContain('tăng dần');
        expect((await db.query(`SELECT value FROM system_configs WHERE key = 'reputation.penalty_2_below_points'`))[0].value).toBe('40');
        denied(await patch('/admin/config/reputation.penalty_1_hours', f.owner, { value: '48' }));
        await db.query('UPDATE users SET reputation_points = 70 WHERE id = $1', [f.owner.user.id]);
        const held = await accept(f);
        await post(`/service-orders/${held.order.id}/cancel`, f.owner, { reason: 'Đổi ý theo mức mới' }).expect(200);
        const [{ booking_suspended_until: until }] = await db.query('SELECT booking_suspended_until FROM users WHERE id = $1', [f.owner.user.id]);
        expect(Math.round((new Date(until).getTime() - Date.now()) / 3600000)).toBe(24);
        const mine = unwrap((await get('/reputation/me', f.owner).expect(200)).body);
        expect(mine.rules.steps[0]).toEqual({ below: 70, hours: 24, label: '24 giờ' });
        const [event] = await db.query(`SELECT penalty FROM reputation_events WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1`, [f.owner.user.id]);
        expect(event.penalty).toBe('Tạm khoá đặt lịch 24 giờ.');
      } finally {
        await setKey('reputation.penalty_1_hours', '72').expect(200);
      }
    });

    it('books up to five devices as one visit, refuses a sixth and never handles one device alone (PO 04/11/2026)', async () => {
      const f = await fixture(), db = context().db;
      const { BusinessConfigService } = runtimeRequire('./dist/modules/system-config/business-config.service.js');
      const setGroups = async (on: boolean) => {
        await db.query(`UPDATE "system_configs" SET "value" = $1 WHERE "key" = 'visit_group.enabled'`, [String(on)]);
        context().app.get(BusinessConfigService).invalidateCache();
      };
      const day = new Date(Date.now() + 7 * 3600000 + 3 * 86400000).toISOString().slice(0, 10);
      const device = { serviceId: f.service.id, description: 'Máy kêu to' };
      const body = { addressId: f.address.id, mode: 'scheduled', date: day, slot: 'afternoon', idempotencyKey: `visit-${randomUUID()}`, items: [device, { ...device, deviceLabel: 'Máy phòng ngủ' }] };
      try {
        const closed = await post('/visit-groups', f.owner, body);
        expect(closed.status, JSON.stringify(closed.body)).toBe(403);
        expect(closed.body.error.code).toBe('FEATURE_DISABLED');
        await setGroups(true);

        // Two devices of the same service: two bookings of quantity 1, one window, one group.
        const group = unwrap((await post('/visit-groups', f.owner, body).expect(201)).body);
        expect(group.items.map((item: any) => item.sequence)).toEqual([1, 2]);
        expect(group.items[1].deviceLabel).toBe('Máy phòng ngủ');
        const rows = await db.query('SELECT id, quantity, visit_group_id, preferred_start_at, slot, status FROM bookings WHERE visit_group_id = $1 ORDER BY created_at', [group.id]);
        expect(rows).toHaveLength(2);
        expect(rows.every((row: any) => row.quantity === 1 && row.slot === 'afternoon' && row.status === 'submitted')).toBe(true);
        expect(new Set(rows.map((row: any) => new Date(row.preferred_start_at).toISOString())).size).toBe(1);
        // The same key again returns the same group, nothing new is written.
        expect(unwrap((await post('/visit-groups', f.owner, body).expect(201)).body).id).toBe(group.id);
        expect((await db.query('SELECT COUNT(*)::int n FROM bookings WHERE visit_group_id = $1', [group.id]))[0].n).toBe(2);
        expect(unwrap((await get(`/visit-groups/${group.id}`, f.owner).expect(200)).body).items).toHaveLength(2);
        expect((await get(`/visit-groups/${group.id}`, f.outsider)).status).toBe(404);
        expect(unwrap((await get('/visit-groups/my', f.owner).expect(200)).body)[0].id).toBe(group.id);

        // Six devices are refused, whereas five belong to one self-service visit.
        const six = await post('/visit-groups', f.owner, { ...body, idempotencyKey: undefined, items: Array(6).fill(device) });
        expect(six.status, JSON.stringify(six.body)).toBe(422);
        expect(six.body.error.code).toBe('VISIT_GROUP_DEVICE_LIMIT');
        expect(six.body.error.message).toContain('tối đa 5 thiết bị');
        expect(unwrap((await get('/visit-groups/contact', f.owner).expect(200)).body)).toEqual({ enabled: true, deviceLimit: 5, hotline: null });
        const [sequenceCheck] = await db.query("SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint WHERE conname = 'chk_visit_group_items_sequence'");
        expect(sequenceCheck?.definition).toMatch(/sequence\s*<=\s*5/);

        // No device is matched, moved or cancelled on its own.
        const child = rows[0].id;
        for (const response of [
          await post(`/bookings/${child}/shortlist`, f.owner, { technicianIds: [f.tech.user.id] }),
          await get(`/bookings/${child}/technician-candidates`, f.owner),
          await patch(`/bookings/${child}/schedule`, f.owner, { mode: 'scheduled', date: day, slot: 'morning' }),
          await post(`/bookings/${child}/cancel`, f.owner, { reason: 'Đổi ý' }),
        ]) {
          expect(response.status, JSON.stringify(response.body)).toBe(409);
          expect(JSON.stringify(response.body)).toContain('cả lượt');
        }

        // The whole visit is cancelled together.
        const cancelled = unwrap((await post(`/visit-groups/${group.id}/cancel`, f.owner, { reason: 'Đổi lịch khác' }).expect(201)).body);
        expect(cancelled.status).toBe('cancelled');
        expect((await db.query('SELECT status FROM bookings WHERE visit_group_id = $1', [group.id])).map((row: any) => row.status)).toEqual(['cancelled', 'cancelled']);
        const five = unwrap((await post('/visit-groups', f.owner, {
          ...body, idempotencyKey: 'visit-' + randomUUID(),
          items: Array.from({ length: 5 }, (_, index) => ({ ...device, deviceLabel: 'Machine ' + (index + 1) })),
        }).expect(201)).body);
        expect(five.items.map((item: any) => item.sequence)).toEqual([1, 2, 3, 4, 5]);
        expect((await db.query('SELECT COUNT(*)::int AS n FROM bookings WHERE visit_group_id = $1', [five.id]))[0].n).toBe(5);

        // More devices than a visit takes: a consultation request reaches the managers.
        const consult = unwrap((await post('/visit-groups/consultation', f.owner, { message: 'Nhà có 5 máy lạnh', devices: ['Máy 1', 'Máy 2'] }).expect(201)).body);
        const [supportCase] = await db.query('SELECT case_type, customer_id, booking_id FROM support_cases WHERE id = $1', [consult.id]);
        expect(supportCase).toMatchObject({ case_type: 'other', customer_id: f.owner.user.id, booking_id: null });

        // BUG DETECTOR 59: the address used by a cancelled and an open visit can be deleted (it was a 500);
        // the groups lose only the reference and keep showing their devices.
        const removed = await request(context().app.getHttpServer()).delete(`/api/v1/me/addresses/${f.address.id}`).set('Authorization', `Bearer ${f.owner.accessToken}`);
        expect(removed.status, JSON.stringify(removed.body)).toBe(204);
        expect((await db.query('SELECT address_id FROM visit_groups WHERE id = ANY($1) ORDER BY created_at', [[group.id, five.id]])).map((row: any) => row.address_id)).toEqual([null, null]);
        expect(unwrap((await get(`/visit-groups/${five.id}`, f.owner).expect(200)).body).items).toHaveLength(5);
      } finally {
        await setGroups(false);
      }
    });

    it('keeps the assistant summary on the first device of a visit suggested in chat, and ignores a stranger\'s session', async () => {
      const f = await fixture(), db = context().db;
      const { BusinessConfigService } = runtimeRequire('./dist/modules/system-config/business-config.service.js');
      const setGroups = async (on: boolean) => {
        await db.query(`UPDATE "system_configs" SET "value" = $1 WHERE "key" = 'visit_group.enabled'`, [String(on)]);
        context().app.get(BusinessConfigService).invalidateCache();
      };
      const summary = {
        deviceName: 'Máy giặt', customerText: 'máy giặt không vắt, tủ lạnh không lạnh', suspectedFaults: ['Mòn bạc đạn lồng giặt'],
        suggestedActions: [], conclusion: null, priceMin: 249000, priceMax: null, requiresAssessment: true,
        recommendedServiceName: 'Sửa máy giặt', photoCount: 2, turnCount: 1,
      };
      const mine = `visit-ai-${randomUUID().slice(0, 8)}`, theirs = `visit-ai-${randomUUID().slice(0, 8)}`;
      await db.query('INSERT INTO ai_chat_sessions (session_id, customer_id, summary) VALUES ($1, $2, $3), ($4, $5, $3)',
        [mine, f.owner.user.id, JSON.stringify(summary), theirs, f.outsider.user.id]);
      const day = new Date(Date.now() + 7 * 3600000 + 4 * 86400000).toISOString().slice(0, 10);
      const items = [{ serviceId: f.service.id, description: 'không vắt', deviceLabel: 'Máy giặt' }, { serviceId: f.service.id, description: 'không lạnh', deviceLabel: 'Tủ lạnh' }];
      try {
        await setGroups(true);
        const badId = await post('/visit-groups', f.owner, { addressId: f.address.id, mode: 'scheduled', date: day, slot: 'morning', aiSessionId: 'not a session id', items });
        expect(badId.status, JSON.stringify(badId.body)).toBe(400);

        const group = unwrap((await post('/visit-groups', f.owner, { addressId: f.address.id, mode: 'scheduled', date: day, slot: 'morning', aiSessionId: mine, items }).expect(201)).body);
        const rows = await db.query('SELECT b.ai_summary, b.description FROM visit_group_items i JOIN bookings b ON b.id = i.booking_id WHERE i.group_id = $1 ORDER BY i.sequence', [group.id]);
        expect(rows[0].ai_summary).toMatchObject({ deviceName: 'Máy giặt', recommendedServiceName: 'Sửa máy giặt' });
        expect(rows[0].ai_summary.turnCount).toBeUndefined();
        expect(rows[1].ai_summary).toBeNull();
        expect(rows.map((row: any) => row.description)).toEqual(['không vắt', 'không lạnh']);

        // Somebody else's conversation is not copied onto this customer's booking.
        const other = unwrap((await post('/visit-groups', f.owner, { addressId: f.address.id, mode: 'scheduled', date: day, slot: 'evening', aiSessionId: theirs, items }).expect(201)).body);
        const [first] = await db.query('SELECT b.ai_summary FROM visit_group_items i JOIN bookings b ON b.id = i.booking_id WHERE i.group_id = $1 AND i.sequence = 1', [other.id]);
        expect(first.ai_summary).toBeNull();
      } finally {
        await setGroups(false);
      }
    });

    it('matches a visit to one technician with every skill, who takes all its devices in one Accept (PO 21/10/2026)', async () => {
      const f = await fixture(), db = context().db;
      const { BusinessConfigService } = runtimeRequire('./dist/modules/system-config/business-config.service.js');
      const setGroups = async (on: boolean) => {
        await db.query(`UPDATE "system_configs" SET "value" = $1 WHERE "key" = 'visit_group.enabled'`, [String(on)]);
        context().app.get(BusinessConfigService).invalidateCache();
      };
      // A second service only the spare technician offers.
      const other = await save('Service', { categoryId: f.service.categoryId, name: 'Second fixture', code: randomUUID(), pricingMode: 'fixed_price', fixedPrice: 150000, scopeDescription: 'Fixture scope', unit: 'job' });
      const spareProfile = await db.getRepository('TechnicianProfile').findOneByOrFail({ userId: f.spare.user.id });
      await save('TechnicianSkill', { technicianId: spareProfile.id, serviceId: other.id, listedLaborPrice: 100000, verificationStatus: 'verified' });
      const day = new Date(Date.now() + 7 * 3600000 + 3 * 86400000).toISOString().slice(0, 10);
      const body = { addressId: f.address.id, mode: 'scheduled', date: day, slot: 'afternoon', items: [{ serviceId: f.service.id, description: 'Máy kêu to' }, { serviceId: other.id, description: 'Không lên nguồn', deviceLabel: 'Máy phòng khách' }] };
      try {
        await setGroups(true);
        const group = unwrap((await post('/visit-groups', f.owner, body).expect(201)).body);
        const [lead, second] = group.items.map((item: any) => item.booking.id);
        expect(group.leadBookingId).toBe(lead);

        // Only the technician who offers both services is a candidate, or can be invited.
        const candidates = unwrap((await get(`/visit-groups/${group.id}/technician-candidates`, f.owner).expect(200)).body);
        expect(candidates.map((c: any) => c.userId)).toEqual([f.spare.user.id]);
        const refused = await post(`/visit-groups/${group.id}/shortlist`, f.owner, { technicianIds: [f.tech.user.id] });
        expect(refused.status, JSON.stringify(refused.body)).toBe(409);
        expect((await get(`/visit-groups/${group.id}/technician-candidates`, f.outsider)).status).toBe(404);

        await post(`/visit-groups/${group.id}/shortlist`, f.owner, { technicianIds: [f.spare.user.id] }).expect(201);
        const visit = unwrap((await get(`/visit-groups/${group.id}`, f.owner).expect(200)).body);
        const invitedTo = (bookingId: string) => visit.items.find((item: any) => item.booking.id === bookingId).booking.invitations;
        expect(invitedTo(lead)).toMatchObject([{ technicianId: f.spare.user.id, technician: { id: f.spare.user.id, fullName: expect.any(String), ratingCount: expect.any(Number), trades: expect.any(Array) } }]);
        expect(Object.keys(invitedTo(lead)[0].technician).sort()).toEqual(['avatarUrl', 'fullName', 'id', 'ratingAverage', 'ratingCount', 'trades']);
        expect(invitedTo(second)).toEqual([]);
        const statuses = async () => (await db.query('SELECT id, status FROM bookings WHERE visit_group_id = $1', [group.id])).reduce((all: any, row: any) => ({ ...all, [row.id]: row.status }), {});
        expect(await statuses()).toEqual({ [lead]: 'matching', [second]: 'matching' });
        expect(await db.getRepository('BookingInvitation').count({ where: { bookingId: second } })).toBe(0);

        // The invitation shows every device of the visit, contact details still masked.
        const [invitation] = unwrap((await get('/invitations/my', f.spare).expect(200)).body);
        expect(invitation.bookingId).toBe(lead);
        expect(invitation.visitDevices.map((d: any) => [d.sequence, d.deviceLabel, d.booking.serviceName])).toEqual([[1, null, 'Repair fixture'], [2, 'Máy phòng khách', 'Second fixture']]);
        expect(JSON.stringify(invitation)).not.toContain('1 Test Street');

        // One Accept: an order per device, all with the same technician, in the same session.
        const result = unwrap((await post(`/invitations/${invitation.id}/respond`, f.spare, { action: 'ACCEPT' }).expect(200)).body);
        expect(result.serviceOrder.bookingId).toBe(lead);
        const orders = await db.query(
          `SELECT o.booking_id, o.status, a.technician_id FROM service_orders o JOIN technician_assignments a ON a.service_order_id = o.id AND a.is_active WHERE o.booking_id = ANY($1) ORDER BY o.booking_id`,
          [[lead, second]],
        );
        expect(orders).toHaveLength(2);
        expect(orders.every((o: any) => o.status === 'accepted' && o.technician_id === f.spare.user.id)).toBe(true);
        expect(await statuses()).toEqual({ [lead]: 'matched', [second]: 'matched' });

        // The visit's own orders do not clash with each other, but another job in that session does.
        const elsewhere = await post('/bookings', f.owner, { serviceId: f.service.id, addressId: f.address.id, mode: 'scheduled', date: day, slot: 'afternoon', description: 'Một máy khác' });
        expect(elsewhere.status, JSON.stringify(elsewhere.body)).toBe(201);
        const busy = await post(`/bookings/${unwrap(elsewhere.body).id}/shortlist`, f.owner, { technicianIds: [f.spare.user.id] });
        expect(busy.status, JSON.stringify(busy.body)).toBe(409);
      } finally {
        await setGroups(false);
      }
    });

    it('tells the customer over HTTP why a visit has no technician, with the same reasons as one booking (bug 41)', async () => {
      const f = await fixture(), db = context().db;
      const { BusinessConfigService } = runtimeRequire('./dist/modules/system-config/business-config.service.js');
      const setGroups = async (on: boolean) => {
        await db.query(`UPDATE "system_configs" SET "value" = $1 WHERE "key" = 'visit_group.enabled'`, [String(on)]);
        context().app.get(BusinessConfigService).invalidateCache();
      };
      const other = await save('Service', { categoryId: f.service.categoryId, name: 'Visit reason fixture', code: randomUUID(), pricingMode: 'fixed_price', fixedPrice: 150000, scopeDescription: 'Fixture scope', unit: 'job' });
      const spareProfile = await db.getRepository('TechnicianProfile').findOneByOrFail({ userId: f.spare.user.id });
      await save('TechnicianSkill', { technicianId: spareProfile.id, serviceId: other.id, listedLaborPrice: 100000, verificationStatus: 'verified' });
      const day = new Date(Date.now() + 7 * 3600000 + 4 * 86400000).toISOString().slice(0, 10);
      const items = [{ serviceId: f.service.id, description: 'Máy kêu to' }, { serviceId: other.id, description: 'Không lên nguồn' }];
      const hanoi = await save('Address', { userId: f.owner.user.id, line1: '12 Phố Huế', district: 'Hai Bà Trưng', province: 'Hà Nội', lat: 21.0136, lng: 105.8512 });
      try {
        await setGroups(true);
        const far = unwrap((await post('/visit-groups', f.owner, { addressId: hanoi.id, mode: 'scheduled', date: day, slot: 'afternoon', items }).expect(201)).body);
        const diagnosed = await get(`/visit-groups/${far.id}/technician-candidates?diagnostics=1`, f.owner).expect(200);
        expect(diagnosed.body).toMatchObject({ success: true, data: [], meta: { emptyReason: 'OUTSIDE_COVERAGE' } });
        // Mobile reads the old shape: a plain list in data and nothing else.
        const legacy = await get(`/visit-groups/${far.id}/technician-candidates`, f.owner).expect(200);
        expect(legacy.body.data).toEqual([]);
        expect(legacy.body).not.toHaveProperty('meta');
        expect(legacy.body).not.toHaveProperty('emptyReason');
        // Somebody else's visit is still refused.
        expect((await get(`/visit-groups/${far.id}/technician-candidates?diagnostics=1`, f.outsider)).status).toBe(404);

        // In the area the technician with both skills is listed and no reason is given.
        const near = unwrap((await post('/visit-groups', f.owner, { addressId: f.address.id, mode: 'scheduled', date: day, slot: 'afternoon', items }).expect(201)).body);
        const listed = await get(`/visit-groups/${near.id}/technician-candidates?diagnostics=1`, f.owner).expect(200);
        expect(listed.body.data.map((c: any) => c.userId)).toEqual([f.spare.user.id]);
        expect(listed.body.meta).toEqual({ emptyReason: null });
      } finally {
        await setGroups(false);
      }
    });

    it('moves, drops and cancels a held visit as one, never one device alone (PO 21/10/2026)', async () => {
      const f = await fixture(), db = context().db;
      const { BusinessConfigService } = runtimeRequire('./dist/modules/system-config/business-config.service.js');
      const setGroups = async (on: boolean) => {
        await db.query(`UPDATE "system_configs" SET "value" = $1 WHERE "key" = 'visit_group.enabled'`, [String(on)]);
        context().app.get(BusinessConfigService).invalidateCache();
      };
      const other = await save('Service', { categoryId: f.service.categoryId, name: 'Second fixture', code: randomUUID(), pricingMode: 'fixed_price', fixedPrice: 150000, scopeDescription: 'Fixture scope', unit: 'job' });
      for (const actor of [f.tech, f.spare]) {
        const profile = await db.getRepository('TechnicianProfile').findOneByOrFail({ userId: actor.user.id });
        await save('TechnicianSkill', { technicianId: profile.id, serviceId: other.id, listedLaborPrice: 100000, verificationStatus: 'verified' });
      }
      const day = (offset: number) => new Date(Date.now() + 7 * 3600000 + offset * 86400000).toISOString().slice(0, 10);
      const body = { addressId: f.address.id, mode: 'scheduled', date: day(3), slot: 'afternoon', items: [{ serviceId: f.service.id, description: 'Máy kêu to' }, { serviceId: other.id, description: 'Không lên nguồn' }] };
      const ordersOf = (ids: string[]) => db.query(
        `SELECT o.id, o.booking_id, o.status, o.scheduled_at, a.technician_id FROM service_orders o LEFT JOIN technician_assignments a ON a.service_order_id = o.id AND a.is_active WHERE o.booking_id = ANY($1) ORDER BY o.booking_id`,
        [ids],
      );
      try {
        await setGroups(true);
        const group = unwrap((await post('/visit-groups', f.owner, body).expect(201)).body);
        const ids = group.items.map((item: any) => item.booking.id);
        await post(`/visit-groups/${group.id}/shortlist`, f.owner, { technicianIds: [f.spare.user.id, f.tech.user.id] }).expect(201);
        const [invitation] = unwrap((await get('/invitations/my', f.spare).expect(200)).body);
        await post(`/invitations/${invitation.id}/respond`, f.spare, { action: 'ACCEPT' }).expect(200);
        const held = await ordersOf(ids);
        expect(held.map((o: any) => o.technician_id)).toEqual([f.spare.user.id, f.spare.user.id]);

        // Neither side drops one device of the visit on its own.
        for (const [session, response] of [[f.owner, 'customer'], [f.spare, 'technician']] as const) {
          const lone = await post(`/service-orders/${held[0].id}/cancel`, session, { reason: `Huỷ lẻ (${response})` });
          expect(lone.status, JSON.stringify(lone.body)).toBe(409);
          expect(JSON.stringify(lone.body)).toContain('cả lượt');
        }

        // The whole visit moves once; every device and order follows.
        await post(`/visit-groups/${group.id}/reschedule`, f.owner, { mode: 'scheduled', date: day(4), slot: 'morning' }).expect(201);
        const moved = await db.query('SELECT reschedule_count, slot, preferred_start_at, status FROM bookings WHERE visit_group_id = $1', [group.id]);
        expect(moved.every((b: any) => b.reschedule_count === 1 && b.slot === 'morning' && b.status === 'matched')).toBe(true);
        expect(new Set(moved.map((b: any) => new Date(b.preferred_start_at).toISOString())).size).toBe(1);
        expect(new Set((await ordersOf(ids)).map((o: any) => new Date(o.scheduled_at).toISOString()))).toEqual(new Set([new Date(moved[0].preferred_start_at).toISOString()]));
        const again = await post(`/visit-groups/${group.id}/reschedule`, f.owner, { mode: 'scheduled', date: day(5), slot: 'morning' });
        expect(again.status, JSON.stringify(again.body)).toBe(409);

        // The technician drops the visit before arriving: points once, the next technician is invited for all of it.
        const pointsBefore = (await db.query('SELECT COUNT(*)::int n FROM reputation_events WHERE user_id = $1', [f.spare.user.id]))[0].n;
        expect(unwrap((await post(`/visit-groups/${group.id}/withdraw`, f.spare, { reason: 'Xe hỏng giữa đường' }).expect(201)).body).orderIds).toHaveLength(2);
        expect((await db.query('SELECT COUNT(*)::int n FROM reputation_events WHERE user_id = $1', [f.spare.user.id]))[0].n).toBe(pointsBefore + 1);
        expect((await ordersOf(ids)).map((o: any) => o.technician_id)).toEqual([null, null]);
        expect((await db.query('SELECT status FROM bookings WHERE visit_group_id = $1', [group.id])).map((b: any) => b.status)).toEqual(['matching', 'matching']);
        expect((await post(`/visit-groups/${group.id}/withdraw`, f.owner, { reason: 'Không phải thợ' })).status).toBeGreaterThanOrEqual(400);

        const [next] = unwrap((await get('/invitations/my', f.tech).expect(200)).body);
        expect(next.visitDevices).toHaveLength(2);
        await post(`/invitations/${next.id}/respond`, f.tech, { action: 'ACCEPT' }).expect(200);
        expect((await ordersOf(ids)).map((o: any) => [o.id, o.technician_id])).toEqual(held.map((o: any) => [o.id, f.tech.user.id]));

        // The customer cancels the held visit: every order closes, points once.
        const ownerPoints = (await db.query('SELECT COUNT(*)::int n FROM reputation_events WHERE user_id = $1', [f.owner.user.id]))[0].n;
        // L02: the preview shows one cancellation's points for the whole visit; only its owner reads it.
        const visitView = unwrap((await get(`/visit-groups/${group.id}/cancel-preview`, f.owner).expect(200)).body);
        expect(visitView).toMatchObject({ scope: 'visit_group', allowed: true, ordersAffected: 2, technicianHolds: true,
          penalty: { penaltyKnown: true, applies: true, subject: 'customer', rule: 'CUSTOMER_CANCEL_HELD_ORDER', delta: -10 },
          // L02 review: the visit has one delay waiver (none reported here); the customer's copy names no assignment.
          waivers: [{ code: 'DELAY_NOTICE_CANCEL', available: false, orderId: null }] });
        expect(visitView.orders.every((o: any) => o.activeAssignmentId === null)).toBe(true);
        denied(await get(`/visit-groups/${group.id}/cancel-preview`, f.outsider));
        const cancelled = unwrap((await post(`/visit-groups/${group.id}/cancel`, f.owner, { reason: 'Đi công tác', previewToken: visitView.previewToken }).expect(201)).body);
        const [visitEvent] = await db.query('SELECT delta, points_after FROM reputation_events WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1', [f.owner.user.id]);
        expect(visitEvent).toMatchObject({ delta: visitView.penalty.delta, points_after: visitView.penalty.pointsAfter });
        expect(cancelled.status).toBe('cancelled');
        expect((await ordersOf(ids)).map((o: any) => o.status)).toEqual(['cancelled', 'cancelled']);
        expect((await db.query('SELECT COUNT(*)::int n FROM reputation_events WHERE user_id = $1', [f.owner.user.id]))[0].n).toBe(ownerPoints + 1);
      } finally {
        await setGroups(false);
      }
    });

    it('arrives once for a visit and starts every fixed-price device on its BEFORE photo, with no quotation (PO 04/12/2026)', async () => {
      const f = await fixture(), db = context().db;
      const { BusinessConfigService } = runtimeRequire('./dist/modules/system-config/business-config.service.js');
      const setGroups = async (on: boolean) => {
        await db.query(`UPDATE "system_configs" SET "value" = $1 WHERE "key" = 'visit_group.enabled'`, [String(on)]);
        context().app.get(BusinessConfigService).invalidateCache();
      };
      const day = new Date(Date.now() + 7 * 3600000 + 2 * 86400000).toISOString().slice(0, 10);
      const body = { addressId: f.address.id, mode: 'scheduled', date: day, slot: 'morning', items: [{ serviceId: f.service.id, description: 'Máy kêu to' }, { serviceId: f.service.id, description: 'Không lạnh', deviceLabel: 'Máy phòng ngủ' }] };
      try {
        await setGroups(true);
        const group = unwrap((await post('/visit-groups', f.owner, body).expect(201)).body);
        const [lead, second] = group.items.map((item: any) => item.booking.id);
        await post(`/visit-groups/${group.id}/shortlist`, f.owner, { technicianIds: [f.tech.user.id] }).expect(201);
        const [invitation] = unwrap((await get('/invitations/my', f.tech).expect(200)).body);
        await post(`/invitations/${invitation.id}/respond`, f.tech, { action: 'ACCEPT' }).expect(200);
        const orderOf = async (bookingId: string) => (await db.query('SELECT id, status FROM service_orders WHERE booking_id = $1', [bookingId]))[0];
        const [one, two] = [await orderOf(lead), await orderOf(second)];

        // Each device's order says which visit it belongs to.
        expect(unwrap((await get(`/service-orders/${one.id}`, f.owner).expect(200)).body).visitGroupId).toBe(group.id);
        // One trip, one check-in, one face for the whole visit.
        await post(`/service-orders/${one.id}/en-route`, f.tech).expect(200);
        expect((await orderOf(second)).status).toBe('en_route');
        const listedDevices = async (path: string, session: typeof f.tech) =>
          unwrap((await get(path, session).expect(200)).body).find((row: any) => row.id === group.id).items;
        expect((await listedDevices('/visit-groups/assigned-page', f.tech)).map((item: any) => item.arrivedAt)).toEqual([null, null]);
        expect(unwrap((await post(`/service-orders/${one.id}/check-in`, f.tech, { lat: 10.77, lng: 106.69, accuracyMeters: 5 }).expect(200)).body).result).toBe('valid');
        expect((await db.query("SELECT COUNT(*)::int n FROM arrival_check_ins WHERE service_order_id = $1 AND result = 'valid'", [two.id]))[0].n).toBe(1);
        // Bug 17: both devices read as arrived on both lists, while every order keeps its own state.
        for (const [path, session] of [['/visit-groups/assigned-page', f.tech], ['/visit-groups/my-page', f.owner]] as const) {
          const devices = await listedDevices(path, session);
          expect(devices.map((item: any) => item.orderStatus)).toEqual(['en_route', 'en_route']);
          expect(devices.every((item: any) => typeof item.arrivedAt === 'string' && !Number.isNaN(Date.parse(item.arrivedAt)))).toBe(true);
        }
        await evidence(one.id, f.tech, 'checkin_face').expect(201);
        await evidence(two.id, f.tech, 'before').expect(201);
        await evidence(one.id, f.tech, 'before').expect(201);
        // A fixed price is the price: no quotation, the repair starts on the BEFORE photo.
        expect((await orderOf(lead)).status).toBe('under_repair');
        expect((await orderOf(second)).status).toBe('under_repair');
        const labor = (unitPrice: number) => [{ type: 'labor', description: 'Sửa theo giá niêm yết', quantity: 1, unitPrice }];
        expect((await post(`/service-orders/${one.id}/quotations`, f.tech, { items: labor(200000) })).status).toBe(409);

        // "Không sửa được": one step for the technician, 0 đồng, a case for the managers, no points.
        const techPoints = (await db.query('SELECT COUNT(*)::int n FROM reputation_events WHERE user_id = $1', [f.tech.user.id]))[0].n;
        denied(await post(`/service-orders/${one.id}/repair-failed`, f.tech, { reason: 'made_up' }));
        denied(await post(`/service-orders/${one.id}/repair-failed`, f.owner, { reason: 'beyond_repair' }));
        await post(`/service-orders/${one.id}/repair-failed`, f.tech, { reason: 'beyond_repair', note: 'Bo mạch cháy' }).expect(200);
        expect((await orderOf(lead)).status).toBe('cancelled');
        const [failed] = await db.query('SELECT outcome, outcome_reason FROM visit_group_items WHERE booking_id = $1', [lead]);
        expect(failed).toEqual({ outcome: 'failed', outcome_reason: 'Máy hỏng nặng, không sửa được. Bo mạch cháy' });
        const [supportCase] = await db.query('SELECT case_type, status, technician_id, customer_id FROM support_cases WHERE service_order_id = $1', [one.id]);
        expect(supportCase).toEqual({ case_type: 'mid_job_interruption', status: 'open', technician_id: f.tech.user.id, customer_id: f.owner.user.id });
        expect((await db.query('SELECT COUNT(*)::int n FROM invoices WHERE service_order_id = $1', [one.id]))[0].n).toBe(0);
        expect((await db.query('SELECT COUNT(*)::int n FROM reputation_events WHERE user_id = $1', [f.tech.user.id]))[0].n).toBe(techPoints);
        // The other device is closed too, so the technician is free for the booking below.
        await post(`/service-orders/${two.id}/repair-failed`, f.tech, { reason: 'beyond_repair' }).expect(200);
        // Not for a booking outside a visit.
        const { order: single } = await accept(f);
        expect((await post(`/service-orders/${single.id}/repair-failed`, f.tech, { reason: 'other' })).status).toBe(409);
      } finally {
        await setGroups(false);
      }
    });

    /** A visit of two fixed-price devices, accepted, arrived and photographed: both orders under repair (no quotation). */
    async function visitUnderRepair(f: Awaited<ReturnType<typeof fixture>>, dayOffset: number) {
      const db = context().db;
      const day = new Date(Date.now() + 7 * 3600000 + dayOffset * 86400000).toISOString().slice(0, 10);
      const group = unwrap((await post('/visit-groups', f.owner, { addressId: f.address.id, mode: 'scheduled', date: day, slot: 'morning', items: [{ serviceId: f.service.id, description: 'Máy kêu to' }, { serviceId: f.service.id, description: 'Không lạnh' }] }).expect(201)).body);
      await post(`/visit-groups/${group.id}/shortlist`, f.owner, { technicianIds: [f.tech.user.id] }).expect(201);
      const [invitation] = unwrap((await get('/invitations/my', f.tech).expect(200)).body);
      await post(`/invitations/${invitation.id}/respond`, f.tech, { action: 'ACCEPT' }).expect(200);
      const orders: Array<{ id: string }> = [];
      for (const item of group.items) orders.push((await db.query('SELECT id FROM service_orders WHERE booking_id = $1', [item.booking.id]))[0]);
      await post(`/service-orders/${orders[0].id}/en-route`, f.tech).expect(200);
      await post(`/service-orders/${orders[0].id}/check-in`, f.tech, { lat: 10.77, lng: 106.69, accuracyMeters: 5 }).expect(200);
      await evidence(orders[0].id, f.tech, 'checkin_face').expect(201);
      // A fixed price has no quotation: each device starts on its BEFORE photo.
      for (const order of orders) await evidence(order.id, f.tech, 'before').expect(201);
      return { group, orders };
    }
    const setVisitGroups = async (on: boolean) => {
      const { BusinessConfigService } = runtimeRequire('./dist/modules/system-config/business-config.service.js');
      await context().db.query(`UPDATE "system_configs" SET "value" = $1 WHERE "key" = 'visit_group.enabled'`, [String(on)]);
      context().app.get(BusinessConfigService).invalidateCache();
    };

    it('pays a visit once, after every device has its result, only for the devices repaired, in cash (PO 21/10/2026)', async () => {
      const f = await fixture(), db = context().db;
      try {
        await setVisitGroups(true);
        const { group, orders: [one, two] } = await visitUnderRepair(f, 2);
        await evidence(one.id, f.tech, 'after').expect(201);
        await post(`/service-orders/${one.id}/request-completion`, f.tech).expect(200);
        const invoice = unwrap((await get(`/service-orders/${one.id}/invoice`, f.owner).expect(200)).body);
        // No voucher on this visit: the bill reads no discount and the full amount to pay.
        expect(invoice).toMatchObject({ voucherDiscount: 0, amountDue: Number(invoice.grandTotal) });

        // One device is still being worked on: nothing can be paid yet, and never one invoice alone.
        const waiting = unwrap((await get(`/visit-groups/${group.id}/checkout`, f.owner).expect(200)).body);
        expect(waiting).toMatchObject({ ready: false, waiting: 1, paid: false });
        expect((await post(`/visit-groups/${group.id}/checkout/cash/declare`, f.tech, { declaredAmount: 200000 })).status).toBe(409);
        await db.query('INSERT INTO customer_wallets (user_id, balance) VALUES ($1, $2)', [f.owner.user.id, 1000000]);
        const lone = await post(`/invoices/${invoice.id}/pay-with-wallet`, f.owner);
        expect(lone.status, JSON.stringify(lone.body)).toBe(409);
        expect(JSON.stringify(lone.body)).toContain('cả lượt');

        // The other device could not be repaired: 0 dong, and the visit is ready to pay.
        await post(`/service-orders/${two.id}/repair-failed`, f.tech, { reason: 'no_part' }).expect(200);
        const ready = unwrap((await get(`/visit-groups/${group.id}/checkout`, f.tech).expect(200)).body);
        expect(ready).toMatchObject({ ready: true, waiting: 0, total: Number(invoice.grandTotal) });
        expect(ready.devices.map((d: any) => [d.state, d.amount])).toEqual([['succeeded', Number(invoice.grandTotal)], ['failed', 0]]);
        expect((await get(`/visit-groups/${group.id}/checkout`, f.outsider)).status).toBe(404);

        // Cash once: the technician reports the visit total, the customer confirms.
        expect((await post(`/visit-groups/${group.id}/checkout/cash/declare`, f.tech, { declaredAmount: 1000 })).status).toBe(409);
        denied(await post(`/visit-groups/${group.id}/checkout/cash/declare`, f.owner, { declaredAmount: ready.total }));
        await post(`/visit-groups/${group.id}/checkout/cash/declare`, f.tech, { declaredAmount: ready.total }).expect(201);
        expect(unwrap((await get(`/visit-groups/${group.id}/checkout`, f.owner).expect(200)).body).pendingCash).toMatchObject({ amount: ready.total });
        await post(`/visit-groups/${group.id}/checkout/cash/confirm`, f.owner, { agreed: true }).expect(201);
        const [paid] = await db.query('SELECT i.payment_status, o.status FROM invoices i JOIN service_orders o ON o.id = i.service_order_id WHERE i.id = $1', [invoice.id]);
        expect(paid).toEqual({ payment_status: 'paid', status: 'completed' });
        expect(unwrap((await get(`/visit-groups/${group.id}/checkout`, f.owner).expect(200)).body)).toMatchObject({ paid: true, ready: false, total: 0 });
        expect((await db.query("SELECT COUNT(*)::int n FROM visit_group_payments WHERE visit_group_id = $1 AND status = 'verified'", [group.id]))[0].n).toBe(1);
        // Paid once: a second confirmation or a wallet payment finds nothing owed.
        expect((await post(`/visit-groups/${group.id}/checkout/wallet`, f.owner)).status).toBe(409);
        expect(unwrap((await get('/customer/wallet', f.owner).expect(200)).body)).toMatchObject({ balance: 1000000 });
      } finally {
        await setVisitGroups(false);
      }
    });

    it('pays a visit with one wallet debit or one VNPay transaction, never both (PO 21/10/2026)', async () => {
      const f = await fixture(), db = context().db;
      const { createHmac } = runtimeRequire('crypto');
      const { ConfigService } = runtimeRequire('@nestjs/config');
      const { FinanceService } = runtimeRequire('./dist/modules/finance/finance.service.js');
      const config = context().app.get(ConfigService);
      process.env.VNPAY_HASH_SECRET ||= 'e2e-visit-secret';
      const secret = config.get('VNPAY_HASH_SECRET') as string;
      const signed = (params: Record<string, string>) => {
        const query = Object.keys(params).sort().map((key) => `${key}=${encodeURIComponent(params[key]).replace(/%20/g, '+')}`).join('&');
        return { ...params, vnp_SecureHash: createHmac('sha512', secret).update(Buffer.from(query, 'utf-8')).digest('hex') };
      };
      try {
        await setVisitGroups(true);
        // A visit with both devices repaired.
        const first = await visitUnderRepair(f, 2);
        for (const order of first.orders) {
          await evidence(order.id, f.tech, 'after').expect(201);
          await post(`/service-orders/${order.id}/request-completion`, f.tech).expect(200);
        }
        const owed = unwrap((await get(`/visit-groups/${first.group.id}/checkout`, f.owner).expect(200)).body);
        expect(owed).toMatchObject({ ready: true, total: 400000 });

        // Wallet: one debit for the whole visit; an open VNPay attempt can no longer pay it.
        const allocations = owed.devices.map((d: any) => ({ invoiceId: d.invoiceId, serviceOrderId: d.serviceOrderId, amount: d.amount }));
        await db.query("INSERT INTO visit_group_payments (visit_group_id, rail, status, amount, allocations, idempotency_key, requested_by_user_id) VALUES ($1, 'vnpay', 'pending', 400000, $2, $3, $4)", [first.group.id, JSON.stringify(allocations), 'e2evisitstale', f.owner.user.id]);
        denied(await post(`/visit-groups/${first.group.id}/checkout/wallet`, f.owner));
        await db.query('INSERT INTO customer_wallets (user_id, balance) VALUES ($1, $2)', [f.owner.user.id, 1000000]);
        denied(await post(`/visit-groups/${first.group.id}/checkout/wallet`, f.tech));
        const walletPaid = await post(`/visit-groups/${first.group.id}/checkout/wallet`, f.owner);
        expect(walletPaid.status, JSON.stringify(walletPaid.body)).toBe(201);
        expect(unwrap(walletPaid.body)).toMatchObject({ paid: true, amount: 400000, balance: 600000 });
        expect((await db.query("SELECT COUNT(*)::int n FROM customer_wallet_transactions WHERE reference_id = $1", [first.group.id]))[0].n).toBe(1);
        const finance = context().app.get(FinanceService);
        const late = await finance.handleVnpayIpn(signed({ vnp_TxnRef: 'e2evisitstale', vnp_Amount: '40000000', vnp_ResponseCode: '00', vnp_TransactionStatus: '00', vnp_TransactionNo: '1' }));
        expect(late.RspCode).toBe('02');
        // FIN-01: that link was closed by the wallet; its money is held for staff, not dropped.
        expect((await db.query("SELECT status, failure_code FROM visit_group_payments WHERE idempotency_key = 'e2evisitstale'"))[0])
          .toEqual({ status: 'cancelled', failure_code: 'VNPAY_PAID_AFTER_CLOSE' });
        expect(unwrap((await get('/customer/wallet', f.owner).expect(200)).body)).toMatchObject({ balance: 600000 });

        // VNPay: one transaction; its IPN pays every invoice it froze, once.
        const second = await visitUnderRepair(f, 3);
        for (const order of second.orders) {
          await evidence(order.id, f.tech, 'after').expect(201);
          await post(`/service-orders/${order.id}/request-completion`, f.tech).expect(200);
        }
        const due = unwrap((await get(`/visit-groups/${second.group.id}/checkout`, f.owner).expect(200)).body);
        const split = due.devices.map((d: any) => ({ invoiceId: d.invoiceId, serviceOrderId: d.serviceOrderId, amount: d.amount }));
        await db.query("INSERT INTO visit_group_payments (visit_group_id, rail, status, amount, allocations, idempotency_key, requested_by_user_id) VALUES ($1, 'vnpay', 'pending', $2, $3, $4, $5)", [second.group.id, due.total, JSON.stringify(split), 'e2evisitpay', f.owner.user.id]);
        expect((await finance.handleVnpayIpn(signed({ vnp_TxnRef: 'e2evisitpay', vnp_Amount: '100', vnp_ResponseCode: '00', vnp_TransactionStatus: '00', vnp_TransactionNo: '2' }))).RspCode).toBe('04');
        expect((await finance.handleVnpayIpn({ vnp_TxnRef: 'e2evisitpay', vnp_Amount: String(due.total * 100), vnp_SecureHash: 'forged' })).RspCode).toBe('97');
        const ipn = signed({ vnp_TxnRef: 'e2evisitpay', vnp_Amount: String(due.total * 100), vnp_ResponseCode: '00', vnp_TransactionStatus: '00', vnp_TransactionNo: '3' });
        expect((await finance.handleVnpayIpn(ipn)).RspCode).toBe('00');
        expect((await finance.handleVnpayIpn(ipn)).RspCode).toBe('02');
        const statuses = await db.query('SELECT i.payment_status, o.status FROM invoices i JOIN service_orders o ON o.id = i.service_order_id WHERE i.id = ANY($1)', [split.map((s: any) => s.invoiceId)]);
        expect(statuses).toEqual([{ payment_status: 'paid', status: 'completed' }, { payment_status: 'paid', status: 'completed' }]);
        expect((await db.query("SELECT COUNT(*)::int n FROM payments WHERE invoice_id = ANY($1) AND status = 'verified'", [split.map((s: any) => s.invoiceId)]))[0].n).toBe(2);
      } finally {
        await setVisitGroups(false);
      }
    });

    it('FIN-04: VNPay money for a visit whose split changed is held with one support case, nothing paid (25/12/2026)', async () => {
      const f = await fixture(), db = context().db;
      const { createHmac } = runtimeRequire('crypto');
      const { ConfigService } = runtimeRequire('@nestjs/config');
      const { FinanceService } = runtimeRequire('./dist/modules/finance/finance.service.js');
      process.env.VNPAY_HASH_SECRET ||= 'e2e-visit-secret';
      const secret = context().app.get(ConfigService).get('VNPAY_HASH_SECRET') as string;
      const signed = (params: Record<string, string>) => {
        const query = Object.keys(params).sort().map((key) => `${key}=${encodeURIComponent(params[key]).replace(/%20/g, '+')}`).join('&');
        return { ...params, vnp_SecureHash: createHmac('sha512', secret).update(Buffer.from(query, 'utf-8')).digest('hex') };
      };
      try {
        await setVisitGroups(true);
        const visit = await visitUnderRepair(f, 2);
        for (const order of visit.orders) {
          await evidence(order.id, f.tech, 'after').expect(201);
          await post(`/service-orders/${order.id}/request-completion`, f.tech).expect(200);
        }
        const due = unwrap((await get(`/visit-groups/${visit.group.id}/checkout`, f.owner).expect(200)).body);
        // The link froze a split that no longer matches the bills (same total, shifted by 1.000đ).
        const split = due.devices.map((d: any, i: number) => ({ invoiceId: d.invoiceId, serviceOrderId: d.serviceOrderId, amount: d.amount + (i === 0 ? 1000 : -1000) }));
        await db.query("INSERT INTO visit_group_payments (visit_group_id, rail, status, amount, allocations, idempotency_key, requested_by_user_id) VALUES ($1, 'vnpay', 'pending', $2, $3, 'e2efin04', $4)", [visit.group.id, due.total, JSON.stringify(split), f.owner.user.id]);
        const finance = context().app.get(FinanceService);
        const ipn = signed({ vnp_TxnRef: 'e2efin04', vnp_Amount: String(due.total * 100), vnp_ResponseCode: '00', vnp_TransactionStatus: '00', vnp_TransactionNo: '25120404' });
        expect((await finance.handleVnpayIpn(ipn)).RspCode).toBe('02');
        expect((await db.query("SELECT status, failure_code, provider_reference FROM visit_group_payments WHERE idempotency_key = 'e2efin04'"))[0])
          .toEqual({ status: 'cancelled', failure_code: 'VNPAY_PAID_AFTER_CLOSE', provider_reference: '25120404' });
        const orderIds = visit.orders.map((o: any) => o.id);
        expect((await db.query("SELECT COUNT(*)::int n FROM support_cases WHERE service_order_id = ANY($1) AND description LIKE '%ALLOCATION_CHANGED%'", [orderIds]))[0].n).toBe(1);
        expect((await db.query("SELECT COUNT(*)::int n FROM audit_logs WHERE action = 'VNPAY_PAID_AFTER_CLOSE' AND resource_type = 'visit_group_payment'"))[0].n).toBeGreaterThanOrEqual(1);
        expect((await db.query("SELECT COUNT(*)::int n FROM invoices WHERE id = ANY($1) AND payment_status = 'paid'", [split.map((s: any) => s.invoiceId)]))[0].n).toBe(0);
        // VNPay retries the IPN: no second case.
        expect((await finance.handleVnpayIpn(ipn)).RspCode).toBe('02');
        expect((await db.query("SELECT COUNT(*)::int n FROM support_cases WHERE service_order_id = ANY($1) AND description LIKE '%ALLOCATION_CHANGED%'", [orderIds]))[0].n).toBe(1);
      } finally {
        await setVisitGroups(false);
      }
    });

    it('lets cash through once an abandoned VNPay link is past expiry plus grace, and holds a late success for staff (bug 39, PO 01/11/2026)', async () => {
      const f = await fixture('inspection_required'), db = context().db;
      const { createHmac } = runtimeRequire('crypto');
      const { ConfigService } = runtimeRequire('@nestjs/config');
      const { FinanceService } = runtimeRequire('./dist/modules/finance/finance.service.js');
      const finance = context().app.get(FinanceService);
      // This private-schema suite skips the public CashPaymentIntents migration (its DDL, RLS and
      // guard trigger are tested by cash-reputation.postgres.spec.ts). Give this disposable schema
      // the same columns, checks and unique indexes so the cash-first HTTP path can run here.
      await db.query(`CREATE TABLE IF NOT EXISTS cash_payment_intents (
        id uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
        scope_kind varchar(16) NOT NULL CHECK (scope_kind IN ('SOLO','VISIT_GROUP')),
        scope_id uuid NOT NULL,
        customer_id uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
        technician_id uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
        status varchar(16) NOT NULL CHECK (status IN ('pending','cancelled','received')),
        gross_vnd bigint NOT NULL CHECK (gross_vnd > 0),
        customer_due_vnd bigint NOT NULL CHECK (customer_due_vnd > 0 AND customer_due_vnd <= gross_vnd),
        allocation_snapshot jsonb NOT NULL CHECK (jsonb_typeof(allocation_snapshot) = 'array'),
        voucher_reservation_id uuid,
        command_id uuid NOT NULL,
        receipt_command_id uuid,
        cancel_command_id uuid,
        received_amount_vnd bigint CHECK (received_amount_vnd IS NULL OR received_amount_vnd > 0),
        receipt_evidence_url text,
        received_at timestamptz,
        cash_settlement_id uuid REFERENCES cash_settlements(id) ON DELETE RESTRICT,
        visit_group_payment_id uuid REFERENCES visit_group_payments(id) ON DELETE RESTRICT,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now())`);
      await db.query('CREATE UNIQUE INDEX IF NOT EXISTS uq_cash_intent_customer_command ON cash_payment_intents(customer_id, command_id)');
      await db.query("CREATE UNIQUE INDEX IF NOT EXISTS uq_cash_intent_pending_scope ON cash_payment_intents(scope_kind, scope_id) WHERE status = 'pending'");
      // Cash-first is enabled on DEV; this test turns it on for this service instance only.
      const cashFirst = vi.spyOn(finance as any, 'cashFirstEnabled').mockReturnValue(true);
      process.env.VNPAY_HASH_SECRET ||= 'e2e-visit-secret';
      const secret = context().app.get(ConfigService).get('VNPAY_HASH_SECRET') as string;
      const signed = (params: Record<string, string>) => {
        const query = Object.keys(params).sort().map((key) => `${key}=${encodeURIComponent(params[key]).replace(/%20/g, '+')}`).join('&');
        return { ...params, vnp_SecureHash: createHmac('sha512', secret).update(Buffer.from(query, 'utf-8')).digest('hex') };
      };
      try {
        const { order } = await accept(f), path = `/service-orders/${order.id}`;
        await arrived(order.id, f.tech);
        const quote = unwrap((await post(path + '/quotations', f.tech, { items: [{ type: 'labor', description: 'Repair labor', quantity: 1, unitPrice: 100000 }] }).expect(201)).body);
        await post(`/quotations/${quote.id}/decision`, f.owner, { action: 'APPROVE' }).expect(200);
        await post(path + '/start-repair', f.tech).expect(200);
        await evidence(order.id, f.tech, 'after').expect(201);
        await post(path + '/request-completion', f.tech).expect(200);
        const invoice = unwrap((await get(path + '/invoice', f.owner).expect(200)).body);
        const amount = Number(invoice.grandTotal);
        // Attempts written straight into this test database; no VNPay call is made.
        const open = (key: string, expiresAt: string | null) => db.query(
          `INSERT INTO payments (invoice_id, purpose, amount, currency, mode, provider, status, idempotency_key, requested_by_user_id, requested_at, expires_at)
           VALUES ($1, 'invoice', $2, 'VND', 'LIVE', 'vnpay', 'pending', $3, $4, now() - interval '45 minutes', ${expiresAt ?? 'NULL'})`,
          [invoice.id, amount, key, f.owner.user.id]);
        const attempt = async (key: string) => (await db.query('SELECT status, failure_code, provider_reference FROM payments WHERE idempotency_key = $1', [key]))[0];
        const choose = () => post(`/finance/cash-intents/SOLO/${order.id}`, f.owner, { commandId: randomUUID() });

        // An attempt from before vnp_ExpireDate existed keeps blocking: its expiry is never guessed.
        await open('e2e39legacy', null);
        const legacy = await choose();
        expect(legacy.status, JSON.stringify(legacy.body)).toBe(409);
        expect(JSON.stringify(legacy.body)).toContain('Có giao dịch thanh toán đang xử lý');
        expect(await attempt('e2e39legacy')).toMatchObject({ status: 'pending', failure_code: null });
        await db.query("UPDATE payments SET status = 'failed', failure_code = 'E2E_CLEARED' WHERE idempotency_key = 'e2e39legacy'");

        // Expired 14 minutes ago: still inside the 15 minute grace, the same 409.
        await open('e2e39abandoned', "now() - interval '14 minutes'");
        expect((await choose()).status).toBe(409);
        expect(await attempt('e2e39abandoned')).toMatchObject({ status: 'pending', failure_code: null });

        // Expired 16 minutes ago: closed as expired in the same transaction, the cash choice goes through.
        await db.query("UPDATE payments SET expires_at = now() - interval '16 minutes' WHERE idempotency_key = 'e2e39abandoned'");
        const chosen = await choose();
        expect(chosen.status, JSON.stringify(chosen.body)).toBe(200);
        const intent = unwrap(chosen.body);
        expect(intent).toMatchObject({ status: 'pending', customerDueVnd: amount });
        expect(await attempt('e2e39abandoned')).toMatchObject({ status: 'cancelled', failure_code: 'VNPAY_URL_EXPIRED' });
        const received = await post(`/finance/cash-intents/SOLO/${order.id}/received`, f.tech, { intentId: intent.id, commandId: randomUUID(), receivedAmountVnd: amount });
        expect(received.status, JSON.stringify(received.body)).toBe(200);
        expect((await db.query('SELECT payment_status FROM invoices WHERE id = $1', [invoice.id]))[0].payment_status).toBe('paid');

        // VNPay reports success for the closed attempt after all: flagged and a support case, nothing paid twice.
        const late = signed({ vnp_TxnRef: 'e2e39abandoned', vnp_Amount: String(amount * 100), vnp_ResponseCode: '00', vnp_TransactionStatus: '00', vnp_TransactionNo: '39000001' });
        expect((await finance.handleVnpayIpn(late)).RspCode).toBe('02');
        expect((await finance.handleVnpayIpn(late)).RspCode).toBe('02');
        expect(await attempt('e2e39abandoned')).toMatchObject({ status: 'cancelled', failure_code: 'VNPAY_PAID_AFTER_EXPIRY', provider_reference: '39000001' });
        const cases = await db.query("SELECT case_type, status, customer_id, technician_id FROM support_cases WHERE service_order_id = $1 AND case_type = 'other'", [order.id]);
        expect(cases).toEqual([{ case_type: 'other', status: 'open', customer_id: f.owner.user.id, technician_id: f.tech.user.id }]);
        // Only the cash receipt is a verified payment of this invoice; the late VNPay money is not.
        expect(await db.query("SELECT provider FROM payments WHERE invoice_id = $1 AND status = 'verified'", [invoice.id])).toEqual([{ provider: null }]);
        expect((await db.query('SELECT payment_status FROM invoices WHERE id = $1', [invoice.id]))[0].payment_status).toBe('paid');
      } finally {
        cashFirst.mockRestore();
        // Leave the schema as the migrations made it, so the later revert and reapply case still owns it.
        await db.query('DROP TABLE IF EXISTS cash_payment_intents');
      }
    });

    it('FIN-01/02: one live VNPay link per bill, no wallet while it is live, and a success on a closed link is held (25/12/2026)', async () => {
      const f = await fixture('inspection_required'), db = context().db;
      const { createHmac } = runtimeRequire('crypto');
      const { ConfigService } = runtimeRequire('@nestjs/config');
      const { FinanceService } = runtimeRequire('./dist/modules/finance/finance.service.js');
      const { BusinessConfigService } = runtimeRequire('./dist/modules/system-config/business-config.service.js');
      const finance = context().app.get(FinanceService);
      process.env.VNPAY_HASH_SECRET ||= 'e2e-visit-secret';
      process.env.VNPAY_TMN_CODE ||= 'E2ETMN01';
      process.env.VNPAY_PAYMENT_URL ||= 'https://sandbox.vnpayment.vn/paymentv2/vpcpay.html';
      process.env.VNPAY_RETURN_URL ||= 'https://api.example.test/api/v1/payments/vnpay/return';
      const secret = context().app.get(ConfigService).get('VNPAY_HASH_SECRET') as string;
      const signed = (params: Record<string, string>) => {
        const query = Object.keys(params).sort().map((key) => `${key}=${encodeURIComponent(params[key]).replace(/%20/g, '+')}`).join('&');
        return { ...params, vnp_SecureHash: createHmac('sha512', secret).update(Buffer.from(query, 'utf-8')).digest('hex') };
      };
      const mode = (await db.query(`SELECT value FROM system_configs WHERE key = 'payment.mode'`))[0]?.value;
      const setMode = async (value: string | undefined) => {
        if (value === undefined) return;
        await db.query(`UPDATE system_configs SET value = $1 WHERE key = 'payment.mode'`, [value]);
        context().app.get(BusinessConfigService).invalidateCache();
      };
      try {
        await setMode('LIVE');
        const { order } = await accept(f), path = `/service-orders/${order.id}`;
        await arrived(order.id, f.tech);
        const quote = unwrap((await post(path + '/quotations', f.tech, { items: [{ type: 'labor', description: 'Repair labor', quantity: 1, unitPrice: 100000 }] }).expect(201)).body);
        await post(`/quotations/${quote.id}/decision`, f.owner, { action: 'APPROVE' }).expect(200);
        await post(path + '/start-repair', f.tech).expect(200);
        await evidence(order.id, f.tech, 'after').expect(201);
        await post(path + '/request-completion', f.tech).expect(200);
        const invoice = unwrap((await get(path + '/invoice', f.owner).expect(200)).body);
        const amount = Number(invoice.grandTotal);
        const customer = { id: f.owner.user.id, role: 'customer' };
        const txnRef = (url: string) => new URL(url).searchParams.get('vnp_TxnRef');
        const openLinks = async () => (await db.query(`SELECT COUNT(*)::int n FROM payments WHERE invoice_id = $1 AND provider = 'vnpay' AND status = 'pending'`, [invoice.id]))[0].n;

        // FIN-02: asking again (another tab, the app) gives back the same live link, not a second attempt.
        const first = await finance.createVnpayPaymentUrl(invoice.id, customer, '127.0.0.1');
        const again = await finance.createVnpayPaymentUrl(invoice.id, customer, '10.0.0.2', 'mobile');
        expect(txnRef(again.paymentUrl)).toBe(txnRef(first.paymentUrl));
        expect(await openLinks()).toBe(1);

        // FIN-01: the wallet may not pay while that link can still take the money.
        await db.query('INSERT INTO customer_wallets (user_id, balance) VALUES ($1, $2)', [f.owner.user.id, 1000000]);
        const refused = await post(`/invoices/${invoice.id}/pay-with-wallet`, f.owner);
        expect(refused.status, JSON.stringify(refused.body)).toBe(409);
        expect(JSON.stringify(refused.body)).toContain('link thanh toán VNPay chưa hết hạn');
        expect(unwrap((await get('/customer/wallet', f.owner).expect(200)).body)).toMatchObject({ balance: 1000000 });
        expect(await openLinks()).toBe(1);

        // Past its expiry plus the grace the link is closed as expired and the wallet pays.
        await db.query(`UPDATE payments SET expires_at = now() - interval '16 minutes' WHERE idempotency_key = $1`, [txnRef(first.paymentUrl)]);
        const paid = await post(`/invoices/${invoice.id}/pay-with-wallet`, f.owner);
        expect(paid.status, JSON.stringify(paid.body)).toBe(200);
        expect((await db.query('SELECT status, failure_code FROM payments WHERE idempotency_key = $1', [txnRef(first.paymentUrl)]))[0])
          .toEqual({ status: 'cancelled', failure_code: 'VNPAY_URL_EXPIRED' });

        // A link closed because the bill was paid another way, then charged anyway: held with a case, never dropped.
        await db.query(`INSERT INTO payments (invoice_id, purpose, amount, currency, mode, provider, status, failure_code, idempotency_key, requested_by_user_id, requested_at, expires_at)
          VALUES ($1, 'invoice', $2, 'VND', 'LIVE', 'vnpay', 'cancelled', 'PAID_FROM_WALLET', 'e2efin01wallet', $3, now() - interval '5 minutes', now() + interval '10 minutes')`,
          [invoice.id, amount, f.owner.user.id]);
        const late = signed({ vnp_TxnRef: 'e2efin01wallet', vnp_Amount: String(amount * 100), vnp_ResponseCode: '00', vnp_TransactionStatus: '00', vnp_TransactionNo: '25120001' });
        expect((await finance.handleVnpayIpn(late)).RspCode).toBe('02');
        expect((await finance.handleVnpayIpn(late)).RspCode).toBe('02');
        expect((await db.query('SELECT status, failure_code, provider_reference FROM payments WHERE idempotency_key = $1', ['e2efin01wallet']))[0])
          .toEqual({ status: 'cancelled', failure_code: 'VNPAY_PAID_AFTER_CLOSE', provider_reference: '25120001' });
        const cases = await db.query(`SELECT description FROM support_cases WHERE service_order_id = $1 AND case_type = 'other'`, [order.id]);
        expect(cases).toHaveLength(1);
        expect(cases[0].description).toContain('PAID_FROM_WALLET');
        expect(unwrap((await get('/customer/wallet', f.owner).expect(200)).body)).toMatchObject({ balance: 1000000 - amount });
        expect((await db.query(`SELECT COUNT(*)::int n FROM payments WHERE invoice_id = $1 AND status = 'verified'`, [invoice.id]))[0].n).toBe(1);
      } finally {
        await setMode(mode);
      }
    });

    it('ADM-02/03: the additional cost deadline shows on the config page, and a staff message is fixed in type and audited (25/12/2026)', async () => {
      const f = await fixture(), db = context().db;
      const admin = await context().register();
      await db.query('UPDATE users SET role = $1 WHERE id = $2', ['admin', admin.user.id]);
      // The key comes from the config seed (already on the shared DB); a clean migrated test DB may not have it.
      const seeded = (await db.query(`INSERT INTO system_configs (key, value, value_type, description)
        VALUES ('additional_cost.approval_ttl_minutes', '60', 'int', 'Additional cost approval timeout (minutes)')
        ON CONFLICT (key) DO NOTHING RETURNING key`)).length > 0;
      const { BusinessConfigService } = runtimeRequire('./dist/modules/system-config/business-config.service.js');
      context().app.get(BusinessConfigService).invalidateCache();
      try {
      const rows = unwrap((await get('/admin/config', admin).expect(200)).body);
      const ttl = (Array.isArray(rows) ? rows : rows.items ?? rows.data).find((row: any) => row.key === 'additional_cost.approval_ttl_minutes');
      expect(ttl).toMatchObject({ effectStatus: 'ACTIVE' });

      const body = { userId: f.owner.user.id, title: 'Lịch hẹn thay đổi', message: 'Kỹ thuật viên đến lúc 9 giờ.' };
      expect((await post('/notifications', admin, { ...body, type: 'PAYMENT_RECEIVED' })).status).toBe(400);
      expect((await post('/notifications', admin, { ...body, referenceType: 'SERVICE_ORDER', referenceId: randomUUID() })).status).toBe(400);
      denied(await post('/notifications', f.owner, body));
      const sent = unwrap((await post('/notifications', admin, body).expect(201)).body);
      expect((await db.query('SELECT type, reference_id, reference_type FROM notifications WHERE id = $1', [sent.id]))[0])
        .toEqual({ type: 'ADMIN_MESSAGE', reference_id: null, reference_type: null });
      const audit = await db.query(`SELECT actor_user_id, after FROM audit_logs WHERE action = 'NOTIFICATION_SENT' AND resource_id = $1`, [sent.id]);
      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({ actor_user_id: admin.user.id, after: { userId: f.owner.user.id, title: body.title } });
      } finally {
        if (seeded) await db.query(`DELETE FROM system_configs WHERE key = 'additional_cost.approval_ttl_minutes'`);
      }
    });

    it('takes a firm-priced booking without words and asks for them when a technician quotes on site (PO 21/10/2026)', async () => {
      const f = await fixture();
      const silent = await post('/bookings', f.owner, { ...f.body, description: undefined });
      expect(silent.status, JSON.stringify(silent.body)).toBe(201);
      expect(unwrap(silent.body).description).toBe('');
      // A job quoted on site, in the same category: words are still required.
      const survey = await save('Service', { categoryId: f.service.categoryId, name: 'Survey fixture', code: randomUUID(), pricingMode: 'inspection_required', fixedPrice: null, unit: 'job' });
      const refused = await post('/bookings', f.owner, { ...f.body, serviceId: survey.id, description: '   ' });
      expect(refused.status, JSON.stringify(refused.body)).toBe(422);
      expect(JSON.stringify(refused.body)).toContain('mô tả');
      await post('/bookings', f.owner, { ...f.body, serviceId: survey.id }).expect(201);
    });

    it('moves an accepted order to a session its technician is free for, tells them, and refuses a taken one (PO 08/10/2026)', async () => {
      const f = await fixture(), db = context().db;
      const day = new Date(Date.now() + 7 * 3600000 + 3 * 86400000).toISOString().slice(0, 10);
      const first = await accept(f);
      await patch(`/bookings/${first.booking.id}/schedule`, f.owner, { mode: 'scheduled', date: day, slot: 'afternoon' }).expect(200);
      const [order] = await db.query('SELECT scheduled_at FROM service_orders WHERE id = $1', [first.order.id]);
      expect(new Date(order.scheduled_at).toISOString()).toBe(`${day}T06:00:00.000Z`);
      const notices = await db.query("SELECT message FROM notifications WHERE user_id = $1 AND type = 'BOOKING_RESCHEDULED'", [f.tech.user.id]);
      expect(notices).toHaveLength(1);
      expect(notices[0].message).toContain('Buổi chiều');
      // The same technician takes the morning of that day on another booking; that session is now theirs.
      const morning = await post('/bookings', f.owner, { ...f.body, preferredStartAt: undefined, preferredEndAt: undefined, mode: 'scheduled', date: day, slot: 'morning' });
      expect(morning.status, JSON.stringify(morning.body)).toBe(201);
      await accept(f, unwrap(morning.body));
      // One move per booking (PO 21/10/2026): the second one is refused whatever the session,
      // a description-only edit is still allowed, and the count is on the booking.
      const again = await patch(`/bookings/${first.booking.id}/schedule`, f.owner, { mode: 'scheduled', date: day, slot: 'evening' });
      expect(again.status, JSON.stringify(again.body)).toBe(409);
      expect(JSON.stringify(again.body)).toContain('một lần');
      await patch(`/bookings/${first.booking.id}/schedule`, f.owner, { mode: 'scheduled', date: day, slot: 'afternoon', description: 'Máy kêu to khi chạy' }).expect(200);
      expect(unwrap((await get(`/bookings/${first.booking.id}`, f.owner).expect(200)).body)).toMatchObject({ rescheduleCount: 1, description: 'Máy kêu to khi chạy' });
      denied(await patch(`/bookings/${first.booking.id}/schedule`, f.owner, { mode: 'urgent' }));
      // A booking not moved yet cannot take a session its technician already holds.
      const third = await accept(f);
      const taken = await patch(`/bookings/${third.booking.id}/schedule`, f.owner, { mode: 'scheduled', date: day, slot: 'morning' });
      expect(taken.status, JSON.stringify(taken.body)).toBeGreaterThanOrEqual(400);
      expect(JSON.stringify(taken.body)).toContain('không rảnh');
      const slots = unwrap((await get(`/bookings/${first.booking.id}/available-slots?days=5`, f.owner).expect(200)).body);
      expect(slots.sessions.find((s: any) => s.date === day && s.slot === 'morning')).toMatchObject({ available: false });
    });

    it('pays an invoice from the customer wallet, settles like an online payment and refunds into the wallet (PO 08/10/2026)', async () => {
      const f = await fixture(), db = context().db, { order } = await accept(f), path = `/service-orders/${order.id}`;
      await post(path + '/en-route', f.tech).expect(200);
      await post(path + '/check-in', f.tech, { lat: 10.77, lng: 106.69, accuracyMeters: 5 }).expect(200);
      await evidence(order.id, f.tech, 'checkin_face').expect(201);
      await evidence(order.id, f.tech, 'before').expect(201);
      await evidence(order.id, f.tech, 'after').expect(201);
      // No customer acceptance (PO 09/10/2026): the technician's completion with the after photo is enough.
      await post(path + '/request-completion', f.tech).expect(200);
      const invoice = unwrap((await get(path + '/invoice', f.owner).expect(200)).body);
      const total = Number(invoice.grandTotal);
      expect(total).toBe(400000);
      // Empty wallet: refused, nothing moves.
      denied(await post(`/invoices/${invoice.id}/pay-with-wallet`, f.owner));
      expect(unwrap((await get('/customer/wallet', f.owner).expect(200)).body)).toMatchObject({ balance: 0 });
      // Money already in the wallet (a VNPay top-up is not reachable from CI).
      await db.query('INSERT INTO customer_wallets (user_id, balance) VALUES ($1, $2)', [f.owner.user.id, 1000000]);
      denied(await post(`/invoices/${invoice.id}/pay-with-wallet`, f.outsider));
      denied(await post(`/invoices/${invoice.id}/pay-with-wallet`, f.tech));
      const paid = unwrap((await post(`/invoices/${invoice.id}/pay-with-wallet`, f.owner).expect(200)).body);
      expect(paid).toMatchObject({ paid: true, amount: total, balance: 600000 });
      denied(await post(`/invoices/${invoice.id}/pay-with-wallet`, f.owner));
      expect(unwrap((await get(path, f.owner).expect(200)).body).status).toBe('completed');
      const [due] = await db.query('SELECT status FROM commission_dues WHERE service_order_id = $1', [order.id]);
      expect(due.status).toBe('paid');
      expect(await db.query('SELECT 1 FROM platform_dues WHERE service_order_id = $1', [order.id])).toHaveLength(0);
      const earning = await db.query("SELECT t.type FROM wallet_transactions t JOIN wallets w ON w.id = t.wallet_id WHERE w.technician_id = $1 AND t.reference_id = $2", [f.tech.user.id, order.id]);
      expect(earning.map((t: any) => t.type)).toContain('ONLINE_EARNING');
      const [payment] = await db.query("SELECT provider, status FROM payments WHERE invoice_id = $1 AND status = 'verified'", [invoice.id]);
      expect(payment).toMatchObject({ provider: 'wallet', status: 'verified' });
      // A refund goes into the wallet only for a warranty failure, FixHome bearing it (PO 09/10/2026, 22/12/2026). PO 24/12/2026:
      // the generic resolve never refunds; the manager proposes and an admin approves, which moves the money.
      const manager = await context().register();
      await db.query('UPDATE users SET role = $1 WHERE id = $2', ['service_manager', manager.user.id]);
      // The old refund:approve setting stays on the account on purpose: it grants nothing any more.
      await db.query(`INSERT INTO user_scopes (user_id, permission_overrides) VALUES ($1, '{"refund:propose": true, "refund:approve": true}'::jsonb)`, [manager.user.id]);
      // The outsider of the fixture becomes the admin: one more sign-up would hit the register rate limit.
      const admin = f.outsider;
      await db.query('UPDATE users SET role = $1 WHERE id = $2', ['admin', admin.user.id]);
      const { RbacService } = runtimeRequire('./dist/modules/rbac/rbac.service.js');
      context().app.get(RbacService).invalidateCache();
      const balance = async () => unwrap((await get('/customer/wallet', f.owner).expect(200)).body).balance;
      const oldRefund = async (id: string, body: Record<string, unknown>) => {
        const refused = await post(`/support/cases/${id}/resolve`, manager, { finalStatus: 'resolved', resolutionCode: 'refund_to_wallet', ...body });
        expect(refused.status, JSON.stringify(refused.body)).toBe(409);
        expect(JSON.stringify(refused.body)).toContain('REFUND_REQUIRES_APPROVAL');
        expect(await balance()).toBe(600000);
      };
      const propose = async (id: string, body: Record<string, unknown>) => {
        const [row] = await db.query('SELECT workflow_version FROM support_cases WHERE id = $1', [id]);
        return post(`/support/cases/${id}/refund-proposals`, manager, { commandId: randomUUID(), expectedVersion: row.workflow_version, liableParty: 'platform', ...body });
      };
      const quality = unwrap((await post('/support/cases', f.owner, { caseType: 'quality', reason: 'Máy vẫn kêu sau khi sửa', serviceOrderId: order.id }).expect(201)).body).id;
      await oldRefund(quality, { reason: 'Hoàn tiền vì sửa chưa đạt', amount: 50000 });
      await post(`/support/cases/${quality}/review`, manager).expect(200);
      denied(await propose(quality, { reason: 'Hoàn tiền vì sửa chưa đạt', amount: 50000 }));
      const opened = await post('/support/cases', f.owner, { caseType: 'parts_dispute', reason: 'Linh kiện thay vào bị hỏng', serviceOrderId: order.id });
      expect(opened.status, JSON.stringify(opened.body)).toBe(201);
      const caseId = unwrap(opened.body).id;
      // Customers open parts disputes, which no longer refund; a warranty failure is a manager-side case (PO 22/12/2026).
      await db.query("UPDATE support_cases SET case_type = 'warranty_dispute' WHERE id = $1", [caseId]);
      const partial = 'Hoàn một phần vì sửa chưa đạt';
      await oldRefund(caseId, { reason: partial, amount: total + 1 });
      await oldRefund(caseId, { reason: partial });
      await oldRefund(caseId, { reason: partial, amount: 150000 });
      await post(`/support/cases/${caseId}/review`, manager).expect(200);
      denied(await propose(caseId, { reason: partial, amount: total + 1 }));
      denied(await propose(caseId, { reason: partial }));
      const proposed = await propose(caseId, { reason: partial, amount: 150000 });
      expect(proposed.status, JSON.stringify(proposed.body)).toBe(201);
      expect(await db.query("SELECT reference_type FROM notifications WHERE user_id = $1 AND type = 'SUPPORT_REFUND_PROPOSED' AND reference_id = $2",
        [admin.user.id, caseId])).toEqual([{ reference_type: 'SUPPORT_CASE' }]);
      const proposals = `/support/cases/${caseId}/refund-proposals`;
      const decision = `${proposals}/${unwrap(proposed.body).receipt.proposalId}`;
      const command = { commandId: randomUUID() };
      // A manager, even with the old setting, neither reads the queue nor decides; the admin does both.
      await get('/support/refund-proposals', manager).expect(403);
      await post(`${decision}/approve`, manager, command).expect(403);
      await post(`${decision}/reject`, manager, { ...command, note: 'Quản lý không được từ chối đề xuất' }).expect(403);
      expect(unwrap((await get(proposals, manager).expect(200)).body)[0].capabilities).toMatchObject({ canApprove: false, canReject: false });
      expect(await balance()).toBe(600000);
      const queued = unwrap((await get('/support/refund-proposals?limit=50', admin).expect(200)).body);
      expect(queued.map((row: any) => row.caseId)).toContain(caseId);
      expect(unwrap((await get(proposals, admin).expect(200)).body)[0].capabilities).toMatchObject({ canApprove: true, canReject: true });
      await post(`${decision}/approve`, admin, command).expect(200);
      const again = await post(`${decision}/approve`, admin, command).expect(200);
      expect(again.body.meta.replayed).toBe(true);
      expect(unwrap((await get(`/support/cases/${caseId}`, manager).expect(200)).body)).toMatchObject({ status: 'resolved',
        resolutionCode: 'refund_to_wallet', resolutionExecutionKind: 'DOMAIN_ACTION_EXECUTED', needsManualAction: false });
      const wallet = unwrap((await get('/customer/wallet', f.owner).expect(200)).body);
      expect(wallet.balance).toBe(750000);
      expect(wallet.transactions.map((t: any) => t.type)).toEqual(['refund', 'invoice_payment']);
      const [refundCase] = await db.query('SELECT liable_party FROM support_cases WHERE id = $1', [caseId]);
      expect(refundCase.liable_party).toBe('platform');
      await post(`/support/cases/${quality}/resolve`, manager, { finalStatus: 'resolved', resolutionCode: 'no_action', reason: 'Không hoàn tiền cho khiếu nại chất lượng' }).expect(200);
      const second = unwrap((await post('/support/cases', f.owner, { caseType: 'parts_dispute', reason: 'Linh kiện vẫn hỏng', serviceOrderId: order.id }).expect(201)).body).id;
      const rest = { reason: 'Hoàn thêm phần còn lại của đơn', amount: total - 150000 + 1 };
      const closed = await post(`/support/cases/${second}/resolve`, manager, { finalStatus: 'resolved', resolutionCode: 'refund_to_wallet', ...rest });
      expect(closed.status, JSON.stringify(closed.body)).toBe(409);
      // A warranty case again, so it is the cap that refuses the proposal and not the case type.
      await db.query("UPDATE support_cases SET case_type = 'warranty_dispute' WHERE id = $1", [second]);
      await post(`/support/cases/${second}/review`, manager).expect(200);
      const overCap = await propose(second, rest);
      expect(overCap.status, JSON.stringify(overCap.body)).toBe(422);
      expect(await balance()).toBe(750000);
      denied(await get('/customer/wallet', f.tech));
      // The admin sees every customer wallet and corrects one with a reason, audited (PO 09/10/2026).
      const owner = `/admin/customer-wallets/${f.owner.user.id}`;
      const [{ email: ownerEmail }] = await db.query('SELECT email FROM users WHERE id = $1', [f.owner.user.id]);
      const listed = await get(`/admin/customer-wallets?withBalance=true&search=${encodeURIComponent(ownerEmail)}`, admin).expect(200);
      expect(unwrap(listed.body)).toEqual([expect.objectContaining({ userId: f.owner.user.id, balance: 750000 })]);
      expect(listed.body.meta.totalBalance).toBe(750000);
      const phone = `09${String(Date.now()).slice(-8)}`;
      await db.query('UPDATE users SET phone_number = $1 WHERE id = $2', [phone, f.owner.user.id]);
      const byPhone = unwrap((await get(`/admin/customer-wallets?search=${encodeURIComponent('+84 ' + phone.slice(1))}`, admin).expect(200)).body);
      expect(byPhone.map((r: any) => r.userId)).toContain(f.owner.user.id);
      expect(unwrap((await get(owner, admin).expect(200)).body)).toMatchObject({ customer: { id: f.owner.user.id }, balance: 750000 });
      for (const user of [manager, f.owner, f.tech]) {
        denied(await get('/admin/customer-wallets', user));
        denied(await post(owner + '/adjustments', user, { type: 'CREDIT', amount: 1000, reason: 'Thử điều chỉnh không có quyền' }));
      }
      denied(await post(owner + '/adjustments', admin, { type: 'CREDIT', amount: 1000, reason: 'ngắn' }));
      denied(await post(owner + '/adjustments', admin, { type: 'CREDIT', amount: 0, reason: 'Số tiền phải lớn hơn không' }));
      denied(await post(owner + '/adjustments', admin, { type: 'DEBIT', amount: 750001, reason: 'Trừ nhiều hơn số dư đang có' }));
      denied(await post(`/admin/customer-wallets/${f.tech.user.id}/adjustments`, admin, { type: 'CREDIT', amount: 1000, reason: 'Ví khách không áp cho thợ' }));
      const credited = unwrap((await post(owner + '/adjustments', admin, { type: 'CREDIT', amount: 20000, reason: 'Bù khoản hoàn ghi thiếu cho đơn' }).expect(201)).body);
      expect(credited.balanceAfter).toBe(770000);
      await post(owner + '/adjustments', admin, { type: 'DEBIT', amount: 70000, reason: 'Thu lại khoản cộng nhầm hôm trước' }).expect(201);
      const corrected = unwrap((await get('/customer/wallet', f.owner).expect(200)).body);
      expect(corrected.balance).toBe(700000);
      expect(corrected.transactions.slice(0, 2).map((t: any) => t.type)).toEqual(['adjustment_debit', 'adjustment_credit']);
      const audits = await db.query("SELECT after FROM audit_logs WHERE action = 'CUSTOMER_WALLET_ADJUSTMENT' AND actor_user_id = $1", [admin.user.id]);
      expect(audits).toHaveLength(2);
      const notes = await db.query("SELECT 1 FROM notifications WHERE user_id = $1 AND type = 'WALLET_ADJUSTED'", [f.owner.user.id]);
      expect(notes.length).toBeGreaterThanOrEqual(1);
      // The admin lists the payments with who paid and the order behind them (PO 09/10/2026).
      const [{ code: orderCode }] = await db.query('SELECT code FROM service_orders WHERE id = $1', [order.id]);
      const today = new Date(Date.now() + 7 * 3_600_000).toISOString().slice(0, 10);
      const payments = await get(`/admin/payments?search=${encodeURIComponent(orderCode)}&status=verified&from=${today}&to=${today}`, admin).expect(200);
      expect(unwrap(payments.body)).toEqual([expect.objectContaining({
        purpose: 'invoice', provider: 'wallet', status: 'verified', amount: total, orderCode, payerId: f.owner.user.id, payerRole: 'customer',
      })]);
      expect(payments.body.meta.summary).toMatchObject({ verifiedAmount: total, verified: 1, refunded: 0, cancelled: 0 });
      // The chart series is the verified money per Vietnam day, not the rows on the current page.
      expect(payments.body.meta.trend).toEqual([{ day: today, amount: total, count: 1 }]);
      const failedOnly = await get(`/admin/payments?search=${encodeURIComponent(orderCode)}&status=failed`, admin).expect(200);
      expect(failedOnly.body.meta.trend).toEqual([]);
      expect(unwrap((await get(`/admin/payments?search=${encodeURIComponent(orderCode)}&status=failed`, admin).expect(200)).body)).toEqual([]);
      expect(unwrap((await get(`/admin/payments?search=${encodeURIComponent(orderCode)}&provider=vnpay`, admin).expect(200)).body)).toEqual([]);
      const yesterday = new Date(Date.now() + 7 * 3_600_000 - 86_400_000).toISOString().slice(0, 10);
      expect(unwrap((await get(`/admin/payments?search=${encodeURIComponent(orderCode)}&to=${yesterday}`, admin).expect(200)).body)).toEqual([]);
      for (const user of [manager, f.owner, f.tech]) denied(await get('/admin/payments', user));
      // Earnings of a period, Vietnam days (PO 12/10/2026): today holds this order, yesterday does not.
      const todayEarnings = unwrap((await get(`/technicians/me/earnings?from=${today}&to=${today}&page=1&pageSize=5`, f.tech).expect(200)).body);
      expect(todayEarnings).toMatchObject({ from: today, to: today, totalCompletedOrders: 1, paidOrders: 1, totalOrderValue: total, page: 1, pageSize: 5, total: 1 });
      expect(todayEarnings.payouts[0]).toMatchObject({ orderId: order.id, paid: true, orderValue: total });
      expect(unwrap((await get(`/technicians/me/earnings?from=${yesterday}&to=${yesterday}`, f.tech).expect(200)).body).totalCompletedOrders).toBe(0);
      denied(await get(`/technicians/me/earnings?from=${today}&to=${yesterday}`, f.tech));
      denied(await get('/technicians/me/earnings?from=12-10-2026', f.tech));
      // Platform revenue of a period (PO 23/12/2026): cards, trend and rows read one WHERE and the
      // order shows the same cut as on the technician's earnings.
      const revenue = await get(`/admin/revenue?from=${today}&to=${today}&page=1&pageSize=500`, admin).expect(200);
      const revenueRows = unwrap(revenue.body) as any[];
      const mine = revenueRows.find((r) => r.orderId === order.id);
      expect(mine).toMatchObject({ code: orderCode, orderValue: total, paid: true, platformFee: todayEarnings.payouts[0].platformFee, technicianNet: todayEarnings.payouts[0].net });
      const sum = (key: string) => revenueRows.reduce((acc, r) => acc + r[key], 0);
      expect(revenue.body.meta.total).toBe(revenueRows.length);
      expect(revenue.body.meta.summary).toMatchObject({ orders: revenueRows.length, orderValue: sum('orderValue'), platformFee: sum('platformFee'), commission: sum('commission'), technicianNet: sum('technicianNet') });
      expect(revenue.body.meta.trend).toEqual([{ day: today, orders: revenueRows.length, orderValue: sum('orderValue'), platformFee: sum('platformFee') }]);
      const [{ n: completedToday }] = await db.query(`SELECT count(*)::int AS n FROM service_orders WHERE status = 'completed' AND (completed_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date = $1::date`, [today]);
      expect(revenue.body.meta.summary.orders).toBe(completedToday);
      expect(unwrap((await get(`/admin/revenue?from=${yesterday}&to=${yesterday}`, admin).expect(200)).body).some((r: any) => r.orderId === order.id)).toBe(false);
      denied(await get(`/admin/revenue?from=${today}&to=${yesterday}`, admin));
      denied(await get('/admin/revenue?from=2020-01-01&to=2026-12-23', admin));
      for (const user of [manager, f.owner, f.tech]) denied(await get('/admin/revenue', user));
      // Platform dues and technician withdrawals read by period too, for the admin exports (PO 23/12/2026).
      const [{ n: duesToday }] = await db.query(`SELECT count(*)::int AS n FROM platform_dues WHERE (created_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date = $1::date`, [today]);
      expect((await get(`/finance/platform-dues?from=${today}&to=${today}&page=1&limit=1`, admin).expect(200)).body.meta.total).toBe(duesToday);
      const [{ n: withdrawalsToday }] = await db.query(`SELECT count(*)::int AS n FROM withdrawal_requests WHERE (requested_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date = $1::date`, [today]);
      expect((await get(`/service-manager/withdrawals?from=${today}&to=${today}&page=1&limit=1`, admin).expect(200)).body.meta.total).toBe(withdrawalsToday);
      for (const path of ['/finance/platform-dues', '/service-manager/withdrawals']) {
        denied(await get(`${path}?from=${today}&to=${yesterday}`, admin));
        denied(await get(`${path}?from=2026-02-30`, admin));
        denied(await get(`${path}?from=23-12-2026`, admin));
      }
      // D4: on the wallet, withdrawal and cooperation lists a manager gets the technician's contact masked and cannot guess it
      // through the search, a whole number included; an admin reads and searches it in full.
      clearThrottles();
      const named = `Thợ Che Liên Hệ ${randomUUID().replace(/[^a-f]/g, '')}xyz`, techPhone = `08${String(Date.now()).slice(-8)}`;
      await db.query('UPDATE users SET full_name = $1, phone_number = $2 WHERE id = $3', [named, techPhone, f.tech.user.id]);
      const [{ email: techEmail }] = await db.query('SELECT email FROM users WHERE id = $1', [f.tech.user.id]);
      const [{ id: techWallet }] = await db.query('SELECT id FROM wallets WHERE technician_id = $1', [f.tech.user.id]);
      const payout = await save('WithdrawalRequest', { walletId: techWallet, technicianId: f.tech.user.id, amount: 50000, status: 'SUCCESS',
        bankName: 'Vietcombank', bankAccountNumber: '0123456789', bankAccountName: 'THO CHE LIEN HE' });
      const exit = { technicianId: f.tech.user.id, reasonCode: 'TEMPORARY_BREAK', policyVersion: 'e2e', configSnapshot: {}, obligationSnapshot: {} };
      const preview = await save('TechnicianExitPreview', { ...exit, reserveQuote: {}, fingerprint: '0'.repeat(64), expiresAt: new Date() });
      // Already ended, so the technician keeps working in the rest of this case.
      await save('TechnicianExitEpisode', { ...exit, previewId: preview.id, requestId: randomUUID(), requestFingerprint: '0'.repeat(64),
        receiptNo: `E2E-${randomUUID().slice(0, 8)}`, confirmedAt: new Date(), obligationsClearedAt: new Date(), endedAt: new Date() });
      const listOf = async (path: string, actor: Session, search?: string) =>
        unwrap((await get(`${path}?page=1&limit=100${search ? `&search=${encodeURIComponent(search)}` : ''}`, actor).expect(200)).body)
          .filter((row: any) => row.technicianId === f.tech.user.id);
      for (const path of ['/service-manager/wallets', '/service-manager/technician-cooperation']) {
        expect(await listOf(path, manager, named)).toHaveLength(1);
        for (const guess of [techPhone, techPhone.slice(2, 7), techEmail, techEmail.slice(0, 8)]) {
          expect(await listOf(path, manager, guess), `${path} ${guess.length}`).toHaveLength(0);
          expect(await listOf(path, admin, guess), `${path} ${guess.length}`).toHaveLength(1);
        }
      }
      for (const path of ['/service-manager/wallets', '/service-manager/withdrawals']) {
        const [forManager] = await listOf(path, manager), [forAdmin] = await listOf(path, admin);
        expect(forManager.technician).toMatchObject({ fullName: named, phoneNumber: `${techPhone.slice(0, 3)}••••${techPhone.slice(-3)}`, email: expect.stringContaining('***@') });
        expect(JSON.stringify(forManager)).not.toContain(techPhone);
        expect(JSON.stringify(forManager)).not.toContain(techEmail);
        expect(forAdmin.technician).toMatchObject({ fullName: named, phoneNumber: techPhone, email: techEmail });
      }
      expect((await listOf('/service-manager/withdrawals', manager)).find((row: any) => row.id === payout.id))
        .toMatchObject({ bankName: 'Vietcombank', bankAccountNumber: '••••6789', bankAccountName: 'THO CHE LIEN HE' });
      // A payment attempt that changes notifies, with only its id, so the admin payments page follows it live.
      const listener = db.createQueryRunner();
      await listener.connect();
      try {
        const pg = (listener as any).databaseConnection;
        const heard: string[] = [];
        pg.on('notification', (m: { channel: string; payload?: string }) => { if (m.channel === 'fixhome_changes' && m.payload) heard.push(m.payload); });
        await listener.query('LISTEN fixhome_changes');
        const [{ id: paymentId }] = await db.query(`SELECT p.id FROM payments p JOIN invoices i ON i.id = p.invoice_id WHERE i.service_order_id = $1 LIMIT 1`, [order.id]);
        await db.query('UPDATE payments SET status = status WHERE id = $1', [paymentId]);
        for (let i = 0; i < 50 && !heard.some((p) => p.includes(paymentId)); i++) await new Promise((r) => setTimeout(r, 100));
        expect(heard.map((p) => JSON.parse(p))).toContainEqual({ t: 'payments', id: paymentId });
      } finally {
        await listener.query('UNLISTEN fixhome_changes').catch(() => undefined);
        await listener.release();
      }
      const claims = await get('/warranty-claims/mine?page=1&pageSize=5', f.tech).expect(200);
      expect(claims.body.meta).toMatchObject({ page: 1, pageSize: 5, total: 0 });
    });

    it('enforces ownership, valid GPS, file evidence, completion and cash gates end-to-end', async () => {
      const f = await fixture(), { order } = await accept(f), path = `/service-orders/${order.id}`;
      await get('/technicians/me/profile', f.owner).expect(403);
      await get('/technicians/me/profile', f.tech).expect(200);
      for (const route of ['', '/evidence', '/invoice', '/warranties', '/cash-settlement', '/quotations', '/additional-costs']) denied(await get(path + route, f.outsider));
      denied(await post(path + '/en-route', f.spare));
      denied(await post(path + '/start-repair', f.tech));
      denied(await post(path + '/complete', f.tech));
      await post(path + '/en-route', f.tech).expect(200);
      denied(await patch(path + '/location', f.outsider, { lat: 10.77, lng: 106.69 }));
      denied(await patch(path + '/location', f.owner, { lat: 10.77, lng: 106.69 }));
      const ping = unwrap((await patch(path + '/location', f.tech, { lat: 10.75, lng: 106.68 }).expect(200)).body);
      expect(ping.lat).toBe(10.75);
      expect(ping.lng).toBe(106.68);
      const withLocation = unwrap((await get(path, f.tech).expect(200)).body);
      expect(withLocation.technicianLocation).toMatchObject({ lat: 10.75, lng: 106.68 });
      expect(withLocation.destination).toMatchObject({ lat: 10.77, lng: 106.69 });
      const far = unwrap((await post(path + '/check-in', f.tech, { lat: 20, lng: 105, accuracyMeters: 5 }).expect(200)).body);
      expect(far.result).not.toBe('valid');
      denied(await evidence(order.id, f.tech, 'checkin_face'));
      denied(await evidence(order.id, f.tech, 'before'));
      // PO 11/10/2026: 5 km of distance and of reported GPS error pass, beyond that they do not.
      expect(unwrap((await post(path + '/check-in', f.tech, { lat: 10.824, lng: 106.69, accuracyMeters: 30 }).expect(200)).body).result).toBe('out_of_geofence');
      expect(unwrap((await post(path + '/check-in', f.tech, { lat: 10.77, lng: 106.69, accuracyMeters: 6000 }).expect(200)).body).result).toBe('low_accuracy');
      expect(unwrap((await post(path + '/check-in', f.tech, { lat: 10.797, lng: 106.69, accuracyMeters: 4000 }).expect(200)).body).result).toBe('valid');
      denied(await post(path + '/evidence', f.tech, { type: 'before', mediaUrl: 'https://example.test/fake.jpg' }));
      // The product photo waits for the face taken at check-in.
      const noFace = await evidence(order.id, f.tech, 'before');
      expect(noFace.status, JSON.stringify(noFace.body)).toBe(409);
      const face = unwrap((await evidence(order.id, f.tech, 'checkin_face').expect(201)).body);
      expect(face.type).toBe('checkin_face');
      denied(await request(context().app.getHttpServer()).delete(`/api/v1/service-orders/${order.id}/evidence/${face.id}`).set('Authorization', `Bearer ${f.tech.accessToken}`));
      await evidence(order.id, f.tech, 'before').expect(201);
      await post(path + '/start-repair', f.tech).expect(200);
      denied(await patch(path + '/location', f.tech, { lat: 10.77, lng: 106.69 }));
      denied(await post(path + '/request-completion', f.tech));
      await evidence(order.id, f.tech, 'after').expect(201);
      // A photo over 1 MB goes up (10/10/2026: the 1 MB form limit used to answer 413 to every real photo).
      const largePhoto = Buffer.concat([png, Buffer.alloc(2_500_000)]);
      const large = await request(context().app.getHttpServer()).post(`/api/v1${path}/evidence`).set('Authorization', `Bearer ${f.tech.accessToken}`).field('type', 'after').attach('file', largePhoto, { filename: 'after-large.png', contentType: 'image/png' });
      expect(large.status, JSON.stringify(large.body)).toBe(201);
      await post(path + '/request-completion', f.tech).expect(200);
      denied(await evidence(order.id, f.tech, 'after'));
      // The customer no longer accepts the work (PO 09/10/2026); only the payment is left.
      denied(await post(path + '/confirm-completion', f.outsider));
      expect(unwrap((await get(path, f.owner).expect(200)).body).status).toBe('under_repair');
      expect(await context().db.getRepository('CustomerServiceConfirmation').count({ where: { serviceOrderId: order.id } })).toBe(0);
      denied(await post(path + '/complete', f.tech));
      await post(path + '/cash-settlement/declare', f.tech, { declaredAmount: 400000 }).expect(200);
      const paid = await Promise.all([1, 2].map(() => post(path + '/cash-settlement/confirm', f.owner, { agreed: true, confirmedAmount: 400000 })));

      for (const response of paid) expect(response.status, JSON.stringify(response.body)).toBe(200);
      expect(unwrap((await get(path, f.owner).expect(200)).body).status).toBe('completed');
      expect(await context().db.getRepository('Invoice').count({ where: { serviceOrderId: order.id } })).toBe(1);
      expect(await context().db.getRepository('CommissionDue').count({ where: { serviceOrderId: order.id } })).toBe(1);
      // Bug 471 (PO 30/12/2026): while a cash order is not settled yet, the technician owes the whole
      // platform due, not the commission alone. Put this order back to before settlement to read it.
      const [due] = await context().db.query('SELECT due_amount::int AS amount FROM platform_dues WHERE service_order_id = $1', [order.id]);
      await context().db.query("UPDATE platform_dues SET status = 'pending', settled_at = NULL WHERE service_order_id = $1", [order.id]);
      await context().db.query("UPDATE platform_dues SET due_amount = due_amount + 7000 WHERE service_order_id = $1", [order.id]);
      await context().db.query("UPDATE commission_dues SET status = 'pending', paid_at = NULL, payment_reference = NULL WHERE service_order_id = $1", [order.id]);
      const owing = unwrap((await get('/technicians/me/earnings', f.tech).expect(200)).body);
      expect(owing).toMatchObject({ pendingDueCount: 1, pendingDueAmount: due.amount + 7000 });
      // Commission the technician paid on its own is not counted twice.
      const [{ amount: commission }] = await context().db.query('SELECT due_amount::int AS amount FROM commission_dues WHERE service_order_id = $1', [order.id]);
      await context().db.query("UPDATE commission_dues SET status = 'paid', paid_at = now(), payment_reference = 'SELF_PAID_TEST' WHERE service_order_id = $1", [order.id]);
      expect(unwrap((await get('/technicians/me/earnings', f.tech).expect(200)).body)).toMatchObject({ pendingDueCount: 1, pendingDueAmount: due.amount + 7000 - commission });
      await context().db.query("UPDATE platform_dues SET status = 'settled', settled_at = now(), due_amount = $2 WHERE service_order_id = $1", [order.id, due.amount]);
      await context().db.query("UPDATE commission_dues SET payment_reference = 'SETTLED_VIA_WALLET:' || service_order_id WHERE service_order_id = $1", [order.id]);
      expect(unwrap((await get('/technicians/me/earnings', f.tech).expect(200)).body)).toMatchObject({ pendingDueCount: 0, pendingDueAmount: 0 });
      denied(await post(path + '/start-repair', f.tech));
      await post(path + '/reviews', f.owner, { rating: 5, comment: 'Complete' }).expect(201);
      denied(await post(path + '/reviews', f.owner, { rating: 5 }));
      // The admin reads the reviews with who rated whom on which order (PO 09/10/2026).
      denied(await get('/admin/reviews', f.owner));
      denied(await get('/admin/reviews', f.tech));
      await context().db.query('UPDATE users SET role = $1 WHERE id = $2', ['admin', f.outsider.user.id]);
      const [{ code: reviewedCode }] = await context().db.query('SELECT code FROM service_orders WHERE id = $1', [order.id]);
      const reviews = await get(`/admin/reviews?search=${encodeURIComponent(reviewedCode)}`, f.outsider).expect(200);
      expect(unwrap(reviews.body)).toEqual([expect.objectContaining({
        rating: 5, comment: 'Complete', orderCode: reviewedCode, customerId: f.owner.user.id, technicianId: f.tech.user.id,
      })]);
      expect(reviews.body.meta.summary).toMatchObject({ average: 5, stars: { 5: 1, 1: 0 } });
      expect(unwrap((await get(`/admin/reviews?search=${encodeURIComponent(reviewedCode)}&maxRating=2`, f.outsider).expect(200)).body)).toEqual([]);
      expect(unwrap((await get(`/admin/reviews?search=${encodeURIComponent(reviewedCode)}&rating=9`, f.outsider).expect(200)).body)).toHaveLength(1);
      await context().db.query('UPDATE users SET role = $1 WHERE id = $2', ['customer', f.outsider.user.id]);
      const newBooking = await f.create();
      denied(await post(`/bookings/${newBooking.id}/shortlist`, f.owner, { technicianIds: [f.tech.user.id, f.spare.user.id] }));
      await context().db.getRepository('Service').update(f.service.id, { fixedPrice: 250000 });
      // Booking again only from a finished or cancelled booking (PO 08/10/2026).
      denied(await post(`/bookings/${newBooking.id}/rebook`, f.owner, { preferredStartAt: f.body.preferredStartAt, preferredEndAt: f.body.preferredEndAt }));
      const rebooked = unwrap((await post(`/bookings/${order.bookingId}/rebook`, f.owner, { preferredStartAt: f.body.preferredStartAt, preferredEndAt: f.body.preferredEndAt }).expect(201)).body);
      expect(Number(rebooked.fixedUnitPriceSnapshot)).toBe(250000);
      expect(rebooked.previousTechnicianId).toBe(f.tech.user.id);
    });

    it('hands an order to another technician after the one on site reported it, costing them no points (PO 08/10/2026)', async () => {
      const f = await fixture(), db = context().db, { order } = await accept(f), path = `/service-orders/${order.id}`;
      const manager = await context().register();
      await db.query('UPDATE users SET role = $1 WHERE id = $2', ['service_manager', manager.user.id]);
      const body = { technicianId: f.spare.user.id, reason: 'Việc ngoài kỹ năng của thợ trước' };
      await post(path + '/en-route', f.tech).expect(200);
      await post(path + '/check-in', f.tech, { lat: 10.77, lng: 106.69, accuracyMeters: 5 }).expect(200);
      await evidence(order.id, f.tech, 'checkin_face').expect(201);
      await evidence(order.id, f.tech, 'before').expect(201);
      // Not without a report from the technician on site.
      denied(await post(path + '/replace-technician', manager, body));
      // The manager's overview counts the reports still waiting (PO 09/10/2026).
      const ops = async () => unwrap((await get('/dashboard/operations', manager).expect(200)).body);
      const waiting = (await ops()).openReplacementCases;
      await post('/support/cases', f.tech, { caseType: 'technician_replacement', reason: 'Ngoài kỹ năng', serviceOrderId: order.id }).expect(201);
      expect((await ops()).openReplacementCases).toBe(waiting + 1);
      denied(await post(path + '/replace-technician', f.owner, body));
      denied(await post(path + '/replace-technician', manager, { ...body, technicianId: f.tech.user.id }));
      const replaced = unwrap((await post(path + '/replace-technician', manager, body).expect(200)).body);
      expect(replaced).toMatchObject({ technicianId: f.spare.user.id, previousTechnicianId: f.tech.user.id });
      const [row] = await db.query('SELECT status FROM service_orders WHERE id = $1', [order.id]);
      expect(row.status).toBe('accepted');
      const [kase] = await db.query("SELECT status, resolution_code FROM support_cases WHERE service_order_id = $1 AND case_type = 'technician_replacement'", [order.id]);
      expect(kase).toMatchObject({ status: 'resolved', resolution_code: 'worker_reassigned' });
      expect((await ops()).openReplacementCases).toBe(waiting);
      // Orders the system cancelled because the technician never set out, over the last 7 days.
      const autoCancelled = (await ops()).noDepartureCancellations7d;
      const insertCancel = (at: string) => db.query(
        "INSERT INTO cancellations (service_order_id, actor, actor_user_id, reason, state_at_cancel, created_at) VALUES ($1, 'technician', $2, $3, 'accepted', $4)",
        [order.id, f.tech.user.id, NO_DEPARTURE_CANCEL_REASON, at],
      );
      await insertCancel(new Date().toISOString());
      await insertCancel(new Date(Date.now() - 8 * 86_400_000).toISOString());
      expect((await ops()).noDepartureCancellations7d).toBe(autoCancelled + 1);
      denied(await get('/dashboard/operations', f.tech));
      await db.query('DELETE FROM cancellations WHERE service_order_id = $1 AND reason = $2', [order.id, NO_DEPARTURE_CANCEL_REASON]);
      const [{ reputation_points: points }] = await db.query('SELECT reputation_points FROM users WHERE id = $1', [f.tech.user.id]);
      expect(Number(points)).toBe(100);
      const told = await db.query("SELECT user_id FROM notifications WHERE type = 'TECHNICIAN_REPLACED' AND reference_id = $1", [order.id]);
      expect(told.map((n: any) => n.user_id).sort()).toEqual([f.owner.user.id, f.tech.user.id, f.spare.user.id].sort());
      // The first technician is out; the new one sets out and checks in themselves.
      denied(await post(path + '/en-route', f.tech));
      await post(path + '/en-route', f.spare).expect(200);
      denied(await evidence(order.id, f.spare, 'before'));
      denied(await post(path + '/replace-technician', manager, body));
      // Not arrived yet themselves, the new technician may still withdraw before arrival.
      await post(path + '/cancel', f.spare, { reason: 'Kẹt xe không tới kịp' }).expect(200);
    });

    it('lets a technician on an unfinished job release the next order without losing points; the customer picks another technician (PO 20/10/2026)', async () => {
      const f = await fixture(), db = context().db;
      const { BusinessConfigService } = runtimeRequire('./dist/modules/system-config/business-config.service.js');
      const setWindow = async (minutes: number) => {
        await db.query(`UPDATE "system_configs" SET "value" = $1 WHERE "key" = 'matching.overrun_release_window_minutes'`, [String(minutes)]);
        context().app.get(BusinessConfigService).invalidateCache();
      };
      const { order: current } = await accept(f);
      // Next order in the following session (morning job at 08:00, this one at 13:00).
      const laterStart = new Date(+new Date(f.body.preferredStartAt) + 5 * 3600_000);
      const next = unwrap((await post('/bookings', f.owner, { ...f.body, preferredStartAt: laterStart.toISOString(), preferredEndAt: new Date(+laterStart + 3600_000).toISOString() }).expect(201)).body);
      await post(`/bookings/${next.id}/shortlist`, f.owner, { technicianIds: [f.tech.user.id] }).expect(201);
      const invitation = await db.getRepository('BookingInvitation').findOneByOrFail({ bookingId: next.id, status: 'pending' });
      const nextOrder = unwrap((await post(`/invitations/${invitation.id}/respond`, f.tech, { action: 'ACCEPT' }).expect(200)).body).serviceOrder;
      const path = `/service-orders/${nextOrder.id}/overrun-release`;
      // Not on another job yet: the usual cancel (with points) is the only way out.
      expect(unwrap((await get(path, f.tech).expect(200)).body)).toMatchObject({ eligible: false, block: 'NO_CURRENT_JOB' });
      await arrived(current.id, f.tech);
      // PO 31/10/2026: a report needs photos of the job under repair. The stubbed storage path is made to look like the real one so Backend's ownership check applies.
      await db.query("UPDATE service_orders SET status = 'under_repair' WHERE id = $1 AND status <> 'under_repair'", [current.id]);
      const photoId = unwrap((await evidence(current.id, f.tech, 'additional').expect(201)).body).id;
      await db.query('UPDATE repair_evidences SET media_url = $2 WHERE id = $1', [photoId, `cloudinary://evidence/fixhome/evidence/${current.id}/${f.tech.user.id}/${randomUUID()}`]);
      const report = { reasonCode: 'new_fault_found', reason: 'Phát sinh lỗi thêm, cần thay linh kiện', evidenceIds: [photoId], confirm: true };
      const [{ code: currentCode }] = await db.query('SELECT code FROM service_orders WHERE id = $1', [current.id]);
      // On a job, but the next order is not due within the window.
      expect(unwrap((await get(path, f.tech).expect(200)).body)).toMatchObject({ eligible: false, block: 'NOT_STARTING_SOON', currentOrderCode: currentCode, windowMinutes: 180 });
      denied(await post(path, f.tech, report));
      await setWindow(100000);
      try {
        expect(unwrap((await get(path, f.tech).expect(200)).body)).toMatchObject({ eligible: true, block: null, currentOrderCode: currentCode, currentOrderId: current.id });
        denied(await post(path, f.spare, report));
        denied(await post(path, f.owner, report));
        // The order on site can never be released this way.
        expect(unwrap((await get(`/service-orders/${current.id}/overrun-release`, f.tech).expect(200)).body).eligible).toBe(false);
        // Never a bare tap: no body, no reason, no photo or no confirmation is refused and changes nothing.
        for (const bad of [{}, { ...report, reason: 'ngắn' }, { ...report, evidenceIds: [] }, { ...report, evidenceIds: [randomUUID()] }, { ...report, confirm: false }, { ...report, reasonCode: 'x' }]) {
          denied(await post(path, f.tech, bad));
        }
        expect(await db.query('SELECT 1 FROM support_cases WHERE service_order_id = $1', [nextOrder.id])).toEqual([]);
        expect(await db.getRepository('TechnicianAssignment').count({ where: { serviceOrderId: nextOrder.id, isActive: true } })).toBe(1);
        const released = unwrap((await post(path, f.tech, report).expect(200)).body);
        expect(released.currentOrderCode).toBe(currentCode);
        denied(await post(path, f.tech, report));
      } finally {
        await setWindow(180);
      }
      const [{ reputation_points: points }] = await db.query('SELECT reputation_points FROM users WHERE id = $1', [f.tech.user.id]);
      expect(Number(points)).toBe(100);
      const [cancellation] = await db.query('SELECT actor, strike_applied, reason FROM cancellations WHERE service_order_id = $1', [nextOrder.id]);
      expect(cancellation).toMatchObject({ actor: 'technician', strike_applied: false });
      expect(cancellation.reason).toContain(currentCode);
      expect(await db.getRepository('TechnicianAssignment').count({ where: { serviceOrderId: nextOrder.id, isActive: true } })).toBe(0);
      // The manager can read why: one technician_delay case with the reason and the photo, closed by the release.
      const delayCases = await db.query('SELECT case_type, status, resolution_code, reason, evidence_refs FROM support_cases WHERE service_order_id = $1', [nextOrder.id]);
      expect(delayCases).toHaveLength(1);
      expect(delayCases[0]).toMatchObject({ case_type: 'technician_delay', status: 'resolved', resolution_code: 'delay_released', reason: report.reason });
      expect(delayCases[0].evidence_refs).toEqual([photoId]);
      // Closed, not matching: no "nobody accepted" notice; the customer can still choose.
      expect((await db.getRepository('Booking').findOneByOrFail({ id: next.id })).status).toBe('closed');
      expect(await db.query("SELECT 1 FROM notifications WHERE type = 'BOOKING_MATCHING_EXHAUSTED' AND reference_id = $1", [next.id])).toEqual([]);
      // The job on site is untouched: still in progress and still theirs.
      expect(['en_route', 'under_repair']).toContain((await db.getRepository('ServiceOrder').findOneByOrFail({ id: current.id })).status);
      expect((await db.getRepository('TechnicianAssignment').findOneByOrFail({ serviceOrderId: current.id, isActive: true })).technicianId).toBe(f.tech.user.id);
      const told = await db.query("SELECT user_id, title FROM notifications WHERE type = 'TECHNICIAN_RELEASED' AND reference_id = $1", [next.id]);
      expect(told).toEqual([{ user_id: f.owner.user.id, title: 'Thợ không kịp tới buổi hẹn' }]);
      // The customer chooses another technician for the same request; the price stays.
      await post(`/bookings/${next.id}/shortlist`, f.owner, { technicianIds: [f.spare.user.id] }).expect(201);
      const spareInvite = await db.getRepository('BookingInvitation').findOneByOrFail({ bookingId: next.id, technicianId: f.spare.user.id, status: 'pending' });
      await post(`/invitations/${spareInvite.id}/respond`, f.spare, { action: 'ACCEPT' }).expect(200);
      const assignment = await db.getRepository('TechnicianAssignment').findOneByOrFail({ serviceOrderId: nextOrder.id, isActive: true });
      expect(assignment.technicianId).toBe(f.spare.user.id);
      expect(Number((await db.getRepository('Booking').findOneByOrFail({ id: next.id })).fixedUnitPriceSnapshot)).toBe(200000);
    });

    it('lets an admin find a technician by name, email, phone, CCCD or id, never by address, and read everything about them (PO 08/10/2026)', async () => {
      const f = await fixture(), db = context().db;
      const admin = await context().register();
      await db.query('UPDATE users SET role = $1 WHERE id = $2', ['admin', admin.user.id]);
      const tag = randomUUID().slice(0, 8);
      await db.query('UPDATE users SET full_name = $2, phone_number = $3, citizen_id_number = $4 WHERE id = $1', [f.tech.user.id, `Thợ Tra Cứu ${tag}`, `09${tag.replace(/\D/g, '').padEnd(8, '7').slice(0, 8)}`, `0790${tag.replace(/\D/g, '').padEnd(8, '1').slice(0, 8)}`]);
      const [u] = await db.query('SELECT email, phone_number AS phone, citizen_id_number AS cccd FROM users WHERE id = $1', [f.tech.user.id]);
      const found = async (search: string) => unwrap((await get(`/admin/technicians?search=${encodeURIComponent(search)}&pageSize=100`, admin).expect(200)).body).map((r: any) => r.id);
      expect(await found(`Tra Cứu ${tag}`)).toContain(f.tech.user.id);
      expect(await found(`tho tra cuu ${tag}`)).toContain(f.tech.user.id);
      expect(await found(u.email)).toContain(f.tech.user.id);
      expect(await found(u.phone)).toContain(f.tech.user.id);
      expect(await found('+84' + u.phone.slice(1))).toContain(f.tech.user.id);
      expect(await found(u.cccd)).toContain(f.tech.user.id);
      expect(await found(f.tech.user.id.slice(0, 8))).toContain(f.tech.user.id);
      expect(await found('Tech shop')).not.toContain(f.tech.user.id);
      denied(await get('/admin/technicians?search=x', f.owner));
      denied(await get('/admin/technicians?search=x', f.tech));
      const detail = unwrap((await get(`/admin/technicians/${f.tech.user.id}`, admin).expect(200)).body);
      expect(detail.user).toMatchObject({ id: f.tech.user.id, citizenIdNumber: u.cccd, reputationPoints: 100 });
      expect(detail.profile.verificationStatus).toBe('verified');
      expect(detail.skills).toEqual([expect.objectContaining({ serviceName: 'Repair fixture', listedLaborPrice: 100000 })]);
      expect(detail.schedule).toHaveLength(7);
      denied(await get(`/admin/technicians/${f.owner.user.id}`, admin));
    });

    it('tells a technician whether they receive jobs now: schedule switches, manual pauses (PO 08/10/2026)', async () => {
      const fresh = await context().provisionTechnician();
      expect(unwrap((await get('/technicians/me/availability', fresh).expect(200)).body)).toMatchObject({ state: 'no_schedule', receiving: false });
      const f = await fixture();
      const scheduled = unwrap((await get('/technicians/me/availability', f.tech).expect(200)).body);
      expect(['receiving', 'off_hours']).toContain(scheduled.state);
      expect(scheduled.nextStartAt).toBeTruthy();
      await patch('/technicians/me/profile', f.tech, { isAvailable: false }).expect(200);
      expect(unwrap((await get('/technicians/me/availability', f.tech).expect(200)).body)).toMatchObject({ state: 'paused', receiving: false });
    });

    it('opens setting out only one hour before the appointment', async () => {
      await setDepartEarlyMinutes(60);
      try {
        const f = await fixture(), { order } = await accept(f);
        const response = await post(`/service-orders/${order.id}/en-route`, f.tech);
        expect(response.status, JSON.stringify(response.body)).toBe(409);
        const detail = unwrap((await get(`/service-orders/${order.id}`, f.tech).expect(200)).body);
        expect(new Date(detail.departAvailableAt).getTime()).toBe(new Date(f.body.preferredStartAt).getTime() - 3600000);
      } finally {
        await setDepartEarlyMinutes(100000);
      }
    });

    it('inspection approval and additional decisions are owner-only and idempotent', async () => {
      const f = await fixture('inspection_required'), { order } = await accept(f), path = `/service-orders/${order.id}`;
      const items = [{ type: 'labor', description: 'Diagnosis and repair', quantity: 1, unitPrice: 100000, warrantyDays: 30 }];
      denied(await post(path + '/quotations', f.tech, { items }));
      await arrived(order.id, f.tech);
      denied(await post(path + '/start-repair', f.tech));
      const quote = unwrap((await post(path + '/quotations', f.tech, { items }).expect(201)).body);
      denied(await post(`/quotations/${quote.id}/decision`, f.outsider, { action: 'APPROVE' }));
      await post(`/quotations/${quote.id}/decision`, f.owner, { action: 'APPROVE' }).expect(200);
      await post(path + '/start-repair', f.tech).expect(200);
      const extra = unwrap((await post(path + '/additional-costs', f.tech, { reason: 'Extra work', items }).expect(201)).body);
      denied(await post(`/additional-costs/${extra.id}/decision`, f.spare, { action: 'APPROVE' }));
      await Promise.all([1, 2].map(() => post(`/additional-costs/${extra.id}/decision`, f.owner, { action: 'APPROVE' }).expect(200)));
      const stored = await context().db.getRepository('ServiceOrder').findOneByOrFail({ id: order.id });
      expect(Number(stored.grandTotal)).toBe(200000);
    });

    it('night 27/12: a fixed-price preview keeps the package with approved extras; status history reads in Vietnamese', async () => {
      const f = await fixture(), { order } = await accept(f), path = `/service-orders/${order.id}`;
      // Package 200.000 x 2 before any invoice (bug 422) ...
      expect(unwrap((await get(path, f.tech).expect(200)).body).technicianNetPreview).toMatchObject({ laborTotal: 400000, commissionAmount: 40000 });
      await arrived(order.id, f.tech);
      await post(path + '/start-repair', f.tech).expect(200);
      // C27/379: emoji-only extra reason and an empty item list are refused with a Vietnamese reason, nothing is created.
      const emoji = await post(path + '/additional-costs', f.tech, { reason: '🔧🔧🔧', items: [{ type: 'labor', description: 'Thay ống đồng', quantity: 1, unitPrice: 50000 }] });
      expect(emoji.status).toBe(400);
      expect(JSON.stringify(emoji.body)).toContain('Lý do cần có chữ hoặc số');
      const empty = await post(path + '/additional-costs', f.tech, { reason: 'Cần thêm công', items: [] });
      expect(empty.status).toBe(422);
      expect(JSON.stringify(empty.body)).toContain('Cần ít nhất một dòng chi phí.');
      // ... and T5: the package plus the approved extra labour once the customer approves it, never only the extra.
      const extra = unwrap((await post(path + '/additional-costs', f.tech, { reason: 'Thay thêm ống đồng', items: [{ type: 'labor', description: 'Thay ống đồng', quantity: 1, unitPrice: 50000 }] }).expect(201)).body);
      await post(`/additional-costs/${extra.id}/decision`, f.owner, { action: 'APPROVE' }).expect(200);
      expect(unwrap((await get(path, f.tech).expect(200)).body).technicianNetPreview).toMatchObject({ laborTotal: 450000, commissionAmount: 45000 });
      const listed = unwrap((await get('/service-orders/my?page=1&pageSize=20', f.tech).expect(200)).body);
      const row = listed.find((o: any) => o.id === order.id);
      expect(row.technicianNetPreview).toMatchObject({ laborTotal: 450000 });
      // Bug 378: every entry has a Vietnamese title; the stored English note is said in Vietnamese at read time only.
      const history = unwrap((await get(path + '/status-history', f.owner).expect(200)).body);
      expect(history.map((h: any) => h.title)).toEqual(expect.arrayContaining(['Kỹ thuật viên đã nhận đơn', 'Kỹ thuật viên đang di chuyển', 'Bắt đầu sửa chữa']));
      for (const h of history) { expect(h.reason).toBe(h.title); expect(String(h.reason)).not.toMatch(/Technician|Repair started|invitation/); }
      const stored = await context().db.getRepository('OrderStatusHistory').findBy({ serviceOrderId: order.id });
      expect(stored.map((h: any) => h.reason)).toContain('Repair started');
      expect((await get(path + '/status-history', f.outsider)).status).toBeGreaterThanOrEqual(400);
    });

    it('night 27/12: free text and money limits are refused in Vietnamese (bugs 379, 446, 447)', async () => {
      const f = await fixture('inspection_required');
      const put = (path: string, session: Session, body: object) => request(context().app.getHttpServer()).put(`/api/v1${path}`).set('Authorization', `Bearer ${session.accessToken}`).send(body);
      for (const field of ['description', 'customerNote']) {
        const r = await post('/bookings', f.owner, { ...f.body, [field]: '😀😀😀 !!!' });
        expect(r.status, JSON.stringify(r.body)).toBe(400);
        expect(JSON.stringify(r.body)).toContain('cần có chữ hoặc số');
      }
      expect((await post('/bookings', f.owner, { ...f.body, customerNote: 'Gọi trước 😀' })).status).toBe(201);
      const tooDear = await put(`/technicians/me/services/${f.service.id}`, f.tech, { listedLaborPrice: 9999999999 });
      expect(tooDear.status).toBe(400);
      expect(JSON.stringify(tooDear.body)).toContain('Giá công tối đa 999.999.999đ.');
      await put(`/technicians/me/services/${f.service.id}`, f.tech, { listedLaborPrice: 999999999 }).expect(200);
      const general = (message: string) => post('/support/cases/general', f.owner, { requestId: randomUUID(), category: 'other', message });
      const emojiOnly = await general('😀😀😀😀😀😀😀😀😀😀😀😀');
      expect(emojiOnly.status).toBe(400);
      expect(JSON.stringify(emojiOnly.body)).toContain('Nội dung cần có chữ hoặc số');
      const short = await general('   ngắn quá   ');
      expect(short.status).toBe(400);
      expect(JSON.stringify(short.body)).toContain('Nội dung cần từ 10 đến 2000 ký tự.');
      expect((await general('Tôi cần hỗ trợ 😀')).status).toBe(201);
    }, 60000);

    it('snapshots the technician labor warranty on accept and uses it as the quote default (PO 10/10/2026)', async () => {
      const f = await fixture('inspection_required'), db = context().db;
      const put = (path: string, session: Session, body: object) => request(context().app.getHttpServer()).put(`/api/v1${path}`).set('Authorization', `Bearer ${session.accessToken}`).send(body);
      denied(await put('/technicians/me/warranty-default', f.owner, { days: 90 }));
      for (const days of [-1, 1.5, 3651]) denied(await put('/technicians/me/warranty-default', f.tech, { days }));
      // Above warranty.max_days (365) is refused too.
      denied(await put('/technicians/me/warranty-default', f.tech, { days: 400 }));
      denied(await put(`/technicians/me/services/${f.service.id}`, f.tech, { typicalWarrantyDays: 400 }));
      // Only the default: the service keeps its own 30 days, which wins.
      expect(unwrap((await put('/technicians/me/warranty-default', f.tech, { days: 60 }).expect(200)).body)).toEqual({ defaultLaborWarrantyDays: 60, servicesUpdated: 0 });
      expect(unwrap((await get('/technicians/me/profile', f.tech).expect(200)).body).defaultLaborWarrantyDays).toBe(60);
      expect(unwrap((await get('/technicians/me/services', f.tech).expect(200)).body)[0].typicalWarrantyDays).toBe(30);
      expect(unwrap((await put('/technicians/me/warranty-default', f.tech, { days: 90, applyToAllServices: true }).expect(200)).body)).toEqual({ defaultLaborWarrantyDays: 90, servicesUpdated: 1 });
      const { order } = await accept(f), path = `/service-orders/${order.id}`;
      expect(unwrap((await get(path, f.tech).expect(200)).body).laborWarrantyDays).toBe(90);
      // Changing the default later does not touch an order already accepted.
      await put('/technicians/me/warranty-default', f.tech, { days: 10, applyToAllServices: true }).expect(200);
      await arrived(order.id, f.tech);
      denied(await post(path + '/quotations', f.tech, { items: [{ type: 'labor', description: 'Repair labor', quantity: 1, unitPrice: 100000, warrantyDays: 366 }] }));
      const quote = unwrap((await post(path + '/quotations', f.tech, { items: [{ type: 'labor', description: 'Repair labor', quantity: 1, unitPrice: 100000 }] }).expect(201)).body);
      expect(quote.items[0].warrantyDaysSnapshot).toBe(90);
      await post(`/quotations/${quote.id}/decision`, f.owner, { action: 'APPROVE' }).expect(200);
      await post(path + '/start-repair', f.tech).expect(200);
      await evidence(order.id, f.tech, 'after').expect(201);
      await post(path + '/request-completion', f.tech).expect(200);
      const invoice = unwrap((await get(path + '/invoice', f.owner).expect(200)).body);
      await post(path + '/cash-settlement/declare', f.tech, { declaredAmount: Number(invoice.grandTotal) }).expect(200);
      await post(path + '/cash-settlement/confirm', f.owner, { agreed: true, confirmedAmount: Number(invoice.grandTotal) }).expect(200);
      expect((await db.query('SELECT warranty_days_snapshot AS days FROM warranty_coverages WHERE service_order_id = $1', [order.id])).map((r: any) => r.days)).toEqual([90]);
    });

    it('puts the technician default labor warranty on a fixed-price invoice (PO 10/10/2026)', async () => {
      const f = await fixture(), db = context().db;
      const put = (path: string, session: Session, body: object) => request(context().app.getHttpServer()).put(`/api/v1${path}`).set('Authorization', `Bearer ${session.accessToken}`).send(body);
      // No per-service value: the technician default applies.
      await db.getRepository('TechnicianSkill').update({ serviceId: f.service.id }, { typicalWarrantyDays: null });
      await put('/technicians/me/warranty-default', f.tech, { days: 45 }).expect(200);
      const { order } = await accept(f), path = `/service-orders/${order.id}`;
      expect(unwrap((await get(path, f.tech).expect(200)).body).laborWarrantyDays).toBe(45);
      await arrived(order.id, f.tech);
      await evidence(order.id, f.tech, 'after').expect(201);
      await post(path + '/request-completion', f.tech).expect(200);
      await get(path + '/invoice', f.owner).expect(200);
      const [line] = await db.query("SELECT ii.warranty_days_snapshot AS days FROM invoice_items ii JOIN invoices i ON i.id = ii.invoice_id WHERE i.service_order_id = $1 AND ii.source_type = 'FIXED_PRICE'", [order.id]);
      expect(line.days).toBe(45);
    });

    it('bug 467 (PO 30/12/2026): an invoice reissued at handover keeps the fee rates of its first issue', async () => {
      const f = await fixture(), db = context().db;
      const { BusinessConfigService } = runtimeRequire('./dist/modules/system-config/business-config.service.js');
      const keys = ['commission.rate_bps', 'parts.warranty_ops_fee_bps'];
      const seeded: Array<{ key: string; value: string }> = await db.query('SELECT key, value FROM system_configs WHERE key = ANY($1)', [keys]);
      const configure = async (values: Array<{ key: string; value: string }>) => {
        for (const { key, value } of values) await db.query('UPDATE system_configs SET value = $2 WHERE key = $1', [key, value]);
        context().app.get(BusinessConfigService).invalidateCache();
      };
      try {
        await configure([{ key: 'commission.rate_bps', value: '1000' }, { key: 'parts.warranty_ops_fee_bps', value: '150' }]);
        const { order } = await accept(f), path = `/service-orders/${order.id}`;
        await arrived(order.id, f.tech);
        await evidence(order.id, f.tech, 'after').expect(201);
        await post(path + '/request-completion', f.tech).expect(200);
        const rates = async () => (await db.query('SELECT id, commission_rate_snapshot::float AS c, parts_warranty_ops_rate_snapshot::float AS p, commission_amount::int AS amount, labor_total::int AS labor FROM invoices WHERE service_order_id = $1', [order.id]))[0];
        const first = await rates();
        // Bug 468: the parts rate is recorded at the first issue even with no parts on it.
        expect(first).toMatchObject({ c: 0.1, p: 0.015, amount: Math.round(first.labor * 0.1) });
        // The open order's preview is no longer an estimate once the invoice is out.
        expect(unwrap((await get(path, f.tech).expect(200)).body).technicianNetPreview).toMatchObject({ estimate: false, commissionBps: 1000, partsWarrantyOpsFeeBps: 150 });
        await configure([{ key: 'commission.rate_bps', value: '1500' }, { key: 'parts.warranty_ops_fee_bps', value: '300' }]);
        // The customer reopens the handover, as POST handover/request-update does (that route also releases a
        // voucher hold, and the voucher tables are released apart from this database).
        await db.query("UPDATE service_orders SET completion_requested_at = NULL, handover_update_requested_at = now(), handover_update_note = 'Nhờ thợ kiểm tra lại linh kiện đã thay' WHERE id = $1", [order.id]);
        // While the handover is reopened the payout is an estimate at the invoice's own rates, not today's.
        expect(unwrap((await get(path, f.tech).expect(200)).body).technicianNetPreview).toMatchObject({ estimate: true, commissionBps: 1000, partsWarrantyOpsFeeBps: 150, commissionAmount: first.amount });
        await post(path + '/request-completion', f.tech).expect(200);
        const second = await rates();
        expect(second).toEqual(first);
        const [{ n }] = await db.query("SELECT count(*)::int AS n FROM audit_logs WHERE action = 'INVOICE_REISSUED' AND resource_id = $1", [first.id]);
        expect(n).toBe(1);
      } finally {
        await configure(seeded);
      }
    }, 60000);

    it('accepts an invitation for a technician who switched on auto-accept (PO 10/10/2026)', async () => {
      const f = await fixture(), db = context().db;
      expect(unwrap((await get('/technicians/me/profile', f.tech).expect(200)).body).autoAcceptInvitations).toBe(false);
      denied(await patch('/technicians/me/profile', f.tech, { autoAcceptInvitations: 'yes' }));
      await patch('/technicians/me/profile', f.tech, { autoAcceptInvitations: true }).expect(200);
      expect(unwrap((await get('/technicians/me/profile', f.tech).expect(200)).body).autoAcceptInvitations).toBe(true);
      const booking = await f.create();
      const shortlisted = await post(`/bookings/${booking.id}/shortlist`, f.owner, { technicianIds: [f.tech.user.id, f.spare.user.id] });
      expect(shortlisted.status, JSON.stringify(shortlisted.body)).toBe(201);
      expect(unwrap(shortlisted.body).map((i: any) => i.status)).toEqual(['accepted', 'cancelled']);
      const [order] = await db.query(`SELECT o.id, o.status, a.technician_id FROM service_orders o JOIN technician_assignments a ON a.service_order_id = o.id AND a.is_active WHERE o.booking_id = $1`, [booking.id]);
      expect(order).toMatchObject({ status: 'accepted', technician_id: f.tech.user.id });
      const [history] = await db.query('SELECT reason FROM order_status_history WHERE service_order_id = $1', [order.id]);
      expect(history.reason).toContain('tự nhận việc');
      const notes = await db.query("SELECT 1 FROM notifications WHERE user_id = $1 AND type = 'INVITATION_AUTO_ACCEPTED' AND reference_id = $2", [f.tech.user.id, order.id]);
      expect(notes).toHaveLength(1);
      expect(unwrap((await get(`/bookings/${booking.id}`, f.owner).expect(200)).body).status).toBe('matched');
    });

    it('searches and filters lists on the server, accents ignored (PO 12/10/2026: every table pages)', async () => {
      const f = await fixture(), db = context().db, { order, booking } = await accept(f);
      await db.query("UPDATE bookings SET service_name_snapshot = 'Sửa điều hòa không mát' WHERE id = $1", [booking.id]);
      const ids = (res: request.Response) => unwrap(res.body).map((o: any) => o.id);
      expect(ids(await get('/service-orders/my?search=dieu%20hoa', f.owner).expect(200))).toEqual([order.id]);
      expect(ids(await get('/service-orders/my?search=DIEU%20HOA&statuses=accepted,en_route', f.tech).expect(200))).toEqual([order.id]);
      expect(ids(await get('/service-orders/my?statuses=completed,cancelled', f.owner).expect(200))).toEqual([]);
      expect(ids(await get('/service-orders/my?search=khong%20co%20don%20nay', f.owner).expect(200))).toEqual([]);
      const [{ code }] = await db.query('SELECT code FROM service_orders WHERE id = $1', [order.id]);
      expect(ids(await get(`/service-orders/my?search=${encodeURIComponent(code.slice(-6).toLowerCase())}`, f.owner).expect(200))).toEqual([order.id]);
      denied(await get('/service-orders/my?statuses=accepted,flying', f.owner));
      // The customer finds the order by the technician's name, without accents.
      await db.query("UPDATE users SET full_name = 'Phạm Đức Toàn' WHERE id = $1", [f.tech.user.id]);
      expect(ids(await get('/service-orders/my?search=duc%20toan', f.owner).expect(200))).toEqual([order.id]);
      expect(unwrap((await get('/bookings/my?search=dieu%20hoa&statuses=matched,matching', f.owner).expect(200)).body).map((b: any) => b.id)).toEqual([booking.id]);
      // Staff board: the appointment two days ahead is not overdue; once it has passed it is.
      const manager = f.outsider;
      await db.query('UPDATE users SET role = $1 WHERE id = $2', ['service_manager', manager.user.id]);
      const staffIds = async (query: string) => unwrap((await get(`/bookings?${query}`, manager).expect(200)).body).map((b: any) => b.id);
      expect(await staffIds('overdue=false&search=dieu%20hoa')).toContain(booking.id);
      expect(await staffIds('overdue=true&search=dieu%20hoa')).not.toContain(booking.id);
      await db.query("UPDATE bookings SET preferred_start_at = now() - interval '1 hour' WHERE id = $1", [booking.id]);
      expect(await staffIds('overdue=true&sort=appointment&search=dieu%20hoa')).toContain(booking.id);
      denied(await get('/bookings?sort=random', manager));
    });

    it.each(['technician', 'external'])('rejects new %s parts at initial quote and additional costs', async partSource => {
      const f = await fixture('inspection_required'), { order } = await accept(f), path = `/service-orders/${order.id}`;
      await arrived(order.id, f.tech);
      const labor = { type: 'labor', description: 'Repair labor', quantity: 1, unitPrice: 100000, warrantyDays: 30 };
      const disallowedPart = { type: 'parts_equipment', description: 'Unsupported part source', quantity: 1, unitPrice: 200000, partSource };
      await post(path + '/quotations', f.tech, { items: [labor, disallowedPart] }).expect(422);
      const quote = unwrap((await post(path + '/quotations', f.tech, { items: [labor] }).expect(201)).body);
      await post(`/quotations/${quote.id}/decision`, f.owner, { action: 'APPROVE' }).expect(200);
      await post(path + '/start-repair', f.tech).expect(200);
      await post(path + '/additional-costs', f.tech, { reason: 'Disallowed parts', items: [disallowedPart] }).expect(422);
    });

    it.each([false, true])('settles approved labor and handles disputed cash: agreed=%s', async selected => {
      const f = await fixture('inspection_required'), { order } = await accept(f), path = `/service-orders/${order.id}`;
      await arrived(order.id, f.tech);
      const items = [
        { type: 'labor', description: 'Repair labor', quantity: 1, unitPrice: 100000, warrantyDays: 30 },

      ];
      const quote = unwrap((await post(path + '/quotations', f.tech, { items }).expect(201)).body);

      await post(`/quotations/${quote.id}/decision`, f.owner, { action: 'APPROVE' }).expect(200);
      await post(path + '/start-repair', f.tech).expect(200);
      const expired = unwrap((await post(path + '/additional-costs', f.tech, { reason: 'Optional work', items: [items[0]] }).expect(201)).body);
      await context().db.getRepository('AdditionalCostRequest').update(expired.id, { expiresAt: new Date(Date.now() - 1) });
      const costs = unwrap((await get(path + '/additional-costs', f.owner).expect(200)).body);
      expect(costs[0].status).toBe('expired');
      denied(await post(`/additional-costs/${expired.id}/decision`, f.owner, { action: 'APPROVE' }));
      await evidence(order.id, f.tech, 'after').expect(201);
      await post(path + '/request-completion', f.tech).expect(200);
      const invoice = unwrap((await get(path + '/invoice', f.owner).expect(200)).body);
      expect(Number(invoice.grandTotal)).toBe(100000);
      expect(Number(invoice.commissionAmount)).toBe(10000);
      expect(Number(invoice.technicianPartWarrantyFeeTotal)).toBe(0);
      await post(path + '/cash-settlement/declare', f.tech, { declaredAmount: Number(invoice.grandTotal) }).expect(200);
      const cashResponse = await post(path + '/cash-settlement/confirm', f.owner, { agreed: true, confirmedAmount: selected ? Number(invoice.grandTotal) : 1 });
      expect(cashResponse.status, JSON.stringify(cashResponse.body)).toBe(selected ? 200 : 409);
      const cash = unwrap((await get(path + '/cash-settlement', f.owner).expect(200)).body);
      expect(cash.status).toBe(selected ? 'confirmed' : 'disputed');
      // Confirmed cash after the technician's completion finishes the order, with no customer acceptance (PO 09/10/2026).
      expect(unwrap((await get(path, f.owner).expect(200)).body).status).toBe(selected ? 'completed' : 'under_repair');
      if (selected) {
        const warranties = unwrap((await get(path + '/warranties', f.owner).expect(200)).body);
        expect(warranties).toHaveLength(1);
        // Each coverage names the invoice line it covers, so the customer knows what to claim.
        expect(warranties.map((w: any) => [w.itemType, w.itemDescription, w.warrantyDaysSnapshot]).sort()).toEqual([
          ['labor', 'Repair labor', 30],

        ]);
      } else {
        expect(await context().db.getRepository('CommissionDue').count({ where: { serviceOrderId: order.id } })).toBe(0);
      }
    });

    it('lets a customer withdraw the wallet after a service-manager-approved CCCD check, paid out at once (PO 14/10/2026)', async () => {
      const { db, app } = context();
      const customer = await context().register();
      const admin = await context().register();
      const manager = await context().register();
      await db.query('UPDATE users SET role = $1 WHERE id = $2', ['admin', admin.user.id]);
      await db.query('UPDATE users SET role = $1 WHERE id = $2', ['service_manager', manager.user.id]);
      const put = (path: string, session: Session, body: object) => request(app.getHttpServer()).put(`/api/v1${path}`).set('Authorization', `Bearer ${session.accessToken}`).send(body);
      const expectStatus = (response: request.Response, status: number) => expect(response.status, JSON.stringify(response.body)).toBe(status);
      // payOS is never called: the payout provider is faked on the running app.
      const payoutModule = runtimeRequire('./dist/modules/wallet/payout/payout-provider.js');
      const provider = app.get(payoutModule.PAYOUT_PROVIDER, { strict: false });
      const originalName = provider.name;
      Object.defineProperty(provider, 'name', { value: 'payos', configurable: true, writable: true });
      const createPayout = vi.spyOn(provider, 'createPayout');
      const spies = [
        createPayout,
        vi.spyOn(provider, 'getSourceBalance').mockResolvedValue(100_000_000),
        vi.spyOn(provider, 'estimateCredit').mockImplementation(async (instruction: any) => instruction.amount),
        vi.spyOn(provider, 'findPayoutByReference').mockResolvedValue(null),
      ];
      try {
        const adjust = (amount: number) => post(`/admin/customer-wallets/${customer.user.id}/adjustments`, admin, { type: 'CREDIT', amount, reason: 'Nạp thử cho kịch bản rút tiền' }).expect(201);
        await adjust(150000);

        // No KYC yet: the wallet says so, a bank account and a withdrawal are refused.
        const before = unwrap((await get('/customer/wallet', customer).expect(200)).body);
        expect(before.withdrawal).toMatchObject({ kycStatus: 'none', hasBankAccount: false, minimumAmount: 10000, canWithdraw: false });
        expectStatus(await post('/customer/wallet/withdrawals', customer, { amount: 50000 }), 422);
        expectStatus(await put('/customer/wallet/bank-account', customer, { bankBin: '970436', accountNumber: '0123456789', accountName: 'NGUYEN VAN KHACH' }), 422);
        expect(createPayout).not.toHaveBeenCalled();

        // Submit KYC: card front and back only, details as on the card, both
        // images through the private upload flow (upload URL, then the upload).
        const cccd = String(Date.now()).slice(-12);
        const issue = async () => unwrap((await post('/customer/verification/upload-url', customer, { mimeType: 'image/jpeg' }).expect(200)).body).storageObjectPath as string;
        const [frontPath, backPath] = [await issue(), await issue()];
        expect(frontPath).toMatch(new RegExp(`^kyc/${customer.user.id}/[0-9a-f-]{36}[.]jpg$`));
        const kyc = {
          fullName: 'Nguyễn Văn Khách', dateOfBirth: '1990-05-20', gender: 'male', citizenIdNumber: cccd,
          address: '12 Nguyễn Trãi, Phường Bến Thành, TP. Hồ Chí Minh',
          documents: [
            { documentType: 'citizen_id_front', storageObjectPath: frontPath, fileName: 'mat-truoc.jpg', fileSize: 2048, mimeType: 'image/jpeg' },
            { documentType: 'citizen_id_back', storageObjectPath: backPath, fileName: 'mat-sau.jpg', fileSize: 2048, mimeType: 'image/jpeg' },
          ],
        };
        const profileOf = async () => (await db.query('SELECT full_name, date_of_birth::text AS dob, gender, citizen_id_number, full_address FROM users WHERE id = $1', [customer.user.id]))[0];
        const profileBefore = await profileOf();
        const kycCount = async () => Number((await db.query('SELECT count(*)::int AS n FROM customer_verifications WHERE customer_id = $1', [customer.user.id]))[0].n);
        // DEF-r2-mobile-01: paths nothing was uploaded to are refused and the profile is not touched.
        const ghost = await post('/customer/verification', customer, { ...kyc, documents: [{ ...kyc.documents[0], storageObjectPath: `kyc/${customer.user.id}/00000000-0000-4000-8000-000000000000.jpg` }, { ...kyc.documents[1], storageObjectPath: `kyc/${customer.user.id}/00000000-0000-4000-8000-000000000001.jpg` }] });
        expectStatus(ghost, 422);
        expect(JSON.stringify(ghost.body)).toContain('Không tìm thấy ảnh CCCD đã tải lên');
        expectStatus(await post('/customer/verification', customer, kyc), 422); // upload URLs issued, nothing uploaded yet
        kycBucket.add(frontPath);
        expectStatus(await post('/customer/verification', customer, kyc), 422); // the back is still missing
        const othersUpload = `kyc/${admin.user.id}/${randomUUID()}.jpg`;
        kycBucket.add(othersUpload);
        expectStatus(await post('/customer/verification', customer, { ...kyc, documents: [kyc.documents[0], { ...kyc.documents[1], storageObjectPath: othersUpload }] }), 422);
        expect(await kycCount()).toBe(0);
        expect(await profileOf()).toEqual(profileBefore);
        kycBucket.add(backPath);
        expectStatus(await post('/customer/verification', customer, { ...kyc, fullName: 'Khách 😀' }), 400);
        expectStatus(await post('/customer/verification', customer, { ...kyc, citizenIdNumber: '12345' }), 400);
        expectStatus(await post('/customer/verification', customer, { ...kyc, documents: [kyc.documents[0], { ...kyc.documents[1], mimeType: 'application/pdf', fileName: 'mat-sau.pdf' }] }), 400);
        expectStatus(await post('/customer/verification', customer, { ...kyc, documents: [kyc.documents[0], { ...kyc.documents[1], storageObjectPath: `kyc/${admin.user.id}/back.jpg` }] }), 422);
        expectStatus(await post('/customer/verification', customer, { ...kyc, documents: [kyc.documents[0]] }), 400);
        const submitted = unwrap((await post('/customer/verification', customer, kyc).expect(201)).body);
        expect(submitted).toMatchObject({ status: 'pending', verification: { fullName: 'Nguyễn Văn Khách', citizenIdNumber: cccd, dateOfBirth: '1990-05-20' } });
        // Pending: the details wait on the request, the profile only takes them at approval.
        expect(await profileOf()).toEqual(profileBefore);
        expect(submitted.profile).toMatchObject({ citizenIdNumber: cccd, dateOfBirth: '1990-05-20', gender: 'male', address: kyc.address });
        denied(await post('/customer/verification', customer, kyc));
        // Pending: still no withdrawal.
        const pending = await post('/customer/wallet/withdrawals', customer, { amount: 50000 });
        expectStatus(pending, 422);
        expect(JSON.stringify(pending.body)).toContain('chờ duyệt');

        // Only a service manager decides; the admin only reads, and the customer cannot do either.
        const id = submitted.verification.id;
        denied(await get('/admin/customer-verifications', customer));
        for (const user of [admin, customer]) {
          denied(await patch(`/admin/customer-verifications/${id}/approve`, user));
          denied(await patch(`/admin/customer-verifications/${id}/reject`, user, { rejectionReason: 'Không có quyền duyệt' }));
        }
        const found = async (search: string) => unwrap((await get(`/admin/customer-verifications?status=pending&search=${encodeURIComponent(search)}`, admin).expect(200)).body).map((v: any) => v.id);
        expect(await found(cccd.slice(0, 8))).toContain(id);
        expect(await found('nguyen van khach')).toContain(id);
        expect(unwrap((await get(`/admin/customer-verifications/${id}`, admin).expect(200)).body)).toMatchObject({
          customer: { id: customer.user.id }, documents: [{ documentType: 'citizen_id_front' }, { documentType: 'citizen_id_back' }],
        });
        expectStatus(await patch(`/admin/customer-verifications/${id}/reject`, manager, { rejectionReason: 'abc' }), 400);
        expect(unwrap((await patch(`/admin/customer-verifications/${id}/approve`, manager).expect(200)).body)).toMatchObject({ status: 'verified', verifiedFullName: 'Nguyễn Văn Khách' });
        expect(await profileOf()).toMatchObject({ full_name: 'Nguyễn Văn Khách', dob: '1990-05-20', gender: 'male', citizen_id_number: cccd, full_address: kyc.address });
        denied(await patch(`/admin/customer-verifications/${id}/approve`, manager));
        const [decision] = await db.query("SELECT actor_user_id FROM audit_logs WHERE action = 'CUSTOMER_KYC_APPROVED' AND resource_id = $1", [id]);
        expect(decision.actor_user_id).toBe(manager.user.id);

        // Approved: the name is locked on the profile, the same value is still accepted.
        expectStatus(await patch('/me', customer, { fullName: 'Tên Khác Hẳn' }), 422);
        await patch('/me', customer, { fullName: 'Nguyễn Văn Khách' }).expect(200);
        const [locked] = await db.query('SELECT full_name FROM users WHERE id = $1', [customer.user.id]);
        expect(locked.full_name).toBe('Nguyễn Văn Khách');

        // Bank account in the verified name only.
        expectStatus(await put('/customer/wallet/bank-account', customer, { bankBin: '970436', accountNumber: '0123456789', accountName: 'TRAN THI KHAC' }), 422);
        expect(unwrap((await put('/customer/wallet/bank-account', customer, { bankBin: '970436', accountNumber: '0123456789', accountName: 'nguyen van khach' }).expect(200)).body)).toMatchObject({ bankName: 'Vietcombank', accountName: 'NGUYEN VAN KHACH' });

        // Withdraw the whole balance; below the minimum and above the balance are refused.
        expectStatus(await post('/customer/wallet/withdrawals', customer, { amount: 9999 }), 400);
        expectStatus(await post('/customer/wallet/withdrawals', customer, { amount: 150001 }), 422);
        createPayout.mockResolvedValueOnce({ payoutId: 'po_e2e', outcome: 'SUCCEEDED', providerState: 'SUCCEEDED', bankReference: 'FT-E2E', failureReason: null });
        const done = unwrap((await post('/customer/wallet/withdrawals', customer, { amount: 150000 }).expect(201)).body);
        expect(done).toMatchObject({ status: 'SUCCESS', amount: 150000, bankAccountNumber: '••••6789', payoutBankReference: 'FT-E2E' });
        expect(createPayout.mock.calls[0][0]).toMatchObject({ amount: 150000, toBin: '970436', toAccountNumber: '0123456789', referenceId: done.id.replace(/-/g, '') });
        const emptied = unwrap((await get('/customer/wallet', customer).expect(200)).body);
        expect(emptied.balance).toBe(0);
        expect(emptied.transactions[0]).toMatchObject({ type: 'withdrawal', amount: 150000 });

        // A refused payout returns the money exactly once.
        await adjust(60000);
        createPayout.mockRejectedValueOnce(new payoutModule.PayoutRejectedError('Tài khoản nhận không hợp lệ'));
        const failed = unwrap((await post('/customer/wallet/withdrawals', customer, { amount: 60000 }).expect(201)).body);
        expect(failed).toMatchObject({ status: 'FAILED', failureReason: 'Tài khoản nhận không hợp lệ' });
        expect(unwrap((await get('/customer/wallet', customer).expect(200)).body).balance).toBe(60000);
        const refunds = await db.query("SELECT amount FROM customer_wallet_transactions WHERE type = 'withdrawal_refund' AND reference_id = $1", [failed.id]);
        expect(refunds.map((r: any) => Number(r.amount))).toEqual([60000]);
        const history = unwrap((await get('/customer/wallet/withdrawals?page=1&limit=10', customer).expect(200)).body);
        expect(history.map((w: any) => w.status)).toEqual(['FAILED', 'SUCCESS']);
        denied(await get('/customer/wallet/withdrawals', admin));

        // Staff see customer withdrawals on their own list, never mixed with technicians' (PO 16/10/2026).
        for (const staff of [manager, admin]) {
          const mine = unwrap((await get('/service-manager/customer-withdrawals?page=1&limit=20', staff).expect(200)).body)
            .filter((w: any) => w.customer?.id === customer.user.id);
          expect(mine.map((w: any) => w.status)).toEqual(['FAILED', 'SUCCESS']);
          expect(mine[0]).toMatchObject({ amount: 60000, bankAccountNumber: '••••6789', failureReason: 'Tài khoản nhận không hợp lệ', customer: { fullName: 'Nguyễn Văn Khách' } });
          const technicianIds = unwrap((await get('/service-manager/withdrawals?page=1&limit=100', staff).expect(200)).body).map((w: any) => w.id);
          expect(technicianIds).not.toContain(done.id);
          expect(technicianIds).not.toContain(failed.id);
        }
        const searched = unwrap((await get(`/service-manager/customer-withdrawals?status=FAILED&search=${encodeURIComponent('nguyen van khach')}`, manager).expect(200)).body);
        expect(searched.map((w: any) => w.id)).toEqual([failed.id]);
        // C01 (PO 24/12/2026): a manager reads the customer's contact masked and finds it only by the whole value; an admin in full.
        const [contact] = await db.query('SELECT email, phone_number AS phone FROM users WHERE id = $1', [customer.user.id]);
        const phone = contact.phone ?? `08${String(Date.now()).slice(-8)}`;
        if (!contact.phone) await db.query('UPDATE users SET phone_number = $1 WHERE id = $2', [phone, customer.user.id]);
        const foundPayouts = async (search: string, staff: Session) =>
          unwrap((await get(`/service-manager/customer-withdrawals?page=1&limit=100&search=${encodeURIComponent(search)}`, staff).expect(200)).body)
            .filter((w: any) => w.customer?.id === customer.user.id);
        for (const whole of [phone, contact.email]) {
          const [forManager] = await foundPayouts(whole, manager), [forAdmin] = await foundPayouts(whole, admin);
          expect(forManager.customer.email).toContain('***@');
          expect(JSON.stringify(forManager)).not.toContain(phone);
          expect(JSON.stringify(forManager)).not.toContain(contact.email);
          expect(forAdmin.customer).toMatchObject({ phoneNumber: phone, email: contact.email });
        }
        for (const piece of [phone.slice(0, -1), phone.slice(3), contact.email.slice(0, -1)]) {
          expect(await foundPayouts(piece, manager)).toEqual([]);
          expect((await foundPayouts(piece, admin)).length).toBeGreaterThan(0);
        }
        const totals = unwrap((await get('/service-manager/customer-withdrawals/payout-overview', manager).expect(200)).body);
        expect(totals).toMatchObject({ sourceBalance: 100_000_000 });
        expect(totals.paidOut.amount).toBeGreaterThanOrEqual(150000);
        expect(totals.failed.count).toBeGreaterThanOrEqual(1);
        expect(unwrap((await post(`/service-manager/customer-withdrawals/${done.id}/reconcile`, manager).expect(200)).body)).toMatchObject({ id: done.id, status: 'SUCCESS', customer: { id: customer.user.id } });
        denied(await get('/service-manager/customer-withdrawals', customer));
      } finally {
        spies.forEach((spy) => spy.mockRestore());
        Object.defineProperty(provider, 'name', { value: originalName, configurable: true, writable: true });
      }
    });

    // PO 18/10/2026 ------------------------------------------------------------------------------
    const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 0x20]), Buffer.from('ftypisom'), Buffer.alloc(24)]);
    const upload = (path: string, session: Session, file: Buffer, filename: string, contentType: string) =>
      request(context().app.getHttpServer()).post(`/api/v1${path}`).set('Authorization', `Bearer ${session.accessToken}`).attach('file', file, { filename, contentType });
    const mockBookingMediaStorage = () => {
      const { PrivateBookingPhotoStorage } = runtimeRequire('./dist/modules/media/private-booking-photo-storage.service.js');
      const media = context().app.get(PrivateBookingPhotoStorage);
      return [
        vi.spyOn(media, 'upload').mockImplementation(async () => `cloudinary://booking-photos/test/${randomUUID()}`),
        vi.spyOn(media, 'uploadVideo').mockImplementation(async (owner: any) => `cloudinary://booking-videos/fixhome/booking-videos/${owner}/${randomUUID()}?r=mp4`),
        vi.spyOn(media, 'download').mockImplementation(async (ref: any) => String(ref).includes('booking-videos') ? { buffer: mp4, mimeType: 'video/mp4' } : { buffer: png, mimeType: 'image/png' }),
      ];
    };
    /** A completed order paid from the customer wallet, the technician's labor warranty on it. */
    async function completedOrder(f: Awaited<ReturnType<typeof fixture>>) {
      const put = (path: string, session: Session, body: object) => request(context().app.getHttpServer()).put(`/api/v1${path}`).set('Authorization', `Bearer ${session.accessToken}`).send(body);
      await context().db.getRepository('TechnicianSkill').update({ serviceId: f.service.id }, { typicalWarrantyDays: null });
      await put('/technicians/me/warranty-default', f.tech, { days: 30 }).expect(200);
      const { order, booking } = await accept(f), path = `/service-orders/${order.id}`;
      await arrived(order.id, f.tech);
      await evidence(order.id, f.tech, 'after').expect(201);
      await post(path + '/request-completion', f.tech).expect(200);
      const invoice = unwrap((await get(path + '/invoice', f.owner).expect(200)).body);
      return { order, booking, invoice, path };
    }

    it('shows the invited technician the problem, photos, videos and how far it is, never the address (PO 18/10/2026)', async () => {
      const spies = mockBookingMediaStorage();
      try {
        const f = await fixture();
        // Upload rules: a customer only; a video must be a video by its bytes.
        denied(await upload('/media/booking-video-upload', f.tech, mp4, 'clip.mp4', 'video/mp4'));
        expect((await upload('/media/booking-video-upload', f.owner, png, 'clip.mp4', 'video/mp4')).status).toBe(400);
        // Found live 18/10/2026: a clip over a minute came back as 503 instead of the customer's 422.
        const { BusinessException } = runtimeRequire('./dist/common/exceptions/business.exception.js');
        spies[1].mockRejectedValueOnce(new BusinessException('VIDEO_TOO_LONG', 'Video is longer than 60 seconds'));
        const tooLong = await upload('/media/booking-video-upload', f.owner, mp4, 'long.mp4', 'video/mp4');
        expect(tooLong.status, JSON.stringify(tooLong.body)).toBe(422);
        expect(tooLong.body.error.code).toBe('VIDEO_TOO_LONG');
        const photo = unwrap((await upload('/media/booking-photo-upload', f.owner, png, 'leak.png', 'image/png').expect(201)).body);
        const video = unwrap((await upload('/media/booking-video-upload', f.owner, mp4, 'leak.mov', 'video/quicktime').expect(201)).body);
        expect(video).toMatchObject({ mimeType: 'video/mp4', sizeBytes: mp4.length });
        const created = await post('/bookings', f.owner, { ...f.body, description: 'Vòi rửa chén rỉ nước dưới chân 💧, cần gấp gọi 0912 345 678', customerNote: 'Mã cổng 4321, gọi 0909123456', photoUploadIds: [photo.uploadId, video.uploadId] });
        expect(created.status, JSON.stringify(created.body)).toBe(201);
        const booking = unwrap(created.body);
        await post(`/bookings/${booking.id}/shortlist`, f.owner, { technicianIds: [f.tech.user.id, f.spare.user.id] }).expect(201);

        const [invitation] = unwrap((await get('/invitations/my', f.tech).expect(200)).body);
        // The number typed into the description is hidden; the distance is a coarse band (same spot: under 1 km).
        expect(invitation.booking).toMatchObject({ id: booking.id, description: 'Vòi rửa chén rỉ nước dưới chân 💧, cần gấp gọi [số điện thoại ẩn]', district: expect.any(String), distanceBand: { minKm: 0, maxKm: 1 } });
        expect(JSON.stringify(invitation)).not.toContain('345 678');
        expect(invitation.booking.media.map((m: any) => [m.mimeType, m.isPrivate, m.url])).toEqual(expect.arrayContaining([['image/png', true, null], ['video/mp4', true, null]]));
        const preview = unwrap((await get(`/bookings/${booking.id}`, f.tech).expect(200)).body);
        expect(preview.media).toHaveLength(2);
        expect(preview.media.every((m: any) => m.isPrivate === true && m.legacyInsecure === false)).toBe(true);
        for (const body of [invitation, preview]) {
          const text = JSON.stringify(body);
          expect(text).not.toContain('1 Test Street');
          expect(text).not.toContain('4321');
          expect(text).not.toContain('0909123456');
          expect(text).not.toMatch(/latitude|longitude|addressText|customerId|phone/i);
        }

        const videoMedia = preview.media.find((m: any) => m.mimeType === 'video/mp4');
        const content = await get(`/bookings/${booking.id}/media/${videoMedia.id}/content`, f.tech).expect(200);
        expect(content.headers['content-type']).toBe('video/mp4');
        expect(content.headers['cache-control']).toContain('no-store');

        // Watching streams through a short viewing link with byte ranges, the playable copy while it is made.
        const { PrivateVideoService } = runtimeRequire('./dist/shared/cloudinary/private-video.service.js');
        const { Readable } = runtimeRequire('stream');
        const videoService = context().app.get(PrivateVideoService);
        const opened: unknown[][] = [];
        (spies as Array<{ mockRestore(): void }>).push(
          vi.spyOn(videoService, 'configured', 'get').mockReturnValue(true),
          vi.spyOn(videoService, 'open').mockImplementation(async (...args: unknown[]) => {
            opened.push(args);
            return { status: 206, headers: { 'content-range': 'bytes 0-3/40', 'content-length': '4', 'accept-ranges': 'bytes', 'content-type': 'video/mp4' }, body: Readable.from([Buffer.from('abcd')]), processing: true };
          }),
        );
        const link = unwrap((await get(`/bookings/${booking.id}/media/${videoMedia.id}/stream`, f.tech).expect(200)).body);
        expect(link.url).toMatch(/^\/bookings\/media\/stream\//);
        const binary = (res: any, done: any) => { const chunks: Buffer[] = []; res.on('data', (c: Buffer) => chunks.push(c)); res.on('end', () => done(null, Buffer.concat(chunks))); };
        // No Authorization header: the link itself is the right to watch.
        const streamed = await request(context().app.getHttpServer()).get(`/api/v1${link.url}`).set('Range', 'bytes=0-3').buffer(true).parse(binary);
        expect(streamed.status).toBe(206);
        expect(streamed.headers).toMatchObject({ 'content-range': 'bytes 0-3/40', 'accept-ranges': 'bytes', 'content-type': 'video/mp4', 'x-video-processing': '1', 'x-content-type-options': 'nosniff' });
        expect(streamed.headers['cache-control']).toBe('private, max-age=600');
        expect(Buffer.from(streamed.body).toString()).toBe('abcd');
        expect(opened[0]).toEqual([expect.stringMatching(/^fixhome\/booking-videos\//), 'mp4', 'video/mp4', 'bytes=0-3']);
        await request(context().app.getHttpServer()).get('/api/v1/bookings/media/stream/forged.link').expect(404);
        await request(context().app.getHttpServer()).get(`/api/v1${link.url.replace(/.$/, link.url.endsWith('A') ? 'B' : 'A')}`).expect(404);
        // No link for a photo, nor for the technician not invited yet.
        const photoMedia = preview.media.find((m: any) => m.mimeType === 'image/png');
        await get(`/bookings/${booking.id}/media/${photoMedia.id}/stream`, f.tech).expect(404);
        await get(`/bookings/${booking.id}/media/${videoMedia.id}/stream`, f.spare).expect(404);
        // The technician waiting on standby is not invited yet: nothing.
        await get(`/bookings/${booking.id}/media/${videoMedia.id}/content`, f.spare).expect(404);
        await get(`/bookings/${booking.id}`, f.spare).expect(404);
        expect(unwrap((await get('/invitations/my', f.spare).expect(200)).body)).toEqual([]);

        // Once they decline, the photos close for them and open for the next one invited.
        await post(`/invitations/${invitation.id}/respond`, f.tech, { action: 'DECLINE' }).expect(200);
        await get(`/bookings/${booking.id}/media/${videoMedia.id}/content`, f.tech).expect(404);
        await get(`/bookings/${booking.id}`, f.tech).expect(404);
        const [next] = unwrap((await get('/invitations/my', f.spare).expect(200)).body);
        expect(next.booking.id).toBe(booking.id);
        await get(`/bookings/${booking.id}/media/${videoMedia.id}/content`, f.spare).expect(200);
        // A third video is refused at booking time.
        const videos = [];
        for (let i = 0; i < 3; i++) videos.push(unwrap((await upload('/media/booking-video-upload', f.owner, mp4, `v${i}.mp4`, 'video/mp4').expect(201)).body).uploadId);
        const third = await post('/bookings', f.owner, { ...f.body, photoUploadIds: videos });
        expect(third.status, JSON.stringify(third.body)).toBe(422);
        expect(third.body.error.code).toBe('VALIDATION_FAILED');
      } finally {
        spies.forEach((spy) => spy.mockRestore());
      }
    });

    it('closes the chat when the order is completed and opens it again while a warranty claim is open (PO 18/10/2026)', async () => {
      const f = await fixture(), db = context().db;
      const { ChatAttachmentStorage } = runtimeRequire('./dist/modules/messaging/chat-attachment-storage.service.js');
      const chatStorage = context().app.get(ChatAttachmentStorage);
      const spies = [
        vi.spyOn(chatStorage, 'upload').mockImplementation(async (conversationId: any, kind: any) => `cloudinary://chat-media/${kind}/fixhome/chat-media/${conversationId}/${randomUUID()}`),
        vi.spyOn(chatStorage, 'download').mockImplementation(async () => ({ buffer: png, mimeType: 'image/png' })),
      ];
      try {
        const { order, invoice } = await completedOrder(f);
        const thread = async (session: Session) => unwrap((await get('/conversations', session).expect(200)).body).find((c: any) => c.serviceOrderId === order.id);
        const conversation = await thread(f.owner);
        expect(conversation).toMatchObject({ canSend: true, closedReason: null });
        // PO 30/12/2026: while the job runs each side has the other's phone; once it ends neither does, until a claim opens.
        await db.query('UPDATE users SET phone_number = $1 WHERE id = $2', ['0905550101', f.owner.user.id]);
        await db.query('UPDATE users SET phone_number = $1 WHERE id = $2', ['0905550202', f.tech.user.id]);
        const phones = async () => {
          const forOwner = unwrap((await get(`/service-orders/${order.id}`, f.owner).expect(200)).body);
          const forTech = unwrap((await get(`/service-orders/${order.id}`, f.tech).expect(200)).body);
          const ownerRow = unwrap((await get('/service-orders/my?page=1&pageSize=20', f.owner).expect(200)).body).find((o: any) => o.id === order.id);
          const techRow = unwrap((await get('/service-orders/my?page=1&pageSize=20', f.tech).expect(200)).body).find((o: any) => o.id === order.id);
          return [forOwner.technician?.phoneNumber, ownerRow.technician?.phoneNumber, forTech.customerPhone, techRow.customerPhone];
        };
        expect(await phones()).toEqual(['0905550202', '0905550202', '0905550101', '0905550101']);

        // Photos and videos go into the thread while the job runs.
        const sent = await request(context().app.getHttpServer()).post(`/api/v1/conversations/${conversation.id}/attachments`).set('Authorization', `Bearer ${f.owner.accessToken}`)
          .field('content', 'Chỗ rò đây ạ').field('clientMessageId', 'att-1').attach('file', png, { filename: 'leak.png', contentType: 'image/png' });
        expect(sent.status, JSON.stringify(sent.body)).toBe(201);
        const message = unwrap(sent.body);
        expect(message).toMatchObject({ content: 'Chỗ rò đây ạ', attachment: { kind: 'image', mimeType: 'image/png' } });
        expect(JSON.stringify(sent.body)).not.toContain('cloudinary://');
        const clip = await request(context().app.getHttpServer()).post(`/api/v1/conversations/${conversation.id}/attachments`).set('Authorization', `Bearer ${f.tech.accessToken}`)
          .attach('file', mp4, { filename: 'clip.mp4', contentType: 'video/mp4' });
        expect(clip.status, JSON.stringify(clip.body)).toBe(201);
        expect(unwrap(clip.body).attachment.kind).toBe('video');
        const notMedia = await request(context().app.getHttpServer()).post(`/api/v1/conversations/${conversation.id}/attachments`).set('Authorization', `Bearer ${f.owner.accessToken}`)
          .attach('file', Buffer.from('%PDF-1.7'), { filename: 'a.pdf', contentType: 'application/pdf' });
        expect(notMedia.status).toBe(400);
        const extra = await request(context().app.getHttpServer()).post(`/api/v1/conversations/${conversation.id}/attachments`).set('Authorization', `Bearer ${f.owner.accessToken}`)
          .field('isAutomated', 'true').attach('file', png, { filename: 'leak.png', contentType: 'image/png' });
        expect(extra.status).toBe(400); // a field the route does not take is refused by the whitelist
        const bytes = await get(`/messages/${message.id}/attachment`, f.tech).expect(200);
        expect(bytes.headers['content-type']).toBe('image/png');
        await get(`/messages/${message.id}/attachment`, f.outsider).expect(404);
        expect((await request(context().app.getHttpServer()).post(`/api/v1/conversations/${conversation.id}/attachments`).set('Authorization', `Bearer ${f.outsider.accessToken}`).attach('file', png, { filename: 'x.png', contentType: 'image/png' })).status).toBe(404);
        const listed = unwrap((await get(`/conversations/${conversation.id}/messages`, f.tech).expect(200)).body);
        expect(listed.find((m: any) => m.id === message.id)).toMatchObject({ attachment: { kind: 'image' } });

        // A double tap sends the same client id twice at once: one bubble, both answers name it (28/12).
        const twice = await Promise.all([1, 2].map(() => post(`/conversations/${conversation.id}/messages`, f.owner, { content: 'Anh tới chưa ạ?', clientMessageId: 'tap-twice-1' })));
        expect(twice.map((r) => r.status)).toEqual([201, 201]);
        expect(unwrap(twice[0].body).id).toBe(unwrap(twice[1].body).id);
        expect((await db.query("SELECT count(*)::int AS n FROM messages WHERE conversation_id = $1 AND client_message_id = 'tap-twice-1'", [conversation.id]))[0].n).toBe(1);
        // Only invisible characters is an empty message.
        expect((await post(`/conversations/${conversation.id}/messages`, f.owner, { content: '\u200b\u200b\ufeff' })).status).toBe(400);

        // Paid: the order completes and the chat closes for both sides, calls included.
        await db.query('INSERT INTO customer_wallets (user_id, balance) VALUES ($1, $2)', [f.owner.user.id, 1000000]);
        await post(`/invoices/${invoice.id}/pay-with-wallet`, f.owner).expect(200);
        expect(await thread(f.owner)).toMatchObject({ canSend: false, closedReason: 'order_completed', status: 'active' });
        expect(await thread(f.tech)).toMatchObject({ canSend: false, closedReason: 'order_completed' });
        expect(await phones()).toEqual(['', '', '', '']);
        for (const session of [f.owner, f.tech]) {
          const refused = await post(`/conversations/${conversation.id}/messages`, session, { content: 'Còn đó không?' });
          expect(refused.status).toBe(409);
          expect(refused.body.error.code).toBe('CONVERSATION_CLOSED');
        }
        const closedAttach = await request(context().app.getHttpServer()).post(`/api/v1/conversations/${conversation.id}/attachments`).set('Authorization', `Bearer ${f.owner.accessToken}`).attach('file', png, { filename: 'x.png', contentType: 'image/png' });
        expect(closedAttach.status).toBe(409);
        expect(closedAttach.body.error.code).toBe('CONVERSATION_CLOSED');
        // History stays readable.
        await get(`/conversations/${conversation.id}/messages`, f.owner).expect(200);
        await get(`/messages/${message.id}/attachment`, f.owner).expect(200);

        // A warranty claim opens it again for as long as the claim is in progress.
        const [coverage] = unwrap((await get(`/service-orders/${order.id}/warranties`, f.owner).expect(200)).body);
        const { sessions } = unwrap((await get(`/service-orders/${order.id}/warranty-claims/available-slots`, f.owner).expect(200)).body);
        const picked = sessions.find((s: { available: boolean }) => s.available);
        const claim = unwrap((await post(`/service-orders/${order.id}/warranty-claims`, f.owner, { warrantyCoverageId: coverage.id, description: 'Vòi lại rỉ nước sau hai ngày', preferredDate: picked.date, preferredSlot: picked.slot }).expect(201)).body);
        expect(await thread(f.owner)).toMatchObject({ canSend: true, closedReason: null });
        expect(await phones()).toEqual(['0905550202', '0905550202', '0905550101', '0905550101']);
        // The warranties page reads a whole page of orders at once, exactly as the two per-order endpoints answer.
        const bulk = unwrap((await get(`/warranties/mine?orderIds=${order.id},${order.id.toUpperCase()}`, f.owner).expect(200)).body);
        expect(bulk).toEqual([{ orderId: order.id,
          coverages: unwrap((await get(`/service-orders/${order.id}/warranties`, f.owner).expect(200)).body),
          claims: unwrap((await get(`/service-orders/${order.id}/warranty-claims`, f.owner).expect(200)).body) }]);
        expect(bulk[0].claims).toHaveLength(1);
        for (const who of [f.outsider, f.tech]) denied(await get(`/warranties/mine?orderIds=${order.id}`, who));
        // One order that is not the customer's refuses the whole read, so nothing leaks beside the owned ones.
        denied(await get(`/warranties/mine?orderIds=${order.id},${randomUUID()}`, f.owner));
        for (const bad of ['', 'not-a-uuid', Array.from({ length: 51 }, () => randomUUID()).join(',')]) denied(await get(`/warranties/mine?orderIds=${bad}`, f.owner));
        // Phone push (PO 28/11/2026): with OneSignal configured, each sent message goes to the other
        // participant only, named after its sender; OneSignal's answer never changes the 201.
        const { PushService } = runtimeRequire('./dist/modules/push/push.service.js');
        const pushService = context().app.get(PushService);
        const pushed: any[] = [];
        Object.assign(pushService, { appId: 'e2e-app', apiKey: 'e2e-key' });
        pushService.useFetch(async (_url: string, init: { body: string }) => {
          pushed.push(JSON.parse(init.body));
          return { ok: pushed.length === 1, status: pushed.length === 1 ? 200 : 503, json: async () => ({ id: 'push-1' }) };
        });
        try {
          await post(`/conversations/${conversation.id}/messages`, f.owner, { content: 'Anh ơi vòi lại rỉ ạ' }).expect(201);
          await post(`/conversations/${conversation.id}/messages`, f.tech, { content: 'Chiều nay em ghé xem' }).expect(201);
          await vi.waitFor(() => expect(pushed.filter((b) => b.data?.kind === 'chat')).toHaveLength(2));
          const [toTech, toOwner] = pushed.filter((b) => b.data?.kind === 'chat');
          expect(toTech).toMatchObject({ app_id: 'e2e-app', include_aliases: { external_id: [f.tech.user.id] }, contents: { vi: 'Anh ơi vòi lại rỉ ạ' }, existing_android_channel_id: 'fh_messages', data: { conversationId: conversation.id } });
          expect(toOwner).toMatchObject({ include_aliases: { external_id: [f.owner.user.id] }, contents: { vi: 'Chiều nay em ghé xem' } });
          const names = await db.query('SELECT id, full_name FROM users WHERE id = ANY($1::uuid[])', [[f.owner.user.id, f.tech.user.id]]);
          const nameOf = (id: string) => names.find((u: { id: string }) => u.id === id)?.full_name;
          expect(toTech.headings.vi).toBe(nameOf(f.owner.user.id) || 'Tin nhắn mới');
          expect(toOwner.headings.vi).toBe(nameOf(f.tech.user.id) || 'Tin nhắn mới');
        } finally {
          Object.assign(pushService, { appId: '', apiKey: '' });
        }

        // Rejected by the manager: the customer still has to answer (awaiting_customer), so the chat stays open.
        const manager = await context().register();
        await db.query('UPDATE users SET role = $1 WHERE id = $2', ['service_manager', manager.user.id]);
        const rejected = await post(`/service-manager/warranty-claims/${claim.id}/reject`, manager, { reasonCode: 'customer_misuse', customerNote: 'Vòi bị va đập mạnh từ bên ngoài' });
        expect(rejected.status, JSON.stringify(rejected.body)).toBe(200);
        expect(await thread(f.tech)).toMatchObject({ canSend: true, closedReason: null });
      } finally {
        spies.forEach((spy) => spy.mockRestore());
      }
    });

    it('closes chat, calls and both phones once the order is cancelled; staff still see the phones (PO 30/12/2026)', async () => {
      const f = await fixture(), db = context().db;
      await db.query('UPDATE users SET phone_number = $1 WHERE id = $2', ['0905550303', f.owner.user.id]);
      await db.query('UPDATE users SET phone_number = $1 WHERE id = $2', ['0905550404', f.tech.user.id]);
      const { order } = await accept(f);
      const thread = async (session: Session) => unwrap((await get('/conversations', session).expect(200)).body).find((c: any) => c.serviceOrderId === order.id);
      const conversation = await thread(f.owner);
      expect(conversation).toMatchObject({ canSend: true, closedReason: null });
      expect(unwrap((await get(`/service-orders/${order.id}`, f.owner).expect(200)).body).technician?.phoneNumber).toBe('0905550404');
      await post(`/conversations/${conversation.id}/messages`, f.tech, { content: 'Em đang chuẩn bị qua ạ' }).expect(201);

      await post(`/service-orders/${order.id}/cancel`, f.owner, { reason: 'Đổi ý' }).expect(200);
      for (const session of [f.owner, f.tech]) {
        expect(await thread(session)).toMatchObject({ canSend: false, closedReason: 'order_cancelled', status: 'active' });
        const refused = await post(`/conversations/${conversation.id}/messages`, session, { content: 'Alo anh ơi' });
        expect(refused.status).toBe(409);
        expect(refused.body.error.code).toBe('CONVERSATION_CLOSED');
        // History stays readable.
        expect(unwrap((await get(`/conversations/${conversation.id}/messages`, session).expect(200)).body).length).toBeGreaterThan(0);
      }
      const forOwner = unwrap((await get(`/service-orders/${order.id}`, f.owner).expect(200)).body);
      expect(forOwner.status).toBe('cancelled');
      expect(forOwner.technician?.phoneNumber ?? '').toBe('');
      expect(unwrap((await get('/service-orders/my?page=1&pageSize=20', f.owner).expect(200)).body).find((o: any) => o.id === order.id).technician?.phoneNumber ?? '').toBe('');
      expect(JSON.stringify(unwrap((await get(`/service-orders/${order.id}`, f.tech).expect(200)).body))).not.toContain('0905550303');
      // The guest lookup by code and phone shows no technician number either.
      const tracked = await request(context().app.getHttpServer()).post('/api/v1/service-orders/public/track').send({ orderCode: order.code, phone: '0905550303' });
      expect(tracked.status, JSON.stringify(tracked.body)).toBeLessThan(300);
      expect(unwrap(tracked.body).code).toBe(order.code);
      expect(JSON.stringify(tracked.body)).not.toContain('0905550404');
      // Staff keep both numbers.
      const manager = await context().register();
      await db.query('UPDATE users SET role = $1 WHERE id = $2', ['service_manager', manager.user.id]);
      const forManager = unwrap((await get(`/service-orders/${order.id}`, manager).expect(200)).body);
      expect(forManager.customerPhone).toBeTruthy();
      expect(forManager.customerPhone).not.toBe('');
    });

    it("puts a paid order's share in the technician wallet once a completion hold is lifted, once only (PO 18/10/2026)", async () => {
      const f = await fixture(), db = context().db;
      const { ServiceOrdersService } = runtimeRequire('./dist/modules/service-orders/service-orders.service.js');
      const orders = context().app.get(ServiceOrdersService);
      const { order, invoice } = await completedOrder(f);
      // A complaint holds completion when the customer pays.
      const opened = unwrap((await post('/support/cases', f.owner, { caseType: 'quality', reason: 'Máy vẫn kêu khi chạy', serviceOrderId: order.id }).expect(201)).body);
      await db.query('UPDATE support_cases SET hold_completion = true WHERE id = $1', [opened.id]);
      await db.query('INSERT INTO customer_wallets (user_id, balance) VALUES ($1, $2)', [f.owner.user.id, 1000000]);
      await post(`/invoices/${invoice.id}/pay-with-wallet`, f.owner).expect(200);
      const ledger = () => db.query("SELECT t.type, t.amount FROM wallet_transactions t JOIN wallets w ON w.id = t.wallet_id WHERE w.technician_id = $1 AND t.reference_id = $2", [f.tech.user.id, order.id]);
      expect(unwrap((await get(`/service-orders/${order.id}`, f.owner).expect(200)).body)).toMatchObject({ status: 'under_repair', paymentStatus: 'paid' });
      expect(await ledger()).toHaveLength(0);
      // Held: the sweep leaves it.
      await orders.sweepPaidOrders();
      expect(unwrap((await get(`/service-orders/${order.id}`, f.owner).expect(200)).body).status).toBe('under_repair');
      expect(await ledger()).toHaveLength(0);

      // The manager lifts the hold (as PATCH .../hold does); nothing ran completion again before 18/10/2026.
      await db.query('UPDATE support_cases SET hold_completion = false WHERE id = $1', [opened.id]);
      const first = await orders.sweepPaidOrders();
      expect(first.completed).toBeGreaterThanOrEqual(1);
      expect(unwrap((await get(`/service-orders/${order.id}`, f.owner).expect(200)).body).status).toBe('completed');
      const [paidInvoice] = await db.query('SELECT grand_total, commission_amount, fixhome_parts_total, shipping_fee FROM invoices WHERE id = $1', [invoice.id]);
      const share = Number(paidInvoice.grand_total) - Number(paidInvoice.commission_amount) - Number(paidInvoice.fixhome_parts_total) - Number(paidInvoice.shipping_fee);
      expect(share).toBeGreaterThan(0);
      expect((await ledger()).map((t: any) => [t.type, Number(t.amount)])).toEqual([['ONLINE_EARNING', share]]);
      // Again and again: nothing more.
      await orders.sweepPaidOrders();
      await orders.sweepPaidOrders();
      expect(await ledger()).toHaveLength(1);
    });

    it('settles an order recorded completed and paid before settlement existed (PO 18/10/2026)', async () => {
      const f = await fixture(), db = context().db;
      const { ServiceOrdersService } = runtimeRequire('./dist/modules/service-orders/service-orders.service.js');
      const orders = context().app.get(ServiceOrdersService);
      const legacy = await completedOrder(f);
      await db.query("UPDATE invoices SET payment_status = 'paid', paid_at = now() WHERE id = $1", [legacy.invoice.id]);
      await db.query("UPDATE service_orders SET status = 'completed', payment_status = 'paid', completed_at = now() WHERE id = $1", [legacy.order.id]);
      const settledLegacy = await orders.sweepPaidOrders();
      expect(settledLegacy.settled).toBeGreaterThanOrEqual(1);
      const legacyLedger = await db.query("SELECT t.type FROM wallet_transactions t WHERE t.reference_id = $1", [legacy.order.id]);
      expect(legacyLedger.map((t: any) => t.type)).toEqual(['ONLINE_EARNING']);
    });

    it('reads a coverage past its end date as expired and refuses a claim on it (found 01/11/2026, TC-WAR-003; PO 27/11/2026 no claim after expiry)', async () => {
      const f = await fixture(), db = context().db;
      const { order, invoice } = await completedOrder(f);
      await db.query('INSERT INTO customer_wallets (user_id, balance) VALUES ($1, $2)', [f.owner.user.id, 1000000]);
      await post(`/invoices/${invoice.id}/pay-with-wallet`, f.owner).expect(200);
      const path = `/service-orders/${order.id}/warranties`;
      const [coverage] = unwrap((await get(path, f.owner).expect(200)).body);
      expect(coverage.status).toBe('active');

      await db.query("UPDATE warranty_coverages SET expires_at = now() - interval '1 day' WHERE id = $1", [coverage.id]);
      for (const session of [f.owner, f.tech]) {
        expect(unwrap((await get(path, session).expect(200)).body)).toEqual([expect.objectContaining({ id: coverage.id, status: 'expired' })]);
      }
      // Read only: the stored row is not rewritten by a GET.
      expect((await db.query('SELECT status FROM warranty_coverages WHERE id = $1', [coverage.id]))[0].status).toBe('active');
      // A claim after expiry is refused (PO 27/11/2026).
      const claim = await post(`/service-orders/${order.id}/warranty-claims`, f.owner, { warrantyCoverageId: coverage.id, description: 'Vòi lại rỉ nước sau ba tháng', preferredDate: new Date(Date.now() + 86_400_000).toISOString().slice(0, 10), preferredSlot: 'morning' });
      expect(claim.status, JSON.stringify(claim.body)).toBe(422);

      // A voided coverage stays voided whatever its end date.
      await db.query("UPDATE warranty_coverages SET status = 'voided' WHERE id = $1", [coverage.id]);
      expect(unwrap((await get(path, f.owner).expect(200)).body)[0].status).toBe('voided');
    });

    it('FINAL F05: a paused service area refuses every new repair order, never an existing order or its warranty (PO 23/12/2026)', async () => {
      const f = await fixture(), db = context().db;
      const { VIETNAM_ADMINISTRATIVE_AREAS } = runtimeRequire('./dist/shared/utils/administrative-areas.js');
      const hcm = VIETNAM_ADMINISTRATIVE_AREAS.find((p: { code: string }) => p.code === '79');
      const [ward, neighbour] = hcm.districts;
      const area = (code: string, name: string, active: boolean) => db.query(
        `INSERT INTO service_areas (province_code, province_name, district_code, district_name, is_active) VALUES ('79', $1, $2, $3, $4)
         ON CONFLICT (province_code, district_code) DO UPDATE SET is_active = EXCLUDED.is_active`, [hcm.name, code, name, active]);
      await db.getRepository('Address').update(f.address.id, { provinceCode: '79', districtCode: ward.code, province: hcm.name, district: ward.name });
      const nearby = await save('Address', { userId: f.owner.user.id, line1: '2 Test Street', provinceCode: '79', districtCode: neighbour.code, province: hcm.name, district: neighbour.name, lat: 10.77, lng: 106.69 });
      await area(ward.code, ward.name, true);
      await area(neighbour.code, neighbour.name, true);
      const { order, booking: done, invoice } = await completedOrder(f);
      await db.query('INSERT INTO customer_wallets (user_id, balance) VALUES ($1, $2)', [f.owner.user.id, 1000000]);
      await post(`/invoices/${invoice.id}/pay-with-wallet`, f.owner).expect(200);
      const open = await f.create();
      const statusOf = async (id: string) => (await db.query('SELECT status FROM bookings WHERE id = $1', [id]))[0].status;
      const before = await statusOf(open.id);

      await area(ward.code, ward.name, false);
      const paused = (response: request.Response) => {
        expect(response.status, JSON.stringify(response.body)).toBe(422);
        expect(response.body.error).toMatchObject({ code: 'SERVICE_AREA_PAUSED',
          message: 'Khu vực của địa chỉ này đang tạm dừng nhận đơn sửa chữa mới. Vui lòng chọn địa chỉ khác.' });
      };
      const bookingsBefore = Number((await db.query('SELECT COUNT(*) FROM bookings WHERE customer_id = $1', [f.owner.user.id]))[0].count);
      // Scheduled and urgent, and a rebook of the finished order: each one is a new independent repair order.
      paused(await post('/bookings', f.owner, f.body));
      paused(await post('/bookings', f.owner, { serviceId: f.service.id, addressId: f.address.id, description: 'Gấp', quantity: 1, mode: 'urgent' }));
      paused(await post(`/bookings/${done.id}/rebook`, f.owner, { preferredStartAt: f.body.preferredStartAt, preferredEndAt: f.body.preferredEndAt }));
      expect(Number((await db.query('SELECT COUNT(*) FROM bookings WHERE customer_id = $1', [f.owner.user.id]))[0].count)).toBe(bookingsBefore);
      // Nothing that already exists changes: the open booking keeps its state and the old order's warranty goes on.
      expect(await statusOf(open.id)).toBe(before);
      const [coverage] = unwrap((await get(`/service-orders/${order.id}/warranties`, f.owner).expect(200)).body);
      const { sessions } = unwrap((await get(`/service-orders/${order.id}/warranty-claims/available-slots`, f.owner).expect(200)).body);
      const picked = sessions.find((s: { available: boolean }) => s.available);
      const claim = await post(`/service-orders/${order.id}/warranty-claims`, f.owner, { warrantyCoverageId: coverage.id, description: 'Vòi lại rỉ nước', preferredDate: picked.date, preferredSlot: picked.slot });
      expect(claim.status, JSON.stringify(claim.body)).toBe(201);
      // The neighbouring ward still takes orders; an address with no canonical code is never inferred paused.
      await db.query("UPDATE bookings SET status = 'cancelled' WHERE id = $1", [open.id]);
      const next = await post('/bookings', f.owner, { ...f.body, addressId: nearby.id });
      expect(next.status, JSON.stringify(next.body)).toBe(201);
      await db.query("UPDATE bookings SET status = 'cancelled' WHERE id = $1", [unwrap(next.body).id]);
      const legacy = await save('Address', { userId: f.owner.user.id, line1: '3 Test Street', provinceCode: '79', districtCode: '760', province: hcm.name, district: 'Quận 1', lat: 10.77, lng: 106.69 });
      await db.query(`INSERT INTO service_areas (province_code, province_name, district_code, district_name, is_active) VALUES ('79', $1, '760', 'Quận 1', false)
        ON CONFLICT (province_code, district_code) DO UPDATE SET is_active = false`, [hcm.name]);
      const unmapped = await post('/bookings', f.owner, { ...f.body, addressId: legacy.id });
      expect(unmapped.status, JSON.stringify(unmapped.body)).toBe(201);
      await db.query("UPDATE bookings SET status = 'cancelled' WHERE id = $1", [unwrap(unmapped.body).id]);
      // Reopened: new orders are taken again.
      await area(ward.code, ward.name, true);
      expect((await post('/bookings', f.owner, f.body)).status).toBe(201);
    });

    it('announces every committed change live to the people allowed to see it, and nothing that rolled back (PO 18/10/2026)', async () => {
      const f = await fixture(), db = context().db;
      const { MessagingGateway } = runtimeRequire('./dist/modules/messaging/messaging.gateway.js');
      const { RealtimeChangeListener } = runtimeRequire('./dist/modules/messaging/realtime-change.listener.js');
      const gateway = context().app.get(MessagingGateway), listener = context().app.get(RealtimeChangeListener);
      gateway.server ??= { to: () => ({ emit: () => undefined }), emit: () => undefined };
      for (let i = 0; i < 50 && !listener.listening; i++) await new Promise((r) => setTimeout(r, 50));
      expect(listener.listening).toBe(true);
      const sent: Array<{ users: string[]; event: string; payload: any }> = [];
      const spy = vi.spyOn(gateway, 'emitToUsers').mockImplementation((users: any, event: any, payload: any) => { sent.push({ users: [...users], event, payload }); });
      const waitFor = async (match: (e: { users: string[]; event: string; payload: any }) => boolean) => {
        for (let i = 0; i < 60; i++) {
          const found = sent.find(match);
          if (found) return found;
          await new Promise((r) => setTimeout(r, 50));
        }
        throw new Error(`no live event: ${JSON.stringify(sent.map((e) => [e.event, e.payload]))}`);
      };
      try {
        const { order, booking, invitation } = await accept(f);
        const invited = await waitFor((e) => e.event === 'invitation:updated' && e.payload.invitationId === invitation.id && e.payload.status === 'accepted');
        expect(invited.users).toEqual([f.tech.user.id]);
        const taken = await waitFor((e) => e.event === 'booking:updated' && e.payload.bookingId === booking.id && e.payload.serviceOrderId === order.id);
        expect(taken.users).toEqual([f.owner.user.id]);
        const accepted = await waitFor((e) => e.event === 'order:updated' && e.payload.serviceOrderId === order.id);
        expect(accepted.users.sort()).toEqual([f.owner.user.id, f.tech.user.id].sort());
        expect(accepted.payload.kinds).toContain('status');
        // Nobody else hears about this order.
        expect(sent.filter((e) => JSON.stringify(e.payload).includes(order.id)).flatMap((e) => e.users).every((u) => [f.owner.user.id, f.tech.user.id].includes(u))).toBe(true);
        // Staff readers of bookings (L01) get the booking id and status only, never the order.
        expect(sent.filter((e) => e.event === 'booking:updated' && !e.users.includes(f.owner.user.id))
          .every((e) => Object.keys(e.payload).sort().join() === 'at,bookingId,status')).toBe(true);

        const setOut = await post(`/service-orders/${order.id}/en-route`, f.tech);
        expect(setOut.status, JSON.stringify(setOut.body)).toBeLessThan(300);
        const onTheWay = await waitFor((e) => e.event === 'order:updated' && e.payload.serviceOrderId === order.id && e.payload.status === 'en_route');
        expect(onTheWay.payload.kinds).toEqual(expect.arrayContaining(['status']));

        const where = await patch(`/service-orders/${order.id}/location`, f.tech, { lat: 10.7711, lng: 106.6912, accuracyMeters: 12 });
        expect(where.status, JSON.stringify(where.body)).toBeLessThan(300);
        const moved = await waitFor((e) => e.event === 'order:location' && e.payload.serviceOrderId === order.id);
        // The position goes to the customer only, without re-reading the whole order.
        expect(moved.users).toEqual([f.owner.user.id]);
        expect(moved.payload).toMatchObject({ lat: 10.7711, lng: 106.6912 });

        // A write that rolls back is never announced.
        sent.length = 0;
        await expect(db.transaction(async (manager) => {
          await manager.query("UPDATE bookings SET customer_note = 'rolled back' WHERE id = $1", [booking.id]);
          throw new Error('rollback');
        })).rejects.toThrow('rollback');
        await db.query("UPDATE bookings SET customer_note = 'committed' WHERE id = $1", [booking.id]);
        await waitFor((e) => e.event === 'booking:updated' && e.payload.bookingId === booking.id);
        expect(sent.filter((e) => e.event === 'booking:updated' && e.payload.bookingId === booking.id && e.users.includes(f.owner.user.id))).toHaveLength(1);
      } finally {
        spy.mockRestore();
      }
    });
  });

  describe('AI assistant is rate limited per customer', () => {
    it('stops one customer at the limit without touching another', async () => {
      const { AiDiagnosisService } = runtimeRequire('./dist/modules/ai-diagnosis/ai-diagnosis.service.js');
      const { AI_ASK_PER_MINUTE } = runtimeRequire('./dist/modules/ai-diagnosis/ai-throttler.guard.js');
      const { of } = runtimeRequire('rxjs');
      const http = (context().app.get(AiDiagnosisService) as any).httpService;
      const spy = vi.spyOn(http, 'post').mockImplementation((() =>
        of({ data: { sessionId: `ai-${randomUUID()}`, status: 'ok', answerVi: 'Dạ.', recommendedServices: [] } })) as any);
      try {
        const busy = await context().register();
        const other = await context().register();
        const ask = (session: Session) =>
          request(context().app.getHttpServer()).post('/api/v1/ai/chat/ask')
            .set('Authorization', `Bearer ${session.accessToken}`)
            .send({ question: 'máy lạnh không mát' });
        for (let i = 0; i < AI_ASK_PER_MINUTE; i += 1) {
          await ask(busy).expect(200);
        }
        await ask(busy).expect(429);
        await ask(other).expect(200);
      } finally {
        spy.mockRestore();
      }
    });

    it('keeps a customer\'s verdict on their own conversation and shows it to an admin', async () => {
      const { AiDiagnosisService } = runtimeRequire('./dist/modules/ai-diagnosis/ai-diagnosis.service.js');
      const { of } = runtimeRequire('rxjs');
      const http = (context().app.get(AiDiagnosisService) as any).httpService;
      const sessionId = `ai-${randomUUID()}`;
      const spy = vi.spyOn(http, 'post').mockImplementation((() =>
        of({ data: { sessionId, status: 'ok', answerVi: 'Dạ khả năng cao là thiếu gas.', recommendedServices: [] } })) as any);
      const post = (path: string, session: Session, body: object = {}) => request(context().app.getHttpServer()).post(`/api/v1${path}`).set('Authorization', `Bearer ${session.accessToken}`).send(body);
      const get = (path: string, session: Session) => request(context().app.getHttpServer()).get(`/api/v1${path}`).set('Authorization', `Bearer ${session.accessToken}`);
      const denied = (response: request.Response) => expect(response.status, JSON.stringify(response.body)).toBeGreaterThanOrEqual(400);
      try {
        const owner = await context().register();
        const stranger = await context().register();
        await post('/ai/chat/ask', owner, { question: 'máy lạnh không mát, mới vệ sinh rồi' }).expect(200);
        const verdict = { sessionId, verdict: 'wrong', note: 'em đã nói vệ sinh rồi', reply: 'Dạ khả năng cao là thiếu gas.' };
        await post('/ai/feedback', stranger, verdict).expect(404);
        await post('/ai/feedback', owner, verdict).expect(200);
        await post('/ai/feedback', owner, { ...verdict, verdict: 'maybe' }).expect(400);
        await post('/ai/feedback', owner, { sessionId: 'never-recorded', verdict: 'wrong' }).expect(404);
        denied(await get('/admin/ai-quality', owner));
        await context().db.query('UPDATE users SET role = $1 WHERE id = $2', ['admin', stranger.user.id]);
        const quality = unwrap((await get('/admin/ai-quality?days=1', stranger).expect(200)).body);
        expect(quality.totals.markedWrong).toBeGreaterThanOrEqual(1);
        expect(quality.recentWrong.some((r: any) => r.sessionId === sessionId && r.note === 'em đã nói vệ sinh rồi')).toBe(true);
        expect(quality.perDay.length).toBeGreaterThanOrEqual(1);
        const week = unwrap((await get('/admin/ai-quality?days=7', stranger).expect(200)).body);
        const todayVn = new Date(Date.now() + 7 * 3600000).toISOString().slice(0, 10);
        expect(week.perDay).toHaveLength(7);
        expect(week.perDay.at(-1).day).toBe(todayVn);
        expect(week.perDay.at(-1).sessions).toBeGreaterThanOrEqual(1);
        const [row] = await context().db.query('SELECT summary FROM ai_chat_sessions WHERE session_id = $1', [sessionId]);
        expect(row.summary.feedback).toHaveLength(1);
      } finally {
        spy.mockRestore();
      }
    });

    it('keeps a "sai rồi" the assistant noticed in the conversation, with what was turned down', async () => {
      const { AiDiagnosisService } = runtimeRequire('./dist/modules/ai-diagnosis/ai-diagnosis.service.js');
      const { of } = runtimeRequire('rxjs');
      const http = (context().app.get(AiDiagnosisService) as any).httpService;
      const sessionId = `ai-${randomUUID()}`;
      const first = { sessionId, status: 'ok', suspectedFaults: [{ faultCode: 'AC_LOW_REFRIGERANT', nameVi: 'Thiếu gas, xì gas' }], messageVi: 'Dạ khả năng cao là thiếu gas ạ.', recommendedServices: [] };
      const second = {
        sessionId,
        status: 'ok',
        suspectedFaults: [{ faultCode: 'AC_DRAIN_BLOCKED', nameVi: 'Nghẹt đường thoát nước ngưng' }],
        messageVi: 'Dạ, vậy em loại khả năng thiếu gas ra ạ.',
        recommendedServices: [],
        customerDisagreed: { kind: 'fault', rejected: ['AC_LOW_REFRIGERANT'], rejectedVi: ['Thiếu gas, xì gas'], saidVi: 'máy lạnh không mát', correctionVi: 'sai rồi, máy vẫn mát nhưng chảy nước' },
      };
      const replies = [first, second];
      const spy = vi.spyOn(http, 'post').mockImplementation((() => of({ data: replies.shift() })) as any);
      const post = (path: string, session: Session, body: object) => request(context().app.getHttpServer()).post(`/api/v1${path}`).set('Authorization', `Bearer ${session.accessToken}`).send(body);
      try {
        const owner = await context().register();
        const admin = await context().register();
        await post('/ai/diagnoses', owner, { description: 'máy lạnh không mát' }).expect(200);
        await post('/ai/diagnoses', owner, { description: 'sai rồi, máy vẫn mát nhưng chảy nước', sessionId }).expect(200);
        const [row] = await context().db.query('SELECT summary FROM ai_chat_sessions WHERE session_id = $1', [sessionId]);
        expect(row.summary.feedback).toEqual([
          expect.objectContaining({
            verdict: 'wrong',
            source: 'chat',
            kind: 'fault',
            rejected: ['Thiếu gas, xì gas'],
            said: 'máy lạnh không mát',
            note: 'sai rồi, máy vẫn mát nhưng chảy nước',
            reply: 'Dạ khả năng cao là thiếu gas ạ.',
          }),
        ]);
        await context().db.query('UPDATE users SET role = $1 WHERE id = $2', ['admin', admin.user.id]);
        const quality = unwrap((await request(context().app.getHttpServer()).get('/api/v1/admin/ai-quality?days=1').set('Authorization', `Bearer ${admin.accessToken}`).expect(200)).body);
        const wrong = quality.recentWrong.find((r: any) => r.sessionId === sessionId);
        expect(wrong).toMatchObject({ source: 'chat', kind: 'fault', said: 'máy lạnh không mát', rejected: ['Thiếu gas, xì gas'], settledOn: ['Nghẹt đường thoát nước ngưng'] });
      } finally {
        spy.mockRestore();
      }
    });
  });

  describe('AI assistant diagnostic state (PO 01/11/2026)', () => {
    // Real HTTP, JWT and Postgres; only the AI Service transport is replaced.
    it('stores the state by version, sends it back, never lets an older one win, and answers a repeated message once', async () => {
      const { AiDiagnosisService } = runtimeRequire('./dist/modules/ai-diagnosis/ai-diagnosis.service.js');
      const { of } = runtimeRequire('rxjs');
      const http = (context().app.get(AiDiagnosisService) as any).httpService;
      const sessionId = `ai-${randomUUID()}`;
      const state = (v: number) => ({ canonical: { schemaVersion: 1, stateVersion: v, sessionId }, engine: { schemaVersion: 1, conversation: { turn: v } } });
      const reply = (v: number) => ({ sessionId, status: 'ok', suspectedFaults: [], recommendedServices: [], messageVi: `lượt ${v}`, diagnosticState: state(v), stateVersion: v });
      // The third reply arrives out of order: an older version than the one stored.
      const replies = [reply(1), reply(2), reply(1)];
      const sent: Array<Record<string, any>> = [];
      const spy = vi.spyOn(http, 'post').mockImplementation(((_url: string, body: Record<string, any>) => {
        sent.push(body);
        return of({ data: replies.shift() });
      }) as any);
      const post = (session: Session, body: object) =>
        request(context().app.getHttpServer()).post('/api/v1/ai/diagnoses').set('Authorization', `Bearer ${session.accessToken}`).send(body);
      const stored = async () =>
        (await context().db.query('SELECT state_version, diagnostic_state FROM ai_chat_sessions WHERE session_id = $1', [sessionId]))[0];
      try {
        const owner = await context().register();
        const first = unwrap((await post(owner, { description: 'Máy lạnh bị chảy nước và không lạnh.', clientMessageId: 'e2e-msg-0001' }).expect(200)).body);
        expect(first.diagnosticState).toEqual(state(1).canonical);
        expect(JSON.stringify(first)).not.toContain('"engine"');
        expect((await stored()).state_version).toBe(1);

        await post(owner, { description: 'Không.', sessionId, clientMessageId: 'e2e-msg-0002' }).expect(200);
        expect(sent[1].diagnosticState).toEqual(state(1));
        expect(await stored()).toMatchObject({ state_version: 2, diagnostic_state: state(2) });

        await post(owner, { description: 'Bên phải dàn lạnh.', sessionId, clientMessageId: 'e2e-msg-0003' }).expect(200);
        expect(await stored()).toMatchObject({ state_version: 2, diagnostic_state: state(2) });

        const calls = spy.mock.calls.length;
        const again = unwrap((await post(owner, { description: 'Không.', sessionId, clientMessageId: 'e2e-msg-0002' }).expect(200)).body);
        expect(spy.mock.calls.length).toBe(calls);
        expect(again).toMatchObject({ messageVi: 'lượt 2', repeated: true });

        const intruder = await context().register();
        await post(intruder, { description: 'xem trộm', sessionId, clientMessageId: 'e2e-msg-0002' }).expect(200);
        expect(spy.mock.calls.length).toBe(calls + 1);
        expect(sent[sent.length - 1].diagnosticState).toBeUndefined();

        const turns = await context().db.query('SELECT route, status, state_version FROM ai_chat_turns WHERE session_id = $1 ORDER BY created_at', [sessionId]);
        expect(turns.map((t: any) => t.state_version)).toEqual([1, 2, 1]);
        await post(owner, { description: 'x', clientMessageId: 'bad id!' }).expect(400);
      } finally {
        spy.mockRestore();
        await context().db.query('DELETE FROM ai_chat_turns WHERE session_id = $1', [sessionId]);
      }
    });
  });

  describe('AI assistant keeps the conversation across a lost AI session', () => {
    // Real HTTP, JWT and Postgres; only the AI Service transport is replaced, so
    // what is checked is what the backend sends and records.
    it('rebuilds a lost session from the recorded turns, for the owner only', async () => {
      const { AiDiagnosisService } = runtimeRequire('./dist/modules/ai-diagnosis/ai-diagnosis.service.js');
      const { of } = runtimeRequire('rxjs');
      // The HttpService instance this module was given; other modules have their own.
      const http = (context().app.get(AiDiagnosisService) as any).httpService;
      const sent: Array<Record<string, any>> = [];
      let next = 0;
      const ids = [`ai-${randomUUID()}`, `ai-${randomUUID()}`, `ai-${randomUUID()}`];
      const spy = vi.spyOn(http, 'post').mockImplementation(((_url: string, body: Record<string, any>) => {
        sent.push(body);
        return of({ data: { sessionId: ids[next++], status: 'ok', answerVi: 'Dạ.', messageVi: 'Dạ.', suspectedFaults: [], recommendedServices: [] } });
      }) as any);
      try {
        const owner = await context().register();
        const other = await context().register();
        const ask = (session: Session, question: string, sessionId?: string) =>
          request(context().app.getHttpServer()).post('/api/v1/ai/chat/ask')
            .set('Authorization', `Bearer ${session.accessToken}`)
            .send({ question, ...(sessionId ? { sessionId } : {}) });

        await ask(owner, 'máy lạnh không mát').expect(200);
        expect(sent[0]).not.toHaveProperty('history');
        // The AI lost ids[0] and answers under ids[1]; the backend must have sent
        // what was said before, from its own record.
        await ask(owner, 'mới vệ sinh rồi', ids[0]).expect(200);
        expect(sent[1].history).toEqual(['máy lạnh không mát']);
        const [row] = await context().db.query('SELECT customer_id, summary FROM ai_chat_sessions WHERE session_id = $1', [ids[1]]);
        expect(row.customer_id).toBe(owner.user.id);
        expect(row.summary.customerText).toBe('máy lạnh không mát / mới vệ sinh rồi');
        expect(row.summary.turnCount).toBe(2);

        // Someone else holding the id gets no history and writes nothing into it.
        await ask(other, 'vậy giờ là bị gì', ids[1]).expect(200);
        expect(sent[2]).not.toHaveProperty('history');
        const [after] = await context().db.query('SELECT customer_id, summary FROM ai_chat_sessions WHERE session_id = $1', [ids[1]]);
        expect(after.summary.turnCount).toBe(2);
        const [stranger] = await context().db.query('SELECT customer_id, summary FROM ai_chat_sessions WHERE session_id = $1', [ids[2]]);
        expect(stranger.customer_id).toBe(other.user.id);
        expect(stranger.summary.customerText).toBe('vậy giờ là bị gì');
      } finally {
        spy.mockRestore();
      }
    });
  });

  describe('saved address needs a map pin and plain address text (PO 01/11/2026, bug 29)', () => {
    const api = () => request(context().app.getHttpServer());
    const as = (session: Session) => ({
      post: (body: object) => api().post('/api/v1/me/addresses').set('Authorization', `Bearer ${session.accessToken}`).send(body),
      patch: (id: string, body: object) => api().patch(`/api/v1/me/addresses/${id}`).set('Authorization', `Bearer ${session.accessToken}`).send(body),
    });
    const rows = async (userId: string) => (await context().db.query('SELECT label, line1, lat, lng FROM addresses WHERE user_id = $1 ORDER BY created_at', [userId])) as Array<{ label: string; line1: string; lat: string | null; lng: string | null }>;
    const base = { label: 'Nhà riêng', line1: '12 Tân Trào, Phường Tân Phú', district: 'Quận 7', province: 'TP. Hồ Chí Minh', lat: 10.7296, lng: 106.7215 };
    const refused = (response: request.Response) => {
      expect(response.status, JSON.stringify(response.body)).toBe(400);
      expect(response.body.error.code).toBe('VALIDATION_FAILED');
      return (response.body.error.details as string[]).join(' ');
    };

    it('refuses an address with a missing or half coordinate pair and saves nothing', async () => {
      const customer = await context().register();
      const noPin = { label: base.label, line1: base.line1, district: base.district, province: base.province };
      for (const body of [noPin, { ...noPin, lat: 10.73 }, { ...noPin, lng: 106.72 }, { ...noPin, lat: null, lng: null }, { ...base, lat: 91 }, { ...base, lng: '106.72' }]) {
        const message = refused(await as(customer).post(body));
        expect(message).toMatch(/Vui lòng chọn vị trí trên bản đồ|Vĩ độ phải là số|Kinh độ phải là số/);
      }
      expect(await rows(customer.user.id)).toHaveLength(0);

      const saved = unwrap((await as(customer).post(base).expect(201)).body);
      expect(saved).toMatchObject({ line1: base.line1, lat: base.lat, lng: base.lng, isDefault: true });
    });

    it('refuses emoji, invisible and control characters and markup in every text field, keeps Vietnamese', async () => {
      const customer = await context().register();
      const bad = ['Nhà 🏠', 'Nhà 👩‍👩‍👧‍👦', '12 Tân\u200BTrào', '12 Tân\u200DTrào', '\uFEFF12 Tân Trào', '12 Tân\u202ETrào', '12\u0000 Tân Trào', '12 Tân\nTrào', '<img src=x onerror=alert(1)>', "<script>alert('x')</script>"];
      for (const field of ['label', 'line1', 'ward', 'district', 'province']) {
        for (const text of bad) {
          const response = await as(customer).post({ ...base, [field]: text });
          expect(response.status, `${field} ${JSON.stringify(text)} ${JSON.stringify(response.body)}`).toBe(400);
          expect(refused(response)).toMatch(/chỉ được chứa chữ, số, khoảng trắng/);
        }
      }
      expect(refused(await as(customer).post({ ...base, line1: 'Nhà '.repeat(500) }))).toBe('Địa chỉ cụ thể tối đa 255 ký tự.');
      expect(await rows(customer.user.id)).toHaveLength(0);

      const good = unwrap((await as(customer).post({ ...base, label: '  Nhà   bố mẹ ', line1: 'Số 5 (cạnh chợ), Hẻm 12/3B, Lô B-12 #05' }).expect(201)).body);
      expect(good).toMatchObject({ label: 'Nhà bố mẹ', line1: 'Số 5 (cạnh chợ), Hẻm 12/3B, Lô B-12 #05' });

      const edit = await as(customer).patch(good.id, { label: 'Nhà 😀' });
      expect(refused(edit)).toMatch(/^Tên gợi nhớ chỉ được chứa/);
      expect((await rows(customer.user.id))[0].label).toBe('Nhà bố mẹ');
    });

    it('makes a PATCH that moves the address resend both coordinates and an old unpinned address get pinned first', async () => {
      const customer = await context().register();
      const saved = unwrap((await as(customer).post(base).expect(201)).body);
      refused(await as(customer).patch(saved.id, { line1: '45 Nguyễn Huệ' }));
      refused(await as(customer).patch(saved.id, { lat: null, lng: null }));
      unwrap((await as(customer).patch(saved.id, { label: 'Công ty' }).expect(200)).body);
      const moved = unwrap((await as(customer).patch(saved.id, { line1: '45 Nguyễn Huệ', lat: 10.7743, lng: 106.7038 }).expect(200)).body);
      expect(moved).toMatchObject({ label: 'Công ty', line1: '45 Nguyễn Huệ', lat: 10.7743, lng: 106.7038 });

      // An address saved before the rule, without a pin, still reads back; any change waits for a pin.
      const legacy = await context().db.getRepository('Address').save({ userId: customer.user.id, line1: '1 Đường Cũ', district: 'Quận 1', province: 'TP. Hồ Chí Minh' });
      const list = unwrap((await api().get('/api/v1/me/addresses').set('Authorization', `Bearer ${customer.accessToken}`).expect(200)).body);
      expect(list.find((a: { id: string }) => a.id === legacy.id)).toMatchObject({ line1: '1 Đường Cũ', lat: null, lng: null });
      const blocked = await as(customer).patch(legacy.id, { isDefault: true });
      expect(blocked.status).toBe(400);
      expect(blocked.body.error).toMatchObject({ code: 'ADDRESS_LOCATION_REQUIRED', message: 'Vui lòng chọn vị trí trên bản đồ. Địa chỉ cần có đủ vĩ độ và kinh độ.' });
      unwrap((await as(customer).patch(legacy.id, { line1: '1 Đường Cũ', lat: 10.776, lng: 106.7 }).expect(200)).body);
    });

  });
}
