import { describe, expect, it, vi } from 'vitest';
import { KycStaffSupplementDocuments1796200000001 } from './1796200000001-KycStaffSupplementDocuments';

type RunnerOptions = {
  schema?: string;
  relationSchema?: string;
  currentSchema?: string;
  host?: string;
  anonOid?: string | null;
  authenticatedOid?: string | null;
  tableExposure?: boolean;
  legacyColumnExposure?: boolean;
  internalColumnExposure?: boolean;
  supplementHistory?: boolean;
};

function runner(options: RunnerOptions = {}) {
  const schema = options.schema ?? 'tenant_e2e';
  const relationSchema = options.relationSchema ?? schema;
  const currentSchema = options.currentSchema ?? schema;
  const query = vi.fn(async (sql: string, _params?: unknown[]) => {
    if (sql.includes('current_schema()')) {
      return [{ current_schema: currentSchema, relation_schema: relationSchema, relation_name: 'verification_documents', relation_oid: '42' }];
    }
    if (sql.includes('to_regclass(format')) return [{ relation_schema: relationSchema, relation_oid: '42' }];
    if (sql.includes('to_regrole')) return [{ anon_oid: options.anonOid ?? null, authenticated_oid: options.authenticatedOid ?? null }];
    if (sql.includes('has_table_privilege') && options.tableExposure) return [{ principal: 'authenticated', privilege: 'SELECT' }];
    if (sql.includes('has_any_column_privilege') && options.legacyColumnExposure) return [{ principal: 'authenticated' }];
    if (sql.includes('has_column_privilege') && options.internalColumnExposure) return [{ principal: 'authenticated', column_name: 'internal_note', privilege: 'SELECT' }];
    if (sql.includes('SELECT EXISTS')) return [{ has_staff_supplement: options.supplementHistory ?? false }];
    return [];
  });
  const queryRunner = {
    connection: { options: { schema: options.schema, host: options.host ?? '127.0.0.1' } },
    query,
  };
  return { query, queryRunner };
}

describe('KycStaffSupplementDocuments1796200000001', () => {
  it('binds ACL checks and every DDL statement to the verified TypeORM schema relation', async () => {
    const { query, queryRunner } = runner({ schema: 'tenant_e2e' });
    await new KycStaffSupplementDocuments1796200000001().up(queryRunner as never);

    const statements = query.mock.calls.map(([sql]) => sql);
    expect(statements.some((sql) => sql.includes('current_schema()') && sql.includes("to_regclass('verification_documents')"))).toBe(true);
    expect(statements).toContain('LOCK TABLE "tenant_e2e"."verification_documents" IN ACCESS EXCLUSIVE MODE');
    expect(statements.some((sql) => sql.includes('has_table_privilege'))).toBe(true);
    expect(statements.some((sql) => sql.includes('has_any_column_privilege'))).toBe(true);
    expect(query.mock.calls.some(([sql, parameters]) => sql.includes('has_column_privilege') && JSON.stringify(parameters).includes('supplement_content_sha256'))).toBe(true);
    expect(statements.some((sql) => sql.includes('ADD COLUMN "is_staff_supplement" boolean NOT NULL DEFAULT false') && sql.includes('"tenant_e2e"."verification_documents"'))).toBe(true);
    expect(statements.some((sql) => sql.includes('CREATE UNIQUE INDEX "ux_verification_documents_supplement_request"') && sql.includes('ON "tenant_e2e"."verification_documents"'))).toBe(true);
    expect(statements.join('\n')).not.toContain('public.verification_documents');
    expect(statements.join('\n')).not.toMatch(/\bREVOKE\b/i);
  });

  it('refuses a same-named public fallback before any DDL', async () => {
    const { query, queryRunner } = runner({ schema: 'tenant_e2e', currentSchema: 'tenant_e2e', relationSchema: 'public' });
    await expect(new KycStaffSupplementDocuments1796200000001().up(queryRunner as never))
      .rejects.toThrow(/current TypeORM schema/);
    expect(query.mock.calls.some(([sql]) => sql.includes('ALTER TABLE') || sql.includes('CREATE INDEX'))).toBe(false);
  });

  it('fails closed for a partial Data API role set when connected to Supabase PostgreSQL', async () => {
    const { query, queryRunner } = runner({ host: 'db.project.supabase.co', anonOid: '10', authenticatedOid: null });
    await expect(new KycStaffSupplementDocuments1796200000001().up(queryRunner as never))
      .rejects.toThrow(/resolvable anon and authenticated roles/);
    expect(query.mock.calls.some(([sql]) => sql.includes('ALTER TABLE'))).toBe(false);
  });

  it('uses PUBLIC privilege checks on vanilla PostgreSQL when the Data API roles are absent', async () => {
    const { query, queryRunner } = runner({ schema: 'public' });
    await new KycStaffSupplementDocuments1796200000001().up(queryRunner as never);
    const aclChecks = query.mock.calls.filter(([sql]) => sql.includes('has_table_privilege') || sql.includes('has_any_column_privilege'));
    expect(aclChecks.length).toBeGreaterThan(0);
    expect(aclChecks.some(([, parameters]) => JSON.stringify(parameters).includes('public'))).toBe(true);
  });

  it('refuses rollback when staff history exists', async () => {
    const { query, queryRunner } = runner({ schema: 'public', supplementHistory: true });
    await expect(new KycStaffSupplementDocuments1796200000001().down(queryRunner as never))
      .rejects.toThrow('Refusing to revert');
    expect(query.mock.calls.some(([sql]) => sql.includes('DROP COLUMN'))).toBe(false);
  });
});
