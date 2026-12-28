import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { DataSource } from 'typeorm';
import { Role } from '../../shared/enums';
import { AuditLogService } from '../audit-log/audit-log.service';
import { AuditLog } from '../audit-log/entities/audit-log.entity';
import { Conversation } from '../messaging/entities/conversation.entity';
import { Message } from '../messaging/entities/message.entity';
import { MessagingService } from '../messaging/messaging.service';
import type { BusinessConfigService } from '../system-config/business-config.service';
import { BookingInvitation } from './entities/booking-invitation.entity';
import { Booking } from './entities/booking.entity';
import { INVITATION_CONTACT_ENABLED_KEY, InvitationContactService } from './invitation-contact.service';
import { InvitationsService } from './invitations.service';

/**
 * Contact before accepting (PO 24/12/2026, S5) on a real PostgreSQL 16. Opt-in only: a fresh database on an isolated, throwaway
 * server at loopback. Never reads .env, DATABASE_* or a shared connection string. Run with INVITATION_CONTACT_ISOLATED_PG=1 (and
 * INVITATION_CONTACT_PG_PORT when not 5432). Fixture rows are written with session_replication_role=replica (triggers and FKs
 * off); every command runs with them on.
 */
const PG = process.env.INVITATION_CONTACT_ISOLATED_PG === '1';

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

describe.skipIf(!PG)('contact before accepting on isolated PostgreSQL', () => {
  const database = `fixhome_invite_${randomUUID().replaceAll('-', '').slice(0, 20)}`;
  const connection = { type: 'postgres' as const, host: '127.0.0.1', port: Number(process.env.INVITATION_CONTACT_PG_PORT ?? 5432),
    username: 'postgres', password: 'postgres', ssl: false, synchronize: false, logging: false };
  let admin: DataSource;
  let db: DataSource;
  let created = false;
  let audit: AuditLogService;
  let contacts: InvitationContactService;
  let chat: MessagingService;
  let flag = 'true';

  // Only the flag is faked; there is no configuration row for it in this branch's migrations.
  const config = { getString: async (key: string, fallback: string) => (key === INVITATION_CONTACT_ENABLED_KEY ? flag : fallback),
    getInt: async (_key: string, fallback: number) => fallback } as unknown as BusinessConfigService;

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
    db = await new DataSource({ ...connection, database, migrations, entities, migrationsTransactionMode: 'each', extra: { max: 10 } }).initialize();
    await db.runMigrations();
    audit = new AuditLogService(db.getRepository(AuditLog));
    chat = new MessagingService(db.getRepository(Conversation), db.getRepository(Message));
    contacts = new InvitationContactService(db, config, audit, chat);
  }, 300000);

  afterAll(async () => {
    if (db?.isInitialized) await db.destroy();
    if (admin?.isInitialized) {
      if (created) await admin.query(`DROP DATABASE "${database}" WITH (FORCE)`);
      await admin.destroy();
    }
  }, 60000);

  /** Setup writes with triggers and FKs off, in one transaction. */
  async function seed(work: (q: (sql: string, params?: unknown[]) => Promise<unknown>) => Promise<void>) {
    const runner = db.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    try {
      await runner.query(`SET LOCAL session_replication_role = replica`);
      await work((sql, params) => runner.query(sql, params));
      await runner.commitTransaction();
    } catch (error) {
      if (runner.isTransactionActive) await runner.rollbackTransaction();
      throw error;
    } finally {
      await runner.release();
    }
  }

  afterEach(() => { flag = 'true'; });

  let serial = 0;
  async function account(role: Role) {
    const id = randomUUID(), phone = `09${String(20000000 + (serial += 1))}`, email = `u-${id}@example.test`;
    await seed(async (q) => {
      await q(`INSERT INTO users(id,email,phone_number,full_name,role,password_hash,status,is_active)
        VALUES ($1,$2,$3,'Tài khoản thử',$4,'x','active',true)`, [id, email, phone, role]);
    });
    return { id, role, phone };
  }
  type Account = Awaited<ReturnType<typeof account>>;
  async function invite(bookingId: string, technician: Account, order: number) {
    const id = randomUUID();
    await seed(async (q) => {
      await q(`INSERT INTO booking_invitations(id,booking_id,technician_id,priority_order,status,invited_at,expires_at)
        VALUES ($1,$2,$3,$4,'pending',now(),now() + interval '30 minutes')`, [id, bookingId, technician.id, order]);
    });
    return id;
  }
  async function scenario() {
    const customer = await account(Role.CUSTOMER), technician = await account(Role.TECHNICIAN), bookingId = randomUUID();
    await seed(async (q) => {
      await q(`INSERT INTO bookings(id,customer_id,service_id,description,pricing_mode_snapshot,status,address_text_snapshot)
        VALUES ($1,$2,$3,'Máy không chạy','inspection_required','matching','12 Đường Bí Mật')`, [bookingId, customer.id, randomUUID()]);
    });
    return { customer, technician, bookingId, invitationId: await invite(bookingId, technician, 1) };
  }
  const set = (sql: string, params: unknown[]) => seed(async (q) => { await q(sql, params); });
  const end = (invitationId: string, status: string) => set('UPDATE booking_invitations SET status=$2, responded_at=now() WHERE id=$1', [invitationId, status]);
  const audits = async (invitationId: string): Promise<{ action: string; actor_user_id: string; after: Record<string, unknown> }[]> =>
    db.query('SELECT action, actor_user_id, after FROM audit_logs WHERE resource_id=$1 ORDER BY created_at', [invitationId]);
  const say = (conversationId: string, actor: Account) => chat.sendMessage(conversationId, actor, { content: 'Xác nhận lịch hẹn' });

  /** Neither endpoint answers, nothing is audited and no thread is opened. */
  async function refused(invitationId: string, actor: Account, status: number) {
    const before = (await audits(invitationId)).length;
    await expect(contacts.contact(invitationId, actor)).rejects.toMatchObject({ status });
    await expect(contacts.conversation(invitationId, actor)).rejects.toMatchObject({ status });
    expect(await audits(invitationId)).toHaveLength(before);
  }

  /** The thread stays readable, but neither side writes or calls in it. */
  async function closed(conversationId: string, people: Account[]) {
    for (const actor of people) {
      await expect(say(conversationId, actor)).rejects.toMatchObject({ status: 409 });
      expect(await chat.resolveCallPeer(conversationId, actor.id)).toBeNull();
      expect(await chat.canWrite(conversationId, actor.id)).toBe(false);
      expect((await chat.getConversation(conversationId, actor)).canSend).toBe(false);
      expect((await chat.listMyConversations(actor)).find((row) => row.id === conversationId)?.canSend).toBe(false);
    }
  }

  it('the invited technician gets the name and phone and a chat with that customer; no order, and the audit has no phone', async () => {
    const s = await scenario();
    expect(await contacts.contact(s.invitationId, s.technician)).toEqual({ customerName: 'Tài khoản thử', phone: s.customer.phone });
    const { conversationId } = await contacts.conversation(s.invitationId, s.technician);
    expect(await contacts.conversation(s.invitationId, s.technician)).toEqual({ conversationId });
    expect((await chat.participantIds(conversationId)).sort()).toEqual([s.customer.id, s.technician.id].sort());
    await say(conversationId, s.technician);
    await say(conversationId, s.customer);
    expect(await chat.resolveCallPeer(conversationId, s.technician.id)).toBe(s.customer.id);
    await expect(say(conversationId, await account(Role.TECHNICIAN))).rejects.toMatchObject({ status: 404 });

    expect(await db.query('SELECT id FROM service_orders WHERE booking_id=$1', [s.bookingId])).toEqual([]);
    expect(await db.query('SELECT b.status::text AS booking, i.status::text AS invitation FROM bookings b JOIN booking_invitations i ON i.booking_id=b.id WHERE b.id=$1', [s.bookingId]))
      .toEqual([{ booking: 'matching', invitation: 'pending' }]);
    const rows = await audits(s.invitationId);
    expect(rows.map((row) => row.action)).toEqual(['INVITATION_CONTACT_VIEW', 'INVITATION_CONVERSATION_OPEN', 'INVITATION_CONVERSATION_OPEN']);
    expect(rows[0]).toMatchObject({ actor_user_id: s.technician.id, after: { bookingId: s.bookingId, customerId: s.customer.id, hasPhone: true } });
    expect(JSON.stringify(rows)).not.toContain(s.customer.phone);
  });

  it('the invitation list announces the contact but never carries the phone or the address', async () => {
    const s = await scenario();
    const invitations = new InvitationsService(db.getRepository(BookingInvitation), db.getRepository(Booking), db, config, audit, chat);
    for (const value of ['true', 'false']) {
      flag = value;
      const list = await invitations.getMyInvitations(s.technician.id);
      expect(list).toHaveLength(1);
      expect(list[0]).toMatchObject({ id: s.invitationId, contactAvailable: value === 'true' });
      expect(JSON.stringify(list)).not.toContain(s.customer.phone);
      expect(JSON.stringify(list)).not.toContain('Đường Bí Mật');
    }
  });

  it('refuses another technician, the customer, an unknown invitation and a switched-off flag', async () => {
    const s = await scenario();
    await refused(s.invitationId, await account(Role.TECHNICIAN), 403);
    await refused(s.invitationId, s.customer, 403);
    await refused(randomUUID(), s.technician, 403);
    flag = 'false';
    await refused(s.invitationId, s.technician, 403);
    expect(await db.query('SELECT id FROM conversations WHERE booking_id=$1', [s.bookingId])).toEqual([]);
  });

  it('an expired, declined or cancelled invitation, or a booking no longer matching, closes the contact and the chat', async () => {
    const endings: ((s: Awaited<ReturnType<typeof scenario>>) => Promise<void>)[] = [
      // Still 'pending' in the table: only the clock has moved.
      (s) => set(`UPDATE booking_invitations SET expires_at=now() - interval '1 second' WHERE id=$1`, [s.invitationId]),
      (s) => end(s.invitationId, 'expired'),
      (s) => end(s.invitationId, 'declined'),
      (s) => end(s.invitationId, 'cancelled'),
      (s) => set(`UPDATE bookings SET status='cancelled' WHERE id=$1`, [s.bookingId]),
    ];
    for (const ending of endings) {
      const s = await scenario();
      const { conversationId } = await contacts.conversation(s.invitationId, s.technician);
      const { message } = await say(conversationId, s.technician);
      await ending(s);
      await refused(s.invitationId, s.technician, 409);
      await closed(conversationId, [s.technician, s.customer]);
      await expect(chat.editMessage(message.id, s.technician, { content: 'Sửa lại' })).rejects.toMatchObject({ status: 409 });
      expect((await chat.listMessages(conversationId, s.technician, {})).data).toHaveLength(1);
    }
  });

  it('a booking handed to the next technician, then assigned: only the assignee keeps the chat, as the order chat', async () => {
    const s = await scenario(), next = await account(Role.TECHNICIAN);
    const first = await contacts.conversation(s.invitationId, s.technician);
    await end(s.invitationId, 'declined');
    const nextInvitation = await invite(s.bookingId, next, 2);
    await refused(s.invitationId, s.technician, 409);
    await refused(nextInvitation, s.technician, 403);
    const second = await contacts.conversation(nextInvitation, next);
    expect(second.conversationId).not.toBe(first.conversationId);

    const orderId = randomUUID();
    await seed(async (q) => {
      await q(`UPDATE booking_invitations SET status='accepted', responded_at=now() WHERE id=$1`, [nextInvitation]);
      await q(`UPDATE bookings SET status='matched' WHERE id=$1`, [s.bookingId]);
      await q(`INSERT INTO service_orders(id,booking_id,code,status) VALUES ($1,$2,$3,'accepted')`, [orderId, s.bookingId, `FH-${orderId.slice(0, 8)}`]);
      await q('INSERT INTO technician_assignments(service_order_id,technician_id,is_active,assigned_at) VALUES ($1,$2,true,now())', [orderId, next.id]);
    });
    // Before the thread is linked to the order the assignment alone keeps it open.
    await say(second.conversationId, next);
    await chat.attachToServiceOrder(db.manager, s.bookingId, next.id, orderId);
    await say(second.conversationId, next);
    await say(second.conversationId, s.customer);
    await closed(first.conversationId, [s.technician, s.customer]);
    // The invitation is history now, for the winner too.
    await refused(nextInvitation, next, 409);
  });

  it('a technician invited again gets the same thread back, tied to the new invitation', async () => {
    const s = await scenario();
    const { conversationId } = await contacts.conversation(s.invitationId, s.technician);
    await end(s.invitationId, 'declined');
    await set(`UPDATE conversations SET status='read_only' WHERE id=$1`, [conversationId]);
    const again = await invite(s.bookingId, s.technician, 2);
    expect(await contacts.conversation(again, s.technician)).toEqual({ conversationId });
    await say(conversationId, s.technician);
    await end(again, 'declined');
    await closed(conversationId, [s.technician, s.customer]);
  });

  it('a decline in progress is waited for, and then refuses', async () => {
    const s = await scenario(), decliner = db.createQueryRunner();
    await decliner.connect();
    try {
      await decliner.startTransaction();
      await decliner.query('SELECT id FROM bookings WHERE id=$1 FOR UPDATE', [s.bookingId]);
      await decliner.query(`UPDATE booking_invitations SET status='declined' WHERE id=$1`, [s.invitationId]);
      const answer = contacts.contact(s.invitationId, s.technician).then(() => null, (error: unknown) => error);
      let waiting = 0;
      for (let i = 0; i < 100 && !waiting; i += 1) {
        [{ n: waiting }] = await admin.query(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=$1 AND wait_event_type='Lock'`, [database]);
        if (!waiting) await new Promise((done) => setTimeout(done, 50));
      }
      expect(waiting).toBe(1);
      await decliner.commitTransaction();
      expect(await answer).toMatchObject({ status: 409 });
      expect(await audits(s.invitationId)).toHaveLength(0);
    } finally {
      if (decliner.isTransactionActive) await decliner.rollbackTransaction();
      await decliner.release();
    }
  });

  it('without the audit row there is no phone: 503', async () => {
    const s = await scenario();
    await db.query(`ALTER TABLE audit_logs ADD CONSTRAINT ck_test_no_contact CHECK (action <> 'INVITATION_CONTACT_VIEW') NOT VALID`);
    try {
      const failure = await contacts.contact(s.invitationId, s.technician).then(() => null, (error: { getStatus(): number; getResponse(): unknown }) => error);
      expect(failure?.getStatus()).toBe(503);
      expect(JSON.stringify(failure?.getResponse())).not.toContain(s.customer.phone);
    } finally {
      await db.query('ALTER TABLE audit_logs DROP CONSTRAINT ck_test_no_contact');
    }
  });
});
