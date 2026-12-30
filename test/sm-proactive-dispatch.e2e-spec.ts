/**
 * R4.42 native two-connection PostgreSQL concurrency & locking E2E suite.
 * Runs automatically in CI `npm run test:e2e` against `postgres:16-alpine` using two
 * independent TypeORM DataSources (`dbA` and `dbB`) against an isolated private schema.
 * Never connects to shared/remote Supabase databases.
 */
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { Client } from 'pg';
import { DataSource, type EntityManager } from 'typeorm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { InvitationsService as InvitationsServiceType } from '../src/modules/bookings/invitations.service';
import type { ServiceManagerMatchingService as ServiceManagerMatchingServiceType } from '../src/modules/service-manager-matching/service-manager-matching.service';
import { AccountStatus, BookingStatus, InvitationStatus, Role, ServiceOrderStatus, ServicePricingMode, VerificationStatus } from '../src/shared/enums';
import { ErrorCodes } from '../src/shared/constants';

const runtimeRequire = createRequire(resolve('package.json'));
const schema = `r442_pg_${randomUUID().replace(/-/g, '')}`;

describe('R4.42 native two-connection PostgreSQL concurrency & VisitGroup races', () => {
  let adminClient: Client | undefined;
  let dbA: DataSource | undefined;
  let dbB: DataSource | undefined;

  let matchingA: ServiceManagerMatchingServiceType;
  let matchingB: ServiceManagerMatchingServiceType;
  let invitationsA: InvitationsServiceType;
  let invitationsB: InvitationsServiceType;
  let notificationsA: { createNotification: ReturnType<typeof vi.fn> };
  let notificationsB: { createNotification: ReturnType<typeof vi.fn> };

  let Entities: {
    User: any;
    ServiceCategory: any;
    Service: any;
    Address: any;
    TechnicianProfile: any;
    TechnicianSkill: any;
    TechnicianSchedule: any;
    Wallet: any;
    Booking: any;
    BookingInvitation: any;
    BookingInvitationGroup: any;
    ServiceOrder: any;
    VisitGroup: any;
    VisitGroupItem: any;
    AuditLog: any;
    Conversation: any;
  };
  let SM_PROACTIVE_INVITATION_ACTION: string;

  beforeAll(async () => {
    const isDisposableLocalOrCi =
      (process.env.DATABASE_HOST === '127.0.0.1' ||
        process.env.DATABASE_HOST === 'localhost' ||
        !process.env.DATABASE_HOST) &&
      process.env.DATABASE_SSL !== 'true';
    if (!isDisposableLocalOrCi) {
      throw new Error('Refusing R4.42 PG E2E outside disposable localhost/CI PostgreSQL');
    }
    if (['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY'].some(key => Boolean(process.env[key]))) {
      throw new Error('Refusing R4.42 PG E2E when external Supabase configuration is present');
    }

    const credentials = {
      host: process.env.DATABASE_HOST || '127.0.0.1',
      port: Number(process.env.DATABASE_PORT || 5432),
      user: process.env.DATABASE_USER || 'postgres',
      database: process.env.DATABASE_NAME || 'fixhome',
      password: process.env.DATABASE_PASSWORD || 'postgres',
    };

    adminClient = new Client(credentials);
    await adminClient.connect();
    await adminClient.query(`CREATE EXTENSION IF NOT EXISTS "uuid-ossp" WITH SCHEMA public;`);
    await adminClient.query(`CREATE SCHEMA "${schema}"`);

    const baseDataSourceOptions = {
      type: 'postgres' as const,
      host: credentials.host,
      port: credentials.port,
      username: credentials.user,
      password: credentials.password,
      database: credentials.database,
      schema,
      extra: { options: `-c search_path=${schema},public` },
      entities: [resolve('dist/**/*.entity.js')],
      migrations: [resolve('dist/database/migrations/*.js')],
      synchronize: false,
      logging: false,
    };

    dbA = new DataSource(baseDataSourceOptions);
    await dbA.initialize();
    // Private-schema E2E fixture excludes the four public-schema finance cutover migrations,
    // matching test/app.e2e-spec.ts and test/web-accept-isolated.e2e-spec.ts.
    dbA.migrations.splice(
      0,
      dbA.migrations.length,
      ...dbA.migrations.filter(
        m =>
          ![
            'VoucherFundingLedger1792994400001',
            'VoucherCampaignLifecycle1793116800000',
            'CashPaymentIntents1793293200000',
            'TechnicianResponsibility1793293200001',
          ].includes(m.name),
      ),
    );
    await dbA.runMigrations();
    expect(dbA.migrations.some(m => m.name === 'SmProactiveInvitationMarkers1797100000000')).toBe(true);
    await dbA.query(`UPDATE system_configs SET value = '0' WHERE key = 'auth.require_phone_verified'`);
    await dbA.query(`UPDATE system_configs SET value = '30' WHERE key = 'matching.invitation_ttl_minutes'`);

    const { seedRbac } = runtimeRequire('./dist/database/seeds/seed-rbac.js');
    await seedRbac(dbA);

    // Second completely independent PostgreSQL connection pool for true concurrent FOR UPDATE races.
    dbB = new DataSource({ ...baseDataSourceOptions, migrations: [] });
    await dbB.initialize();

    Entities = {
      User: runtimeRequire('./dist/modules/users/entities/user.entity.js').User,
      ServiceCategory: runtimeRequire('./dist/modules/categories/entities/category.entity.js').ServiceCategory,
      Service: runtimeRequire('./dist/modules/services/entities/service.entity.js').Service,
      Address: runtimeRequire('./dist/modules/users/entities/address.entity.js').Address,
      TechnicianProfile: runtimeRequire('./dist/modules/technicians/entities/technician-profile.entity.js').TechnicianProfile,
      TechnicianSkill: runtimeRequire('./dist/modules/technicians/entities/technician-skill.entity.js').TechnicianSkill,
      TechnicianSchedule: runtimeRequire('./dist/modules/technicians/entities/technician-schedule.entity.js').TechnicianSchedule,
      Wallet: runtimeRequire('./dist/modules/wallet/entities/wallet.entity.js').Wallet,
      Booking: runtimeRequire('./dist/modules/bookings/entities/booking.entity.js').Booking,
      BookingInvitation: runtimeRequire('./dist/modules/bookings/entities/booking-invitation.entity.js').BookingInvitation,
      BookingInvitationGroup: runtimeRequire('./dist/modules/bookings/entities/booking-invitation-group.entity.js').BookingInvitationGroup,
      ServiceOrder: runtimeRequire('./dist/modules/service-orders/entities/service-order.entity.js').ServiceOrder,
      VisitGroup: runtimeRequire('./dist/modules/visit-groups/entities/visit-group.entity.js').VisitGroup,
      VisitGroupItem: runtimeRequire('./dist/modules/visit-groups/entities/visit-group-item.entity.js').VisitGroupItem,
      AuditLog: runtimeRequire('./dist/modules/audit-log/entities/audit-log.entity.js').AuditLog,
      Conversation: runtimeRequire('./dist/modules/messaging/entities/conversation.entity.js').Conversation,
    };

    const { AuditLogService } = runtimeRequire('./dist/modules/audit-log/audit-log.service.js');
    const { InvitationsService } = runtimeRequire('./dist/modules/bookings/invitations.service.js');
    const { ensureBookingConversation } = runtimeRequire('./dist/modules/messaging/ensure-conversation.js');
    const smMatchingMod = runtimeRequire('./dist/modules/service-manager-matching/service-manager-matching.service.js');
    const { ServiceManagerMatchingService } = smMatchingMod;
    SM_PROACTIVE_INVITATION_ACTION = smMatchingMod.SM_PROACTIVE_INVITATION_ACTION;

    const makeConfig = () => ({
      getInt: async (key: string, fallback: number) =>
        key === 'auth.require_phone_verified' ? 0 : key === 'matching.invitation_ttl_minutes' ? 30 : fallback,
    });
    const makeMessaging = () => ({
      ensureConversation: (manager: EntityManager, booking: unknown, technicianId: string) =>
        ensureBookingConversation(manager, booking, technicianId),
      attachToServiceOrder: async (manager: EntityManager, bookingId: string, technicianId: string, serviceOrderId: string) => {
        await manager.query(
          'UPDATE conversations SET service_order_id = $1 WHERE booking_id = $2 AND technician_id = $3',
          [serviceOrderId, bookingId, technicianId],
        );
      },
    });

    notificationsA = { createNotification: vi.fn(async () => undefined) };
    notificationsB = { createNotification: vi.fn(async () => undefined) };

    const auditA = new AuditLogService(dbA.getRepository(Entities.AuditLog));
    const auditB = new AuditLogService(dbB.getRepository(Entities.AuditLog));

    invitationsA = new InvitationsService(
      dbA.getRepository(Entities.BookingInvitation),
      dbA.getRepository(Entities.Booking),
      dbA,
      makeConfig(),
      auditA,
      makeMessaging(),
      notificationsA,
    );
    invitationsB = new InvitationsService(
      dbB.getRepository(Entities.BookingInvitation),
      dbB.getRepository(Entities.Booking),
      dbB,
      makeConfig(),
      auditB,
      makeMessaging(),
      notificationsB,
    );

    matchingA = new ServiceManagerMatchingService(dbA, {} as never, makeConfig(), auditA, makeMessaging(), notificationsA);
    matchingB = new ServiceManagerMatchingService(dbB, {} as never, makeConfig(), auditB, makeMessaging(), notificationsB);
  }, 120000);

  afterAll(async () => {
    if (dbB?.isInitialized) await dbB.destroy();
    if (dbA?.isInitialized) await dbA.destroy();
    if (adminClient) {
      await adminClient.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => undefined);
      await adminClient.end().catch(() => undefined);
    }
  }, 60000);

  async function seedScenario(options: { withVisitGroup?: boolean; autoAcceptTech1?: boolean } = {}) {
    const db = dbA!;
    const userRepo = db.getRepository(Entities.User);
    const sm1 = await userRepo.save(userRepo.create({
      email: `sm1-${randomUUID()}@r442.invalid`,
      passwordHash: 'synthetic',
      fullName: 'Synthetic SM 1',
      role: Role.SERVICE_MANAGER,
      status: AccountStatus.ACTIVE,
      isActive: true,
    }));
    const sm2 = await userRepo.save(userRepo.create({
      email: `sm2-${randomUUID()}@r442.invalid`,
      passwordHash: 'synthetic',
      fullName: 'Synthetic SM 2',
      role: Role.SERVICE_MANAGER,
      status: AccountStatus.ACTIVE,
      isActive: true,
    }));
    const customer = await userRepo.save(userRepo.create({
      email: `cust-${randomUUID()}@r442.invalid`,
      passwordHash: 'synthetic',
      fullName: 'Synthetic Customer',
      role: Role.CUSTOMER,
      status: AccountStatus.ACTIVE,
      isActive: true,
    }));

    const category = await db.getRepository(Entities.ServiceCategory).save({
      name: 'Synthetic Category',
      code: `CAT-${randomUUID()}`,
      isActive: true,
    });
    const service1 = await db.getRepository(Entities.Service).save({
      name: 'Synthetic AC Repair',
      code: `SVC1-${randomUUID()}`,
      categoryId: category.id,
      isActive: true,
      pricingMode: ServicePricingMode.FIXED_PRICE,
      fixedPrice: 250000,
    });
    const service2 = await db.getRepository(Entities.Service).save({
      name: 'Synthetic Fridge Repair',
      code: `SVC2-${randomUUID()}`,
      categoryId: category.id,
      isActive: true,
      pricingMode: ServicePricingMode.FIXED_PRICE,
      fixedPrice: 300000,
    });

    const createTech = async (autoAccept: boolean) => {
      const tech = await userRepo.save(userRepo.create({
        email: `tech-${randomUUID()}@r442.invalid`,
        passwordHash: 'synthetic',
        fullName: 'Synthetic Tech',
        role: Role.TECHNICIAN,
        status: AccountStatus.ACTIVE,
        isActive: true,
      }));
      await db.getRepository(Entities.Address).save({
        userId: tech.id,
        line1: 'Synthetic Tech Work Address',
        province: 'Hà Nội',
        district: 'Ba Đình',
        isDefault: true,
        lat: 21.0285,
        lng: 105.8542,
      });
      const profile = await db.getRepository(Entities.TechnicianProfile).save({
        userId: tech.id,
        verificationStatus: VerificationStatus.VERIFIED,
        isAvailable: true,
        autoAcceptInvitations: autoAccept,
        serviceRadiusKm: 15,
      });
      for (const svc of [service1, service2]) {
        await db.getRepository(Entities.TechnicianSkill).save({
          technicianId: profile.id,
          serviceId: svc.id,
          isActive: true,
          verificationStatus: VerificationStatus.VERIFIED,
        });
      }
      for (let dayOfWeek = 0; dayOfWeek <= 6; dayOfWeek++) {
        await db.getRepository(Entities.TechnicianSchedule).save({
          technicianId: profile.id,
          dayOfWeek,
          startTime: '08:00',
          endTime: '22:00',
        });
      }
      await db.getRepository(Entities.Wallet).save({
        technicianId: tech.id,
        balance: 500000,
      });
      return { user: tech, profile };
    };

    const tech1 = await createTech(options.autoAcceptTech1 ?? false);
    const tech2 = await createTech(false);

    const custAddress = await db.getRepository(Entities.Address).save({
      userId: customer.id,
      line1: 'Synthetic Customer Address',
      province: 'Hà Nội',
      district: 'Ba Đình',
      lat: 21.029,
      lng: 105.855,
    });

    const preferredStartAt = new Date('2030-10-15T01:00:00Z');
    const preferredEndAt = new Date('2030-10-15T05:00:00Z');

    if (!options.withVisitGroup) {
      const booking = await db.getRepository(Entities.Booking).save({
        customerId: customer.id,
        serviceId: service1.id,
        addressId: custAddress.id,
        serviceNameSnapshot: service1.name,
        description: 'Synthetic solo request',
        status: BookingStatus.SUBMITTED,
        bookingMode: 'scheduled',
        slot: 'morning',
        latitudeSnapshot: 21.029,
        longitudeSnapshot: 105.855,
        preferredStartAt,
        preferredEndAt,
      });
      return { sm1, sm2, customer, tech1, tech2, booking, visitGroup: null, sibling: null };
    }

    const visitGroup = await db.getRepository(Entities.VisitGroup).save({
      customerId: customer.id,
      addressId: custAddress.id,
      status: 'submitted',
      bookingMode: 'scheduled',
      slot: 'morning',
      preferredStartAt,
      preferredEndAt,
    });
    const lead = await db.getRepository(Entities.Booking).save({
      customerId: customer.id,
      serviceId: service1.id,
      addressId: custAddress.id,
      visitGroupId: visitGroup.id,
      serviceNameSnapshot: service1.name,
      description: 'Synthetic group device 1',
      status: BookingStatus.SUBMITTED,
      bookingMode: 'scheduled',
      slot: 'morning',
      latitudeSnapshot: 21.029,
      longitudeSnapshot: 105.855,
      preferredStartAt,
      preferredEndAt,
    });
    const sibling = await db.getRepository(Entities.Booking).save({
      customerId: customer.id,
      serviceId: service2.id,
      addressId: custAddress.id,
      visitGroupId: visitGroup.id,
      serviceNameSnapshot: service2.name,
      description: 'Synthetic group device 2',
      status: BookingStatus.SUBMITTED,
      bookingMode: 'scheduled',
      slot: 'morning',
      latitudeSnapshot: 21.029,
      longitudeSnapshot: 105.855,
      preferredStartAt,
      preferredEndAt,
    });
    await db.getRepository(Entities.VisitGroupItem).save([
      { groupId: visitGroup.id, sequence: 1, bookingId: lead.id, serviceId: service1.id, deviceLabel: 'Máy 1' },
      { groupId: visitGroup.id, sequence: 2, bookingId: sibling.id, serviceId: service2.id, deviceLabel: 'Máy 2' },
    ]);
    return { sm1, sm2, customer, tech1, tech2, booking: lead, visitGroup, sibling };
  }

  it('(a) two concurrent SM sends with the SAME requestId across DataSource A & B replay idempotently without duplicate rows, audits, chats, or notices', async () => {
    const f = await seedScenario();
    notificationsA.createNotification.mockClear();
    notificationsB.createNotification.mockClear();
    const requestId = randomUUID();
    const dto = { technicianId: f.tech1.user.id, reason: 'Điều phối đồng thời cùng requestId', requestId };

    const [resA, resB] = await Promise.all([
      matchingA.createProactiveInvitation(f.sm1.id, f.booking.id, dto),
      matchingB.createProactiveInvitation(f.sm1.id, f.booking.id, dto),
    ]);

    expect(resA).toEqual(resB);
    expect(resA).toMatchObject({ invitationId: requestId, unitId: f.booking.id, status: InvitationStatus.PENDING, technicianId: f.tech1.user.id });

    expect(await dbA!.getRepository(Entities.BookingInvitation).countBy({ bookingId: f.booking.id })).toBe(1);
    expect(await dbA!.getRepository(Entities.BookingInvitationGroup).countBy({ bookingId: f.booking.id })).toBe(1);
    expect(await dbA!.getRepository(Entities.AuditLog).countBy({ action: SM_PROACTIVE_INVITATION_ACTION, resourceId: requestId })).toBe(1);
    expect(await dbA!.getRepository(Entities.Conversation).countBy({ bookingId: f.booking.id, technicianId: f.tech1.user.id })).toBe(1);
    expect(notificationsA.createNotification.mock.calls.length + notificationsB.createNotification.mock.calls.length).toBe(1);
  }, 30000);

  it('keeps exactly one owner when two different bookings concurrently use the same requestId', async () => {
    const a = await seedScenario();
    const b = await seedScenario();
    notificationsA.createNotification.mockClear();
    notificationsB.createNotification.mockClear();
    const requestId = randomUUID();
    const reason = 'Điều phối yêu cầu của khách';
    const [first, second] = await Promise.allSettled([
      matchingA.createProactiveInvitation(a.sm1.id, a.booking.id, { technicianId: a.tech1.user.id, requestId, reason }),
      matchingB.createProactiveInvitation(b.sm1.id, b.booking.id, { technicianId: b.tech1.user.id, requestId, reason }),
    ]);
    const [winner, loser] = first.status === 'fulfilled' ? [a, b] : [b, a];
    const success = first.status === 'fulfilled' ? first : second;
    const failure = first.status === 'fulfilled' ? second : first;
    expect(success).toMatchObject({
      status: 'fulfilled', value: { invitationId: requestId, unitId: winner.booking.id, technicianId: winner.tech1.user.id },
    });
    expect(failure).toMatchObject({ status: 'rejected', reason: { status: 409, response: { code: ErrorCodes.CONFLICT } } });
    const row = await dbA!.getRepository(Entities.BookingInvitation).findOneByOrFail({ id: requestId });
    expect(row).toMatchObject({ bookingId: winner.booking.id, technicianId: winner.tech1.user.id, manualAcceptOnly: true });
    expect(await dbA!.getRepository(Entities.BookingInvitationGroup).countBy({ id: row.groupId, bookingId: winner.booking.id })).toBe(1);
    expect(await dbA!.getRepository(Entities.BookingInvitationGroup).countBy({ bookingId: loser.booking.id })).toBe(0);
    expect((await dbA!.getRepository(Entities.Booking).findOneByOrFail({ id: loser.booking.id })).status).toBe(BookingStatus.SUBMITTED);
    expect(await dbA!.getRepository(Entities.AuditLog).countBy({ action: SM_PROACTIVE_INVITATION_ACTION, resourceId: requestId })).toBe(1);
    expect(await dbA!.getRepository(Entities.Conversation).countBy({ bookingId: loser.booking.id })).toBe(0);
    expect(notificationsA.createNotification.mock.calls.length + notificationsB.createNotification.mock.calls.length).toBe(1);
  }, 30000);

  it('(b) two concurrent SM sends with DIFFERENT requestIds across DataSource A & B serialize on FOR UPDATE so one wins and the other gets 409 Conflict', async () => {
    const f = await seedScenario();
    notificationsA.createNotification.mockClear();
    notificationsB.createNotification.mockClear();

    const outcomes = await Promise.allSettled([
      matchingA.createProactiveInvitation(f.sm1.id, f.booking.id, {
        technicianId: f.tech1.user.id,
        reason: 'SM 1 gửi yêu cầu điều phối',
        requestId: randomUUID(),
      }),
      matchingB.createProactiveInvitation(f.sm2.id, f.booking.id, {
        technicianId: f.tech2.user.id,
        reason: 'SM 2 gửi yêu cầu điều phối',
        requestId: randomUUID(),
      }),
    ]);

    const fulfilled = outcomes.filter(o => o.status === 'fulfilled');
    const rejected = outcomes.filter((o): o is PromiseRejectedResult => o.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason).toMatchObject({ status: 409, response: { code: ErrorCodes.CONFLICT } });

    const rows = await dbA!.getRepository(Entities.BookingInvitation).findBy({ bookingId: f.booking.id });
    expect(rows).toHaveLength(1);
    expect(rows[0].manualAcceptOnly).toBe(true);
    expect(rows[0].status).toBe(InvitationStatus.PENDING);
    expect(notificationsA.createNotification.mock.calls.length + notificationsB.createNotification.mock.calls.length).toBe(1);
  }, 30000);

  it('(c) manual_accept_only=true is excluded by real SQL autoAcceptPending and rejected by respond({auto:true}) under lock, while manual ACCEPT creates exactly one ServiceOrder', async () => {
    const f = await seedScenario({ autoAcceptTech1: true });
    const requestId = randomUUID();
    await matchingA.createProactiveInvitation(f.sm1.id, f.booking.id, {
      technicianId: f.tech1.user.id,
      reason: 'Thợ bật tự nhận việc vẫn phải tự xác nhận',
      requestId,
    });

    // Real SQL query `AND i.manual_accept_only IS FALSE` skips the manual invitation.
    expect(await invitationsB.autoAcceptPending(f.booking.id)).toBe(false);
    expect(await dbA!.getRepository(Entities.ServiceOrder).countBy({ bookingId: f.booking.id })).toBe(0);

    // Direct respond({ auto: true }) under lock is rejected with 409 CONFLICT.
    await expect(
      invitationsB.respond(requestId, 'ACCEPT', { id: f.tech1.user.id, role: Role.TECHNICIAN }, { auto: true }),
    ).rejects.toMatchObject({
      status: 409,
      response: { code: ErrorCodes.CONFLICT },
      message: 'This invitation requires the technician to respond manually',
    });
    expect(await dbA!.getRepository(Entities.ServiceOrder).countBy({ bookingId: f.booking.id })).toBe(0);

    // Explicit manual technician ACCEPT succeeds once and creates exactly 1 ServiceOrder.
    const accepted = await invitationsA.respond(requestId, 'ACCEPT', { id: f.tech1.user.id, role: Role.TECHNICIAN });
    expect(accepted.serviceOrder?.status).toBe(ServiceOrderStatus.ACCEPTED);
    expect(await dbA!.getRepository(Entities.ServiceOrder).countBy({ bookingId: f.booking.id })).toBe(1);
    const updatedBooking = await dbA!.getRepository(Entities.Booking).findOneByOrFail({ id: f.booking.id });
    expect(updatedBooking.status).toBe(BookingStatus.MATCHED);
  }, 30000);

  it('(d) concurrent customer shortlist vs SM takeover and tech ACCEPT vs SM takeover serialize cleanly on two PG connections with zero deadlocks or duplicate orders', async () => {
    // Race 1: Customer createShortlist (dbA) vs SM proactive dispatch (dbB).
    const f1 = await seedScenario();
    const race1 = await Promise.allSettled([
      invitationsA.createShortlist(f1.booking.id, [f1.tech2.user.id], { id: f1.customer.id, role: Role.CUSTOMER }),
      matchingB.createProactiveInvitation(f1.sm1.id, f1.booking.id, {
        technicianId: f1.tech1.user.id,
        reason: 'SM can thiệp song song với khách',
        requestId: randomUUID(),
      }),
    ]);
    // The SM always wins. Only a shortlist racing after takeover may be refused.
    expect(race1[1].status).toBe('fulfilled');
    if (race1[0].status === 'rejected') {
      expect(race1[0].reason).toMatchObject({ status: 409, response: { code: ErrorCodes.CONFLICT } });
    }
    const pendingRows1 = await dbA!.getRepository(Entities.BookingInvitation).findBy({
      bookingId: f1.booking.id,
      status: InvitationStatus.PENDING,
    });
    expect(pendingRows1).toHaveLength(1);
    expect(pendingRows1[0].manualAcceptOnly).toBe(true);

    // Race 2: Existing customer PENDING invitation — tech2 ACCEPT (dbA) vs SM takeover (dbB).
    const f2 = await seedScenario();
    const [custInvite] = await invitationsA.createShortlist(f2.booking.id, [f2.tech2.user.id], { id: f2.customer.id, role: Role.CUSTOMER });
    const [acceptOutcome, takeoverOutcome] = await Promise.allSettled([
      invitationsA.respond(custInvite.id, 'ACCEPT', { id: f2.tech2.user.id, role: Role.TECHNICIAN }),
      matchingB.createProactiveInvitation(f2.sm1.id, f2.booking.id, {
        technicianId: f2.tech1.user.id,
        reason: 'SM takeover cạnh tranh với thợ nhận đơn',
        requestId: randomUUID(),
      }),
    ]);
    expect([acceptOutcome.status, takeoverOutcome.status].sort()).toEqual(['fulfilled', 'rejected']);
    if (takeoverOutcome.status === 'rejected') {
      expect(takeoverOutcome.reason).toMatchObject({ status: 409, response: { code: ErrorCodes.CONFLICT } });
    }
    if (acceptOutcome.status === 'rejected') {
      expect(acceptOutcome.reason).toMatchObject({ status: 409, response: { code: ErrorCodes.INVITATION_ALREADY_TAKEN } });
    }
    if (acceptOutcome.status === 'fulfilled') {
      expect(await dbA!.getRepository(Entities.ServiceOrder).countBy({ bookingId: f2.booking.id })).toBe(1);
      expect(await dbA!.getRepository(Entities.BookingInvitation).countBy({ bookingId: f2.booking.id, manualAcceptOnly: true })).toBe(0);
    } else {
      expect(await dbA!.getRepository(Entities.ServiceOrder).countBy({ bookingId: f2.booking.id })).toBe(0);
      expect(await dbA!.getRepository(Entities.BookingInvitation).countBy({ bookingId: f2.booking.id, manualAcceptOnly: true, status: InvitationStatus.PENDING })).toBe(1);
    }
  }, 30000);

  it('(e) whole VisitGroup all-or-none under PG locks: rejects lone child, mirrors MATCHING across all siblings, creates all sibling orders on ACCEPT, and rejects if any sibling has an order', async () => {
    const f = await seedScenario({ withVisitGroup: true });
    const vgId = f.visitGroup!.id;
    const siblingId = f.sibling!.id;

    // Targeting a lone child booking ID is always rejected 409.
    await expect(
      matchingA.createProactiveInvitation(f.sm1.id, siblingId, {
        technicianId: f.tech1.user.id,
        reason: 'Không được mời riêng máy phụ',
        requestId: randomUUID(),
      }),
    ).rejects.toMatchObject({ status: 409, response: { code: ErrorCodes.CONFLICT } });

    // Whole VisitGroup proactive invite succeeds and mirrors MATCHING to lead + sibling.
    const reqId = randomUUID();
    const sent = await matchingA.createProactiveInvitation(f.sm1.id, vgId, {
      technicianId: f.tech1.user.id,
      reason: 'Điều phối toàn bộ nhóm thiết bị',
      requestId: reqId,
    });
    expect(sent).toMatchObject({ invitationId: reqId, unitId: vgId, status: InvitationStatus.PENDING });
    expect((await dbA!.getRepository(Entities.Booking).findOneByOrFail({ id: f.booking.id })).status).toBe(BookingStatus.MATCHING);
    expect((await dbA!.getRepository(Entities.Booking).findOneByOrFail({ id: siblingId })).status).toBe(BookingStatus.MATCHING);

    // Concurrent tech ACCEPT (dbA) vs second SM send (dbB): ACCEPT wins atomically across ALL siblings; SM2 gets 409.
    const [acceptRes, sm2Res] = await Promise.allSettled([
      invitationsA.respond(reqId, 'ACCEPT', { id: f.tech1.user.id, role: Role.TECHNICIAN }),
      matchingB.createProactiveInvitation(f.sm2.id, vgId, {
        technicianId: f.tech2.user.id,
        reason: 'SM khác cố gửi khi thợ đang nhận',
        requestId: randomUUID(),
      }),
    ]);
    expect(acceptRes.status).toBe('fulfilled');
    expect(sm2Res.status).toBe('rejected');
    expect((sm2Res as PromiseRejectedResult).reason).toMatchObject({ status: 409, response: { code: ErrorCodes.CONFLICT } });

    const leadOrders = await dbA!.getRepository(Entities.ServiceOrder).countBy({ bookingId: f.booking.id });
    const siblingOrders = await dbA!.getRepository(Entities.ServiceOrder).countBy({ bookingId: siblingId });
    expect(leadOrders).toBe(1);
    expect(siblingOrders).toBe(1);
    expect((await dbA!.getRepository(Entities.Booking).findOneByOrFail({ id: f.booking.id })).status).toBe(BookingStatus.MATCHED);
    expect((await dbA!.getRepository(Entities.Booking).findOneByOrFail({ id: siblingId })).status).toBe(BookingStatus.MATCHED);

    // Second VisitGroup where sibling already has a cancelled ServiceOrder -> rejected 409 with zero invitations created.
    const f2 = await seedScenario({ withVisitGroup: true });
    await dbA!.getRepository(Entities.ServiceOrder).save({
      bookingId: f2.sibling!.id,
      code: `FH-R442-${randomUUID().slice(0, 6)}`,
      status: ServiceOrderStatus.CANCELLED,
    });
    await expect(
      matchingA.createProactiveInvitation(f2.sm1.id, f2.visitGroup!.id, {
        technicianId: f2.tech1.user.id,
        reason: 'Nhóm có thiết bị phụ đã từng có đơn',
        requestId: randomUUID(),
      }),
    ).rejects.toMatchObject({ status: 409, response: { code: ErrorCodes.CONFLICT } });
    expect(await dbA!.getRepository(Entities.BookingInvitation).countBy({ bookingId: f2.booking.id })).toBe(0);
  }, 30000);

  it('FINAL F08: with phone verification required, the SM candidate list and the confirm step agree; requestId replays by booking', async () => {
    const f = await seedScenario();
    const userRepo = dbA!.getRepository(Entities.User);
    // The customer gate runs first under the strict rule; only the technician side is under test here.
    await userRepo.update({ id: f.customer.id }, { isPhoneVerified: true });
    await userRepo.update({ id: f.tech1.user.id }, { isPhoneVerified: true });
    await userRepo.update({ id: f.tech2.user.id }, { isPhoneVerified: false });
    const strictConfig = {
      getInt: async (key: string, fallback: number) =>
        key === 'auth.require_phone_verified' ? 1 : key === 'matching.invitation_ttl_minutes' ? 30 : key === 'matching.gps_fresh_minutes' ? 15 : fallback,
    };
    const { BookingsService } = runtimeRequire('./dist/modules/bookings/bookings.service.js');
    const bookings = Object.assign(Object.create(BookingsService.prototype), {
      bookingRepo: dbA!.getRepository(Entities.Booking),
      techProfileRepo: dbA!.getRepository(Entities.TechnicianProfile),
      addressRepo: dbA!.getRepository(Entities.Address),
      dataSource: dbA,
      configService: strictConfig,
    });
    const { AuditLogService } = runtimeRequire('./dist/modules/audit-log/audit-log.service.js');
    const { ServiceManagerMatchingService } = runtimeRequire('./dist/modules/service-manager-matching/service-manager-matching.service.js');
    const strict = new ServiceManagerMatchingService(
      dbA, bookings, strictConfig, new AuditLogService(dbA!.getRepository(Entities.AuditLog)),
      {
        ensureConversation: (manager: EntityManager, booking: unknown, technicianId: string) =>
          runtimeRequire('./dist/modules/messaging/ensure-conversation.js').ensureBookingConversation(manager, booking, technicianId),
        attachToServiceOrder: async () => undefined,
      },
      { createNotification: vi.fn(async () => undefined) },
    );

    const diagnostics = await strict.candidateDiagnostics(f.sm1.id, Role.SERVICE_MANAGER, f.booking.id);
    const offered = diagnostics.candidates.map((c: { userId: string }) => c.userId);
    expect(offered).toContain(f.tech1.user.id);
    expect(offered).not.toContain(f.tech2.user.id);

    // Every offered technician passes the confirm step; the one left out is refused there with the same rule.
    await expect(strict.createProactiveInvitation(f.sm1.id, f.booking.id, {
      technicianId: f.tech2.user.id, reason: 'KTV chưa xác thực số điện thoại', requestId: randomUUID(),
    })).rejects.toMatchObject({ response: { code: ErrorCodes.TECHNICIAN_NOT_ELIGIBLE } });
    const requestId = randomUUID();
    const dto = { technicianId: f.tech1.user.id, reason: 'KTV có trong danh sách ứng viên', requestId };
    const first = await strict.createProactiveInvitation(f.sm1.id, f.booking.id, dto);
    expect(first).toMatchObject({ invitationId: requestId, technicianId: f.tech1.user.id, status: InvitationStatus.PENDING });

    // The web re-checks "đang kiểm tra" by resending the same booking + requestId: no second row, same answer.
    const replay = await strict.createProactiveInvitation(f.sm1.id, f.booking.id, dto);
    expect(replay).toEqual(first);
    expect(await dbA!.getRepository(Entities.BookingInvitation).countBy({ bookingId: f.booking.id })).toBe(1);
    expect((await dbA!.getRepository(Entities.BookingInvitation).findOneByOrFail({ id: requestId })).manualAcceptOnly).toBe(true);
  }, 30000);

  it('L07(c): a visit group of several devices is one dispatch unit in the counts and in the queue total, bucket by bucket', async () => {
    const group = await seedScenario({ withVisitGroup: true });
    const solo = await seedScenario();
    const buckets = ['waiting', 'active_matching', 'exhausted', 'closed_other', 'overdue', 'high_risk', 'all'] as const;
    const agree = async (search: string) => {
      const counted = await matchingA.queueCounts(group.sm1.id, { search } as never);
      expect(counted.unit).toBe('dispatch_unit');
      for (const bucket of buckets) {
        const listed = await matchingA.queue(group.sm1.id, { search, bucket, page: 1, pageSize: 20 } as never);
        expect(listed.meta.total, bucket).toBe(counted.counts[bucket]);
      }
      return counted.counts;
    };
    // Two devices, one unit: found by the group id and by the lead booking id, waiting to be matched.
    expect(await agree(group.visitGroup!.id)).toMatchObject({ all: 1, waiting: 1, active_matching: 0, exhausted: 0, closed_other: 0, high_risk: 0 });
    expect(await agree(group.booking.id)).toMatchObject({ all: 1, waiting: 1 });
    expect((await agree(group.sibling!.id)).all).toBe(0);
    expect(await agree(solo.booking.id)).toMatchObject({ all: 1, waiting: 1 });
    // Once matching starts the devices move from submitted to matching (the group status is read from them): still one unit.
    await dbA!.query(`UPDATE bookings SET status = 'matching' WHERE visit_group_id = $1`, [group.visitGroup!.id]);
    expect(await agree(group.visitGroup!.id)).toMatchObject({ all: 1, waiting: 1, active_matching: 1 });
    // The overdue card is a work bucket: a unit past its window counts while it still waits, not once it is cancelled.
    await dbA!.query(`UPDATE bookings SET preferred_start_at = now() - interval '3 hours', preferred_end_at = now() - interval '1 hour' WHERE id = $1`, [solo.booking.id]);
    expect(await agree(solo.booking.id)).toMatchObject({ all: 1, waiting: 1, overdue: 1 });
    await dbA!.query(`UPDATE bookings SET status = 'cancelled' WHERE id = $1`, [solo.booking.id]);
    expect(await agree(solo.booking.id)).toMatchObject({ all: 1, waiting: 0, overdue: 0 });
    expect((await matchingA.queue(group.sm1.id, { search: solo.booking.id, overdue: true, bucket: 'all', page: 1, pageSize: 20 } as never)).meta.total).toBe(1);
    // Without booking:read_all the counts are refused, like the queue.
    await dbA!.query(`INSERT INTO user_scopes (user_id, permission_overrides) VALUES ($1, '{"booking:read_all": false}'::jsonb)
      ON CONFLICT (user_id) DO UPDATE SET permission_overrides = EXCLUDED.permission_overrides`, [solo.sm2.id]);
    await expect(matchingA.queueCounts(solo.sm2.id, {} as never)).rejects.toMatchObject({ response: { code: ErrorCodes.RBAC_FORBIDDEN } });
  }, 30000);
});
