import { MigrationInterface, QueryRunner } from 'typeorm';

const TABLES = ['warranty_visits', 'warranty_visit_evidences', 'warranty_visit_check_ins'] as const;

/** The function as migration 038 created it, for `down`. */
const FUNCTION_038 = `
  CREATE OR REPLACE FUNCTION fixhome_notify_change() RETURNS trigger
  LANGUAGE plpgsql AS $$
  DECLARE
    row_now jsonb;
    row_before jsonb;
    payload jsonb;
    moving text[] := ARRAY['technician_last_lat', 'technician_last_lng', 'technician_location_updated_at', 'updated_at'];
  BEGIN
    row_now := to_jsonb(CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END);
    IF TG_OP = 'UPDATE' THEN
      row_before := to_jsonb(OLD);
      IF row_now = row_before THEN
        RETURN NULL;
      END IF;
    END IF;
    payload := jsonb_strip_nulls(jsonb_build_object(
      't', TG_TABLE_NAME,
      'op', lower(TG_OP),
      'id', row_now->>'id',
      'so', row_now->>'service_order_id',
      'b', row_now->>'booking_id',
      'u', row_now->>'user_id',
      'tech', row_now->>'technician_id',
      'w', row_now->>'wallet_id'
    ));
    IF TG_TABLE_NAME = 'service_orders' AND TG_OP = 'UPDATE' AND (row_now - moving) = (row_before - moving) THEN
      payload := payload || '{"loc": true}'::jsonb;
    END IF;
    PERFORM pg_notify('fixhome_changes', payload::text);
    RETURN NULL;
  END
  $$`;

/**
 * PO 29/11/2026: the warranty page follows the technician live like a booking does. Visits, their photos and
 * their arrival attempts carry no service_order_id, so the trigger looks it up through the claim and adds the
 * claim id (`wc`). An update of a visit that only moves the technician's position is flagged `loc`, as for orders.
 */
export class WarrantyVisitRealtime1795400000000 implements MigrationInterface {
  name = 'WarrantyVisitRealtime1795400000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE OR REPLACE FUNCTION fixhome_notify_change() RETURNS trigger
      LANGUAGE plpgsql AS $$
      DECLARE
        row_now jsonb;
        row_before jsonb;
        payload jsonb;
        moving text[] := ARRAY['technician_last_lat', 'technician_last_lng', 'technician_location_updated_at', 'updated_at'];
        moving_visit text[] := ARRAY['last_lat', 'last_lng', 'location_updated_at', 'updated_at'];
        order_id text;
        claim_id text;
      BEGIN
        row_now := to_jsonb(CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END);
        IF TG_OP = 'UPDATE' THEN
          row_before := to_jsonb(OLD);
          IF row_now = row_before THEN
            RETURN NULL;
          END IF;
        END IF;
        order_id := row_now->>'service_order_id';
        IF TG_TABLE_NAME = 'warranty_claims' THEN
          claim_id := row_now->>'id';
        ELSIF TG_TABLE_NAME = 'warranty_visits' THEN
          SELECT c.service_order_id::text, c.id::text INTO order_id, claim_id
            FROM warranty_claims c WHERE c.id = (row_now->>'warranty_claim_id')::uuid;
        ELSIF TG_TABLE_NAME IN ('warranty_visit_evidences', 'warranty_visit_check_ins') THEN
          SELECT c.service_order_id::text, c.id::text INTO order_id, claim_id
            FROM warranty_visits v JOIN warranty_claims c ON c.id = v.warranty_claim_id
           WHERE v.id = (row_now->>'warranty_visit_id')::uuid;
        END IF;
        payload := jsonb_strip_nulls(jsonb_build_object(
          't', TG_TABLE_NAME,
          'op', lower(TG_OP),
          'id', row_now->>'id',
          'so', order_id,
          'b', row_now->>'booking_id',
          'u', row_now->>'user_id',
          'tech', row_now->>'technician_id',
          'w', row_now->>'wallet_id',
          'wc', claim_id
        ));
        IF TG_TABLE_NAME = 'service_orders' AND TG_OP = 'UPDATE' AND (row_now - moving) = (row_before - moving) THEN
          payload := payload || '{"loc": true}'::jsonb;
        END IF;
        IF TG_TABLE_NAME = 'warranty_visits' AND TG_OP = 'UPDATE' AND (row_now - moving_visit) = (row_before - moving_visit) THEN
          payload := payload || '{"loc": true}'::jsonb;
        END IF;
        PERFORM pg_notify('fixhome_changes', payload::text);
        RETURN NULL;
      END
      $$`);
    for (const table of TABLES) {
      await queryRunner.query(`DROP TRIGGER IF EXISTS "trg_realtime_${table}" ON "${table}"`);
      await queryRunner.query(
        `CREATE TRIGGER "trg_realtime_${table}" AFTER INSERT OR UPDATE OR DELETE ON "${table}" FOR EACH ROW EXECUTE FUNCTION fixhome_notify_change()`,
      );
    }
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    for (const table of [...TABLES].reverse()) {
      await queryRunner.query(`DROP TRIGGER IF EXISTS "trg_realtime_${table}" ON "${table}"`);
    }
    await queryRunner.query(FUNCTION_038);
  }
}
