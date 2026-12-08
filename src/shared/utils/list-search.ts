import { ObjectLiteral, SelectQueryBuilder } from 'typeorm';
import { Transform } from 'class-transformer';
import { VN_FROM, VN_TO, foldVietnamese } from '../../modules/technicians/admin-technicians.service';

/**
 * Text search for list pages (PO 12/10/2026: every table pages on the server, so search must too).
 * Each column is compared without case or Vietnamese accents, so "dieu hoa" finds "Điều hòa".
 */
export function andWhereTextMatches<T extends ObjectLiteral>(
  qb: SelectQueryBuilder<T>,
  columns: string[],
  search: string | undefined,
  options: { phoneColumn?: string } = {},
): void {
  // BUG DETECTOR 153: Postgres rejects NUL bytes in text parameters, so drop control characters first.
  // eslint-disable-next-line no-control-regex
  const folded = foldVietnamese((search ?? '').replace(/[\u0000-\u001F\u007F]/g, '').trim());
  if (!folded || !columns.length) return;
  const clauses = columns.map((column) => `translate(lower(COALESCE(${column}, '')), :vnFrom, :vnTo) LIKE :folded ESCAPE '\\'`);
  const digits = options.phoneColumn ? phoneSearchDigits(search) : null;
  if (digits) clauses.push(`regexp_replace(COALESCE(${options.phoneColumn}, ''), '[^0-9]', '', 'g') LIKE :phoneDigits`);
  const escaped = folded.replace(/[\\%_]/g, (ch) => '\\' + ch);
  qb.andWhere(`(${clauses.join(' OR ')})`, { vnFrom: VN_FROM, vnTo: VN_TO, folded: `%${escaped}%`, ...(digits ? { phoneDigits: `%${digits}%` } : {}) });
}

/**
 * A search that reads as a phone number, as digits only and in the stored 0xxx form:
 * "+84 90 123 4567", "84901234567" and "090.123.4567" all give "0901234567".
 * Null when the text is not a phone number (has letters, or fewer than 3 digits).
 */
export function phoneSearchDigits(search: string | undefined): string | null {
  const raw = (search ?? '').trim();
  if (!/^\+?[\d\s.()-]+$/.test(raw)) return null;
  let digits = raw.replace(/\D/g, '');
  if (raw.startsWith('+84')) digits = '0' + digits.slice(2);
  else if (digits.length === 11 && digits.startsWith('84')) digits = '0' + digits.slice(2);
  return digits.length >= 3 ? digits : null;
}

/** `?statuses=a,b` → ['a', 'b'], so class-validator checks each value. */
export const CsvToArray = () =>
  Transform(({ value }) =>
    typeof value === 'string'
      ? value
          .split(',')
          .map((part) => part.trim())
          .filter(Boolean)
      : value,
  );
