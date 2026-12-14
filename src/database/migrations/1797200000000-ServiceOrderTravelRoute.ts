import { MigrationInterface, QueryRunner } from 'typeorm';

const POSITION_COLUMNS = ["'technician_last_lat'", "'technician_last_lng'", "'technician_location_updated_at'", "'updated_at'"];
/** Columns that follow a position ping: the ETA, the route to draw and the one-off nearby/check-in reminders. */
const TRAVEL_COLUMNS = ["'eta_seconds'", "'eta_distance_meters'", "'eta_source'", "'eta_updated_at'", "'route_geometry'", "'nearby_notified_at'", "'checkin_reminded_at'"];

/** The notify function as migration 1795400000000 left it, with the order columns that move with a ping as a parameter. */
const notifyFunction = (orderMoving: string[]) => `
  CREATE OR REPLACE FUNCTION fixhome_notify_change() RETURNS trigger
  LANGUAGE plpgsql AS $$
  DECLARE
    row_now jsonb;
    row_before jsonb;
    payload jsonb;
    moving text[] := ARRAY[${orderMoving.join(', ')}];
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
  $$`;

/**
 * PO 14/12/2026: the customer follows the technician with an ETA and the route, and the trip is kept.
 * Every accepted ping is stored as a point (`service_order_location_points`), so the distance driven can
 * be summed when the technician checks in. The ETA, the planned route and the one-off reminders are
 * order columns that move with a ping, so writing them does not make every screen read the order again.
 */
export class ServiceOrderTravelRoute1797200000000 implements MigrationInterface {
  name = 'ServiceOrderTravelRoute1797200000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE "service_order_location_points" (
        "id" bigserial PRIMARY KEY,
        "service_order_id" uuid NOT NULL REFERENCES "service_orders"("id") ON DELETE CASCADE,
        "technician_id" uuid NOT NULL,
        "lat" numeric(10,7) NOT NULL,
        "lng" numeric(10,7) NOT NULL,
        "accuracy_meters" numeric(8,2),
        "recorded_at" timestamptz NOT NULL DEFAULT now()
      )`);
    await queryRunner.query(`CREATE INDEX "idx_location_points_order_time" ON "service_order_location_points" ("service_order_id", "recorded_at")`);
    await queryRunner.query(`
      ALTER TABLE "service_orders"
        ADD COLUMN "eta_seconds" integer,
        ADD COLUMN "eta_distance_meters" integer,
        ADD COLUMN "eta_source" varchar(16),
        ADD COLUMN "eta_updated_at" timestamptz,
        ADD COLUMN "route_geometry" text,
        ADD COLUMN "travel_distance_meters" integer,
        ADD COLUMN "travel_duration_seconds" integer,
        ADD COLUMN "nearby_notified_at" timestamptz,
        ADD COLUMN "checkin_reminded_at" timestamptz`);
    await queryRunner.query(notifyFunction([...POSITION_COLUMNS, ...TRAVEL_COLUMNS]));
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(notifyFunction(POSITION_COLUMNS));
    await queryRunner.query(`
      ALTER TABLE "service_orders"
        DROP COLUMN "eta_seconds", DROP COLUMN "eta_distance_meters", DROP COLUMN "eta_source", DROP COLUMN "eta_updated_at",
        DROP COLUMN "route_geometry", DROP COLUMN "travel_distance_meters", DROP COLUMN "travel_duration_seconds",
        DROP COLUMN "nearby_notified_at", DROP COLUMN "checkin_reminded_at"`);
    await queryRunner.query(`DROP TABLE "service_order_location_points"`);
  }
}
