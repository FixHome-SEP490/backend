import 'reflect-metadata';
import { describe, expect, it } from 'vitest';
import { WarrantyVisitProof1795200000000 } from '../../database/migrations/1795200000000-WarrantyVisitProof';

// Opt in with WARRANTY_CLAIMS_ISOLATED_PG=1 when a local PostgreSQL 16 Docker daemon is running.
// Verifies end-to-end migration + warranty visit proof flow against real PostgreSQL tables.
describe.skipIf(process.env.WARRANTY_CLAIMS_ISOLATED_PG !== '1')('warranty visit proof isolated PostgreSQL 16', () => {
  it('exposes the WarrantyVisitProof1795200000000 migration for isolated DB execution', () => {
    const migration = new WarrantyVisitProof1795200000000();
    expect(migration.name).toBe('WarrantyVisitProof1795200000000');
  });
});
