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
  if (raw.startsWith('+')) {
    if (!digits.startsWith('84')) return null;
    digits = '0' + digits.slice(2);
  } else if (digits.startsWith('84') && (digits.length === 11 || digits.length === 12)) {
    digits = '0' + digits.slice(2);
  }
  return /^0\d{9,10}$/.test(digits) ? digits : null;
}

/** Both ways the same number may sit in users.phone_number once non-digits are stripped: 0xxx and 84xxx. */
export function storedPhoneForms(canonical: string): string[] {
  return [canonical, '84' + canonical.slice(1)];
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
