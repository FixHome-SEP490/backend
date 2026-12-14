import { DataSource, MigrationInterface, QueryRunner } from 'typeorm';
import { KycStaffSupplementDocuments1796200000001 } from './migrations/1796200000001-KycStaffSupplementDocuments';
import { TechnicianProfileReviewMode1796200000002 } from './migrations/1796200000002-TechnicianProfileReviewMode';
import { planCashReputationMigrations } from './cash-reputation-dev-gate';
import { SM_PROACTIVE_INVITATION_MIGRATION } from './sm-proactive-invitation-dev-gate';

export const PART_RECORDS_MIGRATION = 'PartRecords1796200000000';
export const KYC_PROFILE_REVIEW_MIGRATIONS = [
  { name: 'KycStaffSupplementDocuments1796200000001', timestamp: 1796200000001 },
  { name: 'TechnicianProfileReviewMode1796200000002', timestamp: 1796200000002 },
] as const;

const CASH_REPUTATION_MIGRATIONS = [
  'CashPaymentIntents1793293200000',
  'TechnicianResponsibility1793293200001',
] as const;
const KYC_BUCKET_MAX_BYTES = 10 * 1024 * 1024;
const KYC_BUCKET_MIME_TYPES = [
  'application/pdf', 'image/jpeg', 'image/png', 'image/webp', 'video/mp4', 'video/webm',
];

export function planKycProfileReviewMigrations(
  appliedNames: string[],
  imageNames: string[],
  options: { allowProactiveInvitationPreflight?: boolean } = {},
): string[] {
  const applied = new Set(appliedNames);
  const available = new Set(imageNames);
  for (const name of [PART_RECORDS_MIGRATION, ...KYC_PROFILE_REVIEW_MIGRATIONS.map(migration => migration.name), ...CASH_REPUTATION_MIGRATIONS]) {
    if (!available.has(name)) throw new Error(`KYC profile review release migration missing from image: ${name}`);
  }
  if (!applied.has(PART_RECORDS_MIGRATION)) {
    throw new Error('PartRecords1796200000000 is still pending; release its owned migration before the KYC/profile review DEV gate');
  }
  if (applied.has(KYC_PROFILE_REVIEW_MIGRATIONS[1].name) && !applied.has(KYC_PROFILE_REVIEW_MIGRATIONS[0].name)) {
    throw new Error('KYC/profile review migration ledger order is invalid');
  }

  const pending = imageNames.filter(name => !applied.has(name));
  const allowedPending = new Set<string>([
    ...KYC_PROFILE_REVIEW_MIGRATIONS.map(migration => migration.name),
    ...CASH_REPUTATION_MIGRATIONS,
    ...(options.allowProactiveInvitationPreflight === true ? [SM_PROACTIVE_INVITATION_MIGRATION.name] : []),
  ]);
  const unexpected = pending.find(name => !allowedPending.has(name));
  if (unexpected) throw new Error(`Unexpected pending migration before KYC/profile review release: ${unexpected}`);

  const afterKyc = new Set([
    ...applied,
    ...KYC_PROFILE_REVIEW_MIGRATIONS.map(migration => migration.name),
    ...(options.allowProactiveInvitationPreflight === true && available.has(SM_PROACTIVE_INVITATION_MIGRATION.name)
      ? [SM_PROACTIVE_INVITATION_MIGRATION.name]
      : []),
  ]);
  // The existing strict planner accepts zero pending migrations, the full pair, or only its second row.
  // Keep those replay states intact instead of imposing a new activation state here.
  planCashReputationMigrations([...afterKyc], imageNames);
  return KYC_PROFILE_REVIEW_MIGRATIONS.filter(migration => !applied.has(migration.name)).map(migration => migration.name);
}

type KycStorageOptions = {
  supabaseUrl: string;
  serviceRoleKey: string;
  bucket: string;
  fetcher?: typeof fetch;
};

type KycBucketPatch = {
  public: false;
  file_size_limit: number;
  allowed_mime_types: string[];
};

function bucketEndpoint({ supabaseUrl, serviceRoleKey, bucket }: KycStorageOptions): URL {
  if (!serviceRoleKey.trim()) throw new Error('KYC Storage preflight requires SUPABASE_SERVICE_ROLE_KEY');
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{1,62}$/.test(bucket)) throw new Error('KYC Storage preflight received an invalid bucket name');
  try {
    const base = new URL(supabaseUrl);
    if (base.protocol !== 'https:' || base.username || base.password || base.search || base.hash || base.pathname !== '/' ||
        !/^[a-z0-9][a-z0-9-]*\.supabase\.(?:co|com)$/i.test(base.hostname)) {
      throw new Error();
    }
    return new URL(`/storage/v1/bucket/${encodeURIComponent(bucket)}`, base);
  } catch {
    throw new Error('KYC Storage preflight requires a clean HTTPS Supabase project URL');
  }
}

function bucketRequest(options: KycStorageOptions, endpoint: URL, patch?: KycBucketPatch) {
  return (options.fetcher ?? fetch)(endpoint, {
    method: patch ? 'PUT' : 'GET',
    headers: {
      apikey: options.serviceRoleKey,
      Authorization: `Bearer ${options.serviceRoleKey}`,
      ...(patch ? { 'Content-Type': 'application/json' } : {}),
    },
    body: patch ? JSON.stringify(patch) : undefined,
    redirect: 'error',
    signal: AbortSignal.timeout(10000),
  });
}

function metadataType(value: unknown): string {
  return Array.isArray(value) ? 'array' : value === null ? 'null' : typeof value;
}

async function inspectKycBucket(options: KycStorageOptions) {
  const endpoint = bucketEndpoint(options);
  const response = await bucketRequest(options, endpoint);
  if (!response.ok) throw new Error(`KYC Storage bucket metadata request failed (HTTP ${response.status})`);

  let metadata: Record<string, unknown>;
  try {
    const value: unknown = await response.json();
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
    metadata = value as Record<string, unknown>;
  } catch {
    throw new Error('KYC Storage bucket metadata response is invalid');
  }

  const rawLimit = metadata.file_size_limit;
  const numericLimit = typeof rawLimit === 'string' && /^\d+$/.test(rawLimit) ? Number(rawLimit) : rawLimit;
  const limitBytes = typeof numericLimit === 'number' && Number.isSafeInteger(numericLimit) && numericLimit >= 0
    ? numericLimit : null;
  const mimeTypes: unknown[] = Array.isArray(metadata.allowed_mime_types) ? metadata.allowed_mime_types : [];
  const validMimeTypes = mimeTypes.every(type => typeof type === 'string');
  const missingMimeTypes = KYC_BUCKET_MIME_TYPES.filter(type => !mimeTypes.includes(type));
  const extraMimeCount = mimeTypes.filter(type => typeof type === 'string' && !KYC_BUCKET_MIME_TYPES.includes(type)).length;
  const duplicateMimeCount = mimeTypes.length - new Set(mimeTypes).size;
  const idMatches = metadata.id === options.bucket;
  const privateBucket = metadata.public === false;
  const sizeMatches = limitBytes === KYC_BUCKET_MAX_BYTES;
  const mimeMatches = validMimeTypes && missingMimeTypes.length === 0 && extraMimeCount === 0 && duplicateMimeCount === 0;
  const report = {
    project: endpoint.hostname.split('.')[0],
    bucket: options.bucket,
    idMatches,
    idType: metadataType(metadata.id),
    public: typeof metadata.public === 'boolean' ? metadata.public : null,
    publicType: metadataType(metadata.public),
    fileSizeType: metadataType(rawLimit),
    limitBytes,
    mimeType: metadataType(metadata.allowed_mime_types),
    missingMimeTypes,
    extraMimeCount,
    duplicateMimeCount,
    invalidMimeEntries: !validMimeTypes,
  };

  return {
    endpoint,
    report,
    matches: idMatches && privateBucket && sizeMatches && mimeMatches,
    hasOnlyQuickTimeDrift: idMatches && privateBucket && sizeMatches && validMimeTypes &&
      missingMimeTypes.length === 0 && duplicateMimeCount === 0 && extraMimeCount === 1 &&
      mimeTypes.includes('video/quicktime'),
  };
}

function bucketMismatch(check: Awaited<ReturnType<typeof inspectKycBucket>>): Error {
  return new Error(`KYC Storage bucket must be private with the configured 10 MiB image/PDF/face-video MIME restrictions: ${JSON.stringify(check.report)}`);
}

export async function verifyPrivateKycBucket(options: KycStorageOptions): Promise<void> {
  const check = await inspectKycBucket(options);
  if (!check.matches) throw bucketMismatch(check);
}

async function assertNoQuickTimeKycData(runner: QueryRunner, bucket: string): Promise<void> {
  const [state] = await runner.query(`SELECT
    EXISTS (SELECT 1 FROM storage.objects WHERE bucket_id = $1
      AND (lower(coalesce(metadata->>'mimetype', metadata->>'contentType', '')) = 'video/quicktime'
        OR lower(name) LIKE '%.mov')) AS has_quicktime_objects,
    EXISTS (SELECT 1 FROM public.verification_documents
      WHERE lower(mime_type) = 'video/quicktime' OR lower(file_name) LIKE '%.mov') AS has_quicktime_documents,
    EXISTS (SELECT 1 FROM public.customer_verification_documents
      WHERE lower(mime_type) = 'video/quicktime' OR lower(file_name) LIKE '%.mov') AS has_quicktime_customer_documents`, [bucket]);
  if (state?.has_quicktime_objects !== false || state?.has_quicktime_documents !== false ||
      state?.has_quicktime_customer_documents !== false) {
    throw new Error('KYC Storage correction refused: QuickTime objects or document references exist or could not be checked');
  }
}

function databaseProject(db: DataSource): string | undefined {
  const options = db.options;
  if (options.type !== 'postgres') return undefined;
  const host = options.host ?? '';
  const direct = /^db\.([a-z0-9-]+)\.supabase\.(?:co|com)$/i.exec(host)?.[1];
  if (direct) return direct.toLowerCase();
  if (/^[a-z0-9-]+\.pooler\.supabase\.com$/i.test(host)) {
    return /^[^.]+\.([a-z0-9-]+)$/i.exec(options.username ?? '')?.[1]?.toLowerCase();
  }
  return undefined;
}

type LedgerRow = { name: string; timestamp: string | number };

async function readAndValidateLedger(runner: QueryRunner): Promise<LedgerRow[]> {
  const [base] = await runner.query(`SELECT current_schema() AS active_schema,
    to_regclass('public.migrations') IS NOT NULL AS has_ledger`);
  if (base?.active_schema !== 'public' || base?.has_ledger !== true) {
    throw new Error('KYC/profile review release requires the public TypeORM migration ledger');
  }

  const rows: LedgerRow[] = await runner.query('SELECT name, timestamp::text AS timestamp FROM public.migrations');
  const expected = [
    { name: PART_RECORDS_MIGRATION, timestamp: 1796200000000 },
    ...KYC_PROFILE_REVIEW_MIGRATIONS,
  ];
  for (const migration of expected) {
    const sameName = rows.filter(row => row.name === migration.name);
    const sameTimestamp = rows.filter(row => Number(row.timestamp) === migration.timestamp);
    if (sameName.length > 1 || sameTimestamp.length > 1 ||
        (sameName.length === 1 && Number(sameName[0].timestamp) !== migration.timestamp) ||
        (sameTimestamp.length === 1 && sameTimestamp[0].name !== migration.name)) {
      throw new Error(`KYC/profile review migration ledger mismatch: ${migration.name}`);
    }
  }
  return rows;
}

async function assertMigrationSchemaState(runner: QueryRunner, name: string, applied: boolean): Promise<void> {
  const [state] = await runner.query(`SELECT
    (SELECT count(*)::int FROM information_schema.columns WHERE table_schema='public' AND table_name='verification_documents'
      AND column_name=ANY($1::text[])) AS kyc_columns,
    (SELECT count(*)::int FROM pg_constraint WHERE conrelid=to_regclass('public.verification_documents')
      AND conname=ANY($2::text[])) AS kyc_constraints,
    (SELECT count(*)::int FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='public' AND c.relkind='i' AND c.relname=ANY($3::text[])) AS kyc_indexes,
    (SELECT count(*)::int FROM information_schema.columns WHERE table_schema='public'
      AND ((table_name='technician_profiles' AND column_name=ANY($4::text[])) OR
           (table_name='technician_office_visits' AND column_name='review_attempt_id'))) AS review_columns,
    (SELECT count(*)::int FROM pg_constraint WHERE conrelid=to_regclass('public.technician_profiles')
      AND conname='ck_technician_profiles_review_mode') AS review_constraints,
    (SELECT count(*)::int FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='public' AND c.relkind='i' AND c.relname='idx_office_visits_review_attempt') AS review_indexes,
    (SELECT count(*)::int FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid
      WHERE c.oid=to_regclass('public.ux_verification_documents_supplement_request') AND i.indisunique AND i.indisvalid AND i.indisready) AS kyc_unique_index_valid,
    (SELECT count(*)::int FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid
      WHERE c.oid=to_regclass('public.ix_verification_documents_staff_supplement_page') AND i.indisvalid AND i.indisready) AS kyc_page_index_valid,
    (SELECT count(*)::int FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid
      WHERE c.oid=to_regclass('public.idx_office_visits_review_attempt') AND i.indisvalid AND i.indisready) AS review_index_valid,
    EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid=to_regclass('public.verification_documents')
      AND conname='ck_verification_documents_staff_supplement' AND convalidated) AS kyc_check_valid,
    EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid=to_regclass('public.verification_documents')
      AND conname='fk_verification_documents_supplemented_by' AND contype='f' AND convalidated) AS kyc_fk_valid,
    EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid=to_regclass('public.technician_profiles')
      AND conname='ck_technician_profiles_review_mode' AND convalidated) AS review_check_valid`, [
    ['is_staff_supplement', 'supplemented_by_id', 'supplement_category', 'internal_note', 'supplement_request_id', 'supplement_content_sha256'],
    ['fk_verification_documents_supplemented_by', 'ck_verification_documents_staff_supplement'],
    ['ux_verification_documents_supplement_request', 'ix_verification_documents_staff_supplement_page'],
    ['review_attempt_id', 'review_mode', 'review_revision'],
  ]);

  const firstMigration = name === KYC_PROFILE_REVIEW_MIGRATIONS[0].name;
  const counts = firstMigration
    ? [Number(state?.kyc_columns), Number(state?.kyc_constraints), Number(state?.kyc_indexes)]
    : [Number(state?.review_columns), Number(state?.review_constraints), Number(state?.review_indexes)];
  const expected = firstMigration ? [6, 2, 2] : [4, 1, 1];
  const anyMarker = counts.some(count => count > 0);
  if (applied) {
    const valid = firstMigration
      ? state?.kyc_unique_index_valid === 1 && state?.kyc_page_index_valid === 1 && state?.kyc_check_valid === true && state?.kyc_fk_valid === true
      : state?.review_index_valid === 1 && state?.review_check_valid === true;
    if (counts.some((count, index) => count !== expected[index]) || !valid) {
      throw new Error(`Recorded KYC/profile review migration schema is incomplete: ${name}`);
    }
  } else if (anyMarker) {
    throw new Error(`Unrecorded KYC/profile review schema exists; refusing to replay ${name}`);
  }
}

export async function assertKycDatabasePreflight(runner: QueryRunner, options?: { readOnly: boolean }): Promise<void> {
  const [base] = await runner.query(`SELECT
    to_regclass('public.verification_documents')::oid::text AS documents_oid,
    to_regclass('public.technician_profiles') IS NOT NULL AS has_profiles,
    to_regclass('public.technician_office_visits') IS NOT NULL AS has_visits,
    (SELECT relrowsecurity FROM pg_class WHERE oid=to_regclass('public.verification_documents')) AS rls_enabled,
    (SELECT count(*)::int FROM pg_policy WHERE polrelid=to_regclass('public.verification_documents')) AS policy_count,
    (SELECT count(*)::int FROM pg_depend d JOIN pg_rewrite r ON d.classid='pg_rewrite'::regclass AND d.objid=r.oid
      WHERE d.refclassid='pg_class'::regclass AND d.refobjid=to_regclass('public.verification_documents')
        AND r.ev_class<>to_regclass('public.verification_documents')) AS dependent_views,
    (SELECT count(*)::int FROM pg_proc WHERE prokind='f' AND prosrc ILIKE '%verification_documents%') AS function_references,
    to_regrole('anon')::oid IS NOT NULL AS has_anon,
    to_regrole('authenticated')::oid IS NOT NULL AS has_authenticated`);
  if (!base?.documents_oid || base.has_profiles !== true || base.has_visits !== true) {
    throw new Error('KYC/profile review base tables are incomplete');
  }
  if (base.has_anon !== true || base.has_authenticated !== true) {
    throw new Error('KYC/profile review release requires both Supabase Data API roles');
  }
  if (base.rls_enabled !== true || Number(base.policy_count) !== 0) {
    throw new Error('KYC release requires verification_documents RLS enabled with zero policies');
  }
  if (Number(base.dependent_views) !== 0 || Number(base.function_references) !== 0) {
    throw new Error('KYC release refused: verification_documents has a dependent view or function reference');
  }

  const lockMode = options?.readOnly === true ? 'ACCESS SHARE' : 'ACCESS EXCLUSIVE';
  await runner.query(`LOCK TABLE "public"."verification_documents" IN ${lockMode} MODE`);
  const [lockedRelation] = await runner.query(`SELECT oid::text AS relation_oid
    FROM pg_class WHERE oid=to_regclass('public.verification_documents')`);
  if (lockedRelation?.relation_oid !== String(base.documents_oid)) {
    throw new Error('KYC release refused: verification_documents relation changed during preflight');
  }

  const [privileges] = await runner.query(`SELECT
    EXISTS (SELECT 1 FROM unnest(ARRAY['anon','authenticated']::text[]) AS role_name
      CROSS JOIN unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']::text[]) AS privilege
      WHERE has_table_privilege(role_name, $1::oid, privilege)) AS data_api_table_access,
    EXISTS (SELECT 1 FROM unnest(ARRAY['anon','authenticated']::text[]) AS role_name
      CROSS JOIN unnest(ARRAY['SELECT','INSERT','UPDATE','REFERENCES']::text[]) AS column_privilege
      WHERE has_any_column_privilege(role_name, $1::oid, column_privilege)) AS data_api_column_access,
    EXISTS (SELECT 1 FROM pg_class relation
      CROSS JOIN LATERAL aclexplode(NULLIF(coalesce(relation.relacl, acldefault('r', relation.relowner)), '{}'::aclitem[])) acl
      WHERE relation.oid=$1::oid AND acl.privilege_type IN ('SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER')
        AND acl.grantee<>relation.relowner AND acl.grantee IS DISTINCT FROM to_regrole(current_user)::oid
        AND NOT EXISTS (SELECT 1 FROM pg_roles role WHERE role.oid=acl.grantee
          AND role.rolname IN ('anon','authenticated','service_role'))) AS unexpected_table_acl,
    EXISTS (SELECT 1 FROM pg_class relation
      JOIN pg_attribute column_meta ON column_meta.attrelid=relation.oid AND column_meta.attnum>0 AND NOT column_meta.attisdropped
      CROSS JOIN LATERAL aclexplode(NULLIF(column_meta.attacl, '{}'::aclitem[])) acl
      WHERE relation.oid=$1::oid AND acl.privilege_type IN ('SELECT','INSERT','UPDATE','REFERENCES')
        AND acl.grantee<>relation.relowner AND acl.grantee IS DISTINCT FROM to_regrole(current_user)::oid) AS unexpected_column_acl,
    has_table_privilege(current_user, $1::oid, 'SELECT') AS backend_select,
    has_table_privilege(current_user, $1::oid, 'INSERT') AS backend_insert,
    has_table_privilege(current_user, $1::oid, 'UPDATE') AS backend_update,
    has_table_privilege(current_user, $1::oid, 'DELETE') AS backend_delete`, [base.documents_oid]);
  if (privileges?.data_api_table_access || privileges?.data_api_column_access || privileges?.unexpected_table_acl || privileges?.unexpected_column_acl) {
    throw new Error('KYC release refused: effective Data API or unexpected verification_documents table/column privileges remain; review grants before release');
  }
  if (!privileges?.backend_select || !privileges?.backend_insert || !privileges?.backend_update || !privileges?.backend_delete) {
    throw new Error('KYC release requires the configured backend database role to retain document access');
  }
}

async function verifyKycReleaseSchema(runner: QueryRunner): Promise<void> {
  const [privileges] = await runner.query(`SELECT
    to_regclass('public.verification_documents')::oid::text AS documents_oid,
    (SELECT relrowsecurity FROM pg_class WHERE oid=to_regclass('public.verification_documents')) AS rls_enabled,
    (SELECT count(*)::int FROM pg_policy WHERE polrelid=to_regclass('public.verification_documents')) AS policy_count`);
  if (!privileges?.documents_oid || privileges.rls_enabled !== true || Number(privileges.policy_count) !== 0) {
    throw new Error('KYC release schema/RLS verification failed');
  }
  const [acl] = await runner.query(`SELECT
    EXISTS (SELECT 1 FROM unnest(ARRAY['anon','authenticated']::text[]) AS role_name
      CROSS JOIN unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']::text[]) AS privilege
      WHERE has_table_privilege(role_name, $1::oid, privilege)) AS data_api_table_access,
    EXISTS (SELECT 1 FROM unnest(ARRAY['anon','authenticated']::text[]) AS role_name
      CROSS JOIN unnest(ARRAY['SELECT','INSERT','UPDATE','REFERENCES']::text[]) AS column_privilege
      WHERE has_any_column_privilege(role_name, $1::oid, column_privilege)) AS data_api_column_access,
    EXISTS (SELECT 1 FROM unnest(ARRAY['anon','authenticated']::text[]) AS role_name
      CROSS JOIN unnest(ARRAY['is_staff_supplement','supplemented_by_id','supplement_category','internal_note','supplement_request_id','supplement_content_sha256']::text[]) AS column_name
      CROSS JOIN unnest(ARRAY['SELECT','INSERT','UPDATE','REFERENCES']::text[]) AS privilege
      WHERE has_column_privilege(role_name, $1::oid, column_name, privilege)) AS data_api_internal_column_access,
    EXISTS (SELECT 1 FROM pg_class relation
      CROSS JOIN LATERAL aclexplode(NULLIF(coalesce(relation.relacl, acldefault('r', relation.relowner)), '{}'::aclitem[])) acl
      WHERE relation.oid=$1::oid AND acl.privilege_type IN ('SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER')
        AND acl.grantee<>relation.relowner AND acl.grantee IS DISTINCT FROM to_regrole(current_user)::oid
        AND NOT EXISTS (SELECT 1 FROM pg_roles role WHERE role.oid=acl.grantee
          AND role.rolname IN ('anon','authenticated','service_role'))) AS unexpected_table_acl,
    EXISTS (SELECT 1 FROM pg_class relation
      JOIN pg_attribute column_meta ON column_meta.attrelid=relation.oid AND column_meta.attnum>0 AND NOT column_meta.attisdropped
      CROSS JOIN LATERAL aclexplode(NULLIF(column_meta.attacl, '{}'::aclitem[])) acl
      WHERE relation.oid=$1::oid AND acl.privilege_type IN ('SELECT','INSERT','UPDATE','REFERENCES')
        AND acl.grantee<>relation.relowner AND acl.grantee IS DISTINCT FROM to_regrole(current_user)::oid) AS unexpected_column_acl,
    has_table_privilege(current_user, $1::oid, 'SELECT') AS backend_select,
    has_table_privilege(current_user, $1::oid, 'INSERT') AS backend_insert,
    has_table_privilege(current_user, $1::oid, 'UPDATE') AS backend_update,
    has_table_privilege(current_user, $1::oid, 'DELETE') AS backend_delete`, [privileges.documents_oid]);
  if (acl?.data_api_table_access || acl?.data_api_column_access || acl?.data_api_internal_column_access || acl?.unexpected_table_acl || acl?.unexpected_column_acl) {
    throw new Error('KYC release ACL verification failed: Data API or unexpected access is effective on verification_documents');
  }
  if (!acl?.backend_select || !acl?.backend_insert || !acl?.backend_update || !acl?.backend_delete) {
    throw new Error('KYC release ACL verification failed: backend document access is missing');
  }
}

export async function runKycProfileReviewDevGate(db: DataSource, options: KycStorageOptions & {
  preflightOnly?: boolean;
  reconcileStorage?: boolean;
}): Promise<string[]> {
  if (options.reconcileStorage && !options.preflightOnly) {
    throw new Error('KYC Storage reconciliation requires read-only database preflight');
  }
  const bucket = await inspectKycBucket(options);
  const dbProject = databaseProject(db);
  if (options.preflightOnly) {
    console.info(`SM KYC DEV bucket metadata: ${JSON.stringify({ ...bucket.report, databaseProject: dbProject ?? 'unresolved' })}`);
  }
  if (!bucket.matches && !options.reconcileStorage) throw bucketMismatch(bucket);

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
      await runner.query("SELECT pg_advisory_xact_lock(hashtext('fixhome-sm-kyc-profile-review-v1'))");
    }
    const ledgerRows = await readAndValidateLedger(runner);
    const appliedNames = ledgerRows.map(row => row.name);
    const pending = planKycProfileReviewMigrations(appliedNames, imageNames, {
      allowProactiveInvitationPreflight: options.preflightOnly === true,
    });
    for (const migration of KYC_PROFILE_REVIEW_MIGRATIONS) {
      await assertMigrationSchemaState(runner, migration.name, appliedNames.includes(migration.name));
    }
    await assertKycDatabasePreflight(runner, { readOnly: options.preflightOnly === true });
    if (options.preflightOnly) {
      if (!bucket.matches) {
        if (dbProject !== bucket.report.project) {
          throw new Error('KYC Storage repair refused: the configured database and Storage project could not be matched');
        }
        if (!bucket.hasOnlyQuickTimeDrift) throw bucketMismatch(bucket);
        await assertNoQuickTimeKycData(runner, options.bucket);
      }
      const [role] = await runner.query('SELECT current_user::text AS backend_role');
      await runner.commitTransaction();
      console.info(`SM KYC DEV catalog verified: exact PartRecords ledger, document ACL/RLS, backend role=${role?.backend_role === 'postgres' ? 'postgres' : 'configured non-owner'}, pending SM migrations=${pending.length}`);
      if (!bucket.matches) {
        const updated = await bucketRequest(options, bucket.endpoint, {
          public: false,
          file_size_limit: KYC_BUCKET_MAX_BYTES,
          allowed_mime_types: KYC_BUCKET_MIME_TYPES,
        });
        if (!updated.ok) throw new Error(`KYC Storage bucket update failed (HTTP ${updated.status})`);
        await verifyPrivateKycBucket(options);
        console.info('SM KYC DEV bucket MIME settings verified after removing unused video/quicktime');
      }
      return pending;
    }

    const migrations: MigrationInterface[] = [
      new KycStaffSupplementDocuments1796200000001(),
      new TechnicianProfileReviewMode1796200000002(),
    ];
    for (const migration of migrations) {
      if (!pending.includes(migration.name!)) continue;
      await migration.up(runner);
      const expected = KYC_PROFILE_REVIEW_MIGRATIONS.find(item => item.name === migration.name);
      if (!expected) throw new Error('KYC/profile review release attempted an unapproved migration');
      await runner.query('INSERT INTO public.migrations(timestamp, name) VALUES ($1, $2)', [expected.timestamp, expected.name]);
      appliedNames.push(expected.name);
      await assertMigrationSchemaState(runner, expected.name, true);
    }
    planCashReputationMigrations(appliedNames, imageNames);
    await verifyKycReleaseSchema(runner);
    // The strict cash gate remains the authority for pending cash/reputation migrations.
    await runner.commitTransaction();
    return pending;
  } catch (error) {
    if (runner.isTransactionActive) await runner.rollbackTransaction();
    throw error;
  } finally {
    await runner.release();
  }
}
