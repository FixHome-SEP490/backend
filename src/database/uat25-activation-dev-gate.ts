import type { EntityManager } from 'typeorm';
import { readGuaranteePolicy } from '../modules/booking-guarantee/guarantee-policy';
import { readCooperationConfig } from '../modules/technician-cooperation/cooperation-reads';

/** The audit row that says the activation already ran (audit_logs is append-only). It holds the values before and after. */
export const UAT25_ACTIVATION_ACTION = 'UAT25_DEV_ACTIVATION';
export const UAT25_ACTIVATION_ID = 'uat25-dev-activation-v1';

const HOLD_AMOUNT_KEY = 'wallet.technician_cooperation_security_reserve_vnd';
/** Used only when the admin has not set an amount yet (0 or unreadable). */
export const UAT25_HOLD_AMOUNT_VND = 100_000;

/** Each value in the format its reader compares with: 'true' for the booking keys, 'on'/'off' for the cooperation keys. */
export const UAT25_ACTIVATION_VALUES: Readonly<Record<string, string>> = Object.freeze({
  'booking_guarantee.enabled': 'true',
  'booking_guarantee.cohort': 'all',
  'booking_guarantee.amount_vnd': '50000',
  'invitation_contact.enabled': 'true',
  'technician.cooperation_exit_enabled': 'on',
  'technician.cooperation_reserve_live': 'on',
  'technician.cooperation_reserve_sandbox': 'off',
});
/** Read, never written: without a valid share the guarantee stays off whatever its switch says. */
const SHARE_KEY = 'booking_guarantee.technician_share_bps';

type ConfigRow = { key: string; value: string };

/**
 * PO 25/12/2026: switches the finished features on, once, on DEV. The caller owns the transaction and the environment
 * guard. A second run changes nothing, so what an admin sets afterwards is never overwritten. Refuses when a key is absent.
 */
export async function applyUat25Activation(manager: Pick<EntityManager, 'query'>): Promise<{ applied: boolean; values: Record<string, string> }> {
  await manager.query("SELECT pg_advisory_xact_lock(hashtext('fixhome-uat25-dev-activation-v1'))");
  const keys = [...Object.keys(UAT25_ACTIVATION_VALUES), HOLD_AMOUNT_KEY, SHARE_KEY];
  // FOR UPDATE: an admin saving one of these keys at the same moment waits, or is read here.
  const read = async (lock = ''): Promise<Record<string, string>> => Object.fromEntries(
    (await manager.query(`SELECT key, value FROM system_configs WHERE key = ANY($1::text[]) ORDER BY key${lock}`, [keys]) as ConfigRow[])
      .map((row) => [row.key, row.value]));

  const done = await manager.query('SELECT 1 FROM audit_logs WHERE resource_type = $1 AND resource_id = $2 AND action = $3 LIMIT 1',
    ['system_config', UAT25_ACTIVATION_ID, UAT25_ACTIVATION_ACTION]) as unknown[];
  if (done.length) return { applied: false, values: await read() };

  const before = await read(' FOR UPDATE');
  const missing = keys.filter((key) => before[key] === undefined);
  if (missing.length) throw new Error(`UAT25 DEV activation refused: missing config keys ${missing.join(', ')}`);

  const holdAmount = Number(before[HOLD_AMOUNT_KEY]);
  const target: Record<string, string> = { ...UAT25_ACTIVATION_VALUES,
    ...(Number.isSafeInteger(holdAmount) && holdAmount > 0 ? {} : { [HOLD_AMOUNT_KEY]: String(UAT25_HOLD_AMOUNT_VND) }) };
  for (const [key, value] of Object.entries(target)) {
    if (before[key] !== value) await manager.query('UPDATE system_configs SET value = $2, updated_at = now() WHERE key = $1', [key, value]);
  }

  // Read back through the readers the services use, not only the raw rows.
  const values = await read();
  const cooperation = await readCooperationConfig(manager as EntityManager);
  const guarantee = await readGuaranteePolicy({
    getString: async (key, fallback) => values[key] ?? fallback,
    getInt: async (key, fallback) => { const n = parseInt(values[key] ?? '', 10); return Number.isFinite(n) ? n : fallback; },
  });
  if (!guarantee.enabled || guarantee.cohort !== 'all' || guarantee.amountVnd !== 50_000 || values['invitation_contact.enabled'] !== 'true'
    || !cooperation.exitEnabled || !cooperation.reserveLive || cooperation.reserveSandbox || cooperation.reserveAmountVnd <= 0) {
    throw new Error('UAT25 DEV activation readback failed; nothing was changed');
  }
  await manager.query(
    `INSERT INTO audit_logs (actor_user_id, actor_role, action, resource_type, resource_id, before, after)
     VALUES (NULL, 'system', $1, 'system_config', $2, $3::jsonb, $4::jsonb)`,
    [UAT25_ACTIVATION_ACTION, UAT25_ACTIVATION_ID, JSON.stringify(before), JSON.stringify(values)]);
  return { applied: true, values };
}
