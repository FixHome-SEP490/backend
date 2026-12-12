import {
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
  PayloadTooLargeException,
  UnsupportedMediaTypeException,
  BadRequestException,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { MulterOptions } from '@nestjs/platform-express/multer/interfaces/multer-options.interface';
import type { Request, Response } from 'express';
import { EMPTY, Observable, of } from 'rxjs';
import { Transform } from 'node:stream';
import { MAX_MULTIPART_BODY_BYTES } from '../../setup-app';

const MIB = 1024 * 1024;

export const STAFF_SUPPLEMENT_UPLOAD_LIMITS = Object.freeze({
  fieldNameSize: 64,
  fieldSize: 4_000,
  fields: 3,
  fileSize: 10 * MIB,
  files: 1,
  parts: 4,
});

interface BusboyFile extends NodeJS.ReadableStream {
  once(event: 'limit', listener: () => void): this;
}

interface BusboyLike extends NodeJS.WritableStream {
  destroyed: boolean;
  on(event: 'file', listener: (_fieldName: string, file: BusboyFile) => void): this;
  destroy(error?: Error): this;
}

type RequestFailure = { kind: 'request-failure'; error?: Error };
type ParseResult = { kind: 'parsed' } | { kind: 'parser-error'; error: unknown };

@Injectable()
export class StaffSupplementUploadInterceptor implements NestInterceptor {
  async intercept(context: ExecutionContext, next: CallHandler): Promise<Observable<unknown>> {
    const http = context.switchToHttp();
    const request = http.getRequest<Request>();
    const response = http.getResponse<Response>();

    if (requestIsUnavailable(request, response)) return of(undefined);
    if (!isMultipart(request)) {
      throw new UnsupportedMediaTypeException('Expected multipart/form-data');
    }

    let receivedBytes = 0;
    let exceeded = false;
    let counter: Transform | undefined;
    let busboy: BusboyLike | undefined;
    let removeFailureListeners = () => undefined;
    let bodyLimitError: PayloadTooLargeException | undefined;
    let resolveBodyLimit!: (error: PayloadTooLargeException) => void;
    const bodyLimit = new Promise<PayloadTooLargeException>((resolve) => {
      resolveBodyLimit = resolve;
    });

    const rejectBody = (error: PayloadTooLargeException) => {
      if (exceeded) return;
      exceeded = true;
      bodyLimitError = error;
      request.unpipe(counter);
      counter?.unpipe(busboy);
      request.pause();

      // Busboy still uses its current file stream after emitting 'limit'.
      queueMicrotask(() => {
        if (busboy && !busboy.destroyed) busboy.destroy(error);
        stopUnreadRequestAfterResponse(request, response);
      });
      resolveBodyLimit(error);
    };

    const sourceFailure = new Promise<RequestFailure>((resolve) => {
      const onAborted = () => resolve({ kind: 'request-failure', error: new Error('Request aborted') });
      const onError = (error: Error) => resolve({ kind: 'request-failure', error });
      const onClose = () => {
        if (!request.complete && !request.readableEnded) {
          resolve({ kind: 'request-failure', error: new Error('Request closed before completion') });
        }
      };
      request.once('aborted', onAborted);
      request.once('error', onError);
      request.once('close', onClose);
      removeFailureListeners = () => {
        request.removeListener('aborted', onAborted);
        request.removeListener('error', onError);
        request.removeListener('close', onClose);
      };
    });

    try {
      if (requestIsUnavailable(request, response)) return of(undefined);

      const parserOptions = {
        limits: STAFF_SUPPLEMENT_UPLOAD_LIMITS,
        streamHandler: (source: Request, target: BusboyLike) => {
          busboy = target;
          counter = new Transform({
            transform(chunk: Buffer | string, _encoding, callback) {
              const byteLength = Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(chunk);
              receivedBytes += byteLength;
              if (receivedBytes > MAX_MULTIPART_BODY_BYTES) {
                rejectBody(new PayloadTooLargeException('Request payload is too large'));
                callback();
                return;
              }
              callback(null, chunk);
            },
          });

          target.on('file', (_fieldName, file) => {
            file.once('limit', () => rejectBody(new PayloadTooLargeException('Request payload is too large')));
          });
          source.pipe(counter);
          counter.pipe(target);
        },
      };
      const Parser = FileInterceptor('file', parserOptions as MulterOptions);
      const parser = new Parser();
      const parserResult: Promise<ParseResult> = Promise.resolve()
        .then(() => parser.intercept(context, { handle: () => EMPTY }))
        .then(() => ({ kind: 'parsed' as const }), (error: unknown) => ({ kind: 'parser-error' as const, error }));
      const parsedAndEnded = parserResult.then(async (parsed): Promise<ParseResult> => {
        if (parsed.kind !== 'parsed') return parsed;
        try {
          await waitForRequestEnd(request);
          return parsed;
        } catch (error) {
          return { kind: 'parser-error', error };
        }
      });

      const result = await Promise.race([
        parsedAndEnded,
        bodyLimit.then((error) => ({ kind: 'body-limit' as const, error })),
        sourceFailure,
      ]);

      if (result.kind === 'body-limit') throw result.error;
      if (result.kind === 'request-failure') {
        if (requestIsUnavailable(request, response)) return of(undefined);
        throw new BadRequestException('Multipart request could not be read');
      }
      if (result.kind === 'parser-error') {
        if (bodyLimitError) throw bodyLimitError;
        if (requestIsUnavailable(request, response)) return of(undefined);
        if (!counter) {
          request.pause();
          stopUnreadRequestAfterResponse(request, response);
        }
        throw result.error;
      }

      if (requestIsUnavailable(request, response)) return of(undefined);
      return next.handle();
    } finally {
      removeFailureListeners();
      counter?.unpipe(busboy);
      if (counter && !counter.destroyed) counter.destroy();
    }
  }
}

function isMultipart(request: Request): boolean {
  const contentType = request.headers['content-type'];
  return typeof contentType === 'string' && /^multipart\/form-data(?:\s*;|$)/i.test(contentType);
}

function requestIsUnavailable(request: Request, response: Response): boolean {
  const aborted = (request as Request & { readableAborted?: boolean }).readableAborted === true;
  return request.aborted || aborted || (request.destroyed && !request.complete) || response.destroyed;
}

function stopUnreadRequestAfterResponse(request: Request, response: Response): void {
  const stop = () => {
    response.removeListener('finish', stop);
    response.removeListener('close', stop);
    if (!request.destroyed) request.destroy();
  };
  if (response.writableFinished || response.destroyed) stop();
  else {
    // The unread body will be discarded by closing this connection after the response.
    response.setHeader('Connection', 'close');
    response.once('finish', stop);
    response.once('close', stop);
  }
}

function waitForRequestEnd(request: Request): Promise<void> {
  if (request.readableEnded || request.complete) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      request.removeListener('end', onEnd);
      request.removeListener('aborted', onAborted);
      request.removeListener('error', onError);
      request.removeListener('close', onClose);
    };
    const onEnd = () => {
      cleanup();
      resolve();
    };
    const onAborted = () => {
      cleanup();
      reject(new Error('Request aborted'));
    };
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    const onClose = () => {
      if (request.readableEnded || request.complete) {
        cleanup();
        resolve();
      } else {
        cleanup();
        reject(new Error('Request closed before completion'));
      }
    };
    request.once('end', onEnd);
    request.once('aborted', onAborted);
    request.once('error', onError);
    request.once('close', onClose);
  });
}
