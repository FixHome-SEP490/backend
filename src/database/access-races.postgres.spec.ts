import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { DataSource, type EntityTarget, type ObjectLiteral } from 'typeorm';
import { Role } from '../shared/enums';
import { AuditLogService } from '../modules/audit-log/audit-log.service';
import { AuditLog } from '../modules/audit-log/entities/audit-log.entity';
import { AuthService } from '../modules/auth/auth.service';
import { OtpVerification } from '../modules/auth/entities/otp-verification.entity';
import { Booking } from '../modules/bookings/entities/booking.entity';
import { BookingInvitation } from '../modules/bookings/entities/booking-invitation.entity';
import { InvitationsService } from '../modules/bookings/invitations.service';
import { ChatAttachmentStorage } from '../modules/messaging/chat-attachment-storage.service';
import { Conversation } from '../modules/messaging/entities/conversation.entity';
import { Message } from '../modules/messaging/entities/message.entity';
import { ConversationsController } from '../modules/messaging/messaging.controller';
import { MessagingService } from '../modules/messaging/messaging.service';
import { CustomerVerification } from '../modules/customer-verifications/entities/customer-verification.entity';
import { Notification } from '../modules/notifications/entities/notification.entity';
import { NotificationsService } from '../modules/notifications/notifications.service';
import { User } from '../modules/users/entities/user.entity';
import { UsersService } from '../modules/users/users.service';

// Who may take a job is covered by its own specs; here every invited technician may, so only the locking decides.
vi.mock('../modules/bookings/technician-eligibility', async (original) => ({
  ...await original<typeof import('../modules/bookings/technician-eligibility')>(),
  technicianEligibility: async () => ({ eligible: true }),
}));

/**
 * Races between a slow outside call and a change of the same record, on a real PostgreSQL 16. Opt-in only: a fresh database
 * on an isolated, throwaway server at loopback. Never reads .env, DATABASE_* or a shared connection string. Run with
 * ACCESS_RACES_ISOLATED_PG=1 (and ACCESS_RACES_PG_PORT when not 5432). Fixture rows are written with
 * session_replication_role=replica (triggers and FKs off); every command under test runs with them on.
 */
const PG = process.env.ACCESS_RACES_ISOLATED_PG === '1';

async function classesIn(folder: string, pattern: RegExp, recursive: boolean): Promise<Function[]> {
  const out: Function[] = [];
  for (const entry of readdirSync(folder, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const path = join(folder, entry.name);
    if (entry.isDirectory() && recursive) out.push(...await classesIn(path, pattern, true));
    else if (entry.isFile() && pattern.test(entry.name)) {
      out.push(...Object.values(await import(path)).filter((value): value is Function => typeof value === 'function'));
    }
  }
  return out;
}

describe.skipIf(!PG)('access races on isolated PostgreSQL', () => {
  const database = `fixhome_access_${randomUUID().replaceAll('-', '').slice(0, 20)}`;
  const connection = { type: 'postgres' as const, host: '127.0.0.1', port: Number(process.env.ACCESS_RACES_PG_PORT ?? 5432),
    username: 'postgres', password: 'postgres', ssl: false, synchronize: false, logging: false };
  let admin: DataSource;
  let db: DataSource;
  let created = false;
  let audit: AuditLogService;

  beforeAll(async () => {
    admin = await new DataSource({ ...connection, database: 'postgres' }).initialize();
    await admin.query(`CREATE DATABASE "${database}"`);
    created = true;
    await admin.query(`DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='anon') THEN CREATE ROLE anon NOLOGIN; END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='service_role') THEN CREATE ROLE service_role NOLOGIN; END IF;
    END $$`);
    const src = join(process.cwd(), 'src');
    const migrations = await classesIn(join(src, 'database/migrations'), /^\d+-[\w-]+\.ts$/, false);
    const entities = await classesIn(src, /\.entity\.ts$/, true);
    db = await new DataSource({ ...connection, database, migrations, entities, migrationsTransactionMode: 'each', extra: { max: 12 } }).initialize();
    await db.runMigrations();
    // A migration sets the database time zone, which only new sessions take.
    await db.destroy();
    await db.initialize();
    audit = new AuditLogService(db.getRepository(AuditLog));
  }, 300000);

  afterAll(async () => {
    if (db?.isInitialized) await db.destroy();
    if (admin?.isInitialized) {
      if (created) await admin.query(`DROP DATABASE "${database}" WITH (FORCE)`);
      await admin.destroy();
    }
  }, 60000);

  type Query = (sql: string, params?: unknown[]) => Promise<any>;
  const repo = <T extends ObjectLiteral>(entity: EntityTarget<T>) => db.getRepository(entity) as never;

  /** Setup writes with triggers and FKs off, in one transaction. */
  async function seed(work: (q: Query) => Promise<void>) {
    await db.transaction(async (tx) => {
      await tx.query('SET LOCAL session_replication_role = replica');
      await work((sql, params) => tx.query(sql, params));
    });
  }

  /** Another request's transaction, kept open until the test ends it. */
  async function rival() {
    const runner = db.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    const q: Query = (sql, params) => runner.query(sql, params);
    return {
      q,
      commit: () => runner.commitTransaction(),
      close: async () => { if (runner.isTransactionActive) await runner.rollbackTransaction(); await runner.release(); },
    };
  }

  /** Until `count` sessions of this database wait on a lock. */
  async function waiting(count: number) {
    let n = 0;
    for (let i = 0; i < 200; i += 1) {
      [{ n }] = await admin.query(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=$1 AND wait_event_type='Lock'`, [database]);
      if (n >= count) break;
      await new Promise((done) => setTimeout(done, 25));
    }
    expect(n).toBe(count);
  }

  /** An outside call the test holds open: `started` resolves when it is made, `finish` answers it. */
  function held<T>(answer: T) {
    let begin!: () => void;
    let finish!: () => void;
    const started = new Promise<void>((done) => { begin = done; });
    const gate = new Promise<void>((done) => { finish = done; });
    return { started, finish, call: async () => { begin(); await gate; return answer; } };
  }

  const failure = (work: Promise<unknown>) => work.then(() => null, (error: unknown) => error);

  let serial = 0;
  const newPhone = () => `09${String(30000000 + (serial += 1))}`;
  async function account(role: Role, phone = newPhone()) {
    const id = randomUUID();
    await seed(async (q) => {
      await q(`INSERT INTO users(id,email,phone_number,full_name,role,password_hash,status,is_active)
        VALUES ($1,$2,$3,'Tài khoản thử',$4,'x','active',true)`, [id, `u-${id}@example.test`, phone, role]);
    });
    return { id, role, phone };
  }

  describe('B-NEW-01: a phone OTP verifies only the number it was sent to', () => {
    const sms = { sendOtp: vi.fn(async () => undefined), checkOtp: vi.fn(async () => true) };
    const phoneOf = async (id: string) => (await db.query('SELECT phone_number AS phone, is_phone_verified AS verified FROM users WHERE id=$1', [id]))[0];
    const auth = () => new AuthService(repo(User), repo(OtpVerification), {} as never, {} as never, {} as never, undefined, sms as never);
    const users = () => new UsersService(repo(User), audit, repo(CustomerVerification));

    it('the customer changes the number while the code of the old one is checked: the new number stays unverified', async () => {
      const customer = await account(Role.CUSTOMER), next = newPhone(), check = held(true);
      sms.checkOtp.mockImplementationOnce(check.call);
      const outcome = failure(auth().confirmPhoneVerification(customer.id, { otp: '123456' }));
      await check.started;
      await users().updateProfile(customer.id, { phoneNumber: next });
      check.finish();
      expect(await outcome).toMatchObject({ status: 409 });
      expect(await phoneOf(customer.id)).toEqual({ phone: next, verified: false });

      await expect(auth().confirmPhoneVerification(customer.id, { otp: '654321' })).resolves.toMatchObject({ isPhoneVerified: true });
      expect(sms.checkOtp).toHaveBeenLastCalledWith(next, '654321');
      expect(await phoneOf(customer.id)).toEqual({ phone: next, verified: true });
    });

    it('a change of number not committed yet is waited for, then refuses the old code', async () => {
      const customer = await account(Role.CUSTOMER), next = newPhone(), change = await rival();
      try {
        await change.q('UPDATE users SET phone_number=$2, is_phone_verified=false WHERE id=$1', [customer.id, next]);
        const outcome = failure(auth().confirmPhoneVerification(customer.id, { otp: '123456' }));
        await waiting(1);
        await change.commit();
        expect(await outcome).toMatchObject({ status: 409 });
        expect(await phoneOf(customer.id)).toEqual({ phone: next, verified: false });
      } finally {
        await change.close();
      }
    });

    it('verifies a number stored as +84, and only on the account that asked', async () => {
      const customer = await account(Role.CUSTOMER, `+84${newPhone().slice(1)}`), other = await account(Role.CUSTOMER);
      await auth().confirmPhoneVerification(customer.id, { otp: '123456' });
      expect(await phoneOf(customer.id)).toEqual({ phone: customer.phone, verified: true });
      expect(await phoneOf(other.id)).toEqual({ phone: other.phone, verified: false });
    });
  });

  describe('P1-04: a photo is saved only if the thread may still be written once it is uploaded', () => {
    const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
    const photo = { buffer: JPEG, mimetype: 'image/jpeg', size: JPEG.length } as never;
    const REFERENCE = 'cloudinary://chat-media/image/staged';

    type Person = { id: string; role: Role };
    async function scenario(status = 'under_repair') {
      const customer = await account(Role.CUSTOMER), technician = await account(Role.TECHNICIAN);
      const bookingId = randomUUID(), orderId = randomUUID(), conversationId = randomUUID();
      await seed(async (q) => {
        await q(`INSERT INTO bookings(id,customer_id,service_id,description,pricing_mode_snapshot,status,address_text_snapshot)
          VALUES ($1,$2,$3,'Máy không chạy','inspection_required','matched','Địa chỉ thử')`, [bookingId, customer.id, randomUUID()]);
        await q('INSERT INTO service_orders(id,booking_id,code,status) VALUES ($1,$2,$3,$4)', [orderId, bookingId, `FH-${orderId.slice(0, 8)}`, status]);
        await q('INSERT INTO technician_assignments(service_order_id,technician_id,is_active,assigned_at) VALUES ($1,$2,true,now())', [orderId, technician.id]);
        await q(`INSERT INTO conversations(id,booking_id,customer_id,technician_id,service_order_id,status) VALUES ($1,$2,$3,$4,$5,'active')`,
          [conversationId, bookingId, customer.id, technician.id, orderId]);
      });
      return { customer, technician, bookingId, orderId, conversationId };
    }
    type Scenario = Awaited<ReturnType<typeof scenario>>;
    async function claim(s: Scenario, status = 'submitted') {
      const id = randomUUID();
      await seed(async (q) => {
        await q(`INSERT INTO warranty_claims(id,service_order_id,customer_id,technician_id,description,status,submitted_at)
          VALUES ($1,$2,$3,$4,'Máy lại hỏng',$5,now())`, [id, s.orderId, s.customer.id, s.technician.id, status]);
      });
      return id;
    }

    /** The HTTP endpoint with the real service; the upload and the live push are the test's. */
    function endpoint() {
      const upload = held(REFERENCE), discard = vi.fn(async () => undefined);
      const storage = { inspect: (file: never) => new ChatAttachmentStorage(null).inspect(file), upload: vi.fn(upload.call), discard };
      const gateway = { emitMessageCreated: vi.fn(), emitConversationTouched: vi.fn(), pushMessage: vi.fn() };
      const chat = new MessagingService(db.getRepository(Conversation), db.getRepository(Message), storage as never);
      const controller = new ConversationsController(chat, gateway as never);
      const send = (s: Scenario, actor: Person, clientMessageId?: string) =>
        controller.sendAttachment(s.conversationId, { clientMessageId } as never, { user: actor }, photo);
      return { upload, discard, gateway, chat, send };
    }
    const thread = async (s: Scenario) => (await db.query(
      `SELECT c.last_message_preview AS preview, (SELECT count(*)::int FROM messages m WHERE m.conversation_id=c.id) AS messages,
          (SELECT count(*)::int FROM notifications n WHERE n.user_id IN (c.customer_id, c.technician_id)) AS notices
         FROM conversations c WHERE c.id=$1`, [s.conversationId]))[0];

    async function nothingSent(s: Scenario, e: ReturnType<typeof endpoint>) {
      expect(await thread(s)).toEqual({ preview: null, messages: 0, notices: 0 });
      expect(e.discard).toHaveBeenCalledExactlyOnceWith(REFERENCE, s.conversationId);
      for (const emit of Object.values(e.gateway)) expect(emit).not.toHaveBeenCalled();
    }
    async function photoSent(s: Scenario, e: ReturnType<typeof endpoint>) {
      expect(await thread(s)).toEqual({ preview: 'Đã gửi một ảnh', messages: 1, notices: 0 });
      expect(e.discard).not.toHaveBeenCalled();
      expect(e.gateway.emitMessageCreated).toHaveBeenCalledOnce();
    }

    it.each([
      ['the order is cancelled', 'under_repair', 'CONVERSATION_CLOSED', (s: Scenario) => db.query(`UPDATE service_orders SET status='cancelled' WHERE id=$1`, [s.orderId])],
      ['the order is completed with no warranty claim', 'under_repair', 'CONVERSATION_CLOSED', (s: Scenario) => db.query(`UPDATE service_orders SET status='completed' WHERE id=$1`, [s.orderId])],
      ['the warranty claim that kept it open ends', 'completed', 'CONVERSATION_CLOSED', (s: Scenario) => db.query(`UPDATE warranty_claims SET status='resolved' WHERE service_order_id=$1`, [s.orderId])],
      ['another technician takes the order over', 'accepted', 'CONFLICT', (s: Scenario) => db.query(`UPDATE conversations SET status='read_only' WHERE id=$1`, [s.conversationId])],
    ])('refuses both sides when, during the upload, %s', async (_name, status, code, change) => {
      for (const side of ['customer', 'technician'] as const) {
        for (const clientMessageId of [undefined, 'tap-1']) {
          const s = await scenario(status), e = endpoint();
          if (status === 'completed') await claim(s);
          const outcome = failure(e.send(s, s[side], clientMessageId));
          await e.upload.started;
          await change(s);
          e.upload.finish();
          expect(await outcome).toMatchObject({ response: { code } });
          await nothingSent(s, e);
        }
      }
    });

    it('still saves on an order going on and on a completed one with a warranty claim in progress', async () => {
      const running = await scenario(), a = endpoint();
      a.upload.finish();
      await a.send(running, running.customer);
      await photoSent(running, a);

      const s = await scenario(), e = endpoint();
      const sent = e.send(s, s.technician, 'tap-1');
      await e.upload.started;
      await db.query(`UPDATE service_orders SET status='completed' WHERE id=$1`, [s.orderId]);
      await claim(s, 'in_progress');
      e.upload.finish();
      await sent;
      await photoSent(s, e);
    });

    it.each(['customer', 'technician'] as const)('a cancel in progress is waited for, then refuses the photo of the %s, with no deadlock', async (side) => {
      const s = await scenario(), e = endpoint(), cancel = await rival();
      try {
        // The rows every cancel locks, in its order: customer, booking, order, then the technician.
        await cancel.q('SELECT id FROM users WHERE id=$1 FOR UPDATE', [s.customer.id]);
        await cancel.q('SELECT id FROM bookings WHERE id=$1 FOR UPDATE', [s.bookingId]);
        if (side === 'technician') await cancel.q('SELECT id FROM service_orders WHERE id=$1 FOR UPDATE', [s.orderId]);
        const outcome = failure(e.send(s, s[side]));
        e.upload.finish();
        await waiting(1);
        await cancel.q('SELECT id FROM service_orders WHERE id=$1 FOR UPDATE', [s.orderId]);
        await cancel.q('SELECT id FROM users WHERE id=$1 FOR UPDATE', [s.technician.id]);
        await cancel.q(`UPDATE service_orders SET status='cancelled' WHERE id=$1`, [s.orderId]);
        await cancel.commit();
        expect(await outcome).toMatchObject({ response: { code: 'CONVERSATION_CLOSED' } });
        await nothingSent(s, e);
      } finally {
        await cancel.close();
      }
    });

    it('a warranty claim being closed is waited for, then refuses the photo', async () => {
      const s = await scenario('completed'), id = await claim(s), e = endpoint(), closing = await rival();
      try {
        await closing.q(`UPDATE warranty_claims SET status='resolved' WHERE id=$1`, [id]);
        const outcome = failure(e.send(s, s.customer));
        e.upload.finish();
        await waiting(1);
        await closing.commit();
        expect(await outcome).toMatchObject({ response: { code: 'CONVERSATION_CLOSED' } });
        await nothingSent(s, e);
      } finally {
        await closing.close();
      }
    });

    it('the order cannot close between the last check and the save', async () => {
      const s = await scenario(), e = endpoint(), busy = await rival();
      try {
        // Holds the photo at its insert, after the check: the sender row is what the message refers to.
        await busy.q('SELECT id FROM users WHERE id=$1 FOR UPDATE', [s.technician.id]);
        const sent = e.send(s, s.technician);
        e.upload.finish();
        await waiting(1);
        const closing = db.query(`UPDATE service_orders SET status='cancelled' WHERE id=$1`, [s.orderId]);
        await waiting(2);
        await busy.commit();
        await sent;
        await closing;
        await photoSent(s, e);
      } finally {
        await busy.close();
      }
    });

    it('a failed upload saves nothing, and the retry saves one message', async () => {
      const s = await scenario(), e = endpoint();
      const chat = new MessagingService(db.getRepository(Conversation), db.getRepository(Message), {
        inspect: (file: never) => new ChatAttachmentStorage(null).inspect(file), upload: async () => { throw new Error('storage down'); }, discard: e.discard } as never);
      expect(await failure(chat.sendAttachment(s.conversationId, s.customer, { clientMessageId: 'tap-1' }, photo))).toBeInstanceOf(Error);
      expect((await thread(s)).messages).toBe(0);
      e.upload.finish();
      await e.send(s, s.customer, 'tap-1');
      await e.send(s, s.customer, 'tap-1');
      expect((await thread(s)).messages).toBe(1);
    });
  });

  describe('P2-02: "tự nhận việc" is announced once, and only when it is what took the job', () => {
    const config = { getInt: async (_key: string, fallback: number) => fallback, getString: async (_key: string, fallback: string) => fallback };
    /** One backend process of its own. */
    const worker = () => new InvitationsService(repo(BookingInvitation), repo(Booking), db, config as never, audit,
      new MessagingService(db.getRepository(Conversation), db.getRepository(Message)), new NotificationsService(repo(Notification)));

    /** A booking, or a visit of several devices whose lead has the highest id, waiting on a technician who takes jobs automatically. */
    async function waitingJob(devices = 1) {
      const customer = await account(Role.CUSTOMER), technician = await account(Role.TECHNICIAN);
      const groupId = devices > 1 ? randomUUID() : null, invitationId = randomUUID();
      const bookingIds = Array.from({ length: devices }, () => randomUUID()).sort().reverse();
      await seed(async (q) => {
        await q(`INSERT INTO technician_profiles(user_id,auto_accept_invitations) VALUES ($1,true)`, [technician.id]);
        if (groupId) await q(`INSERT INTO visit_groups(id,customer_id,address_id,booking_mode,preferred_start_at,preferred_end_at)
          VALUES ($1,$2,$3,'urgent',now(),now() + interval '4 hours')`, [groupId, customer.id, randomUUID()]);
        for (const [index, id] of bookingIds.entries()) {
          const serviceId = randomUUID();
          await q(`INSERT INTO bookings(id,customer_id,service_id,description,pricing_mode_snapshot,status,address_text_snapshot,visit_group_id,preferred_start_at,preferred_end_at)
            VALUES ($1,$2,$3,'Máy không chạy','inspection_required','matching','Địa chỉ thử',$4,now(),now() + interval '4 hours')`, [id, customer.id, serviceId, groupId]);
          if (groupId) await q('INSERT INTO visit_group_items(group_id,sequence,booking_id,service_id) VALUES ($1,$2,$3,$4)', [groupId, index + 1, id, serviceId]);
        }
        await q(`INSERT INTO booking_invitations(id,booking_id,technician_id,priority_order,status,invited_at,expires_at)
          VALUES ($1,$2,$3,1,'pending',now(),now() + interval '30 minutes')`, [invitationId, bookingIds[0], technician.id]);
      });
      return { customer, technician, groupId, bookingIds, leadId: bookingIds[0], invitationId };
    }
    type Job = Awaited<ReturnType<typeof waitingJob>>;

    const orders = (job: Job): Promise<Array<{ id: string; bookingId: string }>> => db.query('SELECT id, booking_id AS "bookingId" FROM service_orders WHERE booking_id = ANY($1::uuid[])', [job.bookingIds]);
    const notices = (userId: string): Promise<Array<{ type: string; referenceId: string }>> => db.query('SELECT type, reference_id AS "referenceId" FROM notifications WHERE user_id=$1', [userId]);
    /** The notices leave after the commit, without being waited for. */
    const settled = () => new Promise((done) => setTimeout(done, 150));

    /** Queues the calls, in this order, behind the booking row, then lets them race. */
    async function queued<T>(job: Job, calls: Array<() => Promise<T>>): Promise<Array<PromiseSettledResult<T>>> {
      const first = await rival();
      try {
        await first.q('SELECT id FROM bookings WHERE id=$1 FOR UPDATE', [job.leadId]);
        const running: Array<Promise<T>> = [];
        for (const call of calls) {
          running.push(call());
          await waiting(running.length);
        }
        await first.commit();
        const results = await Promise.allSettled(running);
        await settled();
        return results;
      } finally {
        await first.close();
      }
    }

    async function assigned(job: Job, automatic: boolean) {
      const made = await orders(job);
      expect(made.map((order) => order.bookingId).sort()).toEqual([...job.bookingIds].sort());
      const lead = made.find((order) => order.bookingId === job.leadId)!.id;
      expect(await notices(job.technician.id)).toEqual(automatic ? [{ type: 'INVITATION_AUTO_ACCEPTED', referenceId: lead }] : []);
      expect(await notices(job.customer.id)).toEqual([{ type: 'TECHNICIAN_ASSIGNED', referenceId: lead }]);
      expect(await db.query('SELECT count(*)::int AS n FROM technician_assignments WHERE service_order_id = ANY($1::uuid[])', [made.map((order) => order.id)])).toEqual([{ n: job.bookingIds.length }]);
    }

    it.each([1, 3])('two workers at once on %i device(s): one order each, one notice', async (devices) => {
      const job = await waitingJob(devices);
      const results = await queued(job, [worker(), worker()].map((service) => () => service.autoAcceptPending(job.leadId)));
      expect(results.map((result) => result.status)).toEqual(['fulfilled', 'fulfilled']);
      await assigned(job, true);
    });

    it('the technician accepts by hand first: the worker behind says nothing', async () => {
      const job = await waitingJob();
      const results = await queued<unknown>(job, [
        () => worker().respond(job.invitationId, 'ACCEPT', job.technician),
        () => worker().autoAcceptPending(job.leadId),
      ]);
      expect(results.map((result) => result.status)).toEqual(['fulfilled', 'fulfilled']);
      await assigned(job, false);
    });

    it('the worker takes it first: the hand accept behind gets the same order, still one notice', async () => {
      const job = await waitingJob();
      const [, manual] = await queued<unknown>(job, [
        () => worker().autoAcceptPending(job.leadId),
        () => worker().respond(job.invitationId, 'ACCEPT', job.technician),
      ]);
      expect(manual).toMatchObject({ status: 'fulfilled', value: { serviceOrder: { bookingId: job.leadId } } });
      await assigned(job, true);
    });

    it('a retry after the commit, and one that rolls back, announce nothing', async () => {
      const job = await waitingJob();
      expect(await worker().autoAcceptPending(job.leadId)).toBe(true);
      await worker().autoAcceptPending(job.leadId);
      await worker().respond(job.invitationId, 'ACCEPT', job.technician, { auto: true });
      await settled();
      await assigned(job, true);

      const failing = await waitingJob(), broken = worker();
      Object.assign(broken, { messagingService: { ensureConversation: async () => { throw new Error('no thread'); } }, logger: { warn: vi.fn() } });
      expect(await broken.autoAcceptPending(failing.leadId)).toBe(false);
      await settled();
      expect(await orders(failing)).toEqual([]);
      expect(await notices(failing.technician.id)).toEqual([]);
      expect(await notices(failing.customer.id)).toEqual([]);
    });

    // The clients open the booking the notice names and go on to its visit, so any device of the visit is a good target.
    it('a visit closed past its window tells the customer once, naming a booking of that visit', async () => {
      const job = await waitingJob(3);
      await db.query('DELETE FROM booking_invitations WHERE id=$1', [job.invitationId]);
      await db.query(`UPDATE bookings SET status='submitted', preferred_start_at=now() - interval '3 hours', preferred_end_at=now() - interval '1 hour' WHERE id = ANY($1::uuid[])`, [job.bookingIds]);
      await Promise.all([worker().closeUnsentPastWindow(), worker().closeUnsentPastWindow()]);
      const told = await notices(job.customer.id);
      expect(told).toHaveLength(1);
      expect(told[0]).toMatchObject({ type: 'BOOKING_CLOSED' });
      expect(told[0].referenceId).not.toBe(job.leadId);
      expect(await db.query('SELECT visit_group_id AS "groupId" FROM bookings WHERE id=$1', [told[0].referenceId])).toEqual([{ groupId: job.groupId }]);
    });
  });
});
