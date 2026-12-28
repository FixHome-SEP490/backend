/**
 * V4 B2 (SM Console 21/12/2026): exact phone lookup on the staff order board. The number is matched whole after
 * normalising, never as a substring or suffix, and never echoed back except masked.
 */

/** Digits of a Vietnamese number in the stored 0xxx form, or null when the text is not one whole phone number. */
export function canonicalLookupPhone(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  const raw = input.trim();
  if (!raw || raw.length > 32 || !/^\+?[\d\s.()-]+$/.test(raw)) return null;
  let digits = raw.replace(/\D/g, '');
  let fromCountryCode = false;
  if (raw.startsWith('+')) {
    if (!digits.startsWith('84')) return null;
    digits = '0' + digits.slice(2);
    fromCountryCode = true;
  } else if (digits.startsWith('84') && (digits.length === 11 || digits.length === 12 || (digits.length === 13 && digits[2] === '0'))) {
    digits = '0' + digits.slice(2);
    fromCountryCode = true;
  }
  // "+84 090…" / "84090…": the national trunk 0 written after the country code is dropped, never kept as "00…".
  // Only after a country code: "00 65…" or "0090…" typed on their own are not Vietnamese numbers and stay refused.
  if (fromCountryCode && digits.startsWith('00')) digits = digits.slice(1);
  return /^0[1-9]\d{8,9}$/.test(digits) ? digits : null;
}

/** Both ways the same number may sit in users.phone_number once non-digits are stripped: 0xxx and 84xxx. */
export function storedPhoneForms(canonical: string): string[] {
  return [canonical, '84' + canonical.slice(1)];
}

/**
 * L07(b) B6: the raw values the same number may be stored as (0xxx, +84xxx, 84xxx), so users.phone_number is matched
 * whole on its unique index instead of stripping every row.
 */
export function rawStoredPhoneForms(canonical: string): string[] {
  const national = canonical.slice(1);
  return [canonical, `+84${national}`, `84${national}`];
}

/** 090•••4567: enough to tell two numbers apart on screen, never the whole number. */
export function maskLookupPhone(canonical: string): string {
  return `${canonical.slice(0, 3)}${'•'.repeat(Math.max(1, canonical.length - 7))}${canonical.slice(-4)}`;
}

export const PHONE_LOOKUP_MATCHES = ['CUSTOMER', 'CURRENT_TECHNICIAN', 'BOTH'] as const;
export type PhoneLookupMatch = (typeof PHONE_LOOKUP_MATCHES)[number];
export type PhoneLookupRole = 'CUSTOMER' | 'CURRENT_TECHNICIAN';

/** SQL: digits only of a phone column. */
export const PHONE_DIGITS_SQL = (column: string) => `regexp_replace(COALESCE(${column}, ''), '[^0-9]', '', 'g')`;

/** The customer of the order's own booking has this number. */
export const CUSTOMER_PHONE_SQL = `EXISTS (SELECT 1 FROM bookings plb JOIN users plc ON plc.id = plb.customer_id
  WHERE plb.id = o.booking_id AND ${PHONE_DIGITS_SQL('plc.phone_number')} IN (:...phoneForms))`;

/** The technician holding the order now (active assignment only, never someone who stepped off) has this number. */
export const CURRENT_TECHNICIAN_PHONE_SQL = `EXISTS (SELECT 1 FROM technician_assignments pla JOIN users plt ON plt.id = pla.technician_id
  WHERE pla.service_order_id = o.id AND pla.is_active = true AND ${PHONE_DIGITS_SQL('plt.phone_number')} IN (:...phoneForms))`;
