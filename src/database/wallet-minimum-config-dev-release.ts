/** Dedicated DEV one-off migration (bugs 432, 449): the wallet minimum row and the retired exit reserve; runs before the KYC/cash gates, which refuse unknown pending migrations. */
import 'reflect-metadata';
import dataSource from './data-source';
import { WalletMinimumConfig1799500000000 } from './migrations/1799500000000-WalletMinimumConfig';

async function main(): Promise<void> {
  if (process.env.NODE_ENV !== 'production' || process.env.WALLET_MINIMUM_CONFIG_DEV_RELEASE !== '1')
    throw new Error('Wallet minimum config migration requires explicit DEV release flag');

  const db = await dataSource.initialize();
  const runner = db.createQueryRunner();
  await runner.connect();
  try {
    await runner.startTransaction();
    await runner.query("SELECT pg_advisory_xact_lock(hashtext('fixhome-wallet-minimum-config-v1'))");
    const migration = new WalletMinimumConfig1799500000000();
    const applied: Array<{ name: string }> = await runner.query('SELECT name FROM public.migrations WHERE name=$1', [migration.name]);
    if (!applied.length) {
      await migration.up(runner);
      await runner.query('INSERT INTO public.migrations(timestamp,name) VALUES ($1,$2)', [1799500000000, migration.name]);
    }
    const [verified] = await runner.query(`SELECT
      (SELECT count(*)::int FROM public.system_configs WHERE key = 'wallet.minimum_balance') AS minimum,
      (SELECT count(*)::int FROM public.system_configs WHERE key IN ('technician.cooperation_reserve_live', 'technician.cooperation_reserve_sandbox')
         AND value <> 'off') AS live`);
    if (verified?.minimum !== 1 || verified?.live !== 0)
      throw new Error('Wallet minimum config verification failed');
    await runner.commitTransaction();
    console.info('Wallet minimum config DEV migration applied/verified');
  } catch (error) {
    if (runner.isTransactionActive) await runner.rollbackTransaction();
    throw error;
  } finally {
    await runner.release();
    await db.destroy();
  }
}
void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'Wallet minimum config DEV release failed');
  process.exitCode = 1;
});
