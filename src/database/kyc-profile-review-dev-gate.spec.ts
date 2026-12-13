import { describe, expect, it, vi } from 'vitest';
import {
  assertKycDatabasePreflight,
  planKycProfileReviewMigrations,
  runKycProfileReviewDevGate,
  verifyPrivateKycBucket,
} from './kyc-profile-review-dev-gate';

const images = [
  'VoucherCore1792994400000',
  'VoucherFundingLedger1792994400001',
  'VoucherCampaignLifecycle1793116800000',
  'InterruptionWorkflow1793203200000',
  'CashPaymentIntents1793293200000',
  'TechnicianResponsibility1793293200001',
  'PartRecords1796200000000',
  'KycStaffSupplementDocuments1796200000001',
  'TechnicianProfileReviewMode1796200000002',
];
const prerequisites = images.slice(0, 4);
const baseApplied = [...prerequisites, 'PartRecords1796200000000'];

describe('KYC/profile review DEV release planning', () => {
  it('plans only the two SM migrations and leaves the strict cash pair to its existing gate', () => {
    expect(planKycProfileReviewMigrations(baseApplied, images)).toEqual([
      'KycStaffSupplementDocuments1796200000001',
      'TechnicianProfileReviewMode1796200000002',
    ]);
  });

  it('keeps supported cash gate replay states idempotent', () => {
    expect(planKycProfileReviewMigrations([...baseApplied, 'CashPaymentIntents1793293200000'], images)).toEqual([
      'KycStaffSupplementDocuments1796200000001',
      'TechnicianProfileReviewMode1796200000002',
    ]);
    expect(planKycProfileReviewMigrations([
      ...baseApplied,
      'CashPaymentIntents1793293200000',
      'TechnicianResponsibility1793293200001',
      'KycStaffSupplementDocuments1796200000001',
      'TechnicianProfileReviewMode1796200000002',
    ], images)).toEqual([]);
  });

  it('fails before migration writes when the base PartRecords migration is still pending', () => {
    expect(() => planKycProfileReviewMigrations(prerequisites, images)).toThrow(/PartRecords1796200000000 is still pending/);
  });

  it('rejects unexpected pending migrations and out-of-order ledger rows', () => {
    expect(() => planKycProfileReviewMigrations(baseApplied, [...images, 'Unexpected1796200000003'])).toThrow(/Unexpected pending migration/);
    expect(() => planKycProfileReviewMigrations([
      ...baseApplied,
      'TechnicianProfileReviewMode1796200000002',
    ], images)).toThrow(/ledger order is invalid/);
  });
});

describe('KYC Storage read-only preflight', () => {
  const metadata = {
    id: 'kyc-private',
    public: false,
    file_size_limit: 10 * 1024 * 1024,
    allowed_mime_types: ['image/jpeg', 'image/png', 'image/webp', 'application/pdf', 'video/webm', 'video/mp4'],
  };

  it('reads the configured private bucket metadata without mutating Storage', async () => {
    const fetcher = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => new Response(JSON.stringify(metadata), { status: init?.method === 'GET' ? 200 : 405 }));
    await verifyPrivateKycBucket({
      supabaseUrl: 'https://project.supabase.co',
      serviceRoleKey: 'synthetic-service-role-key',
      bucket: 'kyc-private',
      fetcher,
    });
    expect(fetcher).toHaveBeenCalledOnce();
    expect(fetcher.mock.calls[0][0]).toBeInstanceOf(URL);
    expect(fetcher.mock.calls[0][1]).toMatchObject({ method: 'GET', redirect: 'error' });
  });

  it('accepts the exact byte limit when Storage serializes its integer as text', async () => {
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ ...metadata, file_size_limit: '10485760' })));
    await expect(verifyPrivateKycBucket({
      supabaseUrl: 'https://project.supabase.co',
      serviceRoleKey: 'synthetic-service-role-key',
      bucket: 'kyc-private',
      fetcher,
    })).resolves.toBeUndefined();
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it('diagnoses metadata drift without returning arbitrary response fields or credentials', async () => {
    const fetcher = vi.fn(async () => new Response(JSON.stringify({
      ...metadata, id: 'other-bucket', public: true, file_size_limit: null,
      allowed_mime_types: ['application/pdf', 'image/unexpected'],
      owner: 'must-not-log',
    })));
    const verification = verifyPrivateKycBucket({
      supabaseUrl: 'https://project.supabase.co',
      serviceRoleKey: 'must-not-log',
      bucket: 'kyc-private',
      fetcher,
    });
    await expect(verification).rejects.toThrow(/"idMatches":false.*"public":true.*"fileSizeType":"null".*"missingMimeTypes":.*"extraMimeCount":1/);
    await expect(verification).rejects.not.toThrow(/must-not-log|other-bucket/);
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it.each([
    { ...metadata, public: true },
    { ...metadata, file_size_limit: null },
    { ...metadata, allowed_mime_types: metadata.allowed_mime_types.filter(type => type !== 'image/webp') },
    { ...metadata, allowed_mime_types: metadata.allowed_mime_types.filter(type => type !== 'video/mp4') },
    { ...metadata, allowed_mime_types: [...metadata.allowed_mime_types, 'image/gif'] },
  ])('rejects unsafe or drifted bucket metadata', async (response) => {
    const fetcher = vi.fn(async () => new Response(JSON.stringify(response), { status: 200 }));
    await expect(verifyPrivateKycBucket({
      supabaseUrl: 'https://project.supabase.co',
      serviceRoleKey: 'synthetic-service-role-key',
      bucket: 'kyc-private',
      fetcher,
    })).rejects.toThrow(/must be private/);
  });

  it('does not send the service role key to a non-Supabase URL', async () => {
    const fetcher = vi.fn();
    await expect(verifyPrivateKycBucket({
      supabaseUrl: 'https://example.invalid',
      serviceRoleKey: 'synthetic-service-role-key',
      bucket: 'kyc-private',
      fetcher,
    })).rejects.toThrow(/clean HTTPS Supabase project URL/);
    expect(fetcher).not.toHaveBeenCalled();
  });
});

describe('KYC database preflight', () => {
  const base = {
    documents_oid: '42',
    has_profiles: true,
    has_visits: true,
    rls_enabled: true,
    policy_count: 0,
    dependent_views: 0,
    function_references: 0,
    has_anon: true,
    has_authenticated: true,
  };
  const privileges = {
    data_api_table_access: false,
    data_api_column_access: false,
    unexpected_table_acl: false,
    unexpected_column_acl: false,
    backend_select: true,
    backend_insert: true,
    backend_update: true,
    backend_delete: true,
  };

  const queryRunner = (baseResult = base, privilegeResult = privileges) => {
    const query = vi.fn(async (sql: string, _parameters?: unknown[]): Promise<Record<string, unknown>[]> => {
      if (sql.includes('relation_oid')) return [{ relation_oid: '42' }];
      return sql.includes('documents_oid') ? [baseResult] : [privilegeResult];
    });
    return { query, runner: { query } };
  };

  it('accepts RLS with no policies, no effective Data API grants, and retained backend access', async () => {
    const { query, runner } = queryRunner();
    await expect(Reflect.apply(assertKycDatabasePreflight, undefined, [runner, 'postgres.pooler-project-ref']))
      .resolves.toBeUndefined();
    const privilegeQuery = query.mock.calls.find(([sql]) => sql.includes('has_table_privilege'));
    expect(privilegeQuery?.[0]).toContain('has_table_privilege(current_user');
    expect(privilegeQuery?.[0]).toContain('to_regrole(current_user)');
    expect(privilegeQuery?.[0]).not.toContain('$2');
    expect(privilegeQuery?.[1]).toEqual(['42']);
    expect(query.mock.calls.map(([sql]) => sql).join('\n')).not.toMatch(/^\s*(ALTER|GRANT|REVOKE|INSERT|UPDATE|DELETE)\b/im);
  });

  it('uses an access-share lock during the read-only VPS preflight', async () => {
    const { query, runner } = queryRunner();
    await assertKycDatabasePreflight(runner as never, { readOnly: true });
    expect(query).toHaveBeenCalledWith('LOCK TABLE "public"."verification_documents" IN ACCESS SHARE MODE');
  });

  it.each(['data_api_table_access', 'data_api_column_access', 'unexpected_table_acl', 'unexpected_column_acl'] as const)(
    'fails closed on effective %s without trying to revoke it', async (kind) => {
    const { query, runner } = queryRunner(base, { ...privileges, [kind]: true });
    await expect(assertKycDatabasePreflight(runner as never)).rejects.toThrow(/effective Data API or unexpected verification_documents table\/column privileges remain/);
    expect(query.mock.calls.map(([sql]) => sql).join('\n')).not.toMatch(/^\s*(ALTER|GRANT|REVOKE|INSERT|UPDATE|DELETE)\b/im);
  });

  it.each([
    { name: 'confirmed direct project', host: 'db.project.supabase.co', hasPartRecords: true, methods: ['GET', 'PUT', 'GET'] },
    { name: 'confirmed pooler project', host: 'aws-1-fixture.pooler.supabase.com', hasPartRecords: true, methods: ['GET', 'PUT', 'GET'] },
    { name: 'different database project', host: 'db.other.supabase.co', hasPartRecords: true, methods: ['GET'], error: /could not be matched/ },
    { name: 'missing PartRecords ledger', host: 'db.project.supabase.co', hasPartRecords: false, methods: ['GET'], error: /still pending/ },
    { name: 'pending ACL correction', host: 'db.project.supabase.co', hasPartRecords: true, deniedAcl: true, methods: ['GET'], error: /effective Data API/ },
    { name: 'existing QuickTime content', host: 'db.project.supabase.co', hasPartRecords: true, hasQuickTime: true, methods: ['GET'], error: /QuickTime objects or document references/ },
    { name: 'unexpected media format', host: 'db.project.supabase.co', hasPartRecords: true, extraType: 'video/ogg', methods: ['GET'], error: /MIME restrictions/ },
  ])('restricts Storage reconciliation to the $name', async ({ host, hasPartRecords, methods, error, deniedAcl, hasQuickTime, extraType }) => {
    const { query } = queryRunner(base, { ...privileges, data_api_table_access: deniedAcl ?? false });
    const readCatalog = query.getMockImplementation()!;
    query.mockImplementation(async (sql, params) => {
      if (sql.includes('AS has_ledger')) return [{ active_schema: 'public', has_ledger: true }];
      if (sql.includes('FROM public.migrations')) {
        return (hasPartRecords ? baseApplied : prerequisites).map(name => ({ name, timestamp: name.slice(-13) }));
      }
      if (sql.includes('AS kyc_columns')) return [{ kyc_columns: 0, review_columns: 0 }];
      if (sql.includes('AS has_quicktime_objects')) return [{
        has_quicktime_objects: hasQuickTime ?? false,
        has_quicktime_documents: false,
        has_quicktime_customer_documents: false,
      }];
      return readCatalog(sql, params);
    });
    const runner = { query, connect: vi.fn(), startTransaction: vi.fn(), commitTransaction: vi.fn(), release: vi.fn() };
    const db = {
      options: { type: 'postgres', host, username: 'postgres.project' },
      migrations: images.map(name => ({ name })),
      createQueryRunner: () => runner,
    };
    const expected = ['application/pdf', 'image/jpeg', 'image/png', 'image/webp', 'video/mp4', 'video/webm'];
    let allowed = [...expected, extraType ?? 'video/quicktime'];
    const fetcher = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'PUT') {
        expect(runner.commitTransaction).toHaveBeenCalledOnce();
        expect(JSON.parse(String(init.body))).toEqual({ public: false, file_size_limit: 10485760, allowed_mime_types: expected });
        allowed = expected;
        return new Response(null, { status: 200 });
      }
      return new Response(JSON.stringify({
        id: 'kyc-private', public: false, file_size_limit: 10485760, allowed_mime_types: allowed,
      }));
    });
    const result = runKycProfileReviewDevGate(db as never, {
      supabaseUrl: 'https://project.supabase.co', serviceRoleKey: 'fixture-role', bucket: 'kyc-private',
      preflightOnly: true, reconcileStorage: true, fetcher,
    });
    if (methods.includes('PUT')) await expect(result).resolves.toHaveLength(2);
    else await expect(result).rejects.toThrow(error);
    expect(fetcher.mock.calls.map(([, request]) => request?.method)).toEqual(methods);
    expect(query.mock.calls.map(([sql]) => sql).join('\n')).not.toMatch(/^\s*(ALTER|CREATE|INSERT|UPDATE|DELETE|GRANT|REVOKE)\b/im);
  });

  it('fails closed when RLS policies or dependent views/functions are present', async () => {
    const { runner: policyRunner } = queryRunner({ ...base, policy_count: 1 });
    await expect(assertKycDatabasePreflight(policyRunner as never)).rejects.toThrow(/RLS enabled with zero policies/);
    const { runner: dependencyRunner } = queryRunner({ ...base, function_references: 1 });
    await expect(assertKycDatabasePreflight(dependencyRunner as never)).rejects.toThrow(/dependent view or function/);
  });
});
