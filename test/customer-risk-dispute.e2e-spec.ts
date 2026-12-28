import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { customerHighRiskMap, customerRiskDetail } from '../src/modules/customer-risk/customer-risk';

// SELECT-only fixtures: CTEs shadow the tables the invoice read touches. No migrations, DDL, seeds or application
// startup; refuse remote/shared database connections.
const C1 = '00000000-0000-4000-8000-0000000000c1';
const STAFF = '00000000-0000-4000-8000-00000000057a';
const SO1 = '00000000-0000-4000-8000-000000000501';
const SO2 = '00000000-0000-4000-8000-000000000502';
const NOW = new Date();

describe('customer risk rule 1: a disputed inspection fee is not a debt (PostgreSQL)', () => {
  let client: Client | undefined;
  beforeAll(async () => {
    const host = process.env.DATABASE_HOST || '127.0.0.1';
    if (!['127.0.0.1', 'localhost'].includes(host) || process.env.DATABASE_SSL === 'true') {
      throw new Error('Refusing projection test outside disposable localhost PostgreSQL');
    }
    client = new Client({ host, port: Number(process.env.DATABASE_PORT || 5432),
      user: process.env.DATABASE_USER || 'postgres', password: process.env.DATABASE_PASSWORD || 'postgres',
      database: process.env.DATABASE_NAME || 'fixhome', connectionTimeoutMillis: 3000 });
    await client.connect();
  });
  afterAll(async () => { await client?.end(); });

  /** The invoice read runs on PostgreSQL over the fixtures; the other reads find nothing (reputation 100). */
  function manager(cases: Array<{ order: string; by: string; status: string }>) {
    const caseRows = cases.length
      ? cases.map((c) => `('${c.order}'::uuid, '${c.by}'::uuid, '${c.status}'::text)`).join(',')
      : `(NULL::uuid, NULL::uuid, NULL::text)`;
    const fixtures = `WITH
      invoices(id, service_order_id, kind, payment_status, issued_at) AS (
        VALUES ('00000000-0000-4000-8000-0000000001a1'::uuid, '${SO1}'::uuid, 'INSPECTION'::text, 'unpaid'::text, now() - interval '30 hours')),
      service_orders(id, booking_id) AS (VALUES ('${SO1}'::uuid, '00000000-0000-4000-8000-0000000000b1'::uuid)),
      bookings(id, customer_id) AS (VALUES ('00000000-0000-4000-8000-0000000000b1'::uuid, '${C1}'::uuid)),
      cash_settlements(service_order_id, status) AS (SELECT NULL::uuid, NULL::text WHERE false),
      visit_group_payments(rail, status, allocations) AS (SELECT NULL::text, NULL::text, NULL::jsonb WHERE false),
      support_cases(service_order_id, created_by_user_id, status) AS (SELECT * FROM (VALUES ${caseRows}) v(a, b, c) WHERE a IS NOT NULL)
      `;
    return {
      query: async (sql: string, params: unknown[] = []) => {
        if (sql.includes('FROM invoices')) return (await client!.query(fixtures + sql.trim(), params)).rows;
        if (sql.includes('FROM users')) return [{ id: C1, points: 100 }];
        return [];
      },
    };
  }

  it.each([
    { name: 'an open case of the customer on the same order: not counted', cases: [{ order: SO1, by: C1, status: 'open' }], counted: false },
    { name: 'a case in review: not counted', cases: [{ order: SO1, by: C1, status: 'in_review' }], counted: false },
    { name: 'a resolved case: counted again', cases: [{ order: SO1, by: C1, status: 'resolved' }], counted: true },
    { name: 'a rejected case: counted again', cases: [{ order: SO1, by: C1, status: 'rejected' }], counted: true },
    { name: 'an open case on another order: counted', cases: [{ order: SO2, by: C1, status: 'open' }], counted: true },
    { name: 'an open case opened by someone else: counted', cases: [{ order: SO1, by: STAFF, status: 'open' }], counted: true },
    { name: 'no case: counted', cases: [], counted: true },
  ])('$name', async ({ cases, counted }) => {
    const m = manager(cases);
    expect((await customerHighRiskMap(m as never, [C1], NOW)).get(C1)).toBe(counted);
    const detail = await customerRiskDetail(m as never, C1, NOW);
    expect(detail.reasons.some((r) => r.code === 'INSPECTION_FEE_OVERDUE')).toBe(counted);
  });
});
