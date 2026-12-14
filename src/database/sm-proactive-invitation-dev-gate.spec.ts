import { describe, expect, it, vi } from 'vitest';
import {
  assertProactiveInvitationSchemaState,
  assertProactiveInvitationSecurity,
  planSmProactiveInvitationMigration,
  runSmProactiveInvitationDevGate,
  SM_PROACTIVE_INVITATION_MIGRATION,
} from './sm-proactive-invitation-dev-gate';
import { planKycProfileReviewMigrations } from './kyc-profile-review-dev-gate';

const baseKycImages = [
  'VoucherCore1792994400000',
  'VoucherFundingLedger1792994400001',
  'VoucherCampaignLifecycle1793116800000',
  'InterruptionWorkflow1793203200000',
  'CashPaymentIntents1793293200000',
  'TechnicianResponsibility1793293200001',
  'PartRecords1796200000000',
  'KycStaffSupplementDocuments1796200000001',
  'TechnicianProfileReviewMode1796200000002',
  SM_PROACTIVE_INVITATION_MIGRATION.name,
];

const kycAppliedBefore = [
  'VoucherCore1792994400000',
  'VoucherFundingLedger1792994400001',
  'VoucherCampaignLifecycle1793116800000',
  'InterruptionWorkflow1793203200000',
  'PartRecords1796200000000',
];

describe('SM proactive invitation DEV release gate planner', () => {
  it('plans only SmProactiveInvitationMarkers1797100000000 when pending and returns empty on replay', () => {
    expect(planSmProactiveInvitationMigration([], [SM_PROACTIVE_INVITATION_MIGRATION.name])).toEqual([
      SM_PROACTIVE_INVITATION_MIGRATION.name,
    ]);
    expect(
      planSmProactiveInvitationMigration([SM_PROACTIVE_INVITATION_MIGRATION.name], [SM_PROACTIVE_INVITATION_MIGRATION.name]),
    ).toEqual([]);
  });

  it('refuses when the target migration is absent from the image', () => {
    expect(() => planSmProactiveInvitationMigration([], ['OtherMigration1797000000000'])).toThrow(/missing from image/);
  });

  it('coordinates cleanly with KYC planner: allowed ONLY during --preflight-only, strictly refused on non-preflight apply', () => {
    expect(
      planKycProfileReviewMigrations(kycAppliedBefore, baseKycImages, { allowProactiveInvitationPreflight: true }),
    ).toEqual(['KycStaffSupplementDocuments1796200000001', 'TechnicianProfileReviewMode1796200000002']);

    expect(() => planKycProfileReviewMigrations(kycAppliedBefore, baseKycImages)).toThrow(
      /Unexpected pending migration before KYC\/profile review release: SmProactiveInvitationMarkers1797100000000/,
    );

    expect(
      planKycProfileReviewMigrations([...kycAppliedBefore, SM_PROACTIVE_INVITATION_MIGRATION.name], baseKycImages),
    ).toEqual(['KycStaffSupplementDocuments1796200000001', 'TechnicianProfileReviewMode1796200000002']);
  });
});

describe('SM proactive invitation schema and RLS/ACL security gate', () => {
  const baseCatalog = {
    invitations_oid: '101',
    groups_oid: '102',
    has_anon: true,
    has_authenticated: true,
    dependent_views: 0,
    function_references: 0,
  };
  const safeSupabaseDevSec = {
    rls_enabled: true,
    untrusted_bypass_or_owner: false,
    // Matches real Supabase DEV observation: broad table grants exist, protected by default-deny RLS (0 policies).
    untrusted_write_privilege: true,
    permissive_untrusted_write_policies: 0,
    backend_select: true,
    backend_insert: true,
    backend_update: true,
    backend_bypasses_rls: true,
  };

  function makeSecurityRunner(catalog = baseCatalog, sec = safeSupabaseDevSec, colPriv = { untrusted_target_column_write: false }) {
    const query = vi.fn(async (sql: string) => {
      if (sql.includes('invitations_oid')) return [catalog];
      if (sql.includes('LOCK TABLE')) return [];
      if (sql.includes('untrusted_target_column_write')) return [colPriv];
      if (sql.includes('permissive_untrusted_write_policies')) return [sec];
      return [];
    });
    return { query, runner: { query } };
  }

  it('passes when Supabase Data API roles have grants but default-deny RLS (0 permissive write policies) protects both tables', async () => {
    const { query, runner } = makeSecurityRunner();
    await expect(assertProactiveInvitationSecurity(runner as never, { readOnly: true, columnsPresent: false })).resolves.toBeUndefined();
    expect(query).toHaveBeenCalledWith('LOCK TABLE "public"."booking_invitation_groups", "public"."booking_invitations" IN ACCESS SHARE MODE');
  });

  it('passes when untrusted roles lack INSERT/UPDATE privileges even if RLS is off', async () => {
    const { runner } = makeSecurityRunner(baseCatalog, {
      ...safeSupabaseDevSec,
      rls_enabled: false,
      untrusted_write_privilege: false,
      backend_bypasses_rls: false,
    });
    await expect(assertProactiveInvitationSecurity(runner as never, { readOnly: true, columnsPresent: true })).resolves.toBeUndefined();
  });

  it('fails closed when untrusted roles have write privileges and RLS is disabled', async () => {
    const { runner } = makeSecurityRunner(baseCatalog, { ...safeSupabaseDevSec, rls_enabled: false });
    await expect(assertProactiveInvitationSecurity(runner as never, { readOnly: true, columnsPresent: false }))
      .rejects.toThrow(/RLS default-deny not effective/);
  });

  it('fails closed when untrusted roles have write privileges and a permissive INSERT/UPDATE/ALL policy exists', async () => {
    const { runner } = makeSecurityRunner(baseCatalog, { ...safeSupabaseDevSec, permissive_untrusted_write_policies: 1 });
    await expect(assertProactiveInvitationSecurity(runner as never, { readOnly: true, columnsPresent: false }))
      .rejects.toThrow(/RLS default-deny not effective/);
  });

  it('fails closed when anon/authenticated owns a table or bypasses RLS', async () => {
    const { runner } = makeSecurityRunner(baseCatalog, { ...safeSupabaseDevSec, untrusted_bypass_or_owner: true });
    await expect(assertProactiveInvitationSecurity(runner as never, { readOnly: true, columnsPresent: false }))
      .rejects.toThrow(/owns or bypasses RLS/);
  });

  it('fails closed when unexpected views or functions reference invitation marker tables', async () => {
    const { runner: viewRunner } = makeSecurityRunner({ ...baseCatalog, dependent_views: 1 });
    await expect(assertProactiveInvitationSecurity(viewRunner as never, { readOnly: true, columnsPresent: false }))
      .rejects.toThrow(/unexpected dependent view or function/);

    const { runner: fnRunner } = makeSecurityRunner({ ...baseCatalog, function_references: 1 });
    await expect(assertProactiveInvitationSecurity(fnRunner as never, { readOnly: true, columnsPresent: false }))
      .rejects.toThrow(/unexpected dependent view or function/);
  });

  it('fails closed when backend role lacks required table privileges or cannot bypass default-deny RLS', async () => {
    const { runner: privRunner } = makeSecurityRunner(baseCatalog, { ...safeSupabaseDevSec, backend_update: false });
    await expect(assertProactiveInvitationSecurity(privRunner as never, { readOnly: true, columnsPresent: false }))
      .rejects.toThrow(/backend role lacks/);

    const { runner: rlsRunner } = makeSecurityRunner(baseCatalog, { ...safeSupabaseDevSec, backend_bypasses_rls: false });
    await expect(assertProactiveInvitationSecurity(rlsRunner as never, { readOnly: true, columnsPresent: false }))
      .rejects.toThrow(/cannot bypass default-deny RLS/);
  });

  it('refuses unrecorded pre-existing marker columns before apply and validates exact types after apply', async () => {
    const unrecordedRunner = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes('has_invitations')) return [{ has_invitations: true, has_groups: true }];
        return [{ table_name: 'booking_invitations', column_name: 'manual_accept_only', data_type: 'boolean', is_nullable: 'NO', column_default: 'false' }];
      }),
    };
    await expect(assertProactiveInvitationSchemaState(unrecordedRunner as never, false))
      .rejects.toThrow(/Unrecorded SM proactive invitation schema exists/);

    const appliedRunner = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes('has_invitations')) return [{ has_invitations: true, has_groups: true }];
        return [
          { table_name: 'booking_invitations', column_name: 'manual_accept_only', data_type: 'boolean', is_nullable: 'NO', column_default: 'false' },
          { table_name: 'booking_invitation_groups', column_name: 'exhausted_at', data_type: 'timestamp with time zone', is_nullable: 'YES', column_default: null },
        ];
      }),
    };
    await expect(assertProactiveInvitationSchemaState(appliedRunner as never, true)).resolves.toBeUndefined();
  });

  it('runs preflightOnly in REPEATABLE READ + SET TRANSACTION READ ONLY without emitting DDL', async () => {
    const queries: string[] = [];
    const runner = {
      connect: vi.fn(),
      startTransaction: vi.fn(),
      commitTransaction: vi.fn(),
      rollbackTransaction: vi.fn(),
      release: vi.fn(),
      isTransactionActive: true,
      query: vi.fn(async (sql: string) => {
        queries.push(sql);
        if (sql.includes('AS has_ledger')) return [{ active_schema: 'public', has_ledger: true }];
        if (sql.includes('FROM public.migrations')) return [];
        if (sql.includes('has_invitations')) return [{ has_invitations: true, has_groups: true }];
        if (sql.includes('information_schema.columns')) return [];
        if (sql.includes('invitations_oid')) return [baseCatalog];
        if (sql.includes('permissive_untrusted_write_policies')) return [safeSupabaseDevSec];
        return [];
      }),
    };
    const db = {
      migrations: [{ name: SM_PROACTIVE_INVITATION_MIGRATION.name }],
      createQueryRunner: () => runner,
    };

    const pending = await runSmProactiveInvitationDevGate(db as never, { preflightOnly: true });
    expect(pending).toEqual([SM_PROACTIVE_INVITATION_MIGRATION.name]);
    expect(runner.startTransaction).toHaveBeenCalledWith('REPEATABLE READ');
    expect(queries).toContain('SET TRANSACTION READ ONLY');
    expect(queries).toContain("SET LOCAL statement_timeout = '10s'");
    expect(queries.join('\n')).not.toMatch(/^\s*(ALTER|CREATE|INSERT|UPDATE|DELETE|GRANT|REVOKE)\b/im);
  });
});
