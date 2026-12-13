import 'reflect-metadata';
import dataSource from './data-source';
import { runKycProfileReviewDevGate } from './kyc-profile-review-dev-gate';

async function main(): Promise<void> {
  if (process.env.NODE_ENV !== 'production' || process.env.SM_KYC_PROFILE_REVIEW_DEV_RELEASE !== '1') {
    throw new Error('SM KYC/profile review DEV migration requires production runtime and explicit release flag');
  }
  const args = process.argv.slice(2);
  const reconcileStorage = args.length === 2 && args[0] === '--preflight-only' && args[1] === '--reconcile-storage';
  const preflightOnly = reconcileStorage || (args.length === 1 && args[0] === '--preflight-only');
  if (args.length && !preflightOnly) {
    throw new Error('Unknown SM KYC/profile review DEV release argument');
  }
  const supabaseUrl = process.env.SUPABASE_URL?.trim();
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (!supabaseUrl || !serviceRoleKey) {
    throw new Error('SM KYC/profile review DEV release requires Supabase Storage configuration');
  }

  // TypeORM would otherwise try to install extensions while opening the connection.
  if (preflightOnly) dataSource.setOptions({ installExtensions: false });
  const db = await dataSource.initialize();
  try {
    const pending = await runKycProfileReviewDevGate(db, {
      preflightOnly,
      reconcileStorage,
      supabaseUrl,
      serviceRoleKey,
      bucket: process.env.SUPABASE_KYC_BUCKET?.trim() || 'kyc-private',
    });
    if (preflightOnly) {
      console.info('SM KYC DEV preflight verified the PartRecords ledger, document ACL/RLS and private bucket');
    } else {
      console.info(pending.length
        ? 'SM KYC/profile review DEV migrations applied and verified'
        : 'SM KYC/profile review DEV migrations already applied and verified');
    }
  } finally {
    await db.destroy();
  }
}

void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'SM KYC/profile review DEV release failed');
  process.exitCode = 1;
});
