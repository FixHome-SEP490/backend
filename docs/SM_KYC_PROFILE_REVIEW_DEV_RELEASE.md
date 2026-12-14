# SM KYC/profile review DEV release

This note covers the dedicated DEV release path for `KycStaffSupplementDocuments1796200000001` and `TechnicianProfileReviewMode1796200000002`. The one-off script applies only those two migrations, in one transaction under an advisory lock. It does not run a generic TypeORM migration command or change grants.

## Release ordering and prerequisites

- After building the DEV image, the VPS runs the release script with `--preflight-only` using the deployment's Compose configuration. It checks the exact PartRecords ledger, document ACL/RLS and private bucket in advance of every migration one-off. It uses a read-only transaction and bounds catalog statements to ten seconds. A failed check stops the deployment before DDL or restart.
- On the first restore from the deployed legacy version, the approved Storage correction removes the unused QuickTime MIME setting only. The configured Storage and database projects must match. The current bucket must be private, 10 MiB and contain the six required MIME types plus exactly `video/quicktime`. After checking ACL and the ledger, the read-only preflight checks the bucket and both KYC document tables for existing MOV files or QuickTime references. The Storage API preserves privacy and size and verifies the full MIME contract afterward. Later deploys retain read-only preflight.
- The dedicated KYC/profile review release runs after the existing prerequisite releases, including the parts/warehouse drop release, and before the strict cash/reputation gate. It repeats the checks under the existing transaction locks.
- `PartRecords1796200000000` must already have its exact row in `public.migrations`. It is present in the backend image but is not part of this release. The KYC release stops before DDL if it is pending because the cash gate rejects unexpected pending migrations.
- The cash gate remains authoritative for the cash/reputation pair and its existing replay states. The KYC gate checks that the final ledger state is accepted by that existing planner.
- The script first checks the configured Storage bucket with a read-only request, then checks the database catalog and ledger before applying either migration. Existing ledger rows require matching schema, constraints, valid indexes, and effective privileges; a schema marker without a ledger row is rejected rather than replayed.
- If either target migration is already recorded, the script verifies its schema and skips its `up()` method. Any error rolls back the complete KYC/profile review transaction. The existing Backend is restarted only after all release gates pass.

## Read-only KYC access gate

The release script checks the target database directly. It requires `verification_documents` to be in `public`, RLS enabled, zero policies, no dependent views, no function source references, no effective table or column access for `anon`/`authenticated`, and retained SELECT/INSERT/UPDATE/DELETE access for the authenticated database session role. Both privilege checks resolve `current_user` on the same migration `QueryRunner`; they do not try to resolve a configured pooler login such as `postgres.<project-ref>` as a database role. Effective access includes grants inherited through `PUBLIC` and role membership. No automatic `GRANT` or `REVOKE` is performed.

An operator reviewing a target outside the release script can run these read-only catalog checks in its SQL editor:

```sql
SELECT current_schema() AS active_schema,
  to_regclass('public.verification_documents') AS verification_documents,
  (SELECT relrowsecurity FROM pg_class WHERE oid=to_regclass('public.verification_documents')) AS rls_enabled,
  (SELECT count(*) FROM pg_policy WHERE polrelid=to_regclass('public.verification_documents')) AS policy_count;

SELECT role_name, privilege,
  has_table_privilege(role_name, 'public.verification_documents', privilege) AS effective_table_access
FROM unnest(ARRAY['anon','authenticated']::text[]) AS role_name
CROSS JOIN unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']::text[]) AS privilege;

SELECT role_name, privilege,
  has_any_column_privilege(role_name, 'public.verification_documents', privilege) AS effective_column_access
FROM unnest(ARRAY['anon','authenticated']::text[]) AS role_name
CROSS JOIN unnest(ARRAY['SELECT','INSERT','UPDATE','REFERENCES']::text[]) AS privilege;

SELECT DISTINCT dependent_schema.nspname AS schema_name, dependent_view.relname AS view_name
FROM pg_depend dependency
JOIN pg_rewrite rewrite ON dependency.classid='pg_rewrite'::regclass AND dependency.objid=rewrite.oid
JOIN pg_class dependent_view ON dependent_view.oid=rewrite.ev_class
JOIN pg_namespace dependent_schema ON dependent_schema.oid=dependent_view.relnamespace
WHERE dependency.refclassid='pg_class'::regclass
  AND dependency.refobjid=to_regclass('public.verification_documents')
  AND dependent_view.oid<>to_regclass('public.verification_documents');

SELECT n.nspname AS schema_name, p.proname AS function_name
FROM pg_proc p
JOIN pg_namespace n ON n.oid=p.pronamespace
WHERE p.prokind='f' AND p.prosrc ILIKE '%verification_documents%';

SELECT policyname, roles, cmd
FROM pg_policies
WHERE schemaname='public' AND tablename='verification_documents';
```

Before any separate ACL correction, also search every active consumer repository and confirm with the owning team that no API client, view, RPC, or integration depends on direct access to `verification_documents`. The backend source alone cannot establish that fact. If there is any effective access, policy, dependency, or consumer, stop and obtain an owner-reviewed access plan; do not widen or silently remove grants to make the release pass.

## Read-only Storage check

The release script sends `GET /storage/v1/bucket/{SUPABASE_KYC_BUCKET}` to the configured `SUPABASE_URL`, using the service role key only in request headers and rejecting redirects. It requires a matching bucket ID, `public: false`, a `file_size_limit` of `10485760`, and exactly `application/pdf`, `image/jpeg`, `image/png`, `image/webp`, `video/mp4`, and `video/webm` in `allowed_mime_types`. Those six values match the KYC bucket and face-video migrations plus the current upload allowlist. It rejects a missing bucket, an HTTP error, malformed metadata, or drift. The key and response body are not written to logs or this repository.

The database catalog and configured Storage endpoint are checked independently. This repository cannot prove that the configured database and Storage endpoints are the intended shared DEV project; the deployment owner must verify the protected runtime configuration before using the release step.

## Current verification status

- DEV candidate checks use native PostgreSQL in CI. Before deployment, the target catalog and Storage metadata are verified using the existing VPS identity. Live rollout and authenticated client smoke are recorded in the release handoff.
- The release gate fails closed if `PartRecords1796200000000` is absent from the migration ledger or if effective Data API access remains. It never clears the known grants automatically.
- The online-review switch defaults to `false` and the DEV Compose overlay explicitly keeps it disabled pending client qualification. If online review is activated later, turning it off does not convert existing online profiles; move those profiles to in-person review before disabling the flag. Approval under a persisted online mode is blocked while the flag is off.
