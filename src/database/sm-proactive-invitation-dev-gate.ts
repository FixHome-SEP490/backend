import { DataSource, QueryRunner } from 'typeorm';
import { SmProactiveInvitationMarkers1797100000000 } from './migrations/1797100000000-SmProactiveInvitationMarkers';

export const SM_PROACTIVE_INVITATION_MIGRATION = {
  name: 'SmProactiveInvitationMarkers1797100000000',
  timestamp: 1797100000000,
} as const;

export function planSmProactiveInvitationMigration(appliedNames: string[], imageNames: string[]): string[] {
  const available = new Set(imageNames);
  if (!available.has(SM_PROACTIVE_INVITATION_MIGRATION.name)) {
    throw new Error(`SM proactive invitation migration missing from image: ${SM_PROACTIVE_INVITATION_MIGRATION.name}`);
  }
  const applied = new Set(appliedNames);
  return applied.has(SM_PROACTIVE_INVITATION_MIGRATION.name) ? [] : [SM_PROACTIVE_INVITATION_MIGRATION.name];
}

type LedgerRow = { name: string; timestamp: string | number };

async function readAndValidateLedger(runner: QueryRunner): Promise<LedgerRow[]> {
  const [base] = await runner.query(`SELECT current_schema() AS active_schema,
    to_regclass('public.migrations') IS NOT NULL AS has_ledger`);
  if (base?.active_schema !== 'public' || base?.has_ledger !== true) {
    throw new Error('SM proactive invitation release requires the public TypeORM migration ledger');
  }

  const rows: LedgerRow[] = await runner.query('SELECT name, timestamp::text AS timestamp FROM public.migrations');
  const sameName = rows.filter(row => row.name === SM_PROACTIVE_INVITATION_MIGRATION.name);
  const sameTimestamp = rows.filter(row => Number(row.timestamp) === SM_PROACTIVE_INVITATION_MIGRATION.timestamp);
  if (
    sameName.length > 1 ||
    sameTimestamp.length > 1 ||
    (sameName.length === 1 && Number(sameName[0].timestamp) !== SM_PROACTIVE_INVITATION_MIGRATION.timestamp) ||
    (sameTimestamp.length === 1 && sameTimestamp[0].name !== SM_PROACTIVE_INVITATION_MIGRATION.name)
  ) {
    throw new Error(`SM proactive invitation migration ledger mismatch: ${SM_PROACTIVE_INVITATION_MIGRATION.name}`);
  }
  return rows;
}

export async function assertProactiveInvitationSchemaState(
  runner: QueryRunner,
  applied: boolean,
): Promise<void> {
  const [tables] = await runner.query(`SELECT
    to_regclass('public.booking_invitations') IS NOT NULL AS has_invitations,
    to_regclass('public.booking_invitation_groups') IS NOT NULL AS has_groups`);
  if (tables?.has_invitations !== true || tables?.has_groups !== true) {
    throw new Error('SM proactive invitation base tables are missing');
  }

  const columns: Array<{
    table_name: string;
    column_name: string;
    data_type: string;
    is_nullable: string;
    column_default: string | null;
  }> = await runner.query(
    `SELECT table_name, column_name, data_type, is_nullable, column_default
       FROM information_schema.columns
      WHERE table_schema = 'public'
        AND ((table_name = 'booking_invitations' AND column_name = 'manual_accept_only')
          OR (table_name = 'booking_invitation_groups' AND column_name = 'exhausted_at'))`,
  );

  const manualCol = columns.find(c => c.table_name === 'booking_invitations' && c.column_name === 'manual_accept_only');
  const exhaustedCol = columns.find(c => c.table_name === 'booking_invitation_groups' && c.column_name === 'exhausted_at');

  if (!applied) {
    if (manualCol || exhaustedCol) {
      throw new Error(`Unrecorded SM proactive invitation schema exists; refusing to replay ${SM_PROACTIVE_INVITATION_MIGRATION.name}`);
    }
    return;
  }

  const manualOk =
    manualCol != null &&
    manualCol.data_type === 'boolean' &&
    manualCol.is_nullable === 'NO' &&
    typeof manualCol.column_default === 'string' &&
    manualCol.column_default.toLowerCase().includes('false');
  const exhaustedOk =
    exhaustedCol != null &&
    exhaustedCol.data_type === 'timestamp with time zone' &&
    exhaustedCol.is_nullable === 'YES';

  if (!manualOk || !exhaustedOk) {
    throw new Error(`Recorded SM proactive invitation migration schema is incomplete or mismatched: ${SM_PROACTIVE_INVITATION_MIGRATION.name}`);
  }
}

export async function assertProactiveInvitationSecurity(
  runner: QueryRunner,
  options: { readOnly: boolean; columnsPresent: boolean },
): Promise<void> {
  const [base] = await runner.query(`SELECT
    to_regclass('public.booking_invitations')::oid::text AS invitations_oid,
    to_regclass('public.booking_invitation_groups')::oid::text AS groups_oid,
    to_regrole('anon')::oid IS NOT NULL AS has_anon,
    to_regrole('authenticated')::oid IS NOT NULL AS has_authenticated,
    (SELECT count(*)::int FROM pg_depend d JOIN pg_rewrite r ON d.classid = 'pg_rewrite'::regclass AND d.objid = r.oid
      WHERE d.refclassid = 'pg_class'::regclass
        AND d.refobjid IN (to_regclass('public.booking_invitations'), to_regclass('public.booking_invitation_groups'))
        AND r.ev_class NOT IN (to_regclass('public.booking_invitations'), to_regclass('public.booking_invitation_groups'))) AS dependent_views,
    (SELECT count(*)::int FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE p.prokind IN ('f', 'p')
        AND n.nspname NOT IN ('pg_catalog', 'information_schema')
        AND (p.prosrc ILIKE '%booking_invitations%'
          OR p.prosrc ILIKE '%booking_invitation_groups%'
          OR p.prosrc ILIKE '%manual_accept_only%'
          OR p.prosrc ILIKE '%exhausted_at%')) AS function_references`);

  if (!base?.invitations_oid || !base?.groups_oid) {
    throw new Error('SM proactive invitation base tables are missing');
  }
  if (base.has_anon !== true || base.has_authenticated !== true) {
    throw new Error('SM proactive invitation release requires both Supabase Data API roles');
  }
  if (Number(base.dependent_views) !== 0 || Number(base.function_references) !== 0) {
    throw new Error('SM proactive invitation release refused: unexpected dependent view or function references invitation marker tables');
  }

  const lockMode = options.readOnly ? 'ACCESS SHARE' : 'ACCESS EXCLUSIVE';
  await runner.query(`LOCK TABLE "public"."booking_invitation_groups", "public"."booking_invitations" IN ${lockMode} MODE`);

  const targets = [
    { tableName: 'booking_invitations', oid: String(base.invitations_oid), columnName: 'manual_accept_only' },
    { tableName: 'booking_invitation_groups', oid: String(base.groups_oid), columnName: 'exhausted_at' },
  ] as const;

  for (const target of targets) {
    const [sec] = await runner.query(
      `SELECT
        c.relrowsecurity AS rls_enabled,
        EXISTS (
          SELECT 1 FROM pg_roles r
           WHERE r.rolname IN ('anon', 'authenticated')
             AND (r.rolsuper OR r.rolbypassrls OR c.relowner = r.oid OR pg_has_role(r.oid, c.relowner, 'MEMBER'))
        ) AS untrusted_bypass_or_owner,
        (
          has_table_privilege('anon', c.oid, 'INSERT') OR has_table_privilege('anon', c.oid, 'UPDATE')
          OR has_any_column_privilege('anon', c.oid, 'INSERT') OR has_any_column_privilege('anon', c.oid, 'UPDATE')
          OR has_table_privilege('authenticated', c.oid, 'INSERT') OR has_table_privilege('authenticated', c.oid, 'UPDATE')
          OR has_any_column_privilege('authenticated', c.oid, 'INSERT') OR has_any_column_privilege('authenticated', c.oid, 'UPDATE')
          OR EXISTS (
            SELECT 1 FROM aclexplode(NULLIF(coalesce(c.relacl, acldefault('r', c.relowner)), '{}'::aclitem[])) acl
             WHERE acl.grantee = 0 AND acl.privilege_type IN ('INSERT', 'UPDATE')
          )
          OR EXISTS (
            SELECT 1 FROM pg_attribute att
            CROSS JOIN LATERAL aclexplode(NULLIF(coalesce(att.attacl, '{}'::aclitem[]), '{}'::aclitem[])) acl
             WHERE att.attrelid = c.oid AND att.attnum > 0 AND NOT att.attisdropped
               AND acl.grantee = 0 AND acl.privilege_type IN ('INSERT', 'UPDATE')
          )
        ) AS untrusted_write_privilege,
        (
          SELECT count(*)::int FROM pg_policy pol
           WHERE pol.polrelid = c.oid
             AND pol.polpermissive IS TRUE
             AND pol.polcmd IN ('*', 'a', 'w')
             AND (
               0::oid = ANY(pol.polroles)
               OR to_regrole('anon')::oid = ANY(pol.polroles)
               OR to_regrole('authenticated')::oid = ANY(pol.polroles)
               OR EXISTS (
                 SELECT 1 FROM unnest(pol.polroles) pr
                  WHERE pr <> 0 AND (pg_has_role('anon', pr, 'MEMBER') OR pg_has_role('authenticated', pr, 'MEMBER'))
               )
             )
        ) AS permissive_untrusted_write_policies,
        has_table_privilege(current_user, c.oid, 'SELECT') AS backend_select,
        has_table_privilege(current_user, c.oid, 'INSERT') AS backend_insert,
        has_table_privilege(current_user, c.oid, 'UPDATE') AS backend_update,
        EXISTS (
          SELECT 1 FROM pg_roles cur
           WHERE cur.rolname = current_user
             AND (cur.rolsuper OR cur.rolbypassrls OR c.relowner = cur.oid OR pg_has_role(cur.oid, c.relowner, 'MEMBER'))
        ) AS backend_bypasses_rls
      FROM pg_class c
      WHERE c.oid = $1::oid`,
      [target.oid],
    );

    if (!sec) {
      throw new Error(`SM proactive invitation security check failed: missing catalog entry for ${target.tableName}`);
    }
    if (sec.untrusted_bypass_or_owner === true) {
      throw new Error(`SM proactive invitation release refused: anon/authenticated owns or bypasses RLS on ${target.tableName}`);
    }
    let untrustedWritePriv = sec.untrusted_write_privilege === true;
    if (options.columnsPresent) {
      const [colPriv] = await runner.query(
        `SELECT (
          has_column_privilege('anon', $1::oid, $2, 'INSERT')
          OR has_column_privilege('anon', $1::oid, $2, 'UPDATE')
          OR has_column_privilege('authenticated', $1::oid, $2, 'INSERT')
          OR has_column_privilege('authenticated', $1::oid, $2, 'UPDATE')
        ) AS untrusted_target_column_write`,
        [target.oid, target.columnName],
      );
      untrustedWritePriv = untrustedWritePriv || colPriv?.untrusted_target_column_write === true;
    }
    if (untrustedWritePriv && (sec.rls_enabled !== true || Number(sec.permissive_untrusted_write_policies) !== 0)) {
      throw new Error(
        `SM proactive invitation release refused: untrusted Data API roles can mutate ${target.tableName}.${target.columnName} (RLS default-deny not effective)`,
      );
    }
    if (!sec.backend_select || !sec.backend_insert || !sec.backend_update) {
      throw new Error(`SM proactive invitation release refused: backend role lacks SELECT/INSERT/UPDATE on ${target.tableName}`);
    }
    if (sec.rls_enabled === true && Number(sec.permissive_untrusted_write_policies) === 0 && sec.backend_bypasses_rls !== true) {
      throw new Error(`SM proactive invitation release refused: backend role cannot bypass default-deny RLS on ${target.tableName}`);
    }
  }
}

export async function runSmProactiveInvitationDevGate(
  db: DataSource,
  options: { preflightOnly?: boolean } = {},
): Promise<string[]> {
  const imageMigrations = [...db.migrations].sort((left, right) => Number(left.name.slice(-13)) - Number(right.name.slice(-13)));
  const imageNames = imageMigrations.map(migration => migration.name);
  const runner = db.createQueryRunner();
  await runner.connect();
  try {
    if (options.preflightOnly) {
      await runner.startTransaction('REPEATABLE READ');
      await runner.query('SET TRANSACTION READ ONLY');
      await runner.query("SET LOCAL statement_timeout = '10s'");
    } else {
      await runner.startTransaction();
      await runner.query("SELECT pg_advisory_xact_lock(hashtext('fixhome-sm-proactive-invitation-v1'))");
    }

    const ledgerRows = await readAndValidateLedger(runner);
    const appliedNames = ledgerRows.map(row => row.name);
    const pending = planSmProactiveInvitationMigration(appliedNames, imageNames);
    const alreadyApplied = pending.length === 0;

    await assertProactiveInvitationSchemaState(runner, alreadyApplied);
    await assertProactiveInvitationSecurity(runner, {
      readOnly: options.preflightOnly === true,
      columnsPresent: alreadyApplied,
    });

    if (options.preflightOnly) {
      await runner.commitTransaction();
      console.info(`SM proactive invitation DEV preflight verified: ledger consistent, RLS/ACL protected, pending=${pending.length}`);
      return pending;
    }

    if (!alreadyApplied) {
      const migration = new SmProactiveInvitationMarkers1797100000000();
      await migration.up(runner);
      await runner.query(
        'INSERT INTO public.migrations(timestamp, name) VALUES ($1, $2)',
        [SM_PROACTIVE_INVITATION_MIGRATION.timestamp, SM_PROACTIVE_INVITATION_MIGRATION.name],
      );
      await assertProactiveInvitationSchemaState(runner, true);
      await assertProactiveInvitationSecurity(runner, { readOnly: false, columnsPresent: true });
    }

    await runner.commitTransaction();
    return pending;
  } catch (error) {
    if (runner.isTransactionActive) await runner.rollbackTransaction();
    throw error;
  } finally {
    await runner.release();
  }
}
