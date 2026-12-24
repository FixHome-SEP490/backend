import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { Test } from '@nestjs/testing';
import { Reflector } from '@nestjs/core';
import { BadRequestException, INestApplication, ValidationPipe } from '@nestjs/common';
import { ThrottlerGuard } from '@nestjs/throttler';
import { DataSource } from 'typeorm';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RbacService } from '../rbac/rbac.service';
import { HttpExceptionFilter } from '../../common/filters';
import { TransformInterceptor } from '../../common/interceptors/transform.interceptor';
import { Role, ServiceOrderStatus } from '../../shared/enums';
import { ServiceOrder } from './entities/service-order.entity';
import { ServiceOrdersController } from './service-orders.controller';
import { ServiceOrdersService } from './service-orders.service';
import { canonicalLookupPhone, maskLookupPhone, storedPhoneForms } from './order-phone-lookup';

describe('V4 B2: phone number normalising', () => {
  it.each([
    ['0901234567', '0901234567'],
    ['+84 90 123 4567', '0901234567'],
    ['84901234567', '0901234567'],
    ['090.123.4567', '0901234567'],
    ['(090) 123-4567', '0901234567'],
    ['02838123456', '02838123456'],
    // L07 review: the trunk 0 some people keep after the country code.
    ['+84 090 123 4567', '0901234567'],
    ['840901234567', '0901234567'],
    // L07 review 2: 84 + trunk 0 + a 10-digit landline is accepted without the + as with it.
    ['8402838123456', '02838123456'],
    ['+8402838123456', '02838123456'],
  ])('%s is the whole number %s', (input, expected) => {
    expect(canonicalLookupPhone(input)).toBe(expected);
  });

  it.each(['4567', '090123', 'abc0901234567', '+1 650 555 0100', '09012345678901', '', '   ', '0901234567x', 'FH-3012',
    // L07 review 1: a trunk 0 is dropped only after a country code; "00…" on its own is never turned into a number.
    '006512345678', '00 65 1234 5678', '00901234567'])(
    'refuses %j (not one whole Vietnamese number, never a fragment or an order code)', (input) => {
      expect(canonicalLookupPhone(input)).toBeNull();
    },
  );

  it('matches both stored forms and masks the number', () => {
    expect(storedPhoneForms('0901234567')).toEqual(['0901234567', '84901234567']);
    expect(maskLookupPhone('0901234567')).toBe('090•••4567');
    expect(maskLookupPhone('0901234567')).not.toContain('0901234567');
  });
});

function harness(rows: Array<{ id: string; code: string; status: ServiceOrderStatus; scheduledAt: Date | null }>, total = rows.length,
  enrich: Array<Record<string, unknown>> = []) {
  const ds = new DataSource({ type: 'postgres', entities: [ServiceOrder] });
  const captured: { sql: string; params: unknown[]; take?: number; skip?: number }[] = [];
  const createQueryBuilder = vi.fn((alias: string) => {
    const qb = ds.createQueryBuilder(ServiceOrder, alias);
    qb.getManyAndCount = vi.fn(async (): Promise<[ServiceOrder[], number]> => {
      const [sql, params] = qb.getQueryAndParameters();
      captured.push({ sql, params, take: qb.expressionMap.take, skip: qb.expressionMap.skip });
      return [rows as unknown as ServiceOrder[], total];
    });
    return qb;
  });
  const query = vi.fn(async () => enrich);
  const service = Object.assign(Object.create(ServiceOrdersService.prototype), {
    orderRepo: { createQueryBuilder },
    dataSource: { query, manager: {} },
  }) as ServiceOrdersService;
  return { ds, service, captured, query };
}

describe('V4 B2: ServiceOrdersService.phoneLookup', () => {
  it('matches the customer of the order booking or the current technician exactly, one row per order', async () => {
    const { ds, service, captured, query } = harness(
      [{ id: 'o-1', code: 'FH-1', status: ServiceOrderStatus.EN_ROUTE, scheduledAt: new Date('2026-12-21T02:00:00Z') }], 23,
      [{ id: 'o-1', customer_name: 'Nguyễn An', technician_name: 'KTV Minh', customer_match: true, technician_match: true }],
    );
    await (ds as unknown as { buildMetadatas(): Promise<void> }).buildMetadatas();
    const result = await service.phoneLookup({ phone: '+84 90 123 4567', page: 2, limit: 10 });
    const { sql, params, take, skip } = captured[0];
    expect(sql).toMatch(/plb\.id = "?o"?\."?booking_id"?|plb\.id = o\.booking_id/);
    expect(sql).toMatch(/pla\.is_active = true/);
    expect(sql).toMatch(/regexp_replace\(COALESCE\(plc\.phone_number, ''\), '\[\^0-9\]', '', 'g'\) IN/);
    // Exact equality only: no LIKE, no suffix or substring match on the number.
    expect(sql).not.toMatch(/phone_number[^)]*\)\s*LIKE/i);
    expect(params).toEqual(expect.arrayContaining(['0901234567', '84901234567']));
    expect(take).toBe(10);
    expect(skip).toBe(10);
    expect(result).toEqual({
      total: 23, page: 2, pageSize: 10,
      data: [{ id: 'o-1', code: 'FH-1', customerName: 'Nguyễn An', currentTechnicianName: 'KTV Minh', status: ServiceOrderStatus.EN_ROUTE,
        scheduledAt: '2026-12-21T02:00:00.000Z', matchedRoles: ['CUSTOMER', 'CURRENT_TECHNICIAN'], maskedPhone: '090•••4567' }],
    });
    // The enrichment reads names and match flags for this page only, never the stored numbers.
    const [enrichSql, enrichParams] = query.mock.calls[0] as unknown as [string, unknown[]];
    expect(enrichSql).toMatch(/ta\.is_active = true/);
    expect(enrichSql).not.toMatch(/AS\s+\w*phone/i);
    expect(enrichParams[0]).toEqual(['o-1']);
    expect(JSON.stringify(result)).not.toContain('0901234567');
  });

  it('limits the match to one side when asked and reports only that side', async () => {
    const { ds, service, captured } = harness(
      [{ id: 'o-2', code: 'FH-2', status: ServiceOrderStatus.ACCEPTED, scheduledAt: null }], 1,
      [{ id: 'o-2', customer_name: 'A', technician_name: 'B', customer_match: true, technician_match: true }],
    );
    await (ds as unknown as { buildMetadatas(): Promise<void> }).buildMetadatas();
    const customer = await service.phoneLookup({ phone: '0901234567', match: 'CUSTOMER' });
    expect(captured[0].sql).toMatch(/plb\./);
    expect(captured[0].sql).not.toMatch(/pla\./);
    expect(customer.data[0].matchedRoles).toEqual(['CUSTOMER']);
    const technician = await service.phoneLookup({ phone: '0901234567', match: 'CURRENT_TECHNICIAN' });
    expect(captured[1].sql).toMatch(/pla\./);
    expect(captured[1].sql).not.toMatch(/plb\./);
    expect(technician.data[0].matchedRoles).toEqual(['CURRENT_TECHNICIAN']);
  });

  it('keeps the board filters and never applies the text search', async () => {
    const { ds, service, captured } = harness([], 0);
    await (ds as unknown as { buildMetadatas(): Promise<void> }).buildMetadatas();
    const result = await service.phoneLookup({ phone: '0901234567', statuses: [ServiceOrderStatus.ACCEPTED, ServiceOrderStatus.EN_ROUTE],
      serviceId: 'a0000000-0000-0000-0000-000000000001', dateField: 'scheduledAt', dateFrom: '2026-12-01', dateTo: '2026-12-31' });
    const { sql, params } = captured[0];
    expect(sql).toMatch(/status" IN|status IN/);
    expect(sql).toMatch(/bs\.service_id = /);
    expect(sql).toMatch(/AT TIME ZONE/);
    expect(sql).not.toMatch(/translate\(lower/);
    expect(params).toEqual(expect.arrayContaining(['a0000000-0000-0000-0000-000000000001', '2026-12-01', '2026-12-31']));
    expect(result).toEqual({ data: [], total: 0, page: 1, pageSize: 20 });
  });

  it('answers 400 with a generic message that never repeats the number', async () => {
    const { service } = harness([]);
    for (const phone of ['4567', '+1 650 555 0100', 'FH-3012']) {
      const error = await service.phoneLookup({ phone }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(BadRequestException);
      expect(String((error as Error).message)).not.toContain(phone);
    }
  });
});

let app: INestApplication | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

async function http(role: Role = Role.SERVICE_MANAGER, allowed = true) {
  const phoneLookup = vi.fn(async () => ({ data: [{ id: 'o-1' }], total: 41, page: 3, pageSize: 20 }));
  const permissions = vi.fn(async () => allowed);
  const module = await Test.createTestingModule({
    controllers: [ServiceOrdersController],
    providers: [Reflector, { provide: ServiceOrdersService, useValue: { phoneLookup } },
      { provide: RbacService, useValue: { hasPermission: permissions } }],
  })
    .overrideGuard(ThrottlerGuard).useValue({ canActivate: () => true })
    .overrideGuard(JwtAuthGuard).useValue({
      canActivate: (context: { switchToHttp: () => { getRequest: () => { user?: unknown } } }) => {
        context.switchToHttp().getRequest().user = { id: randomUUID(), role };
        return true;
      },
    })
    .compile();
  app = module.createNestApplication();
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: true,
    transformOptions: { enableImplicitConversion: false } }));
  app.useGlobalFilters(new HttpExceptionFilter());
  app.useGlobalInterceptors(new TransformInterceptor());
  await app.init();
  return { server: app.getHttpServer(), phoneLookup, permissions };
}

describe('V4 B2: POST /service-orders/board/phone-lookup', () => {
  it('is a POST read for the board roles with order:read_related, 200 and no-store, paging in meta', async () => {
    const { server, phoneLookup, permissions } = await http();
    const response = await request(server).post('/service-orders/board/phone-lookup')
      .send({ phone: '0901234567', match: 'CUSTOMER', page: 3, status: ServiceOrderStatus.ACCEPTED });
    expect(response.status).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.body.data).toEqual([{ id: 'o-1' }]);
    expect(response.body.meta).toEqual({ total: 41, page: 3, pageSize: 20 });
    expect(permissions).toHaveBeenCalledWith(Role.SERVICE_MANAGER, 'order:read_related', expect.any(String));
    expect(phoneLookup).toHaveBeenCalledWith(expect.objectContaining({ phone: '0901234567', match: 'CUSTOMER', page: 3, limit: 20 }));
  });

  it('refuses a text search, an unknown match and a missing number; the error never echoes the number', async () => {
    const { server, phoneLookup } = await http();
    for (const body of [{ phone: '0901234567', search: 'An' }, { phone: '0901234567', match: 'ANY' }, {}]) {
      const response = await request(server).post('/service-orders/board/phone-lookup').send(body);
      expect(response.status).toBe(400);
      expect(JSON.stringify(response.body)).not.toContain('0901234567');
    }
    expect(phoneLookup).not.toHaveBeenCalled();
  });

  it('keeps customers, technicians and staff without the permission out', async () => {
    expect((await request((await http(Role.CUSTOMER)).server).post('/service-orders/board/phone-lookup').send({ phone: '0901234567' })).status).toBe(403);
    await app?.close();
    expect((await request((await http(Role.TECHNICIAN)).server).post('/service-orders/board/phone-lookup').send({ phone: '0901234567' })).status).toBe(403);
    await app?.close();
    expect((await request((await http(Role.SERVICE_MANAGER, false)).server).post('/service-orders/board/phone-lookup').send({ phone: '0901234567' })).status).toBe(403);
  });
});
