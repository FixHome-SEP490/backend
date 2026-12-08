// Real CI PostgreSQL only, inside a throw-away schema. Never loads dotenv or application modules.
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DataSource } from 'typeorm';
import { W3CommissionRevisionIdentity1796000000000 } from '../src/database/migrations/1796000000000-W3CommissionRevisionIdentity';

describe.skipIf(process.env.CI !== 'true')('commission config revision identity repair (isolated schema)', () => {
  const schema = `commission_rev_e2e_${randomUUID().replaceAll('-', '')}`;
  let root: DataSource;
  let db: DataSource;

  const runUp = async () => {
    const runner = db.createQueryRunner();
    await runner.connect();
    try {
      await new W3CommissionRevisionIdentity1796000000000().up(runner);
    } finally {
      await runner.release();
    }
  };
  const column = async () =>
    (await db.query(`SELECT is_identity, identity_generation FROM information_schema.columns
      WHERE table_schema=current_schema() AND table_name='w3_commission_config_versions' AND column_name='revision'`))[0];

  beforeAll(async () => {
    const connection = {
      type: 'postgres' as const,
      host: process.env.DATABASE_HOST ?? '127.0.0.1',
      port: Number(process.env.DATABASE_PORT ?? 5432),
      username: process.env.DATABASE_USER ?? 'postgres',
      password: process.env.DATABASE_PASSWORD ?? 'postgres',
      database: process.env.DATABASE_NAME ?? 'fixhome',
      ssl: false,
      synchronize: false,
    };
    root = await new DataSource(connection).initialize();
    if (!/^commission_rev_e2e_[a-f0-9]{32}$/.test(schema)) throw new Error('Wrong CI fixture');
    await root.query(`CREATE SCHEMA "${schema}"`);
    db = await new DataSource({ ...connection, extra: { options: `-c search_path=${schema}` } }).initialize();
    await db.query(`DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='anon') THEN CREATE ROLE anon NOLOGIN; END IF;
    END $$`);
    // The DEV shape that broke saving: revision is a plain NOT NULL bigint and the old sequence is left unowned.
    await db.query(`
      CREATE SEQUENCE w3_commission_config_versions_revision_seq;
      GRANT USAGE, SELECT ON SEQUENCE w3_commission_config_versions_revision_seq TO anon;
      CREATE TABLE w3_commission_config_versions (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        revision bigint NOT NULL UNIQUE,
        snapshot jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now());
      INSERT INTO w3_commission_config_versions(revision, snapshot) VALUES (1, '{"value":"1000"}'), (3, '{"value":"900"}');`);
  }, 60000);

  afterAll(async () => {
    if (db?.isInitialized) await db.destroy();
    if (root?.isInitialized) {
      await root.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await root.destroy();
    }
  });

  it('a save without a revision fails before the repair, the way the admin commission save did', async () => {
    await expect(db.query(`INSERT INTO w3_commission_config_versions(snapshot) VALUES ('{}')`)).rejects.toThrow(/revision/);
  });

  it('restores the identity, continues after the highest revision and keeps existing rows', async () => {
    await runUp();
    expect(await column()).toEqual({ is_identity: 'YES', identity_generation: 'ALWAYS' });
    const [seq] = await db.query(`SELECT pg_get_serial_sequence('w3_commission_config_versions','revision') AS name`);
    expect(seq.name).toBe(`${schema}.w3_commission_config_versions_revision_seq`);
    const [added] = await db.query(`INSERT INTO w3_commission_config_versions(snapshot) VALUES ('{"value":"1200"}') RETURNING revision`);
    expect(String(added.revision)).toBe('4');
    const rows = await db.query(`SELECT revision, snapshot->>'value' AS value FROM w3_commission_config_versions ORDER BY revision`);
    expect(rows.map((r: { revision: string; value: string }) => [String(r.revision), r.value])).toEqual([
      ['1', '1000'], ['3', '900'], ['4', '1200'],
    ]);
    const [access] = await db.query(
      `SELECT has_sequence_privilege('anon', $1, 'USAGE') AS usage, has_sequence_privilege('anon', $1, 'SELECT') AS read`,
      [`${schema}.w3_commission_config_versions_revision_seq`],
    );
    expect(access).toEqual({ usage: false, read: false });
  });

  it('is a no-op on a database where revision is already an identity', async () => {
    await runUp();
    expect(await column()).toEqual({ is_identity: 'YES', identity_generation: 'ALWAYS' });
    const [added] = await db.query(`INSERT INTO w3_commission_config_versions(snapshot) VALUES ('{}') RETURNING revision`);
    expect(String(added.revision)).toBe('5');
  });
});
