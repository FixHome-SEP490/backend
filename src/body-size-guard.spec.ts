import { describe, expect, it, vi } from 'vitest';
import { PayloadTooLargeException } from '@nestjs/common';
import type { Request, Response } from 'express';
import { formBodySizeGuard, MAX_FORM_BODY_BYTES, MAX_MULTIPART_BODY_BYTES, MAX_TWO_PHOTO_MULTIPART_BODY_BYTES } from './setup-app';

const run = (url: string, length: number, contentType = 'application/json') => {
  const next = vi.fn();
  formBodySizeGuard({ originalUrl: url, headers: { 'content-length': String(length), 'content-type': contentType } } as unknown as Request, {} as Response, next);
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
    for (const url of ['/api/v1/media/booking-photo-upload', '/api/v1/media/upload', '/api/v1/service-orders/9b0c/evidence', '/api/v1/part-requests/9b0c/delivery/evidence']) {
      expect(run(url, 6 * MAX_FORM_BODY_BYTES, form)).toBeUndefined();
      expect(run(url, MAX_MULTIPART_BODY_BYTES + 1, form)).toBeInstanceOf(PayloadTooLargeException);
    }
    expect(run('/api/v1/media/booking-photo-upload', 6 * MAX_FORM_BODY_BYTES)).toBeInstanceOf(PayloadTooLargeException);
    expect(run('/api/v1/bookings', 6 * MAX_FORM_BODY_BYTES, form)).toBeInstanceOf(PayloadTooLargeException);
    expect(run('/api/v1/media/booking-photo-upload/x', 6 * MAX_FORM_BODY_BYTES, form)).toBeInstanceOf(PayloadTooLargeException);
  });

  it('lets the two check-in face photos up (a 413 here made every check-in face upload fail)', () => {
    const form = 'multipart/form-data; boundary=x';
    const url = '/api/v1/service-orders/9b0c/checkin-face';
    expect(run(url, 8 * MAX_FORM_BODY_BYTES, form)).toBeUndefined();
    expect(run('/api/v1/warranty-claims/9b0c/checkin-face', 8 * MAX_FORM_BODY_BYTES, form)).toBeUndefined();
    expect(run(url, MAX_TWO_PHOTO_MULTIPART_BODY_BYTES + 1, form)).toBeInstanceOf(PayloadTooLargeException);
    expect(run(url, 8 * MAX_FORM_BODY_BYTES)).toBeInstanceOf(PayloadTooLargeException);
  });
});
