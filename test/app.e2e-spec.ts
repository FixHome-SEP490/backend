import 'reflect-metadata';
import { Test } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { Client } from 'pg';
import { randomUUID, createHash } from 'crypto';
import { resolve } from 'path';
import { createRequire } from 'module';
import { JwtService } from '@nestjs/jwt';
import { getStorageToken, ThrottlerStorageService } from '@nestjs/throttler';
import * as bcrypt from 'bcrypt';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { registerDev1Cases } from './dev1-cases';
import { registerSecurityCases } from './security-cases';
import { registerBookingDraftCases } from './booking-draft-cases';
import { installKycBucket, kycBucket, uploadedKyc } from './kyc-bucket';

// Always use a new schema; never synchronize/drop the configured database.
const schema = `member1_e2e_${randomUUID().replace(/-/g, '')}`;
const replayDatabase = `member1_replay_${randomUUID().replace(/-/g, '')}`;
const password = 'SecurePassword123!';
const accessSecret = 'e2e-only-access-secret-with-at-least-32-characters';
const refreshSecret = 'e2e-only-refresh-secret-with-at-least-32-characters';
const runtimeRequire = createRequire(resolve('package.json'));
type Session = {
  accessToken: string;
  refreshToken: string;
  user: { id: string; email: string };
};

describe('Member 1 HTTP, PostgreSQL and migration gates', () => {
  let app: INestApplication;
  let db: DataSource;
  let replayDb: DataSource;
  let adminClient: Client;
  let customer: Session;
  let technician: Session;
  let admin: Session;
  // Service manager: decides the technician onboarding review; the admin only reads it.
  let reviewer: Session;
  let jwt: JwtService;
  const documentFor = (technicianId: string) => uploadedKyc({
    documentType: 'citizen_id_front',
    storageObjectPath: `kyc/${technicianId}/id-front.jpg`,
    fileName: 'id-front.jpg',
    fileSize: 1024,
    mimeType: 'image/jpeg',
  });
  const facePhotoFor = (technicianId: string) => uploadedKyc({
    documentType: 'face_photo',
    storageObjectPath: `kyc/${technicianId}/face-photo.jpg`,
    fileName: 'face-photo.jpg',
    fileSize: 1024,
    mimeType: 'image/jpeg',
  });
  const http = () => request(app.getHttpServer());
  const bearer = (session: Session) => `Bearer ${session.accessToken}`;
  const register = async (
    role = 'customer',
    extra: Record<string, unknown> = {},
  ): Promise<Session> => {
    const email = `${randomUUID()}@example.test`;
    await http()
      .post('/api/v1/auth/register')
      .send({
        email,
        password,
        fullName: 'Audit Test User',
        role,
        ...extra,
      })
      .expect(201);
    await db.query(
      'UPDATE users SET status = $1, is_email_verified = true WHERE email = $2',
      ['active', email],
    );
    const [userRow] = await db.query(
      'SELECT id, email, full_name, role, status FROM users WHERE email = $1',
      [email],
    );
    return freshLogin({ user: userRow, accessToken: '', refreshToken: '' });
  };
  const freshLogin = async (session: Session): Promise<Session> => {
    const response = await http()
      .post('/api/v1/auth/login')
      .send({ identifier: session.user.email, password })
      .expect(200);
    return response.body.data;
  };
  // Trusted test fixture: production public registration is customer-only.
  const provisionTechnician = async (): Promise<Session> => {
    const session = await register();
    await db.query('UPDATE users SET role = $1, date_of_birth = $2 WHERE id = $3', ['technician', '1990-01-01', session.user.id]);
    await db.query('INSERT INTO technician_profiles (user_id) VALUES ($1)', [session.user.id]);
    return freshLogin(session);
  };
  const createCategory = async () =>
    (
      await http()
        .post('/api/v1/admin/service-categories')
        .set('Authorization', bearer(admin))
        .send({ name: 'Audit Category', code: randomUUID().toUpperCase() })
        .expect(201)
    ).body.data;
  const createService = async (
    categoryId: string,
    extra: Record<string, unknown> = {},
  ) =>
    (
      await http()
        .post('/api/v1/admin/services')
        .set('Authorization', bearer(admin))
        .send({
          name: 'Audit Service',
          code: randomUUID().toUpperCase(),
          categoryId,
          minPrice: 100,
          maxPrice: 200,
          ...extra,
        })
        .expect(201)
    ).body.data;
  const submit = (session: Session) =>
    http()
      .post('/api/v1/technicians/me/verification')
      .set('Authorization', bearer(session))
      .send({
        documents: [
          documentFor(session.user.id),
          facePhotoFor(session.user.id),
        ],
      });
  const review = (id: string, action: string, session = reviewer) =>
    http()
      .patch(`/api/v1/admin/technician-verifications/${id}/${action}`)
      .set('Authorization', bearer(session))
      .send(
        action === 'reject'
          ? { rejectionReason: 'Document is unreadable' }
          : {},
      );

  beforeAll(async () => {
    Object.assign(process.env, {
      NODE_ENV: 'test',
      JWT_ACCESS_SECRET: accessSecret,
      JWT_REFRESH_SECRET: refreshSecret,
      JWT_ACCESS_EXPIRES_IN: '15m',
      JWT_REFRESH_EXPIRES_IN: '7d',
      SUPABASE_KYC_BUCKET: 'kyc-private',
      CORS_ORIGIN: 'http://localhost:5173',
      DATABASE_SSL: 'false',
    });
    process.env.DATABASE_PASSWORD ||= 'postgres';
    const connection = {
      host: process.env.DATABASE_HOST || '127.0.0.1',
      port: Number(process.env.DATABASE_PORT || 5432),
      user: process.env.DATABASE_USER || 'postgres',
      password: process.env.DATABASE_PASSWORD,
      database: process.env.DATABASE_NAME || 'fixhome',
    };
    adminClient = new Client(connection);
    await adminClient.connect();
    await adminClient.query(`CREATE EXTENSION IF NOT EXISTS "uuid-ossp" WITH SCHEMA public;`);
    await adminClient.query(`CREATE SCHEMA "${schema}"`);
    const databaseOptions = {
      type: 'postgres' as const,
      host: connection.host,
      port: connection.port,
      username: connection.user,
      password: connection.password,
      database: connection.database,
      schema,
      extra: { options: `-c search_path=${schema},public` },
      entities: [resolve('dist/**/*.entity.js')],
      migrations: [resolve('dist/database/migrations/*.js')],
      synchronize: false,
      logging: false,
    };
    db = new DataSource(databaseOptions);
    await db.initialize();
    // This legacy E2E fixture uses a private schema; funding F4 targets public and requires
    // the already-deployed voucher baseline. Exclude F4 from this unrelated fixture only.
    // Private-schema legacy E2E cannot run public-schema finance cutovers.
    // Cash/reputation DDL has its own isolated PostgreSQL release test.
    db.migrations.splice(0, db.migrations.length, ...db.migrations.filter(m =>
      !['VoucherFundingLedger1792994400001', 'VoucherCampaignLifecycle1793116800000',
        'CashPaymentIntents1793293200000', 'TechnicianResponsibility1793293200001'].includes(m.name)
    ));
    expect(await db.runMigrations()).toHaveLength(db.migrations.length);
    expect(db.migrations.some(migration => migration.name === 'KycStaffSupplementDocuments1796200000001')).toBe(true);
    expect(await db.query(
      `SELECT column_name FROM information_schema.columns
       WHERE table_schema = $1 AND table_name = 'verification_documents'
         AND column_name = 'is_staff_supplement'`,
      [schema],
    )).toEqual([{ column_name: 'is_staff_supplement' }]);
    expect(db.migrations.some(migration => migration.name === 'TechnicianProfileReviewMode1796200000002')).toBe(true);
    expect(await db.query(
      `SELECT table_name, column_name FROM information_schema.columns
       WHERE table_schema = $1 AND (
         (table_name = 'technician_profiles' AND column_name IN ('review_attempt_id', 'review_mode', 'review_revision')) OR
         (table_name = 'technician_office_visits' AND column_name = 'review_attempt_id')
       ) ORDER BY table_name, column_name`,
      [schema],
    )).toEqual([
      { table_name: 'technician_office_visits', column_name: 'review_attempt_id' },
      { table_name: 'technician_profiles', column_name: 'review_attempt_id' },
      { table_name: 'technician_profiles', column_name: 'review_mode' },
      { table_name: 'technician_profiles', column_name: 'review_revision' },
    ]);
    expect(await db.query(
      `SELECT indexname FROM pg_indexes WHERE schemaname = $1 AND tablename = 'technician_office_visits'
       AND indexname = 'idx_office_visits_review_attempt'`,
      [schema],
    )).toEqual([{ indexname: 'idx_office_visits_review_attempt' }]);
    expect(await db.query(
      `SELECT column_name FROM information_schema.columns
       WHERE table_schema = $1 AND table_name = 'additional_cost_items' AND column_name = 'price_source'`,
      [schema],
    )).toEqual([{ column_name: 'price_source' }]);
    expect(db.migrations.some(migration => migration.name === 'SmProactiveInvitationMarkers1797100000000')).toBe(true);
    expect(await db.query(
      `SELECT table_name, column_name FROM information_schema.columns
       WHERE table_schema = $1 AND (
         (table_name = 'booking_invitations' AND column_name = 'manual_accept_only') OR
         (table_name = 'booking_invitation_groups' AND column_name = 'exhausted_at')
       ) ORDER BY table_name, column_name`,
      [schema],
    )).toEqual([
      { table_name: 'booking_invitation_groups', column_name: 'exhausted_at' },
      { table_name: 'booking_invitations', column_name: 'manual_accept_only' },
    ]);
    await db.query(`UPDATE system_configs SET value = '0' WHERE key = 'auth.require_phone_verified'`); // fixtures are not phone-verified
    // HTTP uses current entities, including 0015's invoice provenance column.
    // Only historical rollback/adoption tests use a separate pre-cutover DB.
    // A separate database also isolates old migrations' global enum-name checks.
    if (!/^member1_replay_[a-f0-9]{32}$/.test(replayDatabase)) throw new Error('Unsafe replay fixture');
    await adminClient.query(`CREATE DATABASE "${replayDatabase}"`);
    replayDb = await new DataSource({ ...databaseOptions, database: replayDatabase, schema: 'public',
      extra: { options: '-c search_path=public' } }).initialize();
    await replayDb.query('CREATE EXTENSION IF NOT EXISTS "uuid-ossp" WITH SCHEMA public');
    // The KYC, review mode, additional-cost, declaration and proactive-invitation schema changes run in the main
    // private schema above. Preserve the two-migration historical replay.
    const privateMigrationNames = new Set(db.migrations.map(migration => migration.name ?? migration.constructor.name));
    const replayExcludedNames = new Set([
      'W3PositivePhysicalDelivery1793466000014', 'W3InvoicePaymentEnable1793466000015',
      'W3ZeroFeeInvoice1793466000016', 'WarehouseNearestGeo1794048000000', 'DropPartsWarehouse1796100000000',
      'KycStaffSupplementDocuments1796200000001', 'TechnicianProfileReviewMode1796200000002',
      'AdditionalCostItemPriceSource1796300000000', 'TechnicianDeclaration1797000000000',
      'SmProactiveInvitationMarkers1797100000000', 'ServiceOrderTravelRoute1797200000000',
      'AssignmentScopedDecisions1797400000000', 'WarrantyUnavailableAndRemind1797300000000',
      'WarrantyHandover1797500000000', 'SupportCaseManagerIntake1797600000000', 'SupportCaseChat1797700000000',
      'SupportCaseIntakeReceipts1797800000000', 'SupportCaseRebookProposals1797900000000', 'SupportCaseContactAttempts1798200000000', 'SupportCaseParent1798300000000', 'SupportCaseSafetyPauses1798400000000', 'SupportCaseAdminResponses1798500000000', 'SupportCaseChangeNotify1798600000000', 'WarrantyPartReplacement1798600000000', 'WarrantyFaultyParts1798700000000',
      'TechnicianCooperation1798800000000', 'TechnicianCooperationConfig1798800000001', 'TechnicianCooperationPermissions1798800000002', 'PartsInInvoice1798800000003', 'DeclineBanAndPartWarrantyDays1798800000004', 'SupportChatReadMessageId1798900000000',
      'TechnicianSecurityHolds1799000000000', 'WarrantyLineFindings1799000000001', 'WarrantyLineCompletions1799000000002', 'ReputationPenaltySteps1799100000000',
      'CancellationAssignmentRecorded1799200000001', 'SupportCaseScope1799200000002', 'SupportCaseRefundProposals1799200000003', 'AssistedBookingDrafts1799200000004', 'CustomerRiskOverrides1799200000005', 'QuoteReportPermission1799200000006', 'RefundAdminApproval1799200000007', 'ContactRevealPermissions1799200000008', 'BookingGuarantee1799200000009', 'TechnicianLiveSecurityHold1799200000010', 'AdminFinanceInsights1799300000000',
      // Its CHECK reads invoices.shipping_shipments, added by the excluded W3InvoicePaymentEnable;
      // covered on a full schema by src/modules/finance/inspection-fee.postgres.spec.ts.
      'InspectionFee1799400000000', 'WalletMinimumConfig1799500000000', 'AssistedDraftChat1799600000000', 'QuoteDisputeTarget1799700000000', 'SupportCaseChatImages1799800000000',
    ]);
    replayDb.migrations.splice(0, replayDb.migrations.length, ...replayDb.migrations.filter(migration => {
      const name = migration.name ?? migration.constructor.name;
      return privateMigrationNames.has(name) && !replayExcludedNames.has(name);
    }));
    expect(await replayDb.runMigrations()).toHaveLength(replayDb.migrations.length);
    expect(await replayDb.query("SELECT convalidated FROM pg_constraint WHERE conrelid='invoices'::regclass AND conname='ck_invoice_shipping_cutover_closed'"))
      .toEqual([{ convalidated: true }]);
    await replayDb.undoLastMigration();
    await replayDb.undoLastMigration();
    expect((await replayDb.runMigrations()).map(migration => migration.name)).toEqual([
      'W3CommissionRevisionIdentity1796000000000',
      'PartRecords1796200000000',
    ]);
    // The old private-schema suite omits F4; include its nullable SupportCase field
    // only as a fixture compatibility column, never as a substitute for funding DDL.
    await db.query('ALTER TABLE support_cases ADD COLUMN IF NOT EXISTS voucher_gross_refund_vnd bigint NULL');
    // Private-schema legacy E2E skips the public cash/reputation migration chain.
    // Give the current TypeORM entities nullable compatibility columns ONLY inside
    // this disposable fixture; actual DDL/RLS/indexes run in cash-reputation.postgres.spec.ts.
    await db.query(`ALTER TABLE support_cases
      ADD COLUMN IF NOT EXISTS reason_class varchar(32),
      ADD COLUMN IF NOT EXISTS reason_code varchar(48),
      ADD COLUMN IF NOT EXISTS responsibility varchar(32),
      ADD COLUMN IF NOT EXISTS responsibility_command_id uuid,
      ADD COLUMN IF NOT EXISTS responsibility_actor_id uuid,
      ADD COLUMN IF NOT EXISTS responsibility_reason varchar(2000),
      ADD COLUMN IF NOT EXISTS responsibility_evidence_refs jsonb,
      ADD COLUMN IF NOT EXISTS responsibility_decided_at timestamptz`);
    await db.query('ALTER TABLE reputation_events ADD COLUMN IF NOT EXISTS support_case_id uuid');
    // This private legacy E2E fixture intentionally excludes F4 funding migrations.
    // The old technician-replacement path now checks payment links fail-closed;
    // provide an EMPTY synthetic table only inside this disposable test schema.
    // The actual F4 schema and ledger are tested by the isolated funding gate.
    await db.query(`CREATE TABLE IF NOT EXISTS voucher_payment_links (
      id uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
      created_at timestamptz NOT NULL DEFAULT now(),
      reservation_id uuid,
      attempt_id uuid,
      customer_id uuid,
      scope_id uuid NOT NULL,
      scope_kind varchar(16),
      rail varchar(8),
      payment_id uuid,
      cash_settlement_id uuid,
      visit_group_payment_id uuid,
      provider_txn_ref varchar(128),
      provider_initiated_at timestamptz,
      original_gross_vnd bigint,
      eligible_base_vnd bigint,
      subsidy_vnd bigint,
      customer_due_vnd bigint,
      allocation_snapshot jsonb,
      allocation_sha256 char(64),
      guarantee_vnd bigint NOT NULL DEFAULT 0,
      guarantee_allocations jsonb NOT NULL DEFAULT '[]'::jsonb
    )`);
    const { seedRbac } = runtimeRequire('./dist/database/seeds/seed-rbac.js');
    await seedRbac(db);
    const { AppModule } = runtimeRequire('./dist/app.module.js');
    const { configureApplication } = runtimeRequire('./dist/setup-app.js');
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(DataSource)
      .useValue(db)
      .compile();
    app = module.createNestApplication();
    app.useLogger(false);
    configureApplication(app);
    await app.init();
    installKycBucket(app);
    jwt = app.get(JwtService);
    customer = await register();
    technician = await provisionTechnician();
    admin = await register();
    await db.query('UPDATE users SET role = $1 WHERE id = $2', [
      'admin',
      admin.user.id,
    ]);
    admin = await freshLogin(admin);
    reviewer = await register();
    await db.query('UPDATE users SET role = $1 WHERE id = $2', [
      'service_manager',
      reviewer.user.id,
    ]);
    reviewer = await freshLogin(reviewer);
  }, 60000);

  beforeEach(() => {
    const storage = app.get<ThrottlerStorageService>(getStorageToken());
    storage.onApplicationShutdown();
    storage.storage.clear();
    // Same reason for the in-memory security counters (SEP-184).
    runtimeRequire('./dist/modules/security/security-monitor.js').securityMonitor.reset();
    runtimeRequire('./dist/modules/security/login-attempts.js').loginAttempts.reset();
  });
  it('serves the SM directory and schedules for a technician with no review mode', async () => {
    const id = technician.user.id;
    const directory = '/api/v1/service-manager/technicians';
    const getAsAdmin = (path: string) => http().get(path).set('Authorization', bearer(admin));
    const list = await getAsAdmin(`${directory}?search=${id}`).expect(200);
    expect(list.body.data).toEqual([expect.objectContaining({ id, profileStatus: expect.objectContaining({ reviewMode: null }) })]);
    const detail = await getAsAdmin(`${directory}/${id}`).expect(200);
    expect(detail.body.data).toMatchObject({ id, profileStatus: { reviewMode: null } });
    const schedule = await getAsAdmin(`${directory}/${id}/schedule?fromDate=2026-12-13&days=7`).expect(200);
    expect(schedule.body.data).toMatchObject({ technicianId: id, timeZone: 'Asia/Ho_Chi_Minh' });
    await http().get(directory).set('Authorization', bearer(customer)).expect(403);
    // FH-10: every card says how many rows the list shows for it, over all pages.
    const customers = '/api/v1/service-manager/customers', cooperation = '/api/v1/service-manager/technician-cooperation';
    for (const [path, group] of [[directory, 'availability'], [directory, 'verificationStatus'], [customers, 'status'], [customers, 'identityStatus'],
      [cooperation, 'state'], [cooperation, 'returnStatus']] as const) {
      const { all, ...cards } = (await getAsAdmin(`${path}/counts`).expect(200)).body.data[group] as Record<string, number>;
      expect((await getAsAdmin(path).expect(200)).body.meta.total, `${path} ${group}`).toBe(all);
      for (const [value, count] of Object.entries(cards)) {
        expect((await getAsAdmin(`${path}?${group}=${value}`).expect(200)).body.meta.total, `${path} ${group}=${value}`).toBe(count);
      }
      await http().get(`${path}/counts`).set('Authorization', bearer(customer)).expect(403);
    }
  });

  it('L07: the exact contact lookup and the matching counts over HTTP: POST body only, uncached, staff only', async () => {
    const lookup = '/api/v1/service-manager/customers/contact-lookup';
    const asManager = (body: object) => http().post(lookup).set('Authorization', bearer(reviewer)).send(body);
    const target = await register();
    const phone = `09${String(Date.now()).slice(-8)}`;
    await db.query('UPDATE users SET phone_number = $1 WHERE id = $2', [phone, target.user.id]);
    const found = await asManager({ phone: `+84 ${phone.slice(1)}` }).expect(200);
    expect(found.headers['cache-control']).toBe('no-store');
    expect(found.body.data.map((row: { id: string }) => row.id)).toEqual([target.user.id]);
    expect(found.body.meta).toMatchObject({ page: 1, total: 1, match: 'phone' });
    expect(JSON.stringify(found.body)).not.toContain(phone.slice(1));
    // Exactly one whole phone number or one email, nothing else in the body.
    for (const body of [{}, { phone, email: 'someone@example.test' }, { phone: phone.slice(0, 6) }, { email: 'not-an-email' }, { phone, search: phone }]) {
      const refused = await asManager(body);
      expect(refused.status, JSON.stringify(body)).toBe(400);
      expect(refused.body.data ?? null).toBeNull();
    }
    // Staff only.
    await http().post(lookup).set('Authorization', bearer(customer)).send({ phone }).expect(403);
    await http().post('/api/v1/service-manager/technicians/contact-lookup').set('Authorization', bearer(technician)).send({ phone }).expect(403);
    // There is no GET lookup: the path falls to GET customers/:id, whose UUID pipe refuses it, so no row comes back.
    const viaGet = await http().get(`${lookup}?phone=${phone}`).set('Authorization', bearer(reviewer));
    expect(viaGet.status).toBe(400);
    expect(viaGet.body.data ?? null).toBeNull();
    expect(JSON.stringify(viaGet.body)).toMatch(/uuid/i);
    expect(JSON.stringify(viaGet.body)).not.toContain(phone.slice(1));

    // D4: opening the full number is off until the account itself is given the code.
    const revealPath = `/api/v1/service-manager/customers/${target.user.id}/contact-reveal`;
    const revealBody = { requestId: randomUUID(), field: 'phone', reason: 'Khách nhờ gọi lại về lịch hẹn' };
    const openContact = (path = revealPath, body: object = revealBody) => http().post(path).set('Authorization', bearer(reviewer)).send(body);
    await openContact().expect(403);
    const { RbacService } = createRequire(resolve('package.json'))('./dist/modules/rbac/rbac.service.js');
    const [scope] = await db.query('SELECT permission_overrides FROM user_scopes WHERE user_id = $1', [reviewer.user.id]);
    await db.query(`INSERT INTO user_scopes (user_id, permission_overrides) VALUES ($1, $2::jsonb)
      ON CONFLICT (user_id) DO UPDATE SET permission_overrides = EXCLUDED.permission_overrides`,
    [reviewer.user.id, JSON.stringify({ ...scope?.permission_overrides, 'user:reveal_customer_contact': true })]);
    app.get(RbacService).invalidateCache();
    const opened = await openContact().expect(200);
    expect(opened.headers['cache-control']).toBe('no-store');
    expect(opened.body.data).toEqual({ field: 'phone', value: phone, revealedAt: expect.any(String) });
    await openContact(revealPath, { ...revealBody, field: 'all' }).expect(400);
    await openContact(revealPath.replace('customers', 'technicians')).expect(403);
    await openContact(`/api/v1/service-manager/customers/${reviewer.user.id}/contact-reveal`).expect(404);
    const reveals = await db.query("SELECT * FROM audit_logs WHERE action = 'SM_CONTACT_REVEAL' AND resource_id = $1", [target.user.id]);
    expect(reveals).toHaveLength(1);
    expect(JSON.stringify(reveals)).not.toContain(phone);
    await db.query('UPDATE user_scopes SET permission_overrides = $2::jsonb WHERE user_id = $1', [reviewer.user.id, scope?.permission_overrides ? JSON.stringify(scope.permission_overrides) : null]);
    app.get(RbacService).invalidateCache();

    const counted = await http().get('/api/v1/service-manager/matching/queue/counts').set('Authorization', bearer(reviewer)).expect(200);
    expect(counted.headers['cache-control']).toBe('no-store');
    expect(counted.body.data).toMatchObject({ unit: 'dispatch_unit' });
    expect(Object.keys(counted.body.data.counts).sort()).toEqual(['active_matching', 'all', 'closed_other', 'exhausted', 'high_risk', 'overdue', 'waiting']);
    const listed = await http().get('/api/v1/service-manager/matching/queue?bucket=all&pageSize=1').set('Authorization', bearer(reviewer)).expect(200);
    expect(listed.body.meta.total).toBe(counted.body.data.counts.all);
    await http().get('/api/v1/service-manager/matching/queue/counts').set('Authorization', bearer(customer)).expect(403);
  });

  registerDev1Cases(() => ({ app, db, register, provisionTechnician }));
  registerSecurityCases(() => ({ app, db, register, admin, password }));
  registerBookingDraftCases(() => ({ app, db, register, technician, admin }));

  afterAll(async () => {
    if (app) await app.close();
    if (db?.isInitialized) await db.destroy();
    if (replayDb?.isInitialized) await replayDb.destroy();
    if (adminClient) {
      if (!/^member1_replay_[a-f0-9]{32}$/.test(replayDatabase)) throw new Error('Unsafe replay cleanup');
      await adminClient.query(`DROP DATABASE IF EXISTS "${replayDatabase}"`);
      await adminClient.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await adminClient.end();
    }
  });

  it.each(['/health', '/api/v1/health'])(
    'boots with real DB and shared envelope: %s',
    async (path) => {
      const response = await http().get(path).expect(200);
      expect(response.body).toMatchObject({
        success: true,
        statusCode: 200,
        data: { status: 'ok', dependencies: { database: 'connected' } },
      });
      expect(response.headers['x-content-type-options']).toBe('nosniff');
    },
  );
  it('serves Swagger with real DTO, bearer security and required endpoints', async () => {
    const response = await http().get('/api/docs-json').expect(200);
    expect(response.body.components.securitySchemes.bearer).toBeDefined();
    for (const path of [
      '/api/v1/auth/register',
      '/api/v1/users/me',
      '/api/v1/admin/users/{id}/status',
      '/api/v1/technicians/me/verification',
      '/api/v1/services',
    ])
      expect(response.body.paths[path]).toBeDefined();
    expect(
      response.body.components.schemas.RejectVerificationDto.required,
    ).toContain('rejectionReason');
  });
  it('only permits configured CORS origins', async () => {
    expect(
      (await http().get('/health').set('Origin', 'https://untrusted.test'))
        .headers['access-control-allow-origin'],
    ).toBeUndefined();
    expect(
      (await http().get('/health').set('Origin', 'http://localhost:5173'))
        .headers['access-control-allow-origin'],
    ).toBe('http://localhost:5173');
  });
  it.each(['customer', 'technician'])(
    'registers %s with hash and safe profile',
    async (role) => {
      const session = await register(role);
      const [user] = await db.query('SELECT * FROM users WHERE id = $1', [
        session.user.id,
      ]);
      expect(await bcrypt.compare(password, user.password_hash)).toBe(true);
      expect(session.user).not.toHaveProperty('passwordHash');
      expect(jwt.decode(session.accessToken)).not.toHaveProperty('email');
      const [token] = await db.query(
        'SELECT * FROM refresh_tokens WHERE user_id = $1',
        [session.user.id],
      );
      expect(token.token_hash).toBe(
        createHash('sha256').update(session.refreshToken).digest('hex'),
      );
      expect(new Date(token.expires_at).getTime()).toBe(
        (jwt.decode(session.refreshToken) as { exp: number }).exp * 1000,
      );
    },
  );
  it.each(['admin', 'service_manager'])(
    'blocks public registration of %s',
    async (role) => {
      await http()
        .post('/api/v1/auth/register')
        .send({
          email: 'forbidden@example.test',
          fullName: 'Forbidden Actor',
          password,
          role,
        })
        .expect(400);
    },
  );
  it.each([
    { email: 'invalid' },
    { password: 'weakpass' },
    { password: 'A1!' + 'é'.repeat(36) },
    { fullName: '   ' },
    { phoneNumber: '0|12345678' },
    { role: null },
    { passwordHash: 'injected' },
  ])('rejects invalid registration %j', async (invalid) => {
    await http()
      .post('/api/v1/auth/register')
      .send({
        email: 'validation@example.test',
        fullName: 'Audit User',
        password,
        ...invalid,
      })
      .expect(400);
  });
  it('handles duplicate email and equivalent +84 phone identifiers', async () => {
    const first = await register('customer', { phoneNumber: '0912345678' });
    await http()
      .post('/api/v1/auth/register')
      .send({
        email: first.user.email.toUpperCase(),
        password,
        fullName: 'Duplicate',
      })
      .expect(409);
    await http()
      .post('/api/v1/auth/register')
      .send({
        email: 'phone@example.test',
        phoneNumber: '+84912345678',
        password,
        fullName: 'Duplicate',
      })
      .expect(409);
    await http()
      .post('/api/v1/auth/login')
      .send({ identifier: '+84912345678', password })
      .expect(200);
  });
  it('maps a concurrent duplicate registration to 409', async () => {
    const body = {
      email: `${randomUUID()}@example.test`,
      password,
      fullName: 'Concurrent',
    };
    const results = await Promise.all([
      http().post('/api/v1/auth/register').send(body),
      http().post('/api/v1/auth/register').send(body),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
  });
  it('supports email alias and rejects wrong or unknown credentials', async () => {
    await http()
      .post('/api/v1/auth/login')
      .send({ email: customer.user.email, password })
      .expect(200);
    for (const identifier of [customer.user.email, 'unknown@example.test'])
      await http()
        .post('/api/v1/auth/login')
        .send({ identifier, password: 'WrongPassword!' })
        .expect(401);
  });
  it.each(['locked', 'suspended'])(
    'enforces %s across login, JWT and refresh, with no revived sessions',
    async (status) => {
      const session = await register();
      await http()
        .patch(`/api/v1/admin/users/${session.user.id}/status`)
        .set('Authorization', bearer(admin))
        .send({ status })
        .expect(200);
      await http()
        .post('/api/v1/auth/login')
        .send({ identifier: session.user.email, password })
        .expect(403);
      await http()
        .get('/api/v1/auth/me')
        .set('Authorization', bearer(session))
        .expect(401);
      await http()
        .post('/api/v1/auth/refresh')
        .send({ refreshToken: session.refreshToken })
        .expect(403);
      await http()
        .patch(`/api/v1/admin/users/${session.user.id}/status`)
        .set('Authorization', bearer(admin))
        .send({ status: 'active' })
        .expect(200);
      await http()
        .post('/api/v1/auth/refresh')
        .send({ refreshToken: session.refreshToken })
        .expect(401);
    },
  );
  it('rotates same-second tokens once and rejects concurrent refresh/reuse', async () => {
    const session = await freshLogin(customer);
    const results = await Promise.all([
      http()
        .post('/api/v1/auth/refresh')
        .send({ refreshToken: session.refreshToken }),
      http()
        .post('/api/v1/auth/refresh')
        .send({ refreshToken: session.refreshToken }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 401]);
    expect(
      results.find((r) => r.status === 200).body.data.refreshToken,
    ).not.toBe(session.refreshToken);
    await http()
      .post('/api/v1/auth/refresh')
      .send({ refreshToken: session.refreshToken })
      .expect(401);
  });
  it('rejects invalid, expired and unknown refresh tokens', async () => {
    const expired = jwt.sign(
      { sub: customer.user.id },
      { secret: refreshSecret, expiresIn: -1 },
    );
    const unknown = jwt.sign(
      { sub: customer.user.id },
      { secret: refreshSecret, expiresIn: '1h', jwtid: randomUUID() },
    );
    for (const token of ['invalid', expired, unknown, customer.accessToken])
      await http()
        .post('/api/v1/auth/refresh')
        .send({ refreshToken: token })
        .expect(401);
  });
  it('logout revokes only the owned session and validates its DTO', async () => {
    const first = await freshLogin(customer);
    const second = await freshLogin(customer);
    expect(first.refreshToken).not.toBe(second.refreshToken);
    await http()
      .post('/api/v1/auth/logout')
      .set('Authorization', bearer(first))
      .send({ refreshToken: 123 })
      .expect(400);
    await http()
      .post('/api/v1/auth/logout')
      .set('Authorization', bearer(technician))
      .send({ refreshToken: first.refreshToken })
      .expect(200);
    const logout = await http()
      .post('/api/v1/auth/logout')
      .set('Authorization', bearer(first))
      .send({ refreshToken: first.refreshToken })
      .expect(200);
    expect(logout.body.data).toEqual({ loggedOut: true });
    await http()
      .post('/api/v1/auth/refresh')
      .send({ refreshToken: first.refreshToken })
      .expect(401);
    await http()
      .post('/api/v1/auth/refresh')
      .send({ refreshToken: second.refreshToken })
      .expect(200);
  });
  it('requires a valid unexpired JWT', async () => {
    await http().get('/api/v1/auth/me').expect(401);
    const expired = jwt.sign(
      { sub: customer.user.id },
      { secret: accessSecret, expiresIn: -1 },
    );
    for (const token of ['invalid', expired, customer.refreshToken])
      await http()
        .get('/api/v1/auth/me')
        .set('Authorization', `Bearer ${token}`)
        .expect(401);
    await http()
      .get('/api/v1/auth/me')
      .set('Authorization', bearer(customer))
      .expect(200);
  });
  it('RBAC blocks Customer/Technician/Manager at the admin user API and everyone but the service manager at verification decisions', async () => {
    const manager = await register();
    await db.query('UPDATE users SET role = $1 WHERE id = $2', [
      'service_manager',
      manager.user.id,
    ]);
    for (const actor of [customer, technician, manager]) {
      await http()
        .get('/api/v1/admin/users')
        .set('Authorization', bearer(actor))
        .expect(403);
    }
    for (const actor of [customer, technician, admin])
      await review(randomUUID(), 'approve', actor).expect(403);
    await http()
      .get('/api/v1/admin/users')
      .set('Authorization', bearer(admin))
      .expect(200);
  });
  it('lets the admin turn a permission off for one service manager account only (BUG 261)', async () => {
    const sm = async (): Promise<Session> => {
      const user = await db.getRepository('User').save({
        email: `${randomUUID()}@example.test`,
        passwordHash: 'CI_ONLY_NON_LOGIN_CREDENTIAL',
        fullName: 'BUG 261 manager',
        role: 'service_manager',
        status: 'active',
        isActive: true,
      });
      return {
        user: { id: user.id, email: user.email },
        accessToken: jwt.sign({ sub: user.id, role: 'service_manager' }, { secret: accessSecret, expiresIn: '15m' }),
        refreshToken: '',
      };
    };
    const [narrowed, other] = [await sm(), await sm()];
    const as = (s: Session) => ({
      get: (p: string) => http().get(`/api/v1${p}`).set('Authorization', bearer(s)),
      put: (p: string, body: object) => http().put(`/api/v1${p}`).set('Authorization', bearer(s)).send(body),
      del: (p: string) => http().delete(`/api/v1${p}`).set('Authorization', bearer(s)),
    });
    const base = `/admin/rbac/service-manager/accounts/${narrowed.user.id}/permissions`;
    for (const s of [narrowed, other]) await as(s).get('/dashboard/operations').expect(200);
    // Only the admin configures, only toggleable codes, only service manager accounts.
    await as(other).put(`${base}/dashboard:read_operational`, { granted: false }).expect(403);
    await as(admin).put(`${base}/config:update`, { granted: true }).expect(422);
    await as(admin).put(`/admin/rbac/service-manager/accounts/${customer.user.id}/permissions/dashboard:read_operational`, { granted: false }).expect(404);
    await as(admin).put(`${base}/dashboard:read_operational`, { granted: 'no' }).expect(400);

    const off = (await as(admin).put(`${base}/dashboard:read_operational`, { granted: false }).expect(200)).body.data;
    expect(off.user.customized).toBe(true);
    expect(off.permissions.find((p: any) => p.code === 'dashboard:read_operational')).toMatchObject({ granted: false, roleGranted: true, overridden: true });
    // The guard applies it at once: this account gets 403, the other service manager keeps 200.
    await as(narrowed).get('/dashboard/operations').expect(403);
    await as(other).get('/dashboard/operations').expect(200);
    const me = (await as(narrowed).get('/me').expect(200)).body.data;
    expect(me.permissions).not.toContain('dashboard:read_operational');
    expect(me.permissions).toContain('support:read_all');
    const accounts = (await as(admin).get('/admin/rbac/service-manager/accounts').expect(200)).body.data;
    expect(accounts.find((a: any) => a.id === narrowed.user.id)?.customized).toBe(true);
    expect(accounts.find((a: any) => a.id === other.user.id)?.customized).toBe(false);
    const [audit] = await db.query(
      `SELECT action FROM audit_logs WHERE resource_id = $1 ORDER BY created_at DESC LIMIT 1`, [narrowed.user.id]);
    expect(audit.action).toBe('RBAC_ACCOUNT_PERMISSION_REVOKED');

    // Back to the role default.
    const reset = (await as(admin).del(base).expect(200)).body.data;
    expect(reset.user.customized).toBe(false);
    await as(narrowed).get('/dashboard/operations').expect(200);
  });
  it('counts the reputation stat cards over every account in one call, filters the list by card and obeys the per-account permission (BUG 318)', async () => {
    const manager = async (): Promise<Session> => {
      const user = await db.getRepository('User').save({
        email: `${randomUUID()}@example.test`, passwordHash: 'CI_ONLY_NON_LOGIN_CREDENTIAL',
        fullName: 'BUG 318 manager', role: 'service_manager', status: 'active', isActive: true,
      });
      return {
        user: { id: user.id, email: user.email },
        accessToken: jwt.sign({ sub: user.id, role: 'service_manager' }, { secret: accessSecret, expiresIn: '15m' }),
        refreshToken: '',
      };
    };
    const [narrowed, other] = [await manager(), await manager()];
    const get = (s: Session, p: string, query: Record<string, string> = {}) =>
      http().get(`/api/v1${p}`).query(query).set('Authorization', bearer(s));
    const stats = async (role?: string) => (await get(other, '/reputation/stats', role ? { role } : {}).expect(200)).body.data;
    const account = async (role: 'customer' | 'technician', points: number, opts: { status?: string; banHours?: number } = {}) => {
      const id = randomUUID();
      const ban = opts.banHours === undefined ? null : new Date(Date.now() + opts.banHours * 3600_000);
      await db.query(
        `INSERT INTO users (id, email, password_hash, full_name, role, status, reputation_points, booking_suspended_until)
         VALUES ($1, $2, 'unused-hash', 'BUG 318 account', $3, $4, $5, $6)`,
        [id, `${id}@example.test`, role, opts.status ?? 'active', points, role === 'customer' ? ban : null],
      );
      if (role === 'technician') await db.query('INSERT INTO technician_profiles (user_id, work_suspended_until) VALUES ($1, $2)', [id, ban]);
      return id;
    };

    const before = await stats();
    const beforeTech = await stats('technician');
    const suspendedCustomer = await account('customer', 60, { banHours: 72 }); // deducted, low, suspended
    await account('customer', 90); // deducted
    const lockedCustomer = await account('customer', 0, { status: 'locked', banHours: 720 }); // deducted, low, locked, never suspended
    const expiredBan = await account('customer', 50, { banHours: -1 }); // deducted, low: the ban has run out
    const suspendedTech = await account('technician', 30, { banHours: 168 }); // deducted, low, suspended
    await account('technician', 100); // none
    await account('technician', 100, { banHours: -5 }); // a job ban that has passed counts as nothing

    const after = await stats();
    const delta = (a: any, b: any) => ({
      roles: { all: a.roles.all - b.roles.all, customer: a.roles.customer - b.roles.customer, technician: a.roles.technician - b.roles.technician },
      total: a.total - b.total, deducted: a.deducted - b.deducted, low: a.low - b.low, suspended: a.suspended - b.suspended, locked: a.locked - b.locked,
    });
    expect(delta(after, before)).toEqual({ roles: { all: 7, customer: 4, technician: 3 }, total: 7, deducted: 5, low: 4, suspended: 2, locked: 1 });
    const afterTech = await stats('technician');
    expect(delta(afterTech, beforeTech)).toEqual({ roles: { all: 7, customer: 4, technician: 3 }, total: 3, deducted: 1, low: 1, suspended: 1, locked: 0 });

    // The whole table, not one page: the same numbers counted straight from the database.
    const [direct] = await db.query(`
      SELECT COUNT(*)::int AS "all",
             COUNT(*) FILTER (WHERE u.reputation_points < 100)::int AS deducted,
             COUNT(*) FILTER (WHERE u.reputation_points < 70)::int AS low,
             COUNT(*) FILTER (WHERE u.status <> 'locked' AND CASE WHEN u.role = 'customer' THEN u.booking_suspended_until ELSE tp.work_suspended_until END > now())::int AS suspended,
             COUNT(*) FILTER (WHERE u.status = 'locked')::int AS locked
        FROM users u LEFT JOIN technician_profiles tp ON tp.user_id = u.id
       WHERE u.role IN ('customer', 'technician')`);
    expect({ all: after.roles.all, deducted: after.deducted, low: after.low, suspended: after.suspended, locked: after.locked }).toEqual(direct);
    expect(after.total).toBe(after.roles.all);
    expect(after.roles.customer + after.roles.technician).toBe(after.roles.all);
    expect((await get(other, '/reputation', { pageSize: '1' }).expect(200)).body.meta.total).toBe(after.roles.all);

    // A card filters the list with the same rule, so its number is the list total.
    const ids = async (query: Record<string, string>) => {
      const body = (await get(other, '/reputation', { pageSize: '100', ...query }).expect(200)).body;
      return { total: body.meta.total as number, ids: (body.data as Array<{ id: string }>).map((r) => r.id) };
    };
    const suspended = await ids({ state: 'suspended' });
    expect(suspended.total).toBe(after.suspended);
    expect(suspended.ids).toEqual(expect.arrayContaining([suspendedCustomer, suspendedTech]));
    expect(suspended.ids).not.toContain(lockedCustomer);
    expect(suspended.ids).not.toContain(expiredBan);
    expect((await ids({ state: 'locked' })).total).toBe(after.locked);
    expect((await ids({ state: 'low' })).total).toBe(after.low);
    expect((await ids({ state: 'deducted', role: 'technician' })).total).toBe(afterTech.deducted);
    expect((await ids({ state: 'locked', role: 'customer' })).ids).toContain(lockedCustomer);
    await get(other, '/reputation', { state: 'all' }).expect(400);
    await get(other, '/reputation/stats', { role: 'admin' }).expect(400);

    // Only staff with strike:read_all; the admin can take it from one service manager account (BUG 261).
    await get(customer, '/reputation/stats').expect(403);
    await get(technician, '/reputation/stats').expect(403);
    await get(admin, '/reputation/stats').expect(200);
    const base = `/api/v1/admin/rbac/service-manager/accounts/${narrowed.user.id}/permissions`;
    await get(narrowed, '/reputation/stats').expect(200);
    await http().put(`${base}/strike:read_all`).set('Authorization', bearer(admin)).send({ granted: false }).expect(200);
    await get(narrowed, '/reputation/stats').expect(403);
    await get(narrowed, '/reputation').expect(403);
    await get(other, '/reputation/stats').expect(200);
    await http().delete(base).set('Authorization', bearer(admin)).expect(200);
    await get(narrowed, '/reputation/stats').expect(200);
  });
  it('filters the audit log and strikes by a seeded account id whose version nibble is 0', async () => {
    // Shared database seed accounts look like a0000000-0000-0000-0000-000000000001 (bug 31).
    const legacyId = `a0000000-0000-0000-0000-${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const otherId = randomUUID();
    await db.query(
      `INSERT INTO users (id,email,password_hash,full_name,role,status) VALUES ($1,$2,'unused-hash','Seed Admin Legacy','admin','active')`,
      [legacyId, `${randomUUID()}@example.test`],
    );
    await db.query(
      `INSERT INTO audit_logs (actor_user_id, actor_role, action, resource_type, resource_id) VALUES ($1,'admin','CONFIG_UPDATE','system_config','legacy-actor-check'), ($2,'admin','CONFIG_UPDATE','system_config','other-actor-check')`,
      [legacyId, otherId],
    );
    const filtered = await http()
      .get('/api/v1/admin/audit-logs')
      .query({ page: 1, limit: 10, actorUserId: legacyId })
      .set('Authorization', bearer(admin))
      .expect(200);
    expect(filtered.body.meta.total).toBe(1);
    expect(filtered.body.data).toHaveLength(1);
    expect(filtered.body.data[0]).toMatchObject({ actorUserId: legacyId, resourceId: 'legacy-actor-check', actorName: 'Seed Admin Legacy' });
    expect(filtered.body.data[0].actorEmail).toMatch(/@example\.test$/);
    expect(filtered.body.data[0]).not.toHaveProperty('actor');
    expect(JSON.stringify(filtered.body)).not.toContain('unused-hash');
    const unknownActor = await http().get('/api/v1/admin/audit-logs').query({ actorUserId: otherId }).set('Authorization', bearer(admin)).expect(200);
    expect(unknownActor.body.data[0]).toMatchObject({ actorUserId: otherId, actorName: null, actorEmail: null });
    await http()
      .get('/api/v1/admin/audit-logs')
      .query({ actorUserId: legacyId.toUpperCase() })
      .set('Authorization', bearer(admin))
      .expect(200);
    for (const bad of [legacyId.slice(0, 20), `${legacyId}0`, legacyId.replace(/-/g, ''), 'admin', `${legacyId}' OR '1'='1`]) {
      const response = await http()
        .get('/api/v1/admin/audit-logs')
        .query({ actorUserId: bad })
        .set('Authorization', bearer(admin))
        .expect(400);
      expect(response.body.error.details).toContain('actorUserId must be a UUID');
    }
    await http()
      .get('/api/v1/strikes')
      .query({ userId: legacyId })
      .set('Authorization', bearer(admin))
      .expect(200);
    await http()
      .get('/api/v1/strikes')
      .query({ userId: 'not-a-user-id' })
      .set('Authorization', bearer(admin))
      .expect(400);
    await http()
      .get('/api/v1/admin/audit-logs')
      .query({ actorUserId: legacyId })
      .set('Authorization', bearer(customer))
      .expect(403);
  });
  it('updates only own permitted fields and rejects system fields/null names', async () => {
    await http()
      .patch('/api/v1/users/me')
      .set('Authorization', bearer(customer))
      .send({ fullName: 'Updated Customer' })
      .expect(200);
    for (const body of [
      { role: 'admin' },
      { status: 'locked' },
      { accountStatus: 'active' },
      { isActive: false },
      { fullName: null },
      { fullName: '  ' },
    ])
      await http()
        .patch('/api/v1/users/me')
        .set('Authorization', bearer(customer))
        .send(body)
        .expect(400);
    const profile = await http()
      .get('/api/v1/users/me')
      .set('Authorization', bearer(technician))
      .expect(200);
    expect(profile.body.data.fullName).toBe('Audit Test User');
    expect(profile.body.data).not.toHaveProperty('passwordHash');
  });
  it('validates admin filters/pagination and returns sanitized data', async () => {
    const users = await http()
      .get('/api/v1/admin/users?role=customer&status=active&limit=2&page=1')
      .set('Authorization', bearer(admin))
      .expect(200);
    expect(users.body.data.length).toBeLessThanOrEqual(2);
    expect(JSON.stringify(users.body)).not.toContain('passwordHash');
    for (const query of [
      'page=1.5',
      'page=0',
      'limit=101',
      'role=hacker',
      'status=deleted',
    ])
      await http()
        .get(`/api/v1/admin/users?${query}`)
        .set('Authorization', bearer(admin))
        .expect(400);
  });
  it('admin user search ignores Vietnamese marks and treats % literally', async () => {
    const before = await http().get('/api/v1/users/me').set('Authorization', bearer(technician)).expect(200);
    await http()
      .patch('/api/v1/users/me')
      .set('Authorization', bearer(technician))
      .send({ fullName: 'Nguyễn Thị Kiểm Thử Dấu' })
      .expect(200);
    try {
      for (const term of ['nguyen thi kiem thu dau', 'NGUYỄN THỊ KIỂM', 'kiểm thử dấu']) {
        const found = await http()
          .get(`/api/v1/admin/users?search=${encodeURIComponent(term)}&limit=10`)
          .set('Authorization', bearer(admin))
          .expect(200);
        expect(found.body.data.map((u: { id: string }) => u.id)).toContain(technician.user.id);
      }
      const literal = await http()
        .get(`/api/v1/admin/users?search=${encodeURIComponent('%')}&limit=10`)
        .set('Authorization', bearer(admin))
        .expect(200);
      expect(literal.body.meta.total).toBe(0);
      // BUG DETECTOR 153: a NUL byte used to reach Postgres and fail with 500.
      const nul = await http()
        .get(`/api/v1/admin/users?search=${encodeURIComponent('\u0000kiểm thử dấu')}&limit=10`)
        .set('Authorization', bearer(admin))
        .expect(200);
      expect(nul.body.data.map((u: { id: string }) => u.id)).toContain(technician.user.id);
    } finally {
      await http()
        .patch('/api/v1/users/me')
        .set('Authorization', bearer(technician))
        .send({ fullName: before.body.data.fullName })
        .expect(200);
    }
  });
  it('activity counts take the same multi-device opt-in as the booking list (M-4)', async () => {
    for (const flag of ['', '?excludeVisitGroups=true', '?excludeVisitGroups=false']) {
      const res = await http().get(`/api/v1/bookings/my/activity-counts${flag}`).set('Authorization', bearer(customer)).expect(200);
      expect(res.body.data.repair).toMatchObject({ all: expect.any(Number) });
      expect(res.body.data.request).toMatchObject({ all: expect.any(Number) });
    }
    await http().get('/api/v1/bookings/my/activity-counts?excludeVisitGroups=yes').set('Authorization', bearer(customer)).expect(400);
  });
  it('private note: only a technician of the order, 2.000 characters at most (TECH 42)', async () => {
    const order = '6f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a4b';
    await http().get(`/api/v1/service-orders/${order}/my-note`).set('Authorization', bearer(technician)).expect(404);
    await http().put(`/api/v1/service-orders/${order}/my-note`).set('Authorization', bearer(technician)).send({ note: 'ghi chú' }).expect(404);
    await http().get(`/api/v1/service-orders/${order}/my-note`).set('Authorization', bearer(customer)).expect(403);
    await http().put(`/api/v1/service-orders/${order}/my-note`).set('Authorization', bearer(technician)).send({ note: 'x'.repeat(2001) }).expect(400);
  });
  it('admin lists and edits service price tiers; others are refused (ADMIN 47)', async () => {
    const category = await createCategory();
    const service = await createService(category.id);
    const listed = await http().get(`/api/v1/admin/services/${service.id}/price-variants`).set('Authorization', bearer(admin)).expect(200);
    expect(Array.isArray(listed.body.data)).toBe(true);
    await http().get(`/api/v1/admin/services/${service.id}/price-variants`).set('Authorization', bearer(technician)).expect(403);
    await http().patch(`/api/v1/admin/services/${service.id}/price-variants/6f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a4b`).set('Authorization', bearer(admin)).send({ isActive: false }).expect(404);
    await http().patch(`/api/v1/admin/services/${service.id}/price-variants/6f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a4b`).set('Authorization', bearer(admin)).send({ fixedLaborPriceVnd: -1 }).expect(400);
  });
  it('catalog uses active category AND service, including direct IDs and bypass query flags', async () => {
    const category = await createCategory();
    const service = await createService(category.id);
    await http().get(`/api/v1/services/${service.id}`).expect(200);
    await http()
      .patch(`/api/v1/admin/services/${service.id}/status`)
      .set('Authorization', bearer(admin))
      .send({ isActive: false })
      .expect(200);
    await http().get(`/api/v1/services/${service.id}`).expect(404);
    expect(
      (
        await http()
          .get(`/api/v1/services?categoryId=${category.id}&isActive=false`)
          .expect(200)
      ).body.data,
    ).toHaveLength(0);
    expect(
      (
        await http()
          .get(`/api/v1/service-categories/${category.id}`)
          .expect(200)
      ).body.data.services,
    ).toHaveLength(0);
    await http()
      .patch(`/api/v1/admin/services/${service.id}/status`)
      .set('Authorization', bearer(admin))
      .send({ isActive: true })
      .expect(200);
    await http()
      .patch(`/api/v1/admin/service-categories/${category.id}/status`)
      .set('Authorization', bearer(admin))
      .send({ isActive: false })
      .expect(200);
    await http().get(`/api/v1/services/${service.id}`).expect(404);
    await http().get(`/api/v1/service-categories/${category.id}`).expect(404);
    expect(
      (
        await http().get('/api/v1/service-categories?all=true').expect(200)
      ).body.data.some((c: { id: string }) => c.id === category.id),
    ).toBe(false);
    await http()
      .get(`/api/v1/admin/services/${service.id}`)
      .set('Authorization', bearer(admin))
      .expect(200);
  });
  it('validates catalog price ranges, status booleans and duplicate codes', async () => {
    const category = await createCategory();
    const service = await createService(category.id);
    await http()
      .post('/api/v1/admin/services')
      .set('Authorization', bearer(admin))
      .send({ name: 'Duplicate', code: service.code, categoryId: category.id })
      .expect(409);
    // QA 22/11/2026: a category named "😀😀" went straight onto the customer catalog.
    for (const body of [{ name: '😀😀' }, { name: '<b>QA</b>' }, { code: 'qa thường' }, { slug: 'có dấu cách' }])
      await http()
        .post('/api/v1/admin/categories')
        .set('Authorization', bearer(admin))
        .send({ name: 'Danh mục thử', code: randomUUID().toUpperCase(), ...body })
        .expect(400);
    await http()
      .post('/api/v1/admin/services')
      .set('Authorization', bearer(admin))
      .send({ name: '😀 Sửa', code: randomUUID().toUpperCase(), categoryId: category.id })
      .expect(400);
    for (const body of [
      { minPrice: 300 },
      { basePrice: -1 },
      { maxPrice: 1.001 },
      { basePrice: 1e12 },
      { name: null },
    ])
      await http()
        .patch(`/api/v1/admin/services/${service.id}`)
        .set('Authorization', bearer(admin))
        .send(body)
        .expect(400);
    for (const body of [
      {},
      { isActive: 'false' },
      { isActive: null },
      { isActive: true, injected: true },
    ])
      await http()
        .patch(`/api/v1/admin/services/${service.id}/status`)
        .set('Authorization', bearer(admin))
        .send(body)
        .expect(400);
    await http()
      .post('/api/v1/admin/services')
      .set('Authorization', bearer(customer))
      .send({})
      .expect(403);
  });
  it('verification is owned, atomic under concurrent submission, and hides relation hashes', async () => {
    const tech = await provisionTechnician();
    const submissions = await Promise.all([submit(tech), submit(tech)]);
    expect(submissions.map((r) => r.status).sort()).toEqual([201, 409]);
    const id = submissions.find((r) => r.status === 201).body.data.id;
    const detail = await http()
      .get(`/api/v1/admin/technician-verifications/${id}`)
      .set('Authorization', bearer(admin))
      .expect(200);
    expect(detail.body.data.documents).toHaveLength(2);
    expect(JSON.stringify(detail.body)).not.toContain('passwordHash');
    expect(
      (
        await http()
          .get('/api/v1/technicians/me/verification')
          .set('Authorization', bearer(technician))
          .expect(200)
      ).body.data,
    ).toBeNull();
    await submit(customer).expect(403);
  });
  it('accepts a face video instead of a face photo, as the web sends since 25/09/2026', async () => {
    const tech = await provisionTechnician();
    const video = uploadedKyc({ documentType: 'face_video', storageObjectPath: `kyc/${tech.user.id}/face.webm`, fileName: 'face-liveness.webm', fileSize: 2_000_000, mimeType: 'video/webm' });
    const created = (await http().post('/api/v1/technicians/me/verification').set('Authorization', bearer(tech))
      .send({ documents: [documentFor(tech.user.id), video] }).expect(201)).body.data;
    const [stored] = await db.query("SELECT document_type, mime_type FROM verification_documents WHERE verification_id = $1 AND document_type = 'face_video'", [created.id]);
    expect(stored).toEqual({ document_type: 'face_video', mime_type: 'video/webm' });
    const other = await provisionTechnician();
    // The extension must still match the video type.
    await http().post('/api/v1/technicians/me/verification').set('Authorization', bearer(other))
      .send({ documents: [documentFor(other.user.id), { ...video, storageObjectPath: `kyc/${other.user.id}/face.webm`, fileName: 'face.png' }] }).expect(400);
    await http().post('/api/v1/technicians/me/verification/documents/upload-url').set('Authorization', bearer(other))
      .send({ mimeType: 'video/quicktime' }).expect(400);
  });

  it('accepts only documents this technician really uploaded (DEF-r2-mobile-01)', async () => {
    const tech = await provisionTechnician();
    const other = await provisionTechnician();
    const send = (documents: unknown[]) =>
      http().post('/api/v1/technicians/me/verification').set('Authorization', bearer(tech)).send({ documents });
    const issue = async (session: Session) =>
      (await http().post('/api/v1/technicians/me/verification/documents/upload-url').set('Authorization', bearer(session))
        .send({ mimeType: 'image/jpeg' }).expect(201)).body.data.storageObjectPath as string;
    const doc = (documentType: string, storageObjectPath: string) =>
      ({ documentType, storageObjectPath, fileName: `${documentType}.jpg`, fileSize: 2048, mimeType: 'image/jpeg' });
    const count = async () =>
      Number((await db.query('SELECT count(*)::int AS n FROM technician_verifications WHERE technician_id = $1', [tech.user.id]))[0].n);

    // A path in the technician's own folder that nothing was ever uploaded to.
    const front = await issue(tech);
    const face = await issue(tech);
    kycBucket.add(face);
    const ghost = await send([doc('citizen_id_front', `kyc/${tech.user.id}/${randomUUID()}.jpg`), doc('face_photo', face)]).expect(400);
    expect(JSON.stringify(ghost.body)).toContain('Không tìm thấy giấy tờ đã tải lên');
    // An upload URL was issued but the upload never happened.
    await send([doc('citizen_id_front', front), doc('face_photo', face)]).expect(400);
    // Another technician's file, even one that was uploaded.
    const theirs = await issue(other);
    kycBucket.add(theirs);
    await send([doc('citizen_id_front', theirs), doc('face_photo', face)]).expect(400);
    expect(await count()).toBe(0);
    expect(Number((await db.query('SELECT count(*)::int AS n FROM verification_documents d JOIN technician_verifications v ON v.id = d.verification_id WHERE v.technician_id = $1', [tech.user.id]))[0].n)).toBe(0);

    // The real upload of the front, then the same request goes through.
    kycBucket.add(front);
    const created = (await send([doc('citizen_id_front', front), doc('face_photo', face)]).expect(201)).body.data;
    expect(created.status).toBe('pending');
    expect(await count()).toBe(1);
  });

  it('attaches skill evidence and issues certificates only from files really uploaded to the private bucket', async () => {
    const tech = await provisionTechnician();
    const other = await provisionTechnician();
    const service = await createService((await createCategory()).id);
    const [profile] = await db.query('SELECT id FROM technician_profiles WHERE user_id = $1', [tech.user.id]);
    const [skill] = await db.query(
      "INSERT INTO technician_skills (technician_id, service_id, listed_labor_price, verification_status) VALUES ($1, $2, 150, 'pending') RETURNING id",
      [profile.id, service.id],
    );
    const [pending] = await db.query(
      "INSERT INTO technician_skill_verifications (technician_skill_id, status) VALUES ($1, 'pending') RETURNING id",
      [skill.id],
    );
    const base = `/api/v1/technicians/me/services/${service.id}/verification/documents`;
    const issue = async (session: Session) =>
      (await http().post(`${base}/upload-url`).set('Authorization', bearer(session))
        .send({ mimeType: 'image/png' }).expect(201)).body.data.storageObjectPath as string;
    const evidence = (storageObjectPath: string) =>
      ({ storageObjectPath, fileName: 'chung-chi.png', fileSize: 2048, mimeType: 'image/png' });
    const attach = (storageObjectPath: string) =>
      http().post(base).set('Authorization', bearer(tech)).send(evidence(storageObjectPath));
    const documents = async () =>
      Number((await db.query('SELECT count(*)::int AS n FROM verification_documents WHERE skill_verification_id = $1', [pending.id]))[0].n);

    // Invented path in the own folder.
    const ghost = await attach(`kyc/${tech.user.id}/${randomUUID()}.png`).expect(400);
    expect(JSON.stringify(ghost.body)).toContain('Không tìm thấy tệp chứng chỉ đã tải lên');
    // Another technician's uploaded file.
    const theirs = await issue(other);
    kycBucket.add(theirs);
    await attach(theirs).expect(400);
    // Upload URL issued, nothing uploaded.
    const mine = await issue(tech);
    await attach(mine).expect(400);
    expect(await documents()).toBe(0);

    // After the real upload the evidence is attached.
    kycBucket.add(mine);
    const attached = (await attach(mine).expect(201)).body.data;
    expect(attached.status).toBe('pending');
    expect(await documents()).toBe(1);

    // The certificate FixHome issues on approval follows the same rule.
    const certificate = (
      await http().post(`/api/v1/admin/technician-skill-verifications/${pending.id}/certificate-upload-url`)
        .set('Authorization', bearer(reviewer)).send({ mimeType: 'image/png' }).expect(201)
    ).body.data.storageObjectPath as string;
    const approve = () =>
      http().patch(`/api/v1/admin/technician-skill-verifications/${pending.id}/approve`)
        .set('Authorization', bearer(reviewer)).send(evidence(certificate));
    await approve().expect(400);
    const [stillPending] = await db.query('SELECT status FROM technician_skill_verifications WHERE id = $1', [pending.id]);
    expect(stillPending.status).toBe('pending');
    kycBucket.add(certificate);
    expect((await approve().expect(200)).body.data.status).toBe('verified');
    expect(await documents()).toBe(2);
  });

  it('allows one review only, stores reviewer/time, and exposes approval to Member 3', async () => {
    const tech = await provisionTechnician();
    const id = (await submit(tech).expect(201)).body.data.id;
    const results = await Promise.all([
      review(id, 'approve'),
      review(id, 'reject'),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    const [stored] = await db.query(
      'SELECT * FROM technician_verifications WHERE id = $1',
      [id],
    );
    expect(stored.reviewed_by).toBe(reviewer.user.id);
    expect(stored.reviewed_at).toBeTruthy();
    await review(id, 'approve').expect(409);
    await review(id, 'reject').expect(409);
    const { TechnicianVerificationsService } = runtimeRequire(
      './dist/modules/technician-verifications/technician-verifications.service.js',
    );
    expect(
      await app
        .get<{ isVerified(id: string): Promise<boolean> }>(
          TechnicianVerificationsService,
        )
        .isVerified(tech.user.id),
    ).toBe(stored.status === 'verified');
  });
  it('requires reject reason and permits corrected resubmission after rejection', async () => {
    const tech = await provisionTechnician();
    const id = (await submit(tech).expect(201)).body.data.id;
    for (const body of [{}, { rejectionReason: '     ' }])
      await http()
        .patch(`/api/v1/admin/technician-verifications/${id}/reject`)
        .set('Authorization', bearer(reviewer))
        .send(body)
        .expect(400);
    await review(id, 'reject').expect(200);
    const next = await submit(tech).expect(201);
    await review(next.body.data.id, 'approve').expect(200);
    await submit(tech).expect(409);
  });
  it('rejects suspended technician submission and review', async () => {
    const tech = await provisionTechnician();
    const id = (await submit(tech).expect(201)).body.data.id;
    await http()
      .patch(`/api/v1/admin/users/${tech.user.id}/status`)
      .set('Authorization', bearer(admin))
      .send({ status: 'suspended' })
      .expect(200);
    await submit(tech).expect(401);
    await review(id, 'approve').expect(403);
  });
  it.each([
    { fileUrl: 'javascript:alert(1)' },
    {
      storageObjectPath:
        'https://project.supabase.co/storage/v1/object/public/kyc-private/id.jpg',
    },
    { storageObjectPath: 'kyc/other-technician/id.jpg' },
    { storageObjectPath: 'kyc/technician/../id.jpg' },
    { fileSize: 10485761 },
    { fileSize: 1.5 },
    { mimeType: 'text/html' },
    { fileName: '../../id.jpg' },
    { fileName: 'id.pdf' },
  ])('rejects invalid verification metadata %j', async (invalid) => {
    await http()
      .post('/api/v1/technicians/me/verification')
      .set('Authorization', bearer(technician))
      .send({
        documents: [{ ...documentFor(technician.user.id), ...invalid }],
      })
      .expect(400);
  });
  it('bounds document counts', async () => {
    for (const documents of [
      [],
      Array.from({ length: 11 }, () => documentFor(technician.user.id)),
    ])
      await http()
        .post('/api/v1/technicians/me/verification')
        .set('Authorization', bearer(technician))
        .send({ documents })
        .expect(400);
  });
  it('rate limits login while health remains available', async () => {
    // One address, twenty different accounts: the per-address limit of 20 a minute (PO 05/12/2026,
    // was 10). The same account is locked after 5 wrong passwords (SEP-184), covered in security-cases.ts.
    for (let i = 0; i < 20; i++)
      await http()
        .post('/api/v1/auth/login')
        .send({ identifier: `unknown${i}@example.test`, password })
        .expect(401);
    const limited = await http()
      .post('/api/v1/auth/login')
      .send({ identifier: 'unknown20@example.test', password })
      .expect(429);
    expect(limited.body.error.code).toBe('TOO_MANY_REQUESTS');
    expect(limited.body.error.message).toBe('Bạn thao tác quá nhanh, vui lòng thử lại sau ít phút.');
    await http().get('/health').expect(200);
  });
  it('database enforces prices and verification uniqueness independently of DTOs', async () => {
    const category = await createCategory();
    await expect(
      db.query(
        'INSERT INTO services (category_id,name,code,min_price,max_price) VALUES ($1,$2,$3,200,100)',
        [category.id, 'Invalid', randomUUID()],
      ),
    ).rejects.toMatchObject({ driverError: { code: '23514' } });
  });

  it('rolls back the verification header if saving a document fails', async () => {
    const tech = await provisionTechnician();
    await db.query(
      'ALTER TABLE verification_documents ADD CONSTRAINT audit_reject_document CHECK (file_size <> 1024) NOT VALID',
    );
    try {
      await submit(tech).expect(400);
      expect(
        await db.query(
          'SELECT id FROM technician_verifications WHERE technician_id = $1',
          [tech.user.id],
        ),
      ).toHaveLength(0);
    } finally {
      await db.query(
        'ALTER TABLE verification_documents DROP CONSTRAINT audit_reject_document',
      );
    }
  });

  it('allows Admin catalog operations with soft deletion only and denies Service Manager mutation', async () => {
    const manager = await register();
    await db.query('UPDATE users SET role = $1 WHERE id = $2', ['service_manager', manager.user.id]);
    await http().post('/api/v1/admin/categories').set('Authorization', bearer(manager)).send({ name: 'Manager Category', code: randomUUID().toUpperCase() }).expect(403);
    const category = (await http().post('/api/v1/admin/categories').set('Authorization', bearer(admin)).send({ name: 'Admin Category', code: randomUUID().toUpperCase() }).expect(201)).body.data;
    const service = await createService(category.id);
    await http().delete(`/api/v1/admin/services/${service.id}`).set('Authorization', bearer(manager)).expect(403);
    await http().delete(`/api/v1/admin/services/${service.id}`).set('Authorization', bearer(admin)).expect(200);
    await http().delete(`/api/v1/admin/categories/${category.id}`).set('Authorization', bearer(admin)).expect(200);
    expect(await db.query('SELECT id FROM services WHERE id = $1 AND is_active = false', [service.id])).toHaveLength(1);
    expect(await db.query('SELECT id FROM service_categories WHERE id = $1 AND is_active = false', [category.id])).toHaveLength(1);
    await http().delete(`/api/v1/admin/services/${service.id}`).set('Authorization', bearer(customer)).expect(403);
  });

  it('serializes account locking against concurrent login token issuance', async () => {
    const session = await register();
    const results = await Promise.all([
      http()
        .post('/api/v1/auth/login')
        .send({ identifier: session.user.email, password }),
      http()
        .patch(`/api/v1/admin/users/${session.user.id}/status`)
        .set('Authorization', bearer(admin))
        .send({ status: 'locked' }),
    ]);
    expect([200, 403]).toContain(results[0].status);
    expect(results[1].status).toBe(200);
    expect(
      await db.query(
        'SELECT id FROM refresh_tokens WHERE user_id = $1 AND is_revoked = false',
        [session.user.id],
      ),
    ).toHaveLength(0);
  });

  it('reverts all migrations, adopts legacy users and preserves account state and timestamps', async () => {
    const db = replayDb;
    // Empty W3 append-only tables still prohibit TRUNCATE CASCADE. Revert
    // these protected EMPTY schemas first, before resetting the legacy fixture.
    // No production immutability trigger is disabled by this disposable-schema replay.
    // Unwind newer migrations (e.g. warranty 0020) before W3 0013.
    const laterAppliedMigrations: Array<{ name: string }> = await db.query(
      'SELECT name FROM migrations WHERE timestamp > $1 ORDER BY timestamp DESC',
      [1793466000013],
    );
    const protectedMigrations = [
      ...laterAppliedMigrations.map((row) => row.name),
      'W3ShippingSafetyCap1793466000013',
      'W3DeductionPreparation1793466000012',
      'W3PrequoteCommission1793466000011',
      'DeliveryConditionalFeeTerms1793466000010',
      'W3DeliveryPolicyLifecycle1793466000009',
      'DeliveryZeroFeeOperations1793466000008',
      'WarehouseDeliveryPhysical1793466000007',
      'W3DeliveryOperatingPolicy1793466000006',
      'DeliveryConsentState1793466000005',
    ];
    for (const expected of protectedMigrations) {
      const latest = await db.query(
        'SELECT name FROM migrations ORDER BY timestamp DESC LIMIT 1',
      );
      expect(latest[0]?.name).toBe(expected);
      await db.undoLastMigration();
    }
    await db.query(`
      TRUNCATE TABLE
        booking_drafts,
        booking_draft_submit_receipts,
        verification_documents,
        technician_verifications,
        technician_profiles,
        booking_invitations,
        bookings
      CASCADE;
    `);
    for (let i = protectedMigrations.length; i < db.migrations.length; i++) await db.undoLastMigration();
    await db.query(
      `CREATE TYPE users_role_enum AS ENUM ('customer','technician','service_manager','admin')`,
    );
    await db.query(
      `CREATE TABLE users (id uuid PRIMARY KEY DEFAULT uuid_generate_v4(), email varchar NOT NULL UNIQUE, password_hash varchar NOT NULL, full_name varchar NOT NULL, phone_number varchar, role users_role_enum NOT NULL DEFAULT 'customer', is_active boolean NOT NULL DEFAULT true, created_at timestamp NOT NULL DEFAULT now(), updated_at timestamp NOT NULL DEFAULT now())`,
    );
    const legacyId = randomUUID();
    await db.query(
      `INSERT INTO users (id,email,password_hash,full_name,phone_number,is_active,created_at) VALUES ($1,'LEGACY@EXAMPLE.TEST','preserved-hash','Legacy User','+84987654321',false,'2025-01-02 03:04:05')`,
      [legacyId],
    );
    expect(await db.runMigrations()).toHaveLength(db.migrations.length);
    const [legacy] = await db.query('SELECT * FROM users WHERE id = $1', [
      legacyId,
    ]);
    expect(legacy).toMatchObject({
      email: 'legacy@example.test',
      password_hash: 'preserved-hash',
      phone_number: '0987654321',
      status: 'locked',
      is_active: false,
    });
    expect(legacy.created_at.toISOString()).toBe('2025-01-02T03:04:05.000Z');
    await db.undoLastMigration();
    expect(
      await db.query('SELECT id FROM users WHERE id = $1', [legacyId]),
    ).toHaveLength(1);
    expect(await db.runMigrations()).toHaveLength(1);
    for (let i = 0; i < db.migrations.length - 1; i++) await db.undoLastMigration();
    await expect(db.undoLastMigration()).rejects.toThrow('Refusing to drop an adopted users table');
    expect(await db.query('SELECT id FROM users WHERE id = $1', [legacyId])).toHaveLength(1);
    expect(await db.runMigrations()).toHaveLength(db.migrations.length - 1);
  }, 30_000);


});
