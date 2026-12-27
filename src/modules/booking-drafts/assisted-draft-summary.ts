import type { AssistedQuote } from './assisted-booking-quote';
import type { AssistedBookingDraft, AssistedDraftStatus } from './entities/assisted-booking-draft.entity';

/** `urgent` ("Tới ngay") has no date and no session. */
export interface AssistedDraftSchedule { mode: 'scheduled' | 'urgent'; date: string | null; slot: string | null }

export function assistedDraftSchedule(row: AssistedBookingDraft): AssistedDraftSchedule {
  const data = (row.request?.data ?? {}) as { mode?: string; date?: string; slot?: string };
  return data.mode === 'urgent' ? { mode: 'urgent', date: null, slot: null }
    : { mode: 'scheduled', date: data.date ?? null, slot: data.slot ?? null };
}

/** What the draft card in the support chat shows, the same for the customer and the service manager: no address, no phone. */
export interface AssistedDraftSummary {
  id: string;
  caseId: string;
  status: AssistedDraftStatus;
  version: number;
  kind: 'booking' | 'visit_group';
  schedule: AssistedDraftSchedule;
  quote: AssistedQuote & { fingerprint: string };
  contextNote: string | null;
  expiresAt: string;
  bookingId: string | null;
  visitGroupId: string | null;
}

export function assistedDraftSummary(row: AssistedBookingDraft, now = Date.now()): AssistedDraftSummary {
  return {
    id: row.id, caseId: row.caseId,
    // The stored row turns EXPIRED lazily; a reader sees it at once.
    status: row.status === 'PENDING' && row.expiresAt.getTime() <= now ? 'EXPIRED' : row.status,
    version: row.version, kind: row.kind,
    schedule: assistedDraftSchedule(row),
    quote: { ...row.quote, fingerprint: row.quoteFingerprint }, contextNote: row.contextNote,
    expiresAt: row.expiresAt.toISOString(), bookingId: row.bookingId, visitGroupId: row.visitGroupId,
  };
}
