import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * BUG: on the DEV database w3_commission_config_versions.revision lost its IDENTITY (plain bigint NOT NULL, the old
 * revision sequence left behind unowned). The capture trigger on system_configs inserts a version without a revision,
 * so every admin save of commission.rate_bps (or any other commission/wallet config) failed with a NOT NULL error.
 * Restores the column exactly as W3PrequoteCommission1793466000011 created it; existing rows keep their revision and
 * new ones continue after the highest. Databases where the column is already an identity are left untouched.
 */
export class W3CommissionRevisionIdentity1796000000000 implements MigrationInterface {
  name = 'W3CommissionRevisionIdentity1796000000000';

  async up(q: QueryRunner): Promise<void> {
    await q.query(`DO $$
    DECLARE role_name text;
    BEGIN
      IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema=current_schema()
          AND table_name='w3_commission_config_versions' AND column_name='revision' AND is_identity='NO') THEN
        -- The leftover sequence is owned by nothing (no identity uses it); drop it so the identity gets its standard name.
        IF pg_get_serial_sequence('w3_commission_config_versions','revision') IS NULL THEN
          DROP SEQUENCE IF EXISTS w3_commission_config_versions_revision_seq;
        END IF;
        ALTER TABLE w3_commission_config_versions ALTER COLUMN revision ADD GENERATED ALWAYS AS IDENTITY;
        PERFORM setval(pg_get_serial_sequence('w3_commission_config_versions','revision'),
          COALESCE((SELECT max(revision) FROM w3_commission_config_versions), 0) + 1, false);
        REVOKE ALL ON SEQUENCE w3_commission_config_versions_revision_seq FROM PUBLIC;
        FOREACH role_name IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
          IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname=role_name) THEN
            EXECUTE format('REVOKE ALL ON SEQUENCE w3_commission_config_versions_revision_seq FROM %I', role_name);
          END IF;
        END LOOP;
      END IF;
    END $$`);
  }

  async down(): Promise<void> {
    // The broken state (no identity) is not restored on purpose.
  }
}
