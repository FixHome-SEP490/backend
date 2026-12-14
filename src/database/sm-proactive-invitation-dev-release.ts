import 'reflect-metadata';
import dataSource from './data-source';
import { runSmProactiveInvitationDevGate } from './sm-proactive-invitation-dev-gate';

async function main(): Promise<void> {
  if (process.env.NODE_ENV !== 'production' || process.env.SM_PROACTIVE_INVITATION_DEV_RELEASE !== '1') {
    throw new Error('SM proactive invitation DEV migration requires production runtime and explicit release flag');
  }
  const args = process.argv.slice(2);
  const preflightOnly = args.length === 1 && args[0] === '--preflight-only';
  if (args.length && !preflightOnly) {
    throw new Error('Unknown SM proactive invitation DEV release argument');
  }

  // Prevent TypeORM from running extension DDL during a read-only preflight.
  if (preflightOnly) dataSource.setOptions({ installExtensions: false });
  const db = await dataSource.initialize();
  try {
    const pending = await runSmProactiveInvitationDevGate(db, { preflightOnly });
    if (preflightOnly) {
      console.info('SM proactive invitation DEV preflight verified ledger, schema, and RLS/ACL invariants');
    } else {
      console.info(pending.length
        ? 'SM proactive invitation DEV migration applied and verified'
        : 'SM proactive invitation DEV migration already applied and verified');
    }
  } finally {
    await db.destroy();
  }
}

void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'SM proactive invitation DEV release failed');
  process.exitCode = 1;
});
