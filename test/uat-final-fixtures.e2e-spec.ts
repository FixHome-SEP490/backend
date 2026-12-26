/**
 * FINAL 23/12 UAT fixtures, isolated PostgreSQL gate: on a throwaway database with every migration applied, the seed
 * builds every alias, the accounts can log in, reset removes what hangs off them (never the accounts) and the cycle
 * runs twice; the three gates refuse a database or an env that is not marked for UAT. Written for CI; never connects
 * to a shared or remote database, and the fixture script itself is never run anywhere else from this repository.
 */
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { Client } from 'pg';
import { DataSource } from 'typeorm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ReturnRequestStatus } from '../src/modules/technician-cooperation/entities/technician-return-request.entity';
import { CashSettlementStatus, ServiceOrderStatus, SupportCaseType, WithdrawalStatus } from '../src/shared/enums';
import { MIN_WITHDRAWAL_AMOUNT } from '../src/modules/wallet/dto/withdrawal.dto';
import type { HoldState } from '../src/modules/technician-cooperation/entities/technician-security-hold.entity';

const runtimeRequire = createRequire(resolve('package.json'));
const enabled = process.env.UAT_FIXTURES_ISOLATED_PG === '1';
const HELD: HoldState = 'HELD';
const REQUESTED: ReturnRequestStatus = 'REQUESTED';
type Any = any; // eslint-disable-line @typescript-eslint/no-explicit-any

describe.skipIf(!enabled)('FINAL UAT fixtures isolated PostgreSQL gate', () => {
  const database = `fixhome_uat_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
  let admin: Client;
  let db: DataSource;
  let F: Any;
  let faceEvidenceGaps: (manager: unknown, rows: unknown[]) => Promise<string[]>;
  const credentials = {
    host: process.env.DATABASE_HOST || '127.0.0.1',
    port: Number(process.env.DATABASE_PORT || 5432),
    user: process.env.DATABASE_USER || 'postgres',
    password: process.env.DATABASE_PASSWORD || 'postgres',
  };
  // Synthetic values for this throwaway database only.
  const env = { FIXHOME_UAT_FIXTURES: '1', FIXHOME_ENV: 'uat', UAT_FIXTURE_PASSWORD: `ci-${randomUUID()}`, UAT_FIXTURE_RESERVE_VND: '5000' };

  beforeAll(async () => {
    if (!['127.0.0.1', 'localhost'].includes(credentials.host) || process.env.DATABASE_SSL === 'true') {
      throw new Error('Refusing UAT fixture gate outside a disposable localhost/CI PostgreSQL');
    }
    admin = new Client({ ...credentials, database: process.env.DATABASE_NAME || 'fixhome' });
    await admin.connect();
    await admin.query(`CREATE DATABASE "${database}"`);
    db = await new DataSource({
      type: 'postgres', ...credentials, username: credentials.user, database, synchronize: false, logging: false,
      entities: [resolve('dist/**/*.entity.js')], migrations: [resolve('dist/database/migrations/*.js')], migrationsTransactionMode: 'each',
    }).initialize();
    await db.runMigrations();
    F = runtimeRequire('./dist/database/seeds/uat-final-fixtures.js');
    ({ faceEvidenceGaps } = runtimeRequire('./dist/modules/service-orders/checkin-face-review.service.js'));
  }, 300000);

  afterAll(async () => {
    if (db?.isInitialized) await db.destroy();
    if (admin) {
      await admin.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`).catch(() => undefined);
      await admin.end().catch(() => undefined);
    }
  }, 60000);

  const count = async (sql: string, params: unknown[] = []) => Number((await db.query(sql, params))[0].n);

  it('refuses without the flag, on FIXHOME_ENV=production, and on a database without the UAT marker', async () => {
    await expect(F.seedUatFixtures(db, { ...env, FIXHOME_UAT_FIXTURES: undefined })).rejects.toThrow('FIXHOME_UAT_FIXTURES=1');
    await expect(F.resetUatFixtures(db, { ...env, FIXHOME_ENV: 'Production' })).rejects.toThrow('FIXHOME_ENV is production');
    await expect(F.seedUatFixtures(db, { ...env, PAYOUT_PROVIDER: 'payos' })).rejects.toThrow('UAT_PAYOUT_SANDBOX_CONFIRMED=1');
    await expect(F.seedUatFixtures(db, env)).rejects.toThrow('uat.fixtures_allowed=on');
    expect(await count(`SELECT count(*)::int AS n FROM users WHERE email LIKE '%@uat-fixture.fixhome.invalid'`)).toBe(0);
  });

  it('seeds every alias, logs in, resets without deleting accounts, and runs the cycle twice', async () => {
    await db.query(`INSERT INTO system_configs (key, value, value_type, description) VALUES ('uat.fixtures_allowed', 'on', 'enum', 'CI only')`);
    await expect(F.seedUatFixtures(db, { ...env, UAT_FIXTURE_PASSWORD: 'short' })).rejects.toThrow('UAT_FIXTURE_PASSWORD');
    await expect(F.seedUatFixtures(db, { ...env, UAT_FIXTURE_RESERVE_VND: '10000' })).rejects.toThrow('UAT_FIXTURE_RESERVE_VND');
    for (let round = 0; round < 2; round++) {
      // Round two also proves the confirmed payOS path is allowed (the operator checked the keys are not live).
      const catalog = await F.seedUatFixtures(db, round ? { ...env, PAYOUT_PROVIDER: 'payos', UAT_PAYOUT_SANDBOX_CONFIRMED: '1' } : env);
      expect(Object.keys(catalog.accounts).sort()).toEqual(['ADM-A', 'EXIT-CLEAR', 'EXIT-OPEN-CLAIM', 'EXIT-SECOND', 'KH-A', 'KH-B',
        'KTV-A', 'KTV-B', 'KTV-C', 'KYC-PENDING', 'RETURN-PENDING', 'SM-A', 'SM-L']);
      for (const alias of ['AREA-ACTIVE', 'AREA-PAUSED', 'SKILL-A', 'SKILL-B', 'ORDER-SOLO', 'VISIT-GROUP', 'ORDER-ONGOING', 'ORDER-WARRANTY',
        'WARRANTY-READY', 'WARRANTY-TRANSFER', 'WALLET-A', 'WALLET-B', 'KYC-PENDING', 'EXIT-OPEN-CLAIM', 'EXIT-CLEAR', 'EXIT-SECOND', 'RETURN-PENDING',
        'CASE-CHAT', 'CASE-CASH', 'FACE-READY', 'FACE-MISSING', 'WITHDRAWAL-A']) {
        expect(catalog.fixtures[alias]?.id, alias).toEqual(expect.any(String));
      }
      expect(catalog.fakeMoney.note).toContain('Tiền giả');
      expect(await F.verifyUatLogins(db, env.UAT_FIXTURE_PASSWORD)).toEqual([]);
      expect(await count(`SELECT count(*)::int AS n FROM service_areas WHERE district_code = '00008' AND NOT is_active`)).toBe(1);
      // EXIT-SECOND: two exits. PO 26/12/2026: the security reserve is gone, so neither holds anything; the config is put back afterwards.
      const second = catalog.accounts['EXIT-SECOND'].id;
      expect(await count(`SELECT count(*)::int AS n FROM technician_exit_episodes WHERE technician_id = $1`, [second])).toBe(2);
      expect(await count(`SELECT count(*)::int AS n FROM technician_security_holds WHERE technician_id = $1 AND state = $2`, [second, HELD])).toBe(0);
      expect((await db.query(`SELECT value FROM system_configs WHERE key = 'technician.cooperation_reserve_sandbox'`))[0].value).toBe('off');
      expect(await count(`SELECT count(*)::int AS n FROM technician_return_requests WHERE status = $1`, [REQUESTED])).toBe(1);
      // CASE-CHAT: one unread message on each thread; CASE-CASH: a disputed cash settlement behind the case.
      expect(await db.query(`SELECT channel FROM support_case_messages WHERE case_id = $1 ORDER BY channel`, [catalog.fixtures['CASE-CHAT'].id]))
        .toEqual([{ channel: 'customer' }, { channel: 'technician' }]);
      expect(await count(`SELECT count(*)::int AS n FROM cash_settlements s JOIN support_cases c ON c.service_order_id = s.service_order_id
        WHERE c.id = $1 AND c.case_type = $2 AND s.status = $3`, [catalog.fixtures['CASE-CASH'].id, SupportCaseType.CASH_MISMATCH, CashSettlementStatus.DISPUTED])).toBe(1);
      // FACE-READY passes the F03 evidence rule, FACE-MISSING lacks both photos.
      const reviewRow = (id: string) => db.getRepository('CheckinFaceReview').findOneByOrFail({ id });
      expect(await faceEvidenceGaps(db.manager, [await reviewRow(catalog.fixtures['FACE-READY'].id)])).toEqual([]);
      expect((await faceEvidenceGaps(db.manager, [await reviewRow(catalog.fixtures['FACE-MISSING'].id)])).sort())
        .toEqual(['checkin_photo_missing', 'registered_photo_missing']);
      // No fixture can ask for a payout: withdrawable (withdrawal formula) under the minimum, no payout destination,
      // and every balance equals its last wallet line (history consistent, U16).
      const fixtureIds = Object.values(catalog.accounts).map((a: Any) => a.id);
      const wallets = await db.query(`SELECT w.id, w.technician_id, w.balance::bigint AS balance,
          (SELECT t.balance_after FROM wallet_transactions t WHERE t.wallet_id = w.id ORDER BY t.created_at DESC, t.id DESC LIMIT 1) AS last_after,
          -- No migration creates wallet.minimum_balance; every reader (WalletService, eligibility, cooperation) falls back to 200000.
          COALESCE((SELECT value FROM system_configs WHERE key = 'wallet.minimum_balance'), '200000')::bigint AS minimum,
          (SELECT COALESCE(SUM(amount_vnd), 0) FROM technician_security_reserves r WHERE r.technician_id = w.technician_id
             AND r.state = 'HELD' AND r.hold_id IS NULL) AS reserved
        FROM wallets w WHERE w.technician_id = ANY($1)`, [fixtureIds]);
      expect(wallets.length).toBeGreaterThanOrEqual(8);
      for (const w of wallets) {
        expect(Number(w.balance) - Number(w.minimum) - Number(w.reserved), w.technician_id).toBeLessThan(MIN_WITHDRAWAL_AMOUNT);
        expect(Number(w.balance) - Number(w.minimum), w.technician_id).toBeGreaterThanOrEqual(0);
        expect(Number(w.last_after), w.technician_id).toBe(Number(w.balance));
      }
      expect(await count(`SELECT (SELECT count(*) FROM technician_bank_accounts WHERE technician_id = ANY($1))
        + (SELECT count(*) FROM customer_bank_accounts WHERE customer_id = ANY($1)) AS n`, [fixtureIds])).toBe(0);
      // WITHDRAWAL-A: finished rows only, nothing a payout reconciler would pick up.
      expect(await count(`SELECT (SELECT count(*) FROM withdrawal_requests WHERE technician_id = ANY($1) AND status <> $2)
        + (SELECT count(*) FROM customer_withdrawal_requests WHERE customer_id = ANY($1) AND status <> $3) AS n`,
      [Object.values(catalog.accounts).map((a: Any) => a.id), WithdrawalStatus.REJECTED, WithdrawalStatus.FAILED])).toBe(0);

      const ids = Object.values(catalog.accounts).map((a: Any) => a.id);
      // A guarantee kept after a review and one still waiting for it, each on a fixture case: the reset may not unlink either.
      await db.query(`INSERT INTO booking_guarantees (customer_id, booking_id, policy_version, amount_vnd, technician_share_bps, status, retained_vnd,
          technician_share_vnd, platform_share_vnd, technician_id, support_case_id, settled_at)
        SELECT c.customer_id, c.booking_id, 'BG1-50000-9000', 50000, 9000, 'RETAINED', 50000, 45000, 5000, c.technician_id, c.id, now() FROM support_cases c WHERE c.id = $1`,
      [catalog.fixtures['CASE-CHAT'].id]);
      await db.query(`INSERT INTO booking_guarantees (customer_id, booking_id, policy_version, amount_vnd, technician_share_bps, status, technician_id, support_case_id)
        SELECT c.customer_id, c.booking_id, 'BG1-50000-9000', 50000, 9000, 'REVIEW_PENDING', c.technician_id, c.id FROM support_cases c WHERE c.id = $1`,
      [catalog.fixtures['CASE-CASH'].id]);

      const counts = await F.resetUatFixtures(db, env);
      expect(counts.booking_guarantees).toBe(2);
      expect(await count('SELECT count(*)::int AS n FROM booking_guarantees WHERE customer_id = ANY($1)', [ids])).toBe(0);
      expect(await count('SELECT count(*)::int AS n FROM users WHERE id = ANY($1)', [ids])).toBe(ids.length);
      // Invoices are immutable history: the CASE-CASH booking of each round is kept and retired, everything else goes.
      expect(counts.retained_bookings).toBe(round + 1);
      expect(await count(`SELECT count(*)::int AS n FROM bookings b WHERE b.customer_id = ANY($1) AND NOT EXISTS
        (SELECT 1 FROM service_orders o JOIN invoices i ON i.service_order_id = o.id WHERE o.booking_id = b.id)`, [ids])).toBe(0);
      expect(await count(`SELECT count(*)::int AS n FROM service_orders o JOIN bookings b ON b.id = o.booking_id
        WHERE b.customer_id = ANY($1) AND o.status <> $2`, [ids, ServiceOrderStatus.CANCELLED])).toBe(0);
      expect(await count(`SELECT count(*)::int AS n FROM technician_assignments a JOIN service_orders o ON o.id = a.service_order_id
        JOIN bookings b ON b.id = o.booking_id WHERE b.customer_id = ANY($1) AND a.is_active`, [ids])).toBe(0);
      expect(await count('SELECT count(*)::int AS n FROM technician_exit_episodes WHERE technician_id = ANY($1)', [ids])).toBe(0);
      expect(await count('SELECT count(*)::int AS n FROM technician_security_holds WHERE technician_id = ANY($1)', [ids])).toBe(0);
      for (const table of ['support_cases', 'checkin_face_reviews', 'technician_verifications', 'withdrawal_requests']) {
        expect(await count(`SELECT count(*)::int AS n FROM ${table} WHERE technician_id = ANY($1)`, [ids]), table).toBe(0);
      }
      expect(await count('SELECT count(*)::int AS n FROM customer_withdrawal_requests WHERE customer_id = ANY($1)', [ids])).toBe(0);
      expect(await count(`SELECT count(*)::int AS n FROM support_cases WHERE customer_id = ANY($1)`, [ids])).toBe(0);
      expect(await count(`SELECT count(*)::int AS n FROM service_areas WHERE district_code = '00008' AND NOT is_active`)).toBe(0);
      expect(await F.verifyUatLogins(db, env.UAT_FIXTURE_PASSWORD)).toEqual([]);
    }
  }, 120000);
});
