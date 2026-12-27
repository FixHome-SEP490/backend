import type { AssistedQuote } from './assisted-booking-quote';
import type { AssistedBookingDraft, AssistedDraftStatus } from './entities/assisted-booking-draft.entity';

/** What the draft card in the support chat shows, the same for the customer and the service manager: no address, no phone. */
export interface AssistedDraftSummary {
  id: string;
  caseId: string;
  status: AssistedDraftStatus;
  version: number;
  kind: 'booking' | 'visit_group';
  schedule: { mode: 'scheduled'; date: string | null; slot: string | null };
  quote: AssistedQuote & { fingerprint: string };
  contextNote: string | null;
  expiresAt: string;
  bookingId: string | null;
  visitGroupId: string | null;
}

export function assistedDraftSummary(row: AssistedBookingDraft, now = Date.now()): AssistedDraftSummary {
  const data = (row.request?.data ?? {}) as { date?: string; slot?: string };
  return {
    id: row.id, caseId: row.caseId,
    // The stored row turns EXPIRED lazily; a reader sees it at once.
    status: row.status === 'PENDING' && row.expiresAt.getTime() <= now ? 'EXPIRED' : row.status,
    version: row.version, kind: row.kind,
    schedule: { mode: 'scheduled', date: data.date ?? null, slot: data.slot ?? null },
    quote: { ...row.quote, fingerprint: row.quoteFingerprint }, contextNote: row.contextNote,
    expiresAt: row.expiresAt.toISOString(), bookingId: row.bookingId, visitGroupId: row.visitGroupId,
  };
}
