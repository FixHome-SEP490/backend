import { EventEmitter } from 'node:events';
import { request as httpRequest, type ClientRequest, type IncomingHttpHeaders, type Server } from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PayloadTooLargeException, UnauthorizedException, ValidationPipe, type CanActivate, type ExecutionContext, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { Request, Response } from 'express';
import { HttpExceptionFilter } from './common/filters';
import { JwtAuthGuard, RolesGuard } from './common/guards';
import { TransformInterceptor } from './common/interceptors';
import { Role } from './shared/enums';
import { formBodySizeGuard, MAX_FORM_BODY_BYTES, MAX_MULTIPART_BODY_BYTES, MAX_TWO_PHOTO_MULTIPART_BODY_BYTES } from './setup-app';
import { AdminSupplementalDocumentsController } from './modules/technician-verifications/supplemental-documents.controller';
import { SupplementalDocumentsService } from './modules/technician-verifications/supplemental-documents.service';
import { STAFF_SUPPLEMENT_UPLOAD_LIMITS, StaffSupplementUploadInterceptor } from './modules/technician-verifications/staff-supplement-upload.interceptor';

const run = (url: string, length: number, contentType = 'application/json', method = 'POST') => {
  const next = vi.fn();
  formBodySizeGuard({ originalUrl: url, method, headers: { 'content-length': String(length), 'content-type': contentType } } as unknown as Request, {} as Response, next);
  return next.mock.calls[0][0];
};

describe('Request body size', () => {
  it('turns away a large body on an ordinary route', () => {
    expect(run('/api/v1/auth/login', MAX_FORM_BODY_BYTES + 1)).toBeInstanceOf(PayloadTooLargeException);
    expect(run('/api/v1/bookings?x=1', 2 * MAX_FORM_BODY_BYTES)).toBeInstanceOf(PayloadTooLargeException);
  });

  it('lets an ordinary body through', () => {
    expect(run('/api/v1/auth/login', 500)).toBeUndefined();
  });

  it('lets photos through on the AI routes only', () => {
    expect(run('/api/v1/ai/diagnoses', 30 * MAX_FORM_BODY_BYTES)).toBeUndefined();
    expect(run('/api/v1/ai-diagnosis/analyze/', 30 * MAX_FORM_BODY_BYTES)).toBeUndefined();
    expect(run('/api/v1/ai/chat/ask', 2 * MAX_FORM_BODY_BYTES)).toBeInstanceOf(PayloadTooLargeException);
  });

  it('lets a photo of several MB up on the file upload routes, as multipart only (fixed 10/10/2026)', () => {
    const form = 'multipart/form-data; boundary=x';
    for (const url of ['/api/v1/media/booking-photo-upload', '/api/v1/media/upload', '/api/v1/service-orders/9b0c/evidence']) {
      expect(run(url, 6 * MAX_FORM_BODY_BYTES, form)).toBeUndefined();
      expect(run(url, MAX_MULTIPART_BODY_BYTES + 1, form)).toBeInstanceOf(PayloadTooLargeException);
    }
    expect(run('/api/v1/media/booking-photo-upload', 6 * MAX_FORM_BODY_BYTES)).toBeInstanceOf(PayloadTooLargeException);
    expect(run('/api/v1/bookings', 6 * MAX_FORM_BODY_BYTES, form)).toBeInstanceOf(PayloadTooLargeException);
    expect(run('/api/v1/media/booking-photo-upload/x', 6 * MAX_FORM_BODY_BYTES, form)).toBeInstanceOf(PayloadTooLargeException);
  });

  it('allows only the exact staff KYC POST multipart route up to the existing 11 MiB envelope', () => {
    const form = 'multipart/form-data; boundary=x';
    const route = '/api/v1/admin/technician-verifications/11111111-1111-4111-8111-111111111111/supplemental-documents';
    expect(run(route, 6 * MAX_FORM_BODY_BYTES, form)).toBeUndefined();
    expect(run(route, MAX_MULTIPART_BODY_BYTES + 1, form)).toBeInstanceOf(PayloadTooLargeException);
    expect(run(route, 2 * MAX_FORM_BODY_BYTES)).toBeInstanceOf(PayloadTooLargeException);
    expect(run(route, 2 * MAX_FORM_BODY_BYTES, form, 'GET')).toBeInstanceOf(PayloadTooLargeException);
    expect(run(`${route}/content`, 2 * MAX_FORM_BODY_BYTES, form)).toBeInstanceOf(PayloadTooLargeException);
    expect(run(route.replace('11111111-1111-4111-8111-111111111111', 'not-a-uuid'), 2 * MAX_FORM_BODY_BYTES, form)).toBeInstanceOf(PayloadTooLargeException);
  });

  it('lets the two check-in face photos up (a 413 here made every check-in face upload fail)', () => {
    const form = 'multipart/form-data; boundary=x';
    const url = '/api/v1/service-orders/9b0c/checkin-face';
    expect(run(url, 8 * MAX_FORM_BODY_BYTES, form)).toBeUndefined();
    expect(run('/api/v1/warranty-claims/9b0c/checkin-face', 8 * MAX_FORM_BODY_BYTES, form)).toBeUndefined();
    expect(run(url, MAX_TWO_PHOTO_MULTIPART_BODY_BYTES + 1, form)).toBeInstanceOf(PayloadTooLargeException);
    expect(run(url, 8 * MAX_FORM_BODY_BYTES)).toBeInstanceOf(PayloadTooLargeException);
  });

  it('leaves chunked staff uploads unread until auth and keeps the guard off neighboring routes', () => {
    const route = '/api/v1/admin/technician-verifications/11111111-1111-4111-8111-111111111111/supplemental-documents';
    const req = new EventEmitter() as unknown as Request & { pause: ReturnType<typeof vi.fn>; unpipe: ReturnType<typeof vi.fn>; destroy: ReturnType<typeof vi.fn> };
    Object.assign(req, {
      originalUrl: route,
      method: 'POST',
      headers: { 'content-type': 'multipart/form-data; boundary=x', 'transfer-encoding': 'chunked' },
      pause: vi.fn(),
      unpipe: vi.fn(),
      destroy: vi.fn(),
    });
    const response = new EventEmitter() as unknown as Response;
    const next = vi.fn();
    formBodySizeGuard(req, response, next);
    expect(next).toHaveBeenCalledTimes(1);
    expect((req as unknown as EventEmitter).listenerCount('data')).toBe(0);
    expect(req.unpipe).not.toHaveBeenCalled();
    expect(req.pause).not.toHaveBeenCalled();

    const adjacent = new EventEmitter() as unknown as Request;
    Object.assign(adjacent, {
      originalUrl: '/api/v1/admin/technician-verifications/11111111-1111-4111-8111-111111111111/supplemental-documents/content',
      method: 'POST',
      headers: { 'content-type': 'multipart/form-data; boundary=x', 'transfer-encoding': 'chunked' },
    });
    const adjacentNext = vi.fn();
    formBodySizeGuard(adjacent, response, adjacentNext);
    expect(adjacentNext).toHaveBeenCalledOnce();
    expect((adjacent as unknown as EventEmitter).listenerCount('data')).toBe(0);
  });
});

const staffUploadRoute = '/api/v1/admin/technician-verifications/11111111-1111-4111-8111-111111111111/supplemental-documents';
const multipartBoundary = 'fixhome-safe-fixture-boundary';
const bodyPadding = (size: number) => Buffer.alloc(size, 0x61);

describe('Nest staff KYC multipart request', () => {
  let app: INestApplication;
  let server: Server;
  let port: number;
  let denyAuth = false;
  let authCalls = 0;
  let interceptorStarts = 0;
  let interceptorSettles = 0;
  let latestRequest: Request | undefined;
  let dataListenersBeforeInterceptor = 0;
  let replayNext = false;
  let authRole: Role | undefined;
  let authDelayMs = 50;
  const authStartedWaiters: Array<() => void> = [];
  const interceptorStartedWaiters: Array<() => void> = [];
  const interceptorSettledWaiters: Array<() => void> = [];
  const actor = { id: '11111111-1111-4111-8111-111111111111', role: Role.SERVICE_MANAGER };
  const service = {
    create: vi.fn(async () => ({
      data: { id: '66666666-6666-4666-8666-666666666666', source: 'SM_SUPPLEMENT' },
      replayed: replayNext,
    })),
  };
  const originalIntercept = StaffSupplementUploadInterceptor.prototype.intercept.bind(new StaffSupplementUploadInterceptor());
  const interceptorSpy = vi.spyOn(StaffSupplementUploadInterceptor.prototype, 'intercept').mockImplementation(async (...args) => {
    interceptorStarts += 1;
    notifyNext(interceptorStartedWaiters);
    try {
      return await originalIntercept(...args);
    } finally {
      interceptorSettles += 1;
      notifyNext(interceptorSettledWaiters);
    }
  });
  const filterCatchSpy = vi.spyOn(HttpExceptionFilter.prototype, 'catch');
  const syntheticAsyncAuthGuard: CanActivate = {
    canActivate: async (context: ExecutionContext) => {
      authCalls += 1;
      notifyNext(authStartedWaiters);
      const request = context.switchToHttp().getRequest<Request & { user?: typeof actor }>();
      latestRequest = request;
      await new Promise((resolve) => setTimeout(resolve, authDelayMs));
      dataListenersBeforeInterceptor = request.listenerCount('data');
      if (denyAuth) throw new UnauthorizedException();
      request.user = { ...actor, role: authRole ?? actor.role };
      return true;
    },
  };

  beforeAll(async () => {
    const testingModuleBuilder = Test.createTestingModule({
      controllers: [AdminSupplementalDocumentsController],
      providers: [
        { provide: SupplementalDocumentsService, useValue: service },
        RolesGuard,
        StaffSupplementUploadInterceptor,
      ],
    });
    testingModuleBuilder.overrideGuard(JwtAuthGuard).useValue(syntheticAsyncAuthGuard);
    const testingModule = await testingModuleBuilder.compile();
    app = testingModule.createNestApplication();
    app.setGlobalPrefix('api/v1');
    app.use(formBodySizeGuard);
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: true }));
    app.useGlobalFilters(new HttpExceptionFilter());
    app.useGlobalInterceptors(new TransformInterceptor());
    await app.listen(0, '127.0.0.1');
    server = app.getHttpServer() as Server;
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected the local test server to bind a TCP port');
    port = address.port;
  });

  beforeEach(() => {
    denyAuth = false;
    authRole = undefined;
    authDelayMs = 50;
    authCalls = 0;
    interceptorStarts = 0;
    interceptorSettles = 0;
    latestRequest = undefined;
    dataListenersBeforeInterceptor = 0;
    replayNext = false;
    service.create.mockClear();
    filterCatchSpy.mockClear();
  });

  afterAll(async () => {
    server?.closeAllConnections();
    await app?.close();
    interceptorSpy.mockRestore();
    filterCatchSpy.mockRestore();
  });

  it('preserves a chunked Unicode upload sent while async auth is pending', async () => {
    const note = '\u754c'.repeat(1000);
    const response = await sendMultipart(port, makeMultipart(note, Buffer.from('safe fixture')));
    expect(response.status).toBe(201);
    expect(response.body).toMatchObject({
      success: true,
      statusCode: 201,
      data: { id: '66666666-6666-4666-8666-666666666666' },
    });
    expect(service.create).toHaveBeenLastCalledWith(
      '11111111-1111-4111-8111-111111111111',
      actor,
      expect.objectContaining({ requestId: '22222222-2222-4222-8222-222222222222', category: 'other', internalNote: note }),
      expect.objectContaining({ size: Buffer.byteLength('safe fixture') }),
    );
    const dto = (service.create.mock.calls.at(-1) as unknown as [string, unknown, { internalNote: string }] | undefined)?.[2];
    expect(Buffer.byteLength(dto.internalNote, 'utf8')).toBe(3000);
    expect(STAFF_SUPPLEMENT_UPLOAD_LIMITS.fieldNameSize).toBe(64);
    expect(STAFF_SUPPLEMENT_UPLOAD_LIMITS.fieldSize).toBe(4000);
    expect(STAFF_SUPPLEMENT_UPLOAD_LIMITS.fileSize).toBe(10 * 1024 * 1024);
    expect(interceptorStarts).toBe(1);
    expect(dataListenersBeforeInterceptor).toBe(0);
  });

  it('accepts the same multipart upload with Content-Length after async auth', async () => {
    const chunks = makeMultipart('content-length-note', Buffer.from('safe fixture'));
    const contentLength = Buffer.concat(chunks).length;
    const response = await sendMultipart(port, chunks, contentLength);
    expect(response.status).toBe(201);
    expect(response.body).toMatchObject({ success: true, statusCode: 201 });
    expect(service.create).toHaveBeenLastCalledWith(
      expect.any(String), actor, expect.objectContaining({ internalNote: 'content-length-note' }),
      expect.objectContaining({ size: Buffer.byteLength('safe fixture') }),
    );
  });

  it('keeps the controller replay response at 200 through the real Nest route', async () => {
    replayNext = true;
    const response = await sendMultipart(port, makeMultipart('replay', Buffer.from('safe fixture')));
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ success: true, statusCode: 200 });
    expect(service.create).toHaveBeenCalledOnce();
  });

  it('accepts exactly 11 MiB of raw multipart bytes including epilogue', async () => {
    const chunks = makeMultipart('exact-cap', Buffer.from('safe fixture'));
    const bodyLength = Buffer.concat(chunks).length;
    chunks.push(bodyPadding(MAX_MULTIPART_BODY_BYTES - bodyLength));
    expect(Buffer.concat(chunks).length).toBe(11 * 1024 * 1024);
    const response = await sendMultipart(port, chunks, 11 * 1024 * 1024);
    expect(response.status).toBe(201);
    expect(service.create).toHaveBeenCalledOnce();
  });

  it('accepts a file of exactly 10 MiB', async () => {
    const response = await sendMultipart(port, makeMultipart('exact-file-cap', bodyPadding(10 * 1024 * 1024)));
    expect(response.status).toBe(201);
    expect(service.create).toHaveBeenCalledExactlyOnceWith(
      expect.any(String), actor, expect.any(Object), expect.objectContaining({ size: 10 * 1024 * 1024 }),
    );
  });

  it('returns one standard 413 envelope for a chunked body one byte over 11 MiB', async () => {
    const chunks = makeMultipart('bounded', Buffer.from('safe fixture'));
    const bodyLength = Buffer.concat(chunks).length;
    chunks.push(bodyPadding(MAX_MULTIPART_BODY_BYTES - bodyLength + 1));
    expect(Buffer.concat(chunks).length).toBe(11 * 1024 * 1024 + 1);
    const callsBefore = service.create.mock.calls.length;
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    filterCatchSpy.mockClear();
    try {
      const response = await sendMultipart(port, chunks);
      expect(response.status).toBe(413);
      expect(response.body).toMatchObject({
        success: false,
        statusCode: 413,
        error: { code: 'PAYLOAD_TOO_LARGE', message: 'Request payload is too large' },
      });
      expect(response.headers.connection).toBe('close');
      expect(interceptorStarts).toBe(1);
      expect(service.create).toHaveBeenCalledTimes(callsBefore);
      await new Promise((resolve) => setImmediate(resolve));
      expect(filterCatchSpy).toHaveBeenCalledOnce();
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('returns 413 from the declared Content-Length early check through the Nest HTTP stack', async () => {
    const callsBefore = service.create.mock.calls.length;
    filterCatchSpy.mockClear();
    const response = await sendDeclaredOversize(port);
    expect(response.status).toBe(413);
    expect(response.body).toMatchObject({
      success: false,
      statusCode: 413,
      error: { code: 'PAYLOAD_TOO_LARGE', message: 'Request payload is too large' },
    });
    expect(service.create).toHaveBeenCalledTimes(callsBefore);
    expect(filterCatchSpy).toHaveBeenCalledOnce();
  });

  it('returns one 413 and retires the connection for a file over 10 MiB below the 11 MiB body cap', async () => {
    const chunks = makeMultipart('bounded', Buffer.alloc(10 * 1024 * 1024 + 1, 0x61));
    const bodyLength = Buffer.concat(chunks).length;
    expect(bodyLength).toBeLessThan(MAX_MULTIPART_BODY_BYTES);
    const callsBefore = service.create.mock.calls.length;
    filterCatchSpy.mockClear();
    const response = await sendMultipart(port, chunks, bodyLength);
    expect(response.status).toBe(413);
    expect(response.body).toMatchObject({
      success: false,
      statusCode: 413,
      error: { code: 'PAYLOAD_TOO_LARGE', message: 'Request payload is too large' },
    });
    expect(response.headers.connection).toBe('close');
    expect(service.create).toHaveBeenCalledTimes(callsBefore);
    expect(filterCatchSpy).toHaveBeenCalledOnce();
    expect(interceptorSettles).toBe(1);
  });

  it('rejects non-multipart content after auth instead of waiting for Multer request end', async () => {
    const callsBefore = service.create.mock.calls.length;
    const authBefore = authCalls;
    const interceptBefore = interceptorStarts;
    const plainText = Buffer.from('plain text payload');
    const response = await sendMultipart(port, [plainText], plainText.length, 'text/plain');
    expect(response.status).toBe(415);
    expect(response.body).toMatchObject({ success: false, statusCode: 415, error: { code: 'UNSUPPORTED_MEDIA_TYPE' } });
    expect(authCalls).toBeGreaterThan(authBefore);
    expect(interceptorStarts).toBeGreaterThan(interceptBefore);
    expect(service.create).toHaveBeenCalledTimes(callsBefore);
  });

  it.each(['immediately', 'after a delay during the async guard'] as const)(
    'returns one 400 for a missing multipart boundary when the 21-byte body is sent %s',
    async (timing) => {
      authDelayMs = 100;
      const callsBefore = service.create.mock.calls.length;
      const authStarted = waitForNext(authStartedWaiters, 'auth');
      const interceptorStarted = waitForNext(interceptorStartedWaiters, 'interceptor start');
      const client = openStaffRequest(port, 'multipart/form-data');
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => unhandled.push(reason);
      process.on('unhandledRejection', onUnhandled);
      if (timing !== 'immediately') client.request.flushHeaders();

      try {
        if (timing === 'immediately') {
          client.request.write(Buffer.alloc(21, 0x61));
          await authStarted;
          await interceptorStarted;
        } else {
          await authStarted;
          await new Promise((resolve) => setTimeout(resolve, 25));
          client.request.write(Buffer.alloc(21, 0x61));
          await interceptorStarted;
        }

        const response = await client.response;
        expect(response.status).toBe(400);
        expect(response.body).toMatchObject({ success: false, statusCode: 400 });
        expect(response.headers.connection).toBe('close');
        expect(service.create).toHaveBeenCalledTimes(callsBefore);
        expect(filterCatchSpy).toHaveBeenCalledOnce();
        await client.closed;
        await new Promise((resolve) => setImmediate(resolve));
        expect(unhandled).toEqual([]);
      } finally {
        process.off('unhandledRejection', onUnhandled);
        client.request.destroy();
      }
    },
  );

  it('lets 401 and 403 finish before constructing the multipart parser', async () => {
    const callsBefore = service.create.mock.calls.length;
    const interceptBefore = interceptorStarts;
    denyAuth = true;
    const unauthorized = await sendMultipart(port, makeMultipart('denied', Buffer.from('safe fixture')));
    expect(unauthorized.status).toBe(401);
    expect(interceptorStarts).toBe(interceptBefore);
    expect(dataListenersBeforeInterceptor).toBe(0);

    denyAuth = false;
    authRole = Role.TECHNICIAN;
    const forbidden = await sendMultipart(port, makeMultipart('wrong-role', Buffer.from('safe fixture')));
    expect(forbidden.status).toBe(403);
    expect(interceptorStarts).toBe(interceptBefore);
    expect(service.create).toHaveBeenCalledTimes(callsBefore);
  });

  it('settles an already aborted request after async auth without invoking the service', async () => {
    authDelayMs = 100;
    const callsBefore = service.create.mock.calls.length;
    const filterCallsBefore = filterCatchSpy.mock.calls.length;
    const authStarted = waitForNext(authStartedWaiters, 'auth');
    const interceptStarted = waitForNext(interceptorStartedWaiters, 'interceptor start');
    const interceptSettled = waitForNext(interceptorSettledWaiters, 'interceptor settle');
    const client = openStaffRequest(port);
    void client.response.catch(() => undefined);
    client.request.write(partialFileBody());
    await authStarted;
    client.request.destroy();
    await interceptStarted;
    await interceptSettled;
    await client.closed;
    expect(interceptorSettles).toBe(1);
    expect(service.create).toHaveBeenCalledTimes(callsBefore);
    expect(filterCatchSpy).toHaveBeenCalledTimes(filterCallsBefore);
  });

  it('settles an in-flight parser abort and removes request state without invoking the service', async () => {
    authDelayMs = 0;
    const callsBefore = service.create.mock.calls.length;
    const filterCallsBefore = filterCatchSpy.mock.calls.length;
    const interceptorStarted = waitForNext(interceptorStartedWaiters, 'interceptor start');
    const interceptSettled = waitForNext(interceptorSettledWaiters, 'interceptor settle');
    const client = openStaffRequest(port);
    void client.response.catch(() => undefined);
    client.request.write(partialFileBody());
    await interceptorStarted;
    await waitForCondition(
      () => Boolean(latestRequest && latestRequest.listenerCount('data') > dataListenersBeforeInterceptor),
      'Multer did not attach its body stream listener (' + String(latestRequest?.listenerCount('data')) + ' vs ' + dataListenersBeforeInterceptor + ', auth=' + authCalls + ')',
    );
    client.request.destroy();
    await interceptSettled;
    await client.closed;
    expect(interceptorSettles).toBe(1);
    expect(service.create).toHaveBeenCalledTimes(callsBefore);
    expect(filterCatchSpy).toHaveBeenCalledTimes(filterCallsBefore);
  });
});

function notifyNext(waiters: Array<() => void>): void {
  waiters.shift()?.();
}

function waitForNext(waiters: Array<() => void>, label: string): Promise<void> {
  const promise = new Promise<void>((resolve, reject) => {
    const done = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      const index = waiters.indexOf(done);
      if (index >= 0) waiters.splice(index, 1);
      reject(new Error('Timed out waiting for ' + label));
    }, 2000);
    waiters.push(done);
  });
  void promise.catch(() => undefined);
  return promise;
}

async function waitForCondition(condition: () => boolean, message: string): Promise<void> {
  const deadline = Date.now() + 2000;
  while (!condition()) {
    if (Date.now() >= deadline) throw new Error(message);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function makeMultipart(note: string, file: Buffer): Buffer[] {
  const parts: Buffer[] = [];
  const text = (value: string) => parts.push(Buffer.from(value, 'utf8'));
  const field = (name: string, value: string) => {
    text('--' + multipartBoundary + '\r\nContent-Disposition: form-data; name="' + name + '"\r\n\r\n' + value + '\r\n');
  };
  field('requestId', '22222222-2222-4222-8222-222222222222');
  field('category', 'other');
  field('internalNote', note);
  text('--' + multipartBoundary + '\r\nContent-Disposition: form-data; name="file"; filename="fixture.pdf"\r\nContent-Type: application/pdf\r\n\r\n');
  parts.push(file);
  text('\r\n--' + multipartBoundary + '--\r\n');
  return parts;
}

function openStaffRequest(port: number, contentType = 'multipart/form-data; boundary=' + multipartBoundary, contentLength?: number) {
  const headers: Record<string, string> = { 'content-type': contentType };
  if (contentLength === undefined) headers['transfer-encoding'] = 'chunked';
  else headers['content-length'] = String(contentLength);
  let responseStarted = false;
  let rejectResponse!: (error: Error) => void;
  let request!: ClientRequest;
  const response = new Promise<{ status: number; body: any; headers: IncomingHttpHeaders }>((resolve, reject) => {
    rejectResponse = reject;
    request = httpRequest({ host: '127.0.0.1', port, method: 'POST', path: staffUploadRoute, headers }, (incoming) => {
      responseStarted = true;
      const body: Buffer[] = [];
      incoming.on('data', (chunk: Buffer) => body.push(chunk));
      incoming.on('end', () => {
        const raw = Buffer.concat(body).toString('utf8');
        try {
          resolve({ status: incoming.statusCode ?? 0, body: JSON.parse(raw), headers: incoming.headers });
        } catch {
          reject(new Error('Nest upload returned HTTP ' + (incoming.statusCode ?? 0) + ' with body ' + (raw || '<empty>')));
        }
      });
      incoming.on('aborted', () => reject(new Error('Nest upload response ended before its body was complete')));
    });
    request.setTimeout(2000, () => {
      const error = new Error('Nest upload fixture timed out');
      request.destroy(error);
      rejectResponse(error);
    });
    request.on('error', (error) => {
      if (!responseStarted) rejectResponse(error);
    });
  });
  const closed = new Promise<void>((resolve) => request.once('close', resolve));
  return { request, response, closed };
}

function sendMultipart(port: number, chunks: Buffer[], contentLength?: number, contentType?: string) {
  const client = openStaffRequest(port, contentType, contentLength);
  client.request.end(Buffer.concat(chunks));
  return client.response;
}

async function sendDeclaredOversize(port: number) {
  const client = openStaffRequest(port, 'multipart/form-data; boundary=' + multipartBoundary, MAX_MULTIPART_BODY_BYTES + 1);
  client.request.flushHeaders();
  try {
    return await client.response;
  } finally {
    client.request.destroy();
  }
}

function partialFileBody(): Buffer {
  return Buffer.from('--' + multipartBoundary + '\r\nContent-Disposition: form-data; name="file"; filename="fixture.pdf"\r\nContent-Type: application/pdf\r\n\r\npartial');
}
