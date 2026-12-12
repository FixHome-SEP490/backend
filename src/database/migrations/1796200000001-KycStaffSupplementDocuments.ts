import { MigrationInterface, QueryRunner } from 'typeorm';

/** Adds staff-only supplemental KYC evidence to the existing identity dossier. */
export class KycStaffSupplementDocuments1796200000001 implements MigrationInterface {
  name = 'KycStaffSupplementDocuments1796200000001';

  public async up(q: QueryRunner): Promise<void> {
    const relation = await this.resolveVerificationDocuments(q);
    const principals = await this.resolveAclPrincipals(q);

    // Inspect the exact OID that the schema-qualified DDL below will change.
    // Existing column-only legacy grants are deliberately left untouched.
    await this.assertNoTablePrivileges(q, relation.oid, principals);
    await this.assertNoColumnSelect(q, relation.oid, principals);

    const documents = qualified(relation.schema, relation.name);
    const users = qualified(relation.schema, 'users');
    const uniqueIndex = quoteIdentifier('ux_verification_documents_supplement_request');
    const pageIndex = quoteIdentifier('ix_verification_documents_staff_supplement_page');

    await q.query(`ALTER TABLE ${documents}
      ADD COLUMN "is_staff_supplement" boolean NOT NULL DEFAULT false,
      ADD COLUMN "supplemented_by_id" uuid,
      ADD COLUMN "supplement_category" varchar(32),
      ADD COLUMN "internal_note" varchar(1000),
      ADD COLUMN "supplement_request_id" uuid,
      ADD COLUMN "supplement_content_sha256" varchar(64)`);
    await q.query(`ALTER TABLE ${documents}
      ADD CONSTRAINT "fk_verification_documents_supplemented_by"
        FOREIGN KEY ("supplemented_by_id") REFERENCES ${users}("id") ON DELETE RESTRICT,
      ADD CONSTRAINT "ck_verification_documents_staff_supplement"
        CHECK (
          ("is_staff_supplement" = true
            AND "verification_id" IS NOT NULL
            AND "skill_verification_id" IS NULL
            AND "issued_by" IS NULL
            AND "document_type" = 'other'
            AND "storage_object_path" IS NOT NULL
            AND "storage_object_path" LIKE 'kyc-staff/%'
            AND "supplemented_by_id" IS NOT NULL
            AND "supplement_category" IS NOT NULL
            AND "supplement_category" IN ('identity_support', 'certificate', 'experience', 'meeting_record', 'other')
            AND ("internal_note" IS NULL OR char_length("internal_note") <= 1000)
            AND "supplement_request_id" IS NOT NULL
            AND "supplement_content_sha256" IS NOT NULL
            AND "supplement_content_sha256" ~ '^[0-9a-f]{64}$'
            AND "evidence_type" IS NULL AND "evidence_group" IS NULL AND "issuer" IS NULL
            AND "reference_number" IS NULL AND "issued_at" IS NULL AND "expires_at" IS NULL
            AND "claimed_years" IS NULL AND "review_status" IS NULL AND "review_note" IS NULL)
          OR
          ("is_staff_supplement" = false
            AND "supplemented_by_id" IS NULL
            AND "supplement_category" IS NULL
            AND "internal_note" IS NULL
            AND "supplement_request_id" IS NULL
            AND "supplement_content_sha256" IS NULL)
        )`);
    await q.query(`CREATE UNIQUE INDEX ${uniqueIndex}
      ON ${documents} ("verification_id", "supplement_request_id")
      WHERE "is_staff_supplement" = true`);
    await q.query(`CREATE INDEX ${pageIndex}
      ON ${documents} ("verification_id", "created_at" DESC, "id" DESC)
      WHERE "is_staff_supplement" = true`);

    // Recheck the exact relation after DDL too. A transaction rollback keeps
    // the additive migration atomic if an unexpected/default ACL is present.
    await this.assertNoTablePrivileges(q, relation.oid, principals);
    await this.assertNoInternalColumnPrivileges(q, relation.oid, principals);
  }

  public async down(q: QueryRunner): Promise<void> {
    const relation = await this.resolveVerificationDocuments(q);
    const documents = qualified(relation.schema, relation.name);
    const [history] = await q.query(
      `SELECT EXISTS (
        SELECT 1 FROM ${documents} WHERE "is_staff_supplement" = true
      ) AS has_staff_supplement`,
    );
    if (history?.has_staff_supplement) {
      throw new Error('Refusing to revert: verification_documents contains staff supplemental history');
    }

    await q.query(`DROP INDEX IF EXISTS ${qualified(relation.schema, 'ix_verification_documents_staff_supplement_page')}`);
    await q.query(`DROP INDEX IF EXISTS ${qualified(relation.schema, 'ux_verification_documents_supplement_request')}`);
    await q.query(`ALTER TABLE ${documents}
      DROP CONSTRAINT IF EXISTS "ck_verification_documents_staff_supplement",
      DROP CONSTRAINT IF EXISTS "fk_verification_documents_supplemented_by",
      DROP COLUMN IF EXISTS "supplement_content_sha256",
      DROP COLUMN IF EXISTS "supplement_request_id",
      DROP COLUMN IF EXISTS "internal_note",
      DROP COLUMN IF EXISTS "supplement_category",
      DROP COLUMN IF EXISTS "supplemented_by_id",
      DROP COLUMN IF EXISTS "is_staff_supplement"`);
  }

  private async resolveVerificationDocuments(q: QueryRunner): Promise<{
    schema: string;
    name: string;
    oid: string;
  }> {
    const [relation] = await q.query(`
      SELECT current_schema() AS current_schema,
        namespace.nspname AS relation_schema,
        relation.relname AS relation_name,
        relation.oid::text AS relation_oid
      FROM pg_catalog.pg_class AS relation
      JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = relation.relnamespace
      WHERE relation.oid = to_regclass('verification_documents')
        AND relation.relkind IN ('r', 'p')
    `);
    if (!relation?.relation_schema || relation.relation_name !== 'verification_documents' || !relation.relation_oid) {
      throw new Error('KYC supplemental documents require the current TypeORM schema verification_documents table');
    }

    const configuredSchema = (q.connection.options as { schema?: string }).schema;
    const expectedSchema = configuredSchema || relation.current_schema;
    if (!expectedSchema || relation.relation_schema !== expectedSchema) {
      throw new Error('KYC supplemental documents refused: verification_documents resolved outside the current TypeORM schema');
    }

    const schema = String(relation.relation_schema);
    const name = String(relation.relation_name);
    await q.query(`LOCK TABLE ${qualified(schema, name)} IN ACCESS EXCLUSIVE MODE`);
    const [lockedRelation] = await q.query(`
      SELECT namespace.nspname AS relation_schema, relation.oid::text AS relation_oid
      FROM pg_catalog.pg_class AS relation
      JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = relation.relnamespace
      WHERE relation.oid = to_regclass(format('%I.%I', $1::text, $2::text))
    `, [schema, name]);
    if (lockedRelation?.relation_oid !== String(relation.relation_oid) || lockedRelation?.relation_schema !== schema) {
      throw new Error('KYC supplemental documents refused: verification_documents relation changed during migration preflight');
    }
    return { schema, name, oid: String(relation.relation_oid) };
  }

  private async resolveAclPrincipals(q: QueryRunner): Promise<string[]> {
    const [roles] = await q.query(`
      SELECT to_regrole('anon')::oid::text AS anon_oid,
        to_regrole('authenticated')::oid::text AS authenticated_oid
    `);
    const hasAnon = roles?.anon_oid !== null && roles?.anon_oid !== undefined;
    const hasAuthenticated = roles?.authenticated_oid !== null && roles?.authenticated_oid !== undefined;
    const managedDataApi = isSupabaseDatabase(q);

    if (managedDataApi && (!hasAnon || !hasAuthenticated)) {
      throw new Error('KYC supplemental documents require resolvable anon and authenticated roles');
    }
    if (hasAnon !== hasAuthenticated) {
      throw new Error('KYC supplemental documents refused: ambiguous partial Data API role set');
    }
    return hasAnon ? ['anon', 'authenticated'] : ['public'];
  }

  private async assertNoTablePrivileges(q: QueryRunner, relationOid: string, principals: string[]): Promise<void> {
    const rows = await q.query(`
      SELECT principal, privilege
      FROM unnest($1::text[]) AS principal(principal)
      CROSS JOIN unnest($2::text[]) AS privilege(privilege)
      WHERE has_table_privilege(principal.principal, $3::oid, privilege.privilege)
      LIMIT 1
    `, [principals, ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'], relationOid]);
    if (rows.length > 0) {
      throw new Error('KYC supplemental documents refused: Data API role or PUBLIC has effective table privilege');
    }
  }

  private async assertNoColumnSelect(q: QueryRunner, relationOid: string, principals: string[]): Promise<void> {
    const rows = await q.query(`
      SELECT principal
      FROM unnest($1::text[]) AS principal(principal)
      WHERE has_any_column_privilege(principal.principal, $2::oid, 'SELECT')
      LIMIT 1
    `, [principals, relationOid]);
    if (rows.length > 0) {
      throw new Error('KYC supplemental documents refused: Data API role or PUBLIC can select legacy document rows');
    }
  }

  private async assertNoInternalColumnPrivileges(q: QueryRunner, relationOid: string, principals: string[]): Promise<void> {
    const rows = await q.query(`
      SELECT principal, column_name, privilege
      FROM unnest($1::text[]) AS principal(principal)
      CROSS JOIN unnest($2::text[]) AS column_name(column_name)
      CROSS JOIN unnest($3::text[]) AS privilege(privilege)
      WHERE has_column_privilege(principal.principal, $4::oid, column_name.column_name, privilege.privilege)
      LIMIT 1
    `, [
      principals,
      ['is_staff_supplement', 'supplemented_by_id', 'supplement_category', 'internal_note', 'supplement_request_id', 'supplement_content_sha256'],
      ['SELECT', 'INSERT', 'UPDATE', 'REFERENCES'],
      relationOid,
    ]);
    if (rows.length > 0) {
      throw new Error('KYC supplemental documents refused: Data API role or PUBLIC has effective internal-column privilege');
    }
  }
}

function isSupabaseDatabase(q: QueryRunner): boolean {
  const connectionOptions = q.connection.options as { host?: string; url?: string };
  const host = connectionOptions.host?.trim().toLowerCase().replace(/\.$/, '') ?? '';
  let urlHost = '';
  if (connectionOptions.url) {
    try {
      urlHost = new URL(connectionOptions.url).hostname.toLowerCase().replace(/\.$/, '');
    } catch {
      // An invalid configured URL does not identify the database provider.
    }
  }
  return [host, urlHost].some((value) => value.endsWith('.supabase.co') || value.endsWith('.supabase.com'));
}

function qualified(schema: string, name: string): string {
  return `${quoteIdentifier(schema)}.${quoteIdentifier(name)}`;
}

function quoteIdentifier(value: string): string {
  return `"${value.replace(/"/g, '""')}"`;
}
