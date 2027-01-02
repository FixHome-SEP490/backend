import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bookingStageSql, orderActiveRankSql, orderStageSql, REPAIR_STAGES, REQUEST_STAGES } from '../src/shared/utils/customer-activity-stage';

// SELECT-only fixtures: CTEs shadow all production tables. No migrations, DDL,
// seeds or application startup; refuse remote/shared database connections.
describe('Customer activity stages PostgreSQL projection', () => {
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

  const STOP = 'TECHNICIAN_ONSITE_STOP_FINALIZED';
  it.each([
    { name: 'working', booking: 'matched', order: 'under_repair', active: true, released: null, stages: ['repair:in_progress'] },
    { name: 'stopped while repairing', booking: 'matched', order: 'under_repair', active: false, released: STOP, stages: ['repair:cancelled'] },
    { name: 'stopped before the repair', booking: 'matched', order: 'en_route', active: false, released: STOP, stages: ['repair:cancelled'] },
    { name: 'waiting for a replacement', booking: 'matching', order: 'en_route', active: false, released: 'withdrew', stages: ['request:no_technician'] },
    { name: 'taken over by a replacement', booking: 'matched', order: 'en_route', active: true, released: 'withdrew', stages: ['repair:in_progress'] },
    { name: 'completed', booking: 'matched', order: 'completed', active: true, released: null, stages: ['repair:completed'] },
    { name: 'cancelled', booking: 'cancelled', order: 'cancelled', active: false, released: 'cancelled', stages: ['repair:cancelled'] },
    { name: 'request still searching', booking: 'matching', order: null, active: false, released: null, stages: ['request:sent'] },
  ])('$name is counted once, under $stages', async ({ booking, order, active, released, stages }) => {
    const result = await client!.query(`WITH
      bookings AS (SELECT 'b'::text AS id, $1::text AS status),
      service_orders AS (SELECT 'o'::text AS id, 'b'::text AS booking_id, $2::text AS status WHERE $2::text IS NOT NULL),
      technician_assignments AS (
        SELECT 'o'::text AS service_order_id, true AS is_active, NULL::text AS unassign_reason WHERE $3::boolean
        UNION ALL SELECT 'o', false, $4::text WHERE $4::text IS NOT NULL)
      SELECT stage FROM (
        ${REPAIR_STAGES.map((s) => `SELECT 'repair:${s}' AS stage FROM service_orders o WHERE ${orderStageSql(s)}`).join(' UNION ALL ')}
        UNION ALL
        ${REQUEST_STAGES.map((s) => `SELECT 'request:${s}' AS stage FROM bookings b WHERE ${bookingStageSql(s)}`).join(' UNION ALL ')}
      ) counted ORDER BY stage`, [booking, order, active, released]);
    expect(result.rows.map((row) => row.stage)).toEqual(stages);
  });

  it('lists work going on first; an order stopped on site ranks with the closed ones, however new', async () => {
    const result = await client!.query(`WITH
      service_orders AS (SELECT * FROM (VALUES ('stopped', 'under_repair'), ('working', 'under_repair'), ('done', 'completed')) t(id, status)),
      technician_assignments AS (SELECT * FROM (VALUES ('stopped', false, '${STOP}'), ('working', true, NULL), ('done', true, NULL)) t(service_order_id, is_active, unassign_reason))
      SELECT o.id, ${orderActiveRankSql('o')} AS rank FROM service_orders o ORDER BY o.id`);
    expect(result.rows).toEqual([{ id: 'done', rank: 1 }, { id: 'stopped', rank: 1 }, { id: 'working', rank: 0 }]);
  });
});
