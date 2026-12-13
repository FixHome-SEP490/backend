type LegacyKycState = {
  legacy_tables: boolean;
  parts_ledger: boolean;
  deferred_migrations: boolean;
  deferred_columns: boolean;
};

export async function assertLegacyKycSchema(runner: { query(sql: string): Promise<LegacyKycState[]> }): Promise<void> {
  const [state] = await runner.query(`SELECT
    to_regclass('public.verification_documents') IS NOT NULL
      AND to_regclass('public.technician_profiles') IS NOT NULL
      AND to_regclass('public.technician_office_visits') IS NOT NULL AS legacy_tables,
    (SELECT COUNT(*) = 1 AND BOOL_AND(timestamp = 1796200000000 AND name = 'PartRecords1796200000000')
      FROM public.migrations WHERE timestamp = 1796200000000 OR name = 'PartRecords1796200000000') AS parts_ledger,
    EXISTS (SELECT 1 FROM public.migrations WHERE timestamp IN (1796200000001, 1796200000002)
      OR name IN ('KycStaffSupplementDocuments1796200000001', 'TechnicianProfileReviewMode1796200000002')) AS deferred_migrations,
    EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND (
      (table_name = 'verification_documents' AND column_name IN (
        'is_staff_supplement', 'supplemented_by_id', 'supplement_category', 'internal_note',
        'supplement_request_id', 'supplement_content_sha256'
      ))
      OR (table_name = 'technician_profiles' AND column_name IN ('review_attempt_id', 'review_mode', 'review_revision'))
      OR (table_name = 'technician_office_visits' AND column_name = 'review_attempt_id')
    )) AS deferred_columns`);
  if (state?.legacy_tables !== true) throw new Error('SM partial DEV release requires the legacy KYC/profile/visit tables');
  if (state?.parts_ledger !== true) throw new Error('SM partial DEV release requires the exact PartRecords ledger row');
  if (state?.deferred_migrations !== false || state?.deferred_columns !== false) {
    throw new Error('SM partial DEV release refused: deferred KYC/profile schema or ledger rows exist');
  }
}

async function main(): Promise<void> {
  if (process.env.NODE_ENV !== 'production' || process.env.SM_LEGACY_KYC_DEV_PREFLIGHT !== '1') {
    throw new Error('SM legacy KYC preflight requires production runtime and explicit DEV opt-in');
  }
  const { default: dataSource } = await import('./data-source');
  // Disable TypeORM extension creation before connecting to the target.
  dataSource.setOptions({ installExtensions: false });
  const db = await dataSource.initialize();
  const runner = db.createQueryRunner();
  try {
    await runner.startTransaction('REPEATABLE READ');
    await runner.query('SET TRANSACTION READ ONLY');
    await runner.query("SET LOCAL statement_timeout = '10s'");
    await assertLegacyKycSchema(runner);
    await runner.commitTransaction();
    console.info('SM partial DEV preflight verified legacy KYC tables and absence of both deferred migrations');
  } catch (error) {
    if (runner.isTransactionActive) await runner.rollbackTransaction();
    throw error;
  } finally {
    await runner.release();
    await db.destroy();
  }
}

if (require.main === module) {
  void main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : 'SM partial DEV preflight failed');
    process.exitCode = 1;
  });
}
