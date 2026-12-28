/** One-off DEV activation (PO 25/12/2026, contract 10B section 7): run by the DEV deploy only, after the new container is up. */
import 'reflect-metadata';
import dataSource from './data-source';
import { applyUat25Activation } from './uat25-activation-dev-gate';

async function main(): Promise<void> {
  if (process.env.NODE_ENV !== 'production' || process.env.UAT25_DEV_ACTIVATION !== '1')
    throw new Error('UAT25 activation requires explicit DEV release flag');

  const db = await dataSource.initialize();
  try {
    const { applied, values } = await db.transaction((manager) => applyUat25Activation(manager));
    console.info(applied ? 'UAT25 DEV activation applied' : 'UAT25 DEV activation already ran before; nothing changed');
    for (const [key, value] of Object.entries(values)) console.info(`UAT25 readback ${key}=${value}`);
  } finally {
    await db.destroy();
  }
}
void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'UAT25 DEV activation failed');
  process.exitCode = 1;
});
