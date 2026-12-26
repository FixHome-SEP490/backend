import type { EntityManager } from 'typeorm';
import { readGuaranteePolicy } from '../modules/booking-guarantee/guarantee-policy';
import { readCooperationConfig } from '../modules/technician-cooperation/cooperation-reads';

/** The audit row that says the activation already ran (audit_logs is append-only). It holds the values before and after. */
export const UAT25_ACTIVATION_ACTION = 'UAT25_DEV_ACTIVATION';
export const UAT25_ACTIVATION_ID = 'uat25-dev-activation-v1';


/** Each value in the format its reader compares with: 'true' for the booking keys, 'on'/'off' for the cooperation keys. */
export const UAT25_ACTIVATION_VALUES: Readonly<Record<string, string>> = Object.freeze({
  'booking_guarantee.enabled': 'true',
  'booking_guarantee.cohort': 'all',
  'booking_guarantee.amount_vnd': '50000',
  'invitation_contact.enabled': 'true',
  'technician.cooperation_exit_enabled': 'on',
  // PO 26/12/2026: the exit security reserve is gone, so this activation no longer switches it on.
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
  const keys = [...Object.keys(UAT25_ACTIVATION_VALUES), SHARE_KEY];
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

  const target: Record<string, string> = { ...UAT25_ACTIVATION_VALUES };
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
    || !cooperation.exitEnabled) {
    throw new Error('UAT25 DEV activation readback failed; nothing was changed');
  }
  await manager.query(
    `INSERT INTO audit_logs (actor_user_id, actor_role, action, resource_type, resource_id, before, after)
     VALUES (NULL, 'system', $1, 'system_config', $2, $3::jsonb, $4::jsonb)`,
    [UAT25_ACTIVATION_ACTION, UAT25_ACTIVATION_ID, JSON.stringify(before), JSON.stringify(values)]);
  return { applied: true, values };
}
