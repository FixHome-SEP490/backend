import { BadRequestException } from '@nestjs/common';
import type { CreateBookingDto } from '../bookings/booking.dto';
import type { CreateVisitGroupDto } from '../visit-groups/visit-group.dto';
import { assertBoundedDraftJson, parseDraftSubmit } from './booking-draft.dto';

export type AssistedRequest = { kind: 'booking'; data: CreateBookingDto } | { kind: 'visit_group'; data: CreateVisitGroupDto };

/** DECISIONS_R4 D1: customer-owned uploads, AI sessions, client keys and free time windows are never staff input. */
// inspectionFeeConsent, guaranteeConsent: only the customer agrees to these, when accepting, and beside `request`, never inside it (for
// either author; a visit's items refuse them as unknown fields). So the draft the staff member reads never holds a consent.
const FORBIDDEN_DATA_KEYS = ['mediaUrls', 'photoUploadIds', 'aiDiagnosisId', 'aiSessionId', 'idempotencyKey', 'preferredStartAt', 'preferredEndAt', 'inspectionFeeConsent', 'guaranteeConsent'];
const FORBIDDEN_ITEM_KEYS = ['photoUploadIds', 'mediaUrls'];
/** The customer may add their own private uploads while confirming; the booking flow checks who uploaded them. */
const CUSTOMER_KEYS = ['photoUploadIds'];
const TEXT_KEYS = ['description', 'customerNote', 'deviceLabel'];

const invalid = (message = 'Nội dung bản nháp đặt lịch không hợp lệ.'): never => { throw new BadRequestException(message); };
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

/** No links, no control characters: the customer reads this text as written by FixHome. */
export function assertPlainStaffText(value: unknown, max: number): string {
  if (typeof value !== 'string' || value.length > max) return invalid();
  if ([...value].some((character) => {
    const code = character.charCodeAt(0);
    return code === 127 || (code < 32 && ![9, 10, 13].includes(code));
  }) || /(?:https?:|data:|blob:|file:|www\.)/i.test(value)) invalid('Nội dung không được chứa đường dẫn hoặc ký tự điều khiển.');
  return value;
}

function checkTexts(source: Record<string, unknown>): void {
  for (const key of TEXT_KEYS) if (key in source && source[key] !== null && source[key] !== undefined) assertPlainStaffText(source[key], 5000);
}

/**
 * Staff request for a booking or a visit group, as the customer's accept will submit it. Validated by the same
 * parser the customer's own draft submit uses, plus the D1 allow-list. Two arrivals, as when customers book themselves:
 * `scheduled` with a date and a session, or `urgent` ("Tới ngay") with neither.
 */
export function parseAssistedRequest(value: unknown, author: 'staff' | 'customer' = 'staff'): AssistedRequest {
  assertBoundedDraftJson(value);
  if (!record(value) || !record(value.data)) return invalid();
  const data = value.data;
  const refused = (keys: string[], source: Record<string, unknown>) =>
    keys.some((key) => key in source && !(author === 'customer' && CUSTOMER_KEYS.includes(key)));
  if (refused(FORBIDDEN_DATA_KEYS, data)) invalid('Bản nháp của nhân viên không gửi kèm ảnh, phiên trợ lý, khung giờ tự do, đồng ý phí kiểm tra hay khoản đảm bảo.');
  if (data.mode === 'urgent') {
    if ('date' in data || 'slot' in data) invalid('Đơn "Tới ngay" không kèm ngày và buổi.');
  } else if (data.mode !== 'scheduled' || typeof data.date !== 'string' || typeof data.slot !== 'string') {
    invalid('Hãy chọn "Tới ngay", hoặc chọn ngày và buổi.');
  }
  checkTexts(data);
  if (value.kind === 'visit_group') {
    if (!Array.isArray(data.items)) return invalid();
    for (const item of data.items) {
      if (!record(item) || refused(FORBIDDEN_ITEM_KEYS, item)) invalid('Bản nháp của nhân viên không gửi kèm ảnh.');
      checkTexts(item as Record<string, unknown>);
    }
  }
  return parseDraftSubmit(value) as AssistedRequest;
}

/** What the draft keeps of a confirmed request: the service manager reads it, so the customer's upload ids stay with the booking. */
export function withoutUploads(request: Record<string, unknown>): { kind: 'booking' | 'visit_group'; data: Record<string, unknown> } {
  const strip = ({ photoUploadIds: _uploads, ...rest }: Record<string, unknown>) => rest;
  const data = strip(request.data as Record<string, unknown>);
  if (Array.isArray(data.items)) data.items = data.items.map((item) => strip(item as Record<string, unknown>));
  return { kind: request.kind as 'booking' | 'visit_group', data };
}
