import { afterEach, expect, it, vi } from 'vitest';

const { db, runGate } = vi.hoisted(() => ({
  db: { setOptions: vi.fn(), initialize: vi.fn(), destroy: vi.fn() },
  runGate: vi.fn().mockResolvedValue([]),
}));
vi.mock('./data-source', () => ({ default: db }));
vi.mock('./kyc-profile-review-dev-gate', () => ({ runKycProfileReviewDevGate: runGate }));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it('disables extension DDL before the preflight connects to PostgreSQL', async () => {
  vi.stubEnv('NODE_ENV', 'production');
  vi.stubEnv('SM_KYC_PROFILE_REVIEW_DEV_RELEASE', '1');
  vi.stubEnv('SUPABASE_URL', 'https://fixture.supabase.co');
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'fixture-service-role');
  vi.spyOn(console, 'info').mockImplementation(() => {});
  db.initialize.mockResolvedValue(db);
  const argv = process.argv;
  try {
    process.argv = [...argv.slice(0, 2), '--preflight-only'];
    await import('./kyc-profile-review-dev-release');
    await vi.waitFor(() => expect(db.destroy).toHaveBeenCalledOnce());
    expect(db.setOptions).toHaveBeenCalledWith({ installExtensions: false });
    expect(db.setOptions.mock.invocationCallOrder[0]).toBeLessThan(db.initialize.mock.invocationCallOrder[0]);
    expect(runGate).toHaveBeenCalledWith(db, expect.objectContaining({ preflightOnly: true }));
  } finally {
    process.argv = argv;
  }
});
