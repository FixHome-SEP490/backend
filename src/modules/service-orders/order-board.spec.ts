import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { Test } from '@nestjs/testing';
import { Reflector } from '@nestjs/core';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { ThrottlerGuard } from '@nestjs/throttler';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { DataSource } from 'typeorm';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RbacService } from '../rbac/rbac.service';
import { HttpExceptionFilter } from '../../common/filters';
import { TransformInterceptor } from '../../common/interceptors/transform.interceptor';
import { BusinessException } from '../../common/exceptions/business.exception';
import { Role, ServiceOrderStatus } from '../../shared/enums';
import { OrderBoardQueryDto, OrderListQueryDto } from './dto/order-list-query.dto';
import { ServiceOrder } from './entities/service-order.entity';
import { ServiceOrdersController } from './service-orders.controller';
import { ServiceOrdersService } from './service-orders.service';

let app: INestApplication | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

async function createHttpFixture(role: Role | null = Role.SERVICE_MANAGER, allowed = true) {
  const actor = { id: randomUUID(), role };
  const findBoard = vi.fn(async () => ({ data: [{ id: 'order-board-1', code: 'FH-BOARD-1' }], total: 1 }));
  const findAll = vi.fn(async () => ({ data: [{ id: 'order-legacy-1', code: 'FH-LEGACY-1' }], total: 1 }));
  const findMyOrders = vi.fn(async () => ({ data: [{ id: 'order-my-1', code: 'FH-MY-1' }], total: 1 }));
  const findById = vi.fn(async (id: string) => ({ id, code: 'FH-DETAIL-1' }));
  const permissions = vi.fn(async () => allowed);

  const module = await Test.createTestingModule({
    controllers: [ServiceOrdersController],
    providers: [
      Reflector,
      {
        provide: ServiceOrdersService,
        useValue: { findBoard, findAll, findMyOrders, findById },
      },
      { provide: RbacService, useValue: { hasPermission: permissions } },
    ],
  })
    .overrideGuard(ThrottlerGuard)
    .useValue({ canActivate: () => true })
    .overrideGuard(JwtAuthGuard)
    .useValue({
      canActivate: (context: { switchToHttp: () => { getRequest: () => { user?: unknown } } }) => {
        if (!role) (new JwtAuthGuard() as unknown as { handleRequest: (...a: unknown[]) => void }).handleRequest(null, null, null, context);
        context.switchToHttp().getRequest().user = role ? actor : undefined;
        return true;
      },
    })
    .compile();

  app = module.createNestApplication();
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      transform: true,
      forbidNonWhitelisted: true,
      transformOptions: { enableImplicitConversion: false },
    }),
  );
  app.useGlobalFilters(new HttpExceptionFilter());
  app.useGlobalInterceptors(new TransformInterceptor());
  await app.init();

  return { http: app.getHttpServer(), actor, findBoard, findAll, findMyOrders, findById, permissions };
}

async function createRealSqlServiceHarness(rows: Array<{ id: string; bookingId: string; code: string; createdAt: Date; scheduledAt?: Date | null }> = []) {
  const ds = new DataSource({ type: 'postgres', entities: [ServiceOrder] });
  await (ds as unknown as { buildMetadatas(): Promise<void> }).buildMetadatas();

  let capturedSql = '';
  let capturedParams: unknown[] = [];
  let capturedQueryArgs: {
    expressionMapTake?: number;
    expressionMapSkip?: number;
    orderBys?: Record<string, unknown>;
  } = {};
  const createQueryBuilder = vi.fn((alias: string) => {
    const qb = ds.createQueryBuilder(ServiceOrder, alias);
    qb.getManyAndCount = vi.fn(async (): Promise<[ServiceOrder[], number]> => {
      const [sql, params] = qb.getQueryAndParameters();
      capturedSql = sql;
      capturedParams = params;
      capturedQueryArgs = {
        expressionMapTake: qb.expressionMap.take,
        expressionMapSkip: qb.expressionMap.skip,
        orderBys: qb.expressionMap.orderBys,
      };
      return [rows as unknown as ServiceOrder[], rows.length];
    });
    return qb;
  });

  const cancelOverdueOrders = vi.fn(async () => undefined);
  const presentOrders = vi.fn(async (orders: ServiceOrder[], includePartFlags?: boolean) =>
    orders.map((o) => ({ ...o, presentedWithFlags: includePartFlags })),
  );
  const presentOrder = vi.fn(async (order: ServiceOrder, includePartFlags?: boolean) => ({
    ...order,
    presentedWithFlags: includePartFlags,
  }));

  const service = Object.assign(Object.create(ServiceOrdersService.prototype), {
    orderRepo: { createQueryBuilder, findOneBy: vi.fn(async ({ id }) => rows.find((r) => r.id === id) ?? null) },
    dataSource: { manager: { findOneBy: vi.fn(async () => null), find: vi.fn(async () => []) } },
    cancelOverdueOrders,
    presentOrders,
    presentOrder,
    checkOrderAccess: vi.fn(async () => undefined),
  }) as ServiceOrdersService;

  return {
    service,
    createQueryBuilder,
    cancelOverdueOrders,
    presentOrders,
    getCaptured: () => ({ sql: capturedSql, params: capturedParams, ...capturedQueryArgs }),
  };
}

describe('R5-51 OrderBoardQueryDto & GET /service-orders/board', () => {
  describe('DTO validation contracts', () => {
    it('accepts canonical UUID serviceId, dateField, strict ICT YYYY-MM-DD and one-sided bounds', async () => {
      const cases = [
        {},
        { serviceId: 'a0000000-0000-0000-0000-000000000001' },
        { dateField: 'createdAt', dateFrom: '2026-12-10' },
        { dateField: 'scheduledAt', dateTo: '2026-12-10' },
        { dateField: 'scheduledAt', dateFrom: '2024-02-29', dateTo: '2024-02-29' },
        { status: ServiceOrderStatus.ACCEPTED, search: 'dieu hoa', page: '2', pageSize: '10' },
      ];
      for (const raw of cases) {
        const dto = plainToInstance(OrderBoardQueryDto, raw);
        expect(await validate(dto, { whitelist: true, forbidNonWhitelisted: true })).toEqual([]);
      }
      expect(plainToInstance(OrderBoardQueryDto, {}).dateField).toBe('createdAt');
    });

    it.each([
      [{ serviceId: 'not-a-uuid' }, 'serviceId'],
      [{ dateField: 'updatedAt' }, 'dateField'],
      [{ dateField: '' }, 'dateField'],
      [{ dateFrom: '2026-02-29' }, 'dateFrom'], // 2026 is not a leap year
      [{ dateFrom: '2026-04-31' }, 'dateFrom'],
      [{ dateFrom: '2026-13-01' }, 'dateFrom'],
      [{ dateFrom: '0000-01-01' }, 'dateFrom'],
      [{ dateFrom: '2026-12-1' }, 'dateFrom'],
      [{ dateFrom: '10-12-2026' }, 'dateFrom'],
      [{ dateFrom: '2026-12-10T00:00:00Z' }, 'dateFrom'],
      [{ dateFrom: '' }, 'dateFrom'],
      [{ dateTo: '2026-02-29' }, 'dateTo'],
      [{ dateFrom: '2026-12-15', dateTo: '2026-12-10' }, 'dateTo'],
    ])('rejects invalid board filter %j on %s', async (raw, expectedProp) => {
      const dto = plainToInstance(OrderBoardQueryDto, raw);
      const errors = await validate(dto, { whitelist: true, forbidNonWhitelisted: true });
      expect(errors.map((e) => e.property)).toContain(expectedProp);
    });

    it('keeps OrderListQueryDto closed to board-only filters', async () => {
      for (const key of ['serviceId', 'dateField', 'dateFrom', 'dateTo']) {
        const dto = plainToInstance(OrderListQueryDto, { [key]: '2026-12-10' });
        const errors = await validate(dto, { whitelist: true, forbidNonWhitelisted: true });
        expect(errors.length).toBeGreaterThan(0);
      }
    });
  });

  describe('HTTP routing, guards, ValidationPipe and response envelope', () => {
    it.each([Role.SERVICE_MANAGER, Role.ADMIN])('allows %s with order:read_related on static GET /service-orders/board before :id', async (role) => {
      const s = await createHttpFixture(role, true);
      const serviceId = 'a0000000-0000-0000-0000-000000000001';

      const res = await request(s.http)
        .get(`/service-orders/board?serviceId=${serviceId}&dateField=scheduledAt&dateFrom=2026-12-10&dateTo=2026-12-12&status=accepted&search=dieu%20hoa&page=2&pageSize=15`)
        .expect(200);

      expect(res.body).toEqual({
        success: true,
        statusCode: 200,
        message: 'Success',
        data: [{ id: 'order-board-1', code: 'FH-BOARD-1' }],
        meta: { total: 1 },
      });
      expect(s.permissions).toHaveBeenCalledWith(role, 'order:read_related', s.actor.id);
      expect(s.findBoard).toHaveBeenCalledExactlyOnceWith({
        page: 2,
        limit: 15,
        status: ServiceOrderStatus.ACCEPTED,
        statuses: undefined,
        search: 'dieu hoa',
        serviceId,
        dateField: 'scheduledAt',
        dateFrom: '2026-12-10',
        dateTo: '2026-12-12',
      });
      expect(s.findById).not.toHaveBeenCalled();
      expect(s.findAll).not.toHaveBeenCalled();
    });

    it('rejects unauthenticated requests with 401', async () => {
      const s = await createHttpFixture(null, true);
      await request(s.http).get('/service-orders/board').expect(401);
      expect(s.findBoard).not.toHaveBeenCalled();
    });

    it.each([Role.CUSTOMER, Role.TECHNICIAN])('rejects %s with 403 via RolesGuard', async (role) => {
      const s = await createHttpFixture(role, true);
      await request(s.http).get('/service-orders/board').expect(403);
      expect(s.findBoard).not.toHaveBeenCalled();
    });

    it('rejects Service Manager missing order:read_related with 403 via PermissionGuard', async () => {
      const s = await createHttpFixture(Role.SERVICE_MANAGER, false);
      await request(s.http).get('/service-orders/board').expect(403);
      expect(s.findBoard).not.toHaveBeenCalled();
    });

    it.each([
      'dateFrom=2026-02-29',
      'dateFrom=2026-12-15&dateTo=2026-12-10',
      'dateField=updatedAt',
      'serviceId=not-a-uuid',
    ])('rejects invalid query "%s" with 400 before calling service', async (qs) => {
      const s = await createHttpFixture(Role.ADMIN, true);
      await request(s.http).get(`/service-orders/board?${qs}`).expect(400);
      expect(s.findBoard).not.toHaveBeenCalled();
    });

    it('keeps legacy GET /service-orders, /my and /:id intact and rejects board-only query params on GET /service-orders', async () => {
      const s = await createHttpFixture(Role.ADMIN, true);
      await request(s.http).get('/service-orders?status=accepted').expect(200);
      expect(s.findAll).toHaveBeenCalledTimes(1);

      await request(s.http).get('/service-orders?dateFrom=2026-12-10').expect(400);
      expect(s.findAll).toHaveBeenCalledTimes(1);

      const id = randomUUID();
      await request(s.http).get(`/service-orders/${id}`).expect(200);
      expect(s.findById).toHaveBeenCalledWith(id, s.actor);
    });
  });

  describe('Service query, ICT half-open SQL bounds, sorting, paging, and no sweep', () => {
    it('builds ICT half-open bounds, EXISTS serviceId filter, accent search, and stable sort before paging', async () => {
      const rows = [
        { id: '00000000-0000-0000-0000-000000000002', bookingId: randomUUID(), code: 'FH-2', createdAt: new Date('2026-12-10T10:00:00Z') },
        { id: '00000000-0000-0000-0000-000000000001', bookingId: randomUUID(), code: 'FH-1', createdAt: new Date('2026-12-10T10:00:00Z') },
      ];
      const h = await createRealSqlServiceHarness(rows);
      const serviceId = 'a0000000-0000-0000-0000-000000000001';

      const result = await h.service.findBoard({
        page: 2,
        limit: 20,
        status: ServiceOrderStatus.ACCEPTED,
        statuses: [ServiceOrderStatus.ACCEPTED, ServiceOrderStatus.EN_ROUTE],
        search: 'dieu hoa',
        serviceId,
        dateField: 'createdAt',
        dateFrom: '2026-12-10',
        dateTo: '2026-12-10',
      });

      const { sql, params, expressionMapTake, expressionMapSkip, orderBys } = h.getCaptured();
      expect(h.cancelOverdueOrders).not.toHaveBeenCalled();
      expect(h.presentOrders).toHaveBeenCalledWith(rows, true);
      expect(result).toEqual({
        data: rows.map((r) => ({ ...r, presentedWithFlags: true, guarantee: null })),
        total: 2,
      });

      expect(sql).toContain('EXISTS (SELECT 1 FROM bookings bs WHERE bs.id = "o"."booking_id" AND bs.service_id =');
      expect(sql).toContain('"o"."created_at" >= ($');
      expect(sql).toContain(`::date)::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh'`);
      expect(sql).toContain('"o"."created_at" < (($');
      expect(sql).toContain(`::date + 1)::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh')`);
      expect(sql).toContain('translate(lower(COALESCE(');
      expect(sql).toContain('ORDER BY "o"."created_at" DESC, "o"."id" DESC');
      expect(params).toContain(serviceId);
      expect(params).toContain('2026-12-10');
      expect(expressionMapSkip).toBe(20);
      expect(expressionMapTake).toBe(20);
      expect(orderBys).toEqual({ 'o.createdAt': 'DESC', 'o.id': 'DESC' });
    });

    it('uses scheduled_at when dateField=scheduledAt and supports independent one-sided bounds', async () => {
      const hFrom = await createRealSqlServiceHarness();
      await hFrom.service.findBoard({ dateField: 'scheduledAt', dateFrom: '2026-12-10' });
      const fromSql = hFrom.getCaptured().sql;
      expect(fromSql).toContain('"o"."scheduled_at" >= ($1::date)::timestamp AT TIME ZONE \'Asia/Ho_Chi_Minh\'');
      expect(fromSql).not.toContain('::date + 1');

      const hTo = await createRealSqlServiceHarness();
      await hTo.service.findBoard({ dateField: 'scheduledAt', dateTo: '2026-12-12' });
      const toSql = hTo.getCaptured().sql;
      expect(toSql).toContain('"o"."scheduled_at" < (($1::date + 1)::timestamp AT TIME ZONE \'Asia/Ho_Chi_Minh\')');
      expect(toSql).not.toContain('"o"."scheduled_at" >=');
    });

    it('matches exact ICT midnight boundary semantics (23:59:59+07 in, 00:00:00+07 next day out)', () => {
      const startUtcMs = Date.parse('2026-12-10T00:00:00+07:00');
      const endExclusiveUtcMs = Date.parse('2026-12-11T00:00:00+07:00');
      const inBounds = (d: Date | null) => d !== null && d.getTime() >= startUtcMs && d.getTime() < endExclusiveUtcMs;

      expect(inBounds(new Date('2026-12-09T16:59:59.999Z'))).toBe(false); // 2026-12-09 23:59:59.999+07
      expect(inBounds(new Date('2026-12-09T17:00:00.000Z'))).toBe(true); // 2026-12-10 00:00:00.000+07
      expect(inBounds(new Date('2026-12-10T16:59:59.999Z'))).toBe(true); // 2026-12-10 23:59:59.999+07
      expect(inBounds(new Date('2026-12-10T17:00:00.000Z'))).toBe(false); // 2026-12-11 00:00:00.000+07
      expect(inBounds(null)).toBe(false); // scheduledAt = null excluded by date filter
    });

    it('rejects invalid or reversed options in service.findBoard before creating a query builder', async () => {
      const h = await createRealSqlServiceHarness();
      for (const bad of [
        { dateFrom: '2026-02-29' },
        { dateTo: '2026-04-31' },
        { dateFrom: '2026-12-15', dateTo: '2026-12-10' },
        { dateField: 'updatedAt' as never },
        { serviceId: 'bad-uuid' },
      ]) {
        await expect(h.service.findBoard(bad)).rejects.toBeInstanceOf(BusinessException);
      }
      expect(h.createQueryBuilder).not.toHaveBeenCalled();
      expect(h.cancelOverdueOrders).not.toHaveBeenCalled();
    });

    it('keeps findAll and findById calling departure sweep while findBoard never sweeps', async () => {
      const h = await createRealSqlServiceHarness([
        { id: '00000000-0000-0000-0000-000000000001', bookingId: randomUUID(), code: 'FH-1', createdAt: new Date() },
      ]);

      await h.service.findBoard({});
      expect(h.cancelOverdueOrders).toHaveBeenCalledTimes(0);

      await h.service.findAll({});
      expect(h.cancelOverdueOrders).toHaveBeenCalledTimes(1);

      await h.service.findById('00000000-0000-0000-0000-000000000001', { id: randomUUID(), role: Role.ADMIN });
      expect(h.cancelOverdueOrders).toHaveBeenCalledTimes(2);
    });
  });
});
