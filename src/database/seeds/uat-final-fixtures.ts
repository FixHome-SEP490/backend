/**
 * FINAL 23/12 UAT fixtures (03_UAT §2): stable aliases for the owner's UAT round, built and reset from code.
 *
 * NEVER run against production or any shared database by hand. Three gates, all required:
 *  1. env FIXHOME_UAT_FIXTURES=1 (set only for this command);
 *  2. env FIXHOME_ENV is not "production";
 *  3. the target database holds the marker row system_configs('uat.fixtures_allowed') = 'on', which an operator adds on
 *     the UAT database only (no migration creates it), so a production database always refuses.
 * The password of every fixture account comes from env UAT_FIXTURE_PASSWORD (never stored in the repository). Every
 * person, phone number, address and amount here is fake; wallet balances and the security amount are fake money.
 *
 * Reset never deletes a user: it removes what hangs off the fixture accounts (requests, orders, claims, exits, holds…),
 * following the foreign keys found in the database, sets nullable references to NULL, and aborts (rollback) if that would
 * touch a users row or a request of a non-fixture customer. A booking whose tree holds history the database refuses to
 * delete (an invoice is immutable) is kept and retired: its open order cancelled, the technician released. Seeding resets
 * first, so running it again gives the same set (plus the retired history).
 *
 *   FIXHOME_UAT_FIXTURES=1 UAT_FIXTURE_PASSWORD=… node dist/database/seeds/uat-final-fixtures.js seed|reset
 */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import * as bcrypt from 'bcrypt';
import { DataSource, type EntityManager } from 'typeorm';
import {
  AccountStatus, BookingStatus, CashSettlementStatus, DocumentType, EvidenceType, PaymentStatus, Role, ServiceOrderStatus,
  ServicePricingMode, SupportCaseStatus, SupportCaseType, VerificationStatus, WalletTransactionType, WarrantyClaimStatus, WarrantyStatus,
  WithdrawalStatus,
} from '../../shared/enums';
import { AuditLogService } from '../../modules/audit-log/audit-log.service';
import { AuditLog } from '../../modules/audit-log/entities/audit-log.entity';
import { Booking } from '../../modules/bookings/entities/booking.entity';
import { ServiceCategory } from '../../modules/categories/entities/category.entity';
import { CustomerWallet } from '../../modules/customer-wallet/entities/customer-wallet.entity';
import { CashSettlement } from '../../modules/service-orders/entities/cash-settlement.entity';
import { CheckinFaceReview } from '../../modules/service-orders/entities/checkin-face-review.entity';
import { Invoice } from '../../modules/service-orders/entities/invoice.entity';
import { RepairEvidence } from '../../modules/service-orders/entities/repair-evidence.entity';
import { ServiceOrder } from '../../modules/service-orders/entities/service-order.entity';
import { TechnicianAssignment } from '../../modules/service-orders/entities/technician-assignment.entity';
import { WarrantyClaim } from '../../modules/service-orders/entities/warranty-claim.entity';
import { WarrantyCoverage } from '../../modules/service-orders/entities/warranty-coverage.entity';
import { Service } from '../../modules/services/entities/service.entity';
import { SupportCase } from '../../modules/support-cases/entities/support-case.entity';
import { SupportCaseMessage } from '../../modules/support-cases/entities/support-case-message.entity';
import { TechnicianVerification } from '../../modules/technician-verifications/entities/technician-verification.entity';
import { VerificationDocument } from '../../modules/technician-verifications/entities/verification-document.entity';
import { TechnicianCooperationService } from '../../modules/technician-cooperation/technician-cooperation.service';
import { TechnicianProfile } from '../../modules/technicians/entities/technician-profile.entity';
import { TechnicianSchedule } from '../../modules/technicians/entities/technician-schedule.entity';
import { TechnicianSkill } from '../../modules/technicians/entities/technician-skill.entity';
import { Address } from '../../modules/users/entities/address.entity';
import { VisitGroup } from '../../modules/visit-groups/entities/visit-group.entity';
import { VisitGroupItem } from '../../modules/visit-groups/entities/visit-group-item.entity';
import { CustomerWithdrawalRequest } from '../../modules/wallet/entities/customer-withdrawal-request.entity';
import { MIN_WITHDRAWAL_AMOUNT } from '../../modules/wallet/dto/withdrawal.dto';
import { Wallet } from '../../modules/wallet/entities/wallet.entity';
import { WalletTransaction } from '../../modules/wallet/entities/wallet-transaction.entity';
import { WithdrawalRequest } from '../../modules/wallet/entities/withdrawal-request.entity';

export const UAT_EMAIL_DOMAIN = 'uat-fixture.fixhome.invalid';
export const UAT_MARKER_KEY = 'uat.fixtures_allowed';
/** The most a fixture may withdraw: one đồng under the smallest withdrawal, so no fixture can request a payout. */
export const UAT_MAX_WITHDRAWABLE_VND = MIN_WITHDRAWAL_AMOUNT - 1;
const emailOf = (alias: string) => `${alias.toLowerCase()}@${UAT_EMAIL_DOMAIN}`;

/** AREA-ACTIVE / AREA-PAUSED: two canonical Hà Nội wards (2025 codes); reset reopens the paused one. */
export const UAT_AREAS = {
  'AREA-ACTIVE': { provinceCode: '01', provinceName: 'Thành phố Hà Nội', districtCode: '00004', districtName: 'Phường Ba Đình', lat: 21.0341, lng: 105.8372 },
  'AREA-PAUSED': { provinceCode: '01', provinceName: 'Thành phố Hà Nội', districtCode: '00008', districtName: 'Phường Ngọc Hà', lat: 21.0405, lng: 105.8227 },
} as const;

type Env = Record<string, string | undefined>;
type Account = { alias: string; role: Role; phone: string };
const ACCOUNTS: Account[] = [
  { alias: 'KH-A', role: Role.CUSTOMER, phone: '0999100001' },
  { alias: 'KH-B', role: Role.CUSTOMER, phone: '0999100002' },
  { alias: 'SM-A', role: Role.SERVICE_MANAGER, phone: '0999100011' },
  { alias: 'SM-L', role: Role.SERVICE_MANAGER, phone: '0999100012' },
  { alias: 'ADM-A', role: Role.ADMIN, phone: '0999100021' },
  { alias: 'KTV-A', role: Role.TECHNICIAN, phone: '0999100031' },
  { alias: 'KTV-B', role: Role.TECHNICIAN, phone: '0999100032' },
  { alias: 'KTV-C', role: Role.TECHNICIAN, phone: '0999100033' },
  { alias: 'KYC-PENDING', role: Role.TECHNICIAN, phone: '0999100034' },
  { alias: 'EXIT-OPEN-CLAIM', role: Role.TECHNICIAN, phone: '0999100041' },
  { alias: 'EXIT-CLEAR', role: Role.TECHNICIAN, phone: '0999100042' },
  { alias: 'EXIT-SECOND', role: Role.TECHNICIAN, phone: '0999100043' },
  { alias: 'RETURN-PENDING', role: Role.TECHNICIAN, phone: '0999100044' },
];

/** Refuses unless all three gates pass. Never prints or reads any credential. */
export async function assertUatTarget(db: DataSource, env: Env = process.env): Promise<void> {
  if (env.FIXHOME_UAT_FIXTURES !== '1') throw new Error('Refusing UAT fixtures: set FIXHOME_UAT_FIXTURES=1 for this command only');
  if ((env.FIXHOME_ENV ?? '').trim().toLowerCase() === 'production') throw new Error('Refusing UAT fixtures: FIXHOME_ENV is production');
  // Fixture wallets hold fake money; with a real payout channel that money must never be withdrawable. The operator
  // confirms the payOS keys of this stack are a sandbox (or that withdrawals stay blocked) before seeding.
  if ((env.PAYOUT_PROVIDER ?? '').trim().toLowerCase() === 'payos' && env.UAT_PAYOUT_SANDBOX_CONFIRMED !== '1') {
    throw new Error('Refusing UAT fixtures: PAYOUT_PROVIDER=payos; set UAT_PAYOUT_SANDBOX_CONFIRMED=1 only after checking the payout keys are not live');
  }
  const rows = await db.query('SELECT value FROM system_configs WHERE key = $1', [UAT_MARKER_KEY]) as Array<{ value: string }>;
  if (rows[0]?.value !== 'on') throw new Error(`Refusing UAT fixtures: this database has no ${UAT_MARKER_KEY}=on marker (UAT only)`);
}

const fixtureUserIds = async (m: EntityManager) =>
  (await m.query('SELECT id FROM users WHERE email LIKE $1', [`%@${UAT_EMAIL_DOMAIN}`]) as Array<{ id: string }>).map((r) => r.id);

/** A single-column foreign key: `table.column` points at `parent.refColumn`. */
type Fk = { table: string; column: string; nullable: boolean; parent: string; refColumn: string };
/** child → parent between two tables of one deletion plan. */
export type PlanEdge = { child: string; parent: string; column: string; nullable: boolean };

/** Single-column foreign keys that point at `table`, read from pg_constraint. */
async function referencing(m: EntityManager, table: string): Promise<Fk[]> {
  return m.query(`
    SELECT cl.relname AS "table", att.attname AS "column", NOT att.attnotnull AS "nullable",
           ref.relname AS "parent", refatt.attname AS "refColumn"
      FROM pg_constraint c
      JOIN pg_class cl ON cl.oid = c.conrelid
      JOIN pg_namespace n ON n.oid = cl.relnamespace AND n.nspname = current_schema()
      JOIN pg_class ref ON ref.oid = c.confrelid
      JOIN pg_attribute att ON att.attrelid = c.conrelid AND att.attnum = c.conkey[1]
      JOIN pg_attribute refatt ON refatt.attrelid = c.confrelid AND refatt.attnum = c.confkey[1]
     WHERE c.contype = 'f' AND ref.relname = $1 AND array_length(c.conkey, 1) = 1`, [table]);
}

/** The single-column primary key of a table, or null (no key or a composite one). */
async function primaryKeyOf(m: EntityManager, table: string): Promise<string | null> {
  const rows = await m.query(`
    SELECT a.attname AS name FROM pg_index i
      JOIN pg_class c ON c.oid = i.indrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = current_schema()
      JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey)
     WHERE c.relname = $1 AND i.indisprimary`, [table]) as Array<{ name: string }>;
  return rows.length === 1 ? rows[0].name : null;
}

/**
 * Order in which the tables of a plan are deleted: a table only after every table that references it (children first).
 * A cycle is broken only on a nullable link that lies on it (returned in `breaks`: the caller unlinks those rows, which
 * are deleted in the same transaction); a cycle made of NOT NULL links only throws, nothing is forced.
 */
export function deletionOrder(tables: string[], edges: PlanEdge[]): { order: string[]; breaks: PlanEdge[] } {
  const remaining = new Set(tables);
  const live = edges.filter((e) => e.child !== e.parent && remaining.has(e.child) && remaining.has(e.parent));
  const broken = new Set<PlanEdge>();
  const active = () => live.filter((e) => !broken.has(e) && remaining.has(e.child) && remaining.has(e.parent));
  const reaches = (from: string, to: string, graph: PlanEdge[]) => {
    const stack = [from];
    const seen = new Set<string>();
    while (stack.length) {
      const node = stack.pop()!;
      if (node === to) return true;
      if (seen.has(node)) continue;
      seen.add(node);
      for (const e of graph) if (e.child === node) stack.push(e.parent);
    }
    return false;
  };
  const order: string[] = [];
  const breaks: PlanEdge[] = [];
  while (remaining.size) {
    const graph = active();
    const ready = [...remaining].filter((t) => !graph.some((e) => e.parent === t)).sort();
    if (ready.length) {
      for (const t of ready) { order.push(t); remaining.delete(t); }
      continue;
    }
    const onCycle = graph.filter((e) => e.nullable && reaches(e.parent, e.child, graph))
      .sort((a, b) => `${a.child}.${a.column}`.localeCompare(`${b.child}.${b.column}`));
    if (!onCycle.length) {
      throw new Error(`UAT reset: foreign-key cycle without a nullable link among ${[...remaining].sort().join(', ')}; aborted`);
    }
    broken.add(onCycle[0]);
    breaks.push(onCycle[0]);
  }
  return { order, breaks };
}

/** The one way rows leave the database during a reset. */
async function removeRows(m: EntityManager, table: string, column: string, values: string[], counts: Record<string, number>): Promise<void> {
  if (!values.length) return;
  const result = await m.query(`DELETE FROM "${table}" WHERE "${column}"::text = ANY($1::text[])`, [values]) as unknown;
  const affected = Array.isArray(result) && typeof result[1] === 'number' ? result[1] : values.length;
  counts[table] = (counts[table] ?? 0) + affected;
}

/**
 * Deletes the given rows (keyed by each table's primary key) and every row that depends on them through a NOT NULL
 * foreign key, recursively. A row that survives loses a nullable reference to a deleted row; a deleted row is never
 * unlinked unless that is the only way through a cycle. Tables go children first (deletionOrder). Aborts before writing
 * anything if a users row would be deleted.
 */
async function deleteTree(m: EntityManager, roots: Array<{ table: string; ids: string[] }>): Promise<Record<string, number>> {
  const keys = new Map<string, string | null>();
  const keyOf = async (table: string) => {
    if (!keys.has(table)) keys.set(table, await primaryKeyOf(m, table));
    return keys.get(table)!;
  };
  const plan = new Map<string, Set<string>>();
  const survivorsToUnlink: Array<Fk & { parentIds: string[] }> = [];
  const keyless: Array<{ table: string; column: string; values: string[] }> = [];
  const queue = roots.filter((r) => r.ids.length);
  while (queue.length) {
    const { table, ids } = queue.shift()!;
    const known = plan.get(table) ?? new Set<string>();
    const fresh = ids.filter((id) => !known.has(id));
    if (!fresh.length) continue;
    if (table === 'users') throw new Error('UAT reset would delete a users row; aborted');
    const key = await keyOf(table);
    if (!key) throw new Error(`UAT reset: ${table} has no single-column primary key; aborted`);
    fresh.forEach((id) => known.add(id));
    plan.set(table, known);
    for (const fk of await referencing(m, table)) {
      if (fk.nullable) { survivorsToUnlink.push({ ...fk, parentIds: fresh }); continue; }
      const refs = (await m.query(`SELECT DISTINCT "${fk.refColumn}"::text AS v FROM "${table}" WHERE "${key}"::text = ANY($1::text[])`,
        [fresh]) as Array<{ v: string }>).map((r) => r.v);
      const childKey = await keyOf(fk.table);
      if (!childKey) { keyless.push({ table: fk.table, column: fk.column, values: refs }); continue; }
      const rows = await m.query(`SELECT "${childKey}"::text AS id FROM "${fk.table}" WHERE "${fk.column}"::text = ANY($1::text[])`,
        [refs]) as Array<{ id: string }>;
      if (rows.length) queue.push({ table: fk.table, ids: rows.map((r) => r.id) });
    }
  }

  // Survivors first: a row that stays only loses its reference to a deleted row.
  for (const link of survivorsToUnlink) {
    const parentKey = (await keyOf(link.parent))!;
    const childKey = await keyOf(link.table);
    const doomed = [...(plan.get(link.table) ?? [])];
    await m.query(`UPDATE "${link.table}" SET "${link.column}" = NULL
      WHERE "${link.column}" IN (SELECT "${link.refColumn}" FROM "${link.parent}" WHERE "${parentKey}"::text = ANY($1::text[]))
      ${childKey && doomed.length ? `AND NOT ("${childKey}"::text = ANY($2::text[]))` : ''}`,
    childKey && doomed.length ? [link.parentIds, doomed] : [link.parentIds]);
  }

  const edges: PlanEdge[] = [];
  for (const parent of plan.keys()) {
    for (const fk of await referencing(m, parent)) {
      if (plan.has(fk.table)) edges.push({ child: fk.table, parent, column: fk.column, nullable: fk.nullable });
    }
  }
  const { order, breaks } = deletionOrder([...plan.keys()], edges);
  // Only through a cycle: the link is cleared on rows that are deleted below in this same transaction.
  for (const e of breaks) {
    const childKey = (await keyOf(e.child))!;
    await m.query(`UPDATE "${e.child}" SET "${e.column}" = NULL WHERE "${childKey}"::text = ANY($1::text[]) AND "${e.column}" IS NOT NULL`,
      [[...plan.get(e.child)!]]);
  }
  const counts: Record<string, number> = {};
  for (const leaf of keyless) await removeRows(m, leaf.table, leaf.column, leaf.values, counts);
  for (const table of order) await removeRows(m, table, (await keyOf(table))!, [...plan.get(table)!], counts);
  return counts;
}

/** Removes everything the fixture accounts own except the accounts themselves; reopens AREA-PAUSED. */
export async function resetUatFixtures(db: DataSource, env: Env = process.env): Promise<Record<string, number>> {
  await assertUatTarget(db, env);
  return db.transaction(async (m) => {
    const users = await fixtureUserIds(m);
    if (!users.length) return {};
    const ids = async (sql: string) => (await m.query(sql, [users]) as Array<{ id: string }>).map((r) => r.id);
    const foreign = await m.query(`SELECT 1 FROM bookings b JOIN visit_groups g ON g.id = b.visit_group_id
      WHERE g.customer_id = ANY($1) AND NOT (b.customer_id = ANY($1)) LIMIT 1`, [users]);
    if (foreign.length) throw new Error('UAT reset found a request of a non-fixture customer in a fixture visit; aborted');
    const counts = await deleteTree(m, [
      // Never unlinked from a deleted case or booking: a settled guarantee refuses every change, and one under review needs its case.
      { table: 'booking_guarantees', ids: await ids('SELECT id::text AS id FROM booking_guarantees WHERE customer_id = ANY($1) OR technician_id = ANY($1)') },
      // An EXITED cooperation must keep its current episode (ck_technician_cooperations_episode): deleted, never unlinked.
      { table: 'technician_cooperations', ids: await ids('SELECT technician_id::text AS id FROM technician_cooperations WHERE technician_id = ANY($1)') },
      { table: 'technician_exit_previews', ids: await ids('SELECT id::text AS id FROM technician_exit_previews WHERE technician_id = ANY($1)') },
      { table: 'technician_security_holds', ids: await ids('SELECT id::text AS id FROM technician_security_holds WHERE technician_id = ANY($1)') },
      { table: 'technician_exit_episodes', ids: await ids('SELECT id::text AS id FROM technician_exit_episodes WHERE technician_id = ANY($1)') },
      { table: 'support_cases', ids: await ids('SELECT id::text AS id FROM support_cases WHERE customer_id = ANY($1) OR technician_id = ANY($1)') },
      { table: 'checkin_face_reviews', ids: await ids('SELECT id::text AS id FROM checkin_face_reviews WHERE technician_id = ANY($1)') },
      { table: 'verification_documents', ids: await ids(`SELECT d.id::text AS id FROM verification_documents d
        JOIN technician_verifications v ON v.id = d.verification_id WHERE v.technician_id = ANY($1)`) },
      { table: 'technician_verifications', ids: await ids('SELECT id::text AS id FROM technician_verifications WHERE technician_id = ANY($1)') },
      { table: 'withdrawal_requests', ids: await ids('SELECT id::text AS id FROM withdrawal_requests WHERE technician_id = ANY($1)') },
      { table: 'customer_withdrawal_requests', ids: await ids('SELECT id::text AS id FROM customer_withdrawal_requests WHERE customer_id = ANY($1)') },
      // No fixture account keeps a payout destination: without one nothing can be withdrawn (defence in depth).
      { table: 'technician_bank_accounts', ids: await ids('SELECT id::text AS id FROM technician_bank_accounts WHERE technician_id = ANY($1)') },
      { table: 'customer_bank_accounts', ids: await ids('SELECT id::text AS id FROM customer_bank_accounts WHERE customer_id = ANY($1)') },
      { table: 'warranty_claims', ids: await ids('SELECT id::text AS id FROM warranty_claims WHERE customer_id = ANY($1)') },
    ]);
    // Bookings one by one: a tree that holds financial history the database refuses to delete (an invoice, a cash intent,
    // a voucher or delivery record: trigger RAISE, 23503 aside) is kept whole and retired instead, never forced.
    const retained: string[] = [];
    for (const [table, sql] of [
      ['bookings', 'SELECT id::text AS id FROM bookings WHERE customer_id = ANY($1)'],
      ['visit_groups', 'SELECT id::text AS id FROM visit_groups WHERE customer_id = ANY($1)'],
    ] as const) {
      for (const id of await ids(sql)) {
        await m.query('SAVEPOINT uat_reset_tree');
        try {
          for (const [name, n] of Object.entries(await deleteTree(m, [{ table, ids: [id] }]))) counts[name] = (counts[name] ?? 0) + n;
          await m.query('RELEASE SAVEPOINT uat_reset_tree');
        } catch (error) {
          await m.query('ROLLBACK TO SAVEPOINT uat_reset_tree');
          if ((error as { code?: string }).code !== 'P0001') throw error;
          if (table === 'bookings') retained.push(id);
        }
      }
    }
    if (retained.length) {
      // Kept history leaves the queues: its open order is cancelled and the technician released; nothing financial changes.
      await m.query(`UPDATE service_orders SET status = $2, cancelled_at = now() WHERE booking_id = ANY($1) AND status NOT IN ($2, $3)`,
        [retained, ServiceOrderStatus.CANCELLED, ServiceOrderStatus.COMPLETED]);
      await m.query(`UPDATE technician_assignments SET is_active = false WHERE is_active AND service_order_id IN
        (SELECT id FROM service_orders WHERE booking_id = ANY($1) AND status = $2)`, [retained, ServiceOrderStatus.CANCELLED]);
      await m.query(`UPDATE bookings b SET status = $2 WHERE b.id = ANY($1) AND b.status <> $2
        AND NOT EXISTS (SELECT 1 FROM service_orders o WHERE o.booking_id = b.id AND o.status = $3)`,
      [retained, BookingStatus.CANCELLED, ServiceOrderStatus.COMPLETED]);
      counts.retained_bookings = retained.length;
    }
    const area = UAT_AREAS['AREA-PAUSED'];
    await m.query('UPDATE service_areas SET is_active = true WHERE province_code = $1 AND district_code = $2', [area.provinceCode, area.districtCode]);
    return counts;
  });
}

export interface UatCatalog {
  accounts: Record<string, { id: string; email: string; role: Role }>;
  fixtures: Record<string, { id: string; note: string }>;
  fakeMoney: { walletVnd: number; reserveVnd: number | null; note: string };
  notCovered: string[];
}

/** Resets, then builds the fixture set. Returns the alias catalog (ids and fake emails; no password). */
export async function seedUatFixtures(db: DataSource, env: Env = process.env): Promise<UatCatalog> {
  await assertUatTarget(db, env);
  const password = env.UAT_FIXTURE_PASSWORD ?? '';
  if (password.length < 10) throw new Error('UAT_FIXTURE_PASSWORD (10+ characters) is required; it is never stored in the repository');
  const reserveVnd = env.UAT_FIXTURE_RESERVE_VND ? Number(env.UAT_FIXTURE_RESERVE_VND) : null;
  if (reserveVnd !== null && (!Number.isSafeInteger(reserveVnd) || reserveVnd <= 0 || reserveVnd > UAT_MAX_WITHDRAWABLE_VND)) {
    throw new Error(`UAT_FIXTURE_RESERVE_VND must be a positive integer up to ${UAT_MAX_WITHDRAWABLE_VND} (fake money, below the withdrawal minimum)`);
  }
  await resetUatFixtures(db, env);
  const passwordHash = await bcrypt.hash(password, 12);
  const minimum = Number((await db.query(`SELECT value FROM system_configs WHERE key = 'wallet.minimum_balance'`))[0]?.value ?? 200000);
  // Fake balances: the job minimum plus less than the smallest withdrawal, so a fixture can take jobs and (with a fake
  // security amount up to that margin) hold it, but can never ask for a payout. KTV-B is the "short" case of U29.
  const walletVnd = minimum + UAT_MAX_WITHDRAWABLE_VND;
  const shortWalletVnd = minimum + Math.max((reserveVnd ?? 0) - 1, 0);
  const catalog: UatCatalog = {
    accounts: {}, fixtures: {},
    fakeMoney: { walletVnd, reserveVnd, note: 'Tiền giả cho UAT. Không phải mức chính sách, không phải tiền thật.' },
    notCovered: ['WITHDRAWAL-A đang chờ chi (PENDING/PROCESSING): không có adapter chi giả (PO 07/10/2026), cần owner quyết'],
  };

  await db.transaction(async (m) => {
    for (const a of ACCOUNTS) {
      const email = emailOf(a.alias);
      await m.query(`INSERT INTO users (email, password_hash, full_name, phone_number, role, status, is_active, is_phone_verified)
        VALUES ($1, $2, $3, $4, $5, $6, true, true)
        ON CONFLICT (email) DO UPDATE SET password_hash = EXCLUDED.password_hash, full_name = EXCLUDED.full_name,
          role = EXCLUDED.role, status = EXCLUDED.status, is_active = true, is_phone_verified = true, booking_suspended_until = NULL`,
      [email, passwordHash, `UAT ${a.alias}`, a.phone, a.role, AccountStatus.ACTIVE]);
      const [{ id }] = await m.query('SELECT id FROM users WHERE email = $1', [email]) as Array<{ id: string }>;
      catalog.accounts[a.alias] = { id, email, role: a.role };
    }
    const user = (alias: string) => catalog.accounts[alias].id;

    for (const [alias, a] of Object.entries(UAT_AREAS)) {
      await m.query(`INSERT INTO service_areas (province_code, province_name, district_code, district_name, is_active)
        VALUES ($1, $2, $3, $4, $5) ON CONFLICT (province_code, district_code) DO UPDATE SET is_active = EXCLUDED.is_active`,
      [a.provinceCode, a.provinceName, a.districtCode, a.districtName, alias === 'AREA-ACTIVE']);
      const [{ id }] = await m.query('SELECT id FROM service_areas WHERE province_code = $1 AND district_code = $2', [a.provinceCode, a.districtCode]);
      catalog.fixtures[alias] = { id, note: `${a.districtName}, ${a.provinceName} · ${alias === 'AREA-ACTIVE' ? 'đang nhận đơn' : 'tạm dừng nhận đơn mới'}` };
    }

    const category = await upsertCategory(m);
    const skills: Record<string, Service> = {};
    for (const alias of ['SKILL-A', 'SKILL-B']) {
      skills[alias] = await upsertService(m, category.id, alias);
      catalog.fixtures[alias] = { id: skills[alias].id, note: `Dịch vụ UAT ${alias}` };
    }

    const addressOf = async (alias: string, area: keyof typeof UAT_AREAS, isDefault = true) => {
      const a = UAT_AREAS[area];
      const values = { userId: user(alias), label: `UAT ${area}`, line1: `Số 1 ngõ UAT (${alias})`, ward: a.districtName,
        district: a.districtName, province: a.provinceName, provinceCode: a.provinceCode, districtCode: a.districtCode,
        lat: a.lat, lng: a.lng, isDefault };
      // Upsert by label: an address may still be referenced by rows the owner created during UAT.
      const existing = await m.findOneBy(Address, { userId: user(alias), label: values.label });
      if (existing) { await m.update(Address, { id: existing.id }, values); return { ...existing, ...values } as Address; }
      return m.save(Address, m.create(Address, values));
    };
    const khA = await addressOf('KH-A', 'AREA-ACTIVE');
    const khB = await addressOf('KH-B', 'AREA-PAUSED');

    for (const alias of ['KTV-A', 'KTV-B', 'KTV-C', 'KYC-PENDING', 'EXIT-OPEN-CLAIM', 'EXIT-CLEAR', 'EXIT-SECOND', 'RETURN-PENDING']) {
      await addressOf(alias, 'AREA-ACTIVE');
      let profile = await m.findOneBy(TechnicianProfile, { userId: user(alias) });
      const verification = alias === 'KYC-PENDING' ? VerificationStatus.PENDING : VerificationStatus.VERIFIED;
      if (profile) {
        await m.update(TechnicianProfile, { id: profile.id }, { verificationStatus: verification, isAvailable: true,
          workSuspendedUntil: null, newJobBannedUntil: null, serviceRadiusKm: 20 });
      } else {
        profile = await m.save(TechnicianProfile, m.create(TechnicianProfile, { userId: user(alias), verificationStatus: verification,
          isAvailable: true, serviceRadiusKm: 20 }));
      }
      for (const svc of Object.values(skills)) {
        if (!(await m.findOneBy(TechnicianSkill, { technicianId: profile.id, serviceId: svc.id }))) {
          await m.save(TechnicianSkill, m.create(TechnicianSkill, { technicianId: profile.id, serviceId: svc.id, isActive: true,
            verificationStatus: verification }));
        }
      }
      if (!(await m.count(TechnicianSchedule, { where: { technicianId: profile.id } }))) {
        for (let dayOfWeek = 0; dayOfWeek <= 6; dayOfWeek++) {
          await m.save(TechnicianSchedule, m.create(TechnicianSchedule, { technicianId: profile.id, dayOfWeek, startTime: '07:00', endTime: '22:00' }));
        }
      }
      await setFakeBalance(m, user(alias), alias === 'KTV-B' ? shortWalletVnd : walletVnd);
    }
    for (const [alias, owner] of [['WALLET-A', 'KTV-A'], ['WALLET-B', 'KTV-B']] as const) {
      const wallet = await m.findOneByOrFail(Wallet, { technicianId: user(owner) });
      catalog.fixtures[alias] = { id: wallet.id, note: `Ví của ${owner}: số dư giả = mức tối thiểu + ${owner === 'KTV-B' ? 'dưới mức bảo đảm (ca thiếu)' : `${UAT_MAX_WITHDRAWABLE_VND} đ`}; không đủ mức rút tối thiểu` };
    }
    catalog.fixtures['KYC-PENDING'] = { id: user('KYC-PENDING'), note: 'Hồ sơ kỹ thuật viên chờ duyệt (chưa có ảnh giấy tờ)' };

    const day = (n: number, hour: number) => new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate() + n, hour - 7));
    const booking = (customer: string, addr: Address, svc: Service, status: BookingStatus, extra: Partial<Booking> = {}) =>
      m.save(Booking, m.create(Booking, { customerId: user(customer), serviceId: svc.id, addressId: addr.id,
        serviceNameSnapshot: svc.name, description: `Yêu cầu UAT của ${customer}`, status, bookingMode: 'scheduled', slot: 'morning',
        latitudeSnapshot: addr.lat, longitudeSnapshot: addr.lng, provinceSnapshot: addr.provinceCode, districtSnapshot: addr.districtCode,
        preferredStartAt: day(2, 8), preferredEndAt: day(2, 12), pricingModeSnapshot: ServicePricingMode.FIXED_PRICE,
        fixedUnitPriceSnapshot: 0, ...extra }));
    const orderFor = async (b: Booking, technician: string, status: ServiceOrderStatus, code: string) => {
      const order = await m.save(ServiceOrder, m.create(ServiceOrder, { bookingId: b.id, code, status, paymentStatus: PaymentStatus.UNPAID }));
      await m.save(TechnicianAssignment, m.create(TechnicianAssignment, { serviceOrderId: order.id, technicianId: user(technician), isActive: true }));
      return order;
    };
    const stamp = Date.now().toString(36).toUpperCase();

    const solo = await booking('KH-A', khA, skills['SKILL-A'], BookingStatus.SUBMITTED);
    catalog.fixtures['ORDER-SOLO'] = { id: solo.id, note: 'KH-A, một thiết bị, chờ ghép thợ' };

    const group = await m.save(VisitGroup, m.create(VisitGroup, { customerId: user('KH-A'), addressId: khA.id, status: 'submitted',
      bookingMode: 'scheduled', slot: 'morning', preferredStartAt: day(3, 8), preferredEndAt: day(3, 12) }));
    const members = [];
    for (const [i, svc] of [skills['SKILL-A'], skills['SKILL-B']].entries()) {
      members.push(await booking('KH-A', khA, svc, BookingStatus.SUBMITTED, { visitGroupId: group.id, preferredStartAt: day(3, 8), preferredEndAt: day(3, 12) }));
      await m.save(VisitGroupItem, m.create(VisitGroupItem, { groupId: group.id, sequence: i + 1, bookingId: members[i].id, serviceId: svc.id, deviceLabel: `Máy ${i + 1}` }));
    }
    catalog.fixtures['VISIT-GROUP'] = { id: group.id, note: 'KH-A, hai thiết bị (SKILL-A, SKILL-B), chờ ghép thợ' };

    const ongoing = await orderFor(await booking('KH-B', khB, skills['SKILL-A'], BookingStatus.MATCHED), 'KTV-A', ServiceOrderStatus.ACCEPTED, `UAT-ON-${stamp}`);
    catalog.fixtures['ORDER-ONGOING'] = { id: ongoing.id, note: 'KH-B (địa chỉ ở khu tạm dừng), KTV-A đã nhận' };

    const completed = async (technician: string, code: string) => {
      const order = await orderFor(await booking('KH-A', khA, skills['SKILL-B'], BookingStatus.MATCHED, { preferredStartAt: day(-10, 8), preferredEndAt: day(-10, 12) }),
        technician, ServiceOrderStatus.COMPLETED, code);
      const coverage = await m.save(WarrantyCoverage, m.create(WarrantyCoverage, { serviceOrderId: order.id, status: WarrantyStatus.ACTIVE,
        warrantyDaysSnapshot: 30, expiresAt: day(20, 23) }));
      return { order, coverage };
    };
    const warranty = await completed('KTV-B', `UAT-WR-${stamp}`);
    catalog.fixtures['ORDER-WARRANTY'] = { id: warranty.order.id, note: 'KH-A, KTV-B đã sửa xong, bảo hành còn 20 ngày' };
    const ready = await m.save(WarrantyClaim, m.create(WarrantyClaim, { serviceOrderId: warranty.order.id, warrantyCoverageId: warranty.coverage.id,
      customerId: user('KH-A'), technicianId: null, description: 'UAT: máy lại báo lỗi sau sửa', status: WarrantyClaimStatus.SUBMITTED }));
    catalog.fixtures['WARRANTY-READY'] = { id: ready.id, note: 'Yêu cầu bảo hành chưa giao thợ (giao cho KTV-A/KTV-C)' };
    const transferOrder = await completed('KTV-B', `UAT-WT-${stamp}`);
    const transfer = await m.save(WarrantyClaim, m.create(WarrantyClaim, { serviceOrderId: transferOrder.order.id, warrantyCoverageId: transferOrder.coverage.id,
      customerId: user('KH-A'), technicianId: user('KTV-B'), description: 'UAT: cần chuyển sang thợ khác', status: WarrantyClaimStatus.ACCEPTED }));
    catalog.fixtures['WARRANTY-TRANSFER'] = { id: transfer.id, note: 'Yêu cầu bảo hành KTV-B đang giữ, để chuyển sang KTV-C' };

    // EXIT-OPEN-CLAIM's old order: done, with an open claim handed to KTV-C (still keeps the hold, decision 2).
    const exitClaimOrder = await completed('EXIT-OPEN-CLAIM', `UAT-EC-${stamp}`);
    await m.update(WarrantyCoverage, { id: exitClaimOrder.coverage.id }, { status: WarrantyStatus.EXPIRED, expiresAt: day(-1, 23) });
    const exitClaim = await m.save(WarrantyClaim, m.create(WarrantyClaim, { serviceOrderId: exitClaimOrder.order.id,
      customerId: user('KH-A'), technicianId: user('KTV-C'), description: 'UAT: yêu cầu mở trên đơn cũ của thợ đã dừng', status: WarrantyClaimStatus.ACCEPTED }));
    catalog.fixtures['EXIT-OPEN-CLAIM-CLAIM'] = { id: exitClaim.id, note: 'Yêu cầu bảo hành đang mở (đã chuyển cho KTV-C) giữ khoản của EXIT-OPEN-CLAIM' };

    // Orders under repair for the support, cash and face cases (KH-A, AREA-ACTIVE); each case has its own order.
    const repairing = async (technician: string, code: string, extra: Partial<ServiceOrder> = {}) => {
      const order = await orderFor(await booking('KH-A', khA, skills['SKILL-A'], BookingStatus.MATCHED, { preferredStartAt: day(0, 8), preferredEndAt: day(0, 12) }),
        technician, ServiceOrderStatus.UNDER_REPAIR, code);
      await m.update(ServiceOrder, { id: order.id }, { startedAt: day(0, 9), ...extra });
      return order;
    };
    const supportCase = (order: ServiceOrder, technician: string, caseType: SupportCaseType, reason: string, description: string) =>
      m.save(SupportCase, m.create(SupportCase, { caseType, status: SupportCaseStatus.IN_REVIEW, bookingId: order.bookingId, serviceOrderId: order.id,
        customerId: user('KH-A'), technicianId: user(technician), createdByUserId: user('KH-A'), assignedManagerId: user('SM-A'),
        reason, description, isUrgent: false, holdCompletion: false }));
    const message = (caseId: string, channel: 'customer' | 'technician', sender: string, content: string) =>
      m.save(SupportCaseMessage, m.create(SupportCaseMessage, { caseId, channel, senderId: user(sender),
        senderRole: channel, content, clientMessageId: `uat-${randomUUID()}` }));

    const chatOrder = await repairing('KTV-A', `UAT-CH-${stamp}`);
    const chat = await supportCase(chatOrder, 'KTV-A', SupportCaseType.QUALITY, 'UAT: khách phản ánh chất lượng sửa', 'Dữ liệu UAT giả: máy vẫn kêu sau khi thay linh kiện.');
    await message(chat.id, 'customer', 'KH-A', 'UAT (tin giả): máy vẫn kêu to sau khi thợ thay linh kiện.');
    await message(chat.id, 'technician', 'KTV-A', 'UAT (tin giả): em đang kiểm tra lại quạt, cần thêm 30 phút.');
    catalog.fixtures['CASE-CHAT'] = { id: chat.id, note: `SM-A phụ trách; kênh khách (KH-A) và kênh thợ (KTV-A) mỗi kênh 1 tin chưa đọc; đơn ${chatOrder.code}` };

    // Cash dispute (fake money): invoice 500.000 đ, the technician declared it all, the customer says 400.000 đ.
    const cashOrder = await repairing('KTV-B', `UAT-CS-${stamp}`, { completionRequestedAt: day(0, 11) });
    await m.save(Invoice, m.create(Invoice, { serviceOrderId: cashOrder.id, laborTotal: 500000, grandTotal: 500000,
      commissionAmount: 50000, paymentStatus: PaymentStatus.UNPAID }));
    await m.save(CashSettlement, m.create(CashSettlement, { serviceOrderId: cashOrder.id, declaredByTechnicianId: user('KTV-B'),
      declaredAmount: 500000, declaredAt: day(0, 11), technicianNotes: 'UAT: đã thu đủ tiền mặt', status: CashSettlementStatus.DISPUTED,
      confirmedAmount: 400000, disputeReason: 'UAT: khách nói chỉ trả 400.000 đ', disputedByCustomerId: user('KH-A'), disputedAt: day(0, 11) }));
    const cash = await supportCase(cashOrder, 'KTV-B', SupportCaseType.CASH_MISMATCH, 'Tiền mặt chưa khớp (UAT)',
      `Đơn ${cashOrder.code}: hoá đơn 500000 VND; thợ báo 500000 VND; khách xác nhận 400000 VND (tiền giả)`);
    await message(cash.id, 'customer', 'KH-A', 'UAT (tin giả): tôi chỉ đưa thợ 400.000 đ.');
    catalog.fixtures['CASE-CASH'] = { id: cash.id, note: `Lệch tiền mặt (tiền giả), SM-A phụ trách; chốt sẽ ghi phí nền tảng vào ví giả của KTV-B; đơn ${cashOrder.code}` };

    // Check-in faces waiting for SM-A. Photo paths are fake files: the screens show them as unreadable, never a real face.
    const faceOrder = await repairing('KTV-C', `UAT-FR-${stamp}`);
    const verification = await m.save(TechnicianVerification, m.create(TechnicianVerification, { technicianId: user('KTV-C'),
      status: VerificationStatus.VERIFIED, submittedAt: day(-30, 9), reviewedAt: day(-29, 9), reviewedById: user('ADM-A') }));
    const registeredFace = await m.save(VerificationDocument, m.create(VerificationDocument, { verificationId: verification.id, documentType: DocumentType.FACE_PHOTO,
      storageObjectPath: `uat-fixture/fake/${verification.id}/face.jpg`, fileName: 'uat-fake-face.jpg', fileSize: 1, mimeType: 'image/jpeg' }));
    // The registered face dates from the identity review, well before the check-in (F03 reads "stored no later than the
    // request"); inside one transaction both rows would share now(), which a millisecond Date cannot compare reliably.
    await m.query('UPDATE verification_documents SET created_at = $2 WHERE id = $1', [registeredFace.id, day(-29, 9)]);
    const faceEvidence = await m.save(RepairEvidence, m.create(RepairEvidence, { serviceOrderId: faceOrder.id, uploaderId: user('KTV-C'),
      type: EvidenceType.CHECKIN_FACE, mediaUrl: `uat-fixture/fake/${faceOrder.id}/checkin-face.jpg`, mimeType: 'image/jpeg', fileSize: 1,
      note: 'UAT: ảnh giả', capturedAt: day(0, 9) }));
    const faceReady = await m.save(CheckinFaceReview, m.create(CheckinFaceReview, { groupId: randomUUID(), serviceOrderId: faceOrder.id,
      technicianId: user('KTV-C'), evidenceId: faceEvidence.id, similarity: 0.42, status: 'pending' }));
    catalog.fixtures['FACE-READY'] = { id: faceReady.id, note: `KTV-C, đủ ảnh check-in và ảnh đăng ký (tệp giả) nên duyệt được; đơn ${faceOrder.code}` };
    const missingOrder = await repairing('KTV-B', `UAT-FM-${stamp}`);
    const faceMissing = await m.save(CheckinFaceReview, m.create(CheckinFaceReview, { groupId: randomUUID(), serviceOrderId: missingOrder.id,
      technicianId: user('KTV-B'), evidenceId: null, similarity: null, status: 'pending' }));
    catalog.fixtures['FACE-MISSING'] = { id: faceMissing.id, note: `KTV-B, thiếu ảnh check-in và ảnh đăng ký: duyệt bị chặn, chỉ yêu cầu chụp lại; đơn ${missingOrder.code}` };

    // Withdrawals: only finished (REJECTED) rows. Nothing leaves a wallet and no payout provider is called; a PENDING or
    // PROCESSING row is never seeded because the payout reconciler would ask the real gateway about it.
    const techWallet = await m.findOneByOrFail(Wallet, { technicianId: user('KTV-A') });
    const techWithdrawal = await m.save(WithdrawalRequest, m.create(WithdrawalRequest, { walletId: techWallet.id, technicianId: user('KTV-A'),
      amount: 200000, bankName: 'Ngân hàng UAT (giả)', bankAccountNumber: '000000000001', bankAccountName: 'UAT KTV A',
      status: WithdrawalStatus.REJECTED, requestedAt: day(-2, 10), processedAt: day(-2, 11), processedByUserId: user('ADM-A'),
      rejectReason: 'UAT: khoản thử, không chi tiền thật' }));
    const customerWallet = (await m.findOneBy(CustomerWallet, { userId: user('KH-A') }))
      ?? await m.save(CustomerWallet, m.create(CustomerWallet, { userId: user('KH-A'), balance: 0 }));
    const customerWithdrawal = await m.save(CustomerWithdrawalRequest, m.create(CustomerWithdrawalRequest, { walletId: customerWallet.id,
      customerId: user('KH-A'), amount: 100000, bankBin: '000000', bankName: 'Ngân hàng UAT (giả)', bankAccountNumber: '000000000002',
      // A customer withdrawal has no approval step: its table allows PROCESSING, SUCCESS and FAILED only.
      bankAccountName: 'UAT KH A', status: WithdrawalStatus.FAILED, requestedAt: day(-2, 10), failureReason: 'UAT: khoản thử, không chi tiền thật' }));
    catalog.fixtures['WITHDRAWAL-A'] = { id: techWithdrawal.id, note: `Lệnh rút đã từ chối của KTV-A (tab thợ) và lệnh rút không thành của KH-A ${customerWithdrawal.id} (tab khách); tiền giả, không qua cổng chi` };
  });

  await seedExits(db, catalog, reserveVnd);
  return catalog;
}

/**
 * Brings a fixture technician's wallet to a fake balance through an ADJUSTMENT line (balance before/after recorded), so the
 * wallet history stays consistent with the balance (U16). A new wallet starts at 0. Never runs on a non-fixture account.
 */
async function setFakeBalance(m: EntityManager, technicianId: string, target: number): Promise<void> {
  const existing = await m.findOne(Wallet, { where: { technicianId }, lock: { mode: 'pessimistic_write' } });
  const wallet = existing ?? await m.save(Wallet, m.create(Wallet, { technicianId, balance: 0 }));
  const before = Number(wallet.balance);
  if (before === target) return;
  await m.save(WalletTransaction, m.create(WalletTransaction, { walletId: wallet.id, type: WalletTransactionType.ADJUSTMENT,
    amount: Math.abs(target - before), balanceBefore: before, balanceAfter: target, referenceType: 'UAT_FIXTURE', referenceId: null,
    idempotencyKey: `uat-fixture:${wallet.id}:${randomUUID()}`, description: 'UAT: đặt số dư giả của tài khoản fixture (không phải tiền thật)' }));
  await m.update(Wallet, { id: wallet.id }, { balance: target });
}

async function upsertCategory(m: EntityManager): Promise<ServiceCategory> {
  const existing = await m.findOneBy(ServiceCategory, { code: 'UAT-FINAL' });
  return existing ?? m.save(ServiceCategory, m.create(ServiceCategory, { name: 'UAT FINAL', code: 'UAT-FINAL', isActive: true }));
}

async function upsertService(m: EntityManager, categoryId: string, alias: string): Promise<Service> {
  const code = `UAT-${alias}`;
  const existing = await m.findOneBy(Service, { code });
  if (existing) return existing;
  return m.save(Service, m.create(Service, { name: `UAT ${alias}`, code, categoryId, isActive: true,
    pricingMode: ServicePricingMode.FIXED_PRICE, fixedPrice: 0 }));
}

/**
 * EXIT-* and RETURN-PENDING go through the real cooperation service (preview → confirm, return, decision), with the
 * exit switch and the sandbox ledger on only for this run; the previous config values are put back afterwards.
 */
async function seedExits(db: DataSource, catalog: UatCatalog, reserveVnd: number | null): Promise<void> {
  const keys = ['technician.cooperation_exit_enabled', 'technician.cooperation_reserve_live', 'technician.cooperation_reserve_sandbox', 'wallet.technician_cooperation_security_reserve_vnd'];
  const before = await db.query('SELECT key, value FROM system_configs WHERE key = ANY($1)', [keys]) as Array<{ key: string; value: string }>;
  const previousEnv = process.env.COOPERATION_RESERVE_SANDBOX;
  const set = (key: string, value: string) => db.query('UPDATE system_configs SET value = $2 WHERE key = $1', [key, value]);
  try {
    await set('technician.cooperation_exit_enabled', 'on');
    // The fixtures only ever hold fake money, also on a database where live holds are on.
    await set('technician.cooperation_reserve_live', 'off');
    if (reserveVnd) {
      process.env.COOPERATION_RESERVE_SANDBOX = '1';
      await set('technician.cooperation_reserve_sandbox', 'on');
      await set('wallet.technician_cooperation_security_reserve_vnd', String(reserveVnd));
    }
    const coop = new TechnicianCooperationService(db, new AuditLogService(db.getRepository(AuditLog)));
    const id = (alias: string) => catalog.accounts[alias].id;
    const exit = async (alias: string, reasonCode: 'TEMPORARY_BREAK' | 'CHANGE_JOB' | 'OTHER' = 'TEMPORARY_BREAK') => {
      const preview = await coop.preview(id(alias), { reasonCode });
      return (await coop.confirm(id(alias), { previewId: preview.previewId, acceptedPolicyVersion: preview.policyVersion,
        requestId: randomUUID() })).receipt;
    };
    const sm = { id: id('SM-A'), role: Role.SERVICE_MANAGER };
    const open = await exit('EXIT-OPEN-CLAIM');
    catalog.fixtures['EXIT-OPEN-CLAIM'] = { id: open.episodeId, note: `Đã dừng; còn yêu cầu bảo hành mở trên đơn cũ nên khoản bảo đảm chưa trả (${open.receiptNo})` };
    const clear = await exit('EXIT-CLEAR', 'CHANGE_JOB');
    catalog.fixtures['EXIT-CLEAR'] = { id: clear.episodeId, note: `Đã dừng, không còn việc cũ; lần đối soát tới sẽ trả khoản bảo đảm (${clear.receiptNo})` };
    const firstExit = await exit('EXIT-SECOND');
    const { request } = await coop.requestReturn(id('EXIT-SECOND'), { reason: 'UAT: đã sắp xếp được thời gian, xin quay lại.', requestId: randomUUID() });
    await coop.decide(request.id, { decision: 'APPROVE', expectedVersion: request.version, commandId: randomUUID() }, sm);
    const second = await exit('EXIT-SECOND', 'OTHER');
    catalog.fixtures['EXIT-SECOND'] = { id: second.episodeId, note: `Dừng lần hai, dùng chung khoản giữ của lần đầu ${firstExit.receiptNo} (${second.receiptNo})` };
    await exit('RETURN-PENDING');
    const pending = await coop.requestReturn(id('RETURN-PENDING'), { reason: 'UAT: muốn quay lại hợp tác, chờ SM duyệt.', requestId: randomUUID() });
    catalog.fixtures['RETURN-PENDING'] = { id: pending.request.id, note: 'Yêu cầu quay lại đang chờ SM-A duyệt' };
  } finally {
    for (const row of before) await set(row.key, row.value);
    if (previousEnv === undefined) delete process.env.COOPERATION_RESERVE_SANDBOX; else process.env.COOPERATION_RESERVE_SANDBOX = previousEnv;
  }
}

/** Accounts still log in after a reset (password hash kept), checked without printing anything secret. */
export async function verifyUatLogins(db: DataSource, password: string): Promise<string[]> {
  const rows = await db.query('SELECT email, password_hash AS hash, status, is_active AS active FROM users WHERE email LIKE $1',
    [`%@${UAT_EMAIL_DOMAIN}`]) as Array<{ email: string; hash: string; status: string; active: boolean }>;
  const broken: string[] = [];
  for (const r of rows) if (!r.active || r.status !== AccountStatus.ACTIVE || !(await bcrypt.compare(password, r.hash))) broken.push(r.email);
  return broken.length || rows.length >= ACCOUNTS.length ? broken : ['missing fixture accounts'];
}

async function main(): Promise<void> {
  const command = process.argv[2];
  if (command !== 'seed' && command !== 'reset') throw new Error('Usage: uat-final-fixtures.js seed|reset');
  const { default: dataSource } = await import('../data-source');
  const db = await dataSource.initialize();
  try {
    await assertUatTarget(db);
    if (command === 'reset') {
      console.info(JSON.stringify({ reset: await resetUatFixtures(db) }, null, 2));
    } else {
      const catalog = await seedUatFixtures(db);
      const broken = await verifyUatLogins(db, process.env.UAT_FIXTURE_PASSWORD ?? '');
      if (broken.length) throw new Error(`UAT fixture accounts cannot log in: ${broken.join(', ')}`);
      console.info(JSON.stringify(catalog, null, 2));
    }
  } finally {
    await db.destroy();
  }
}

if (require.main === module) {
  void main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : 'UAT fixtures failed');
    process.exitCode = 1;
  });
}

