import type { ObjectLiteral, SelectQueryBuilder } from 'typeorm';
import { andWhereTextMatches } from './list-search';

/**
 * FINAL F09: one person search for the review queues (the list-page search: name and email without accents, phone
 * digits in 0…/+84… form, LIKE wildcards escaped). `user` is the alias of the joined users row.
 */
export function applyPersonSearch<T extends ObjectLiteral>(qb: SelectQueryBuilder<T>, user: string, search: string | undefined): void {
  andWhereTextMatches(qb, [`"${user}".full_name`, `"${user}".email`], search, { phoneColumn: `"${user}".phone_number` });
}

/** FINAL F09: `column >= dateFrom` and `column < dateTo` when given (ISO instants, validated by the DTO). */
export function applyDateRange<T extends ObjectLiteral>(qb: SelectQueryBuilder<T>, column: string, range: { dateFrom?: string; dateTo?: string }): void {
  if (range.dateFrom) qb.andWhere(`${column} >= :qfDateFrom`, { qfDateFrom: new Date(range.dateFrom) });
  if (range.dateTo) qb.andWhere(`${column} < :qfDateTo`, { qfDateTo: new Date(range.dateTo) });
}
