import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Adds transparent field-proof tracking to warranty visits: live en-route location,
 * GPS arrival check-in attempts, check-in face review linkage, and private before/after evidences.
 */
export class WarrantyVisitProof1795200000000 implements MigrationInterface {
  name = 'WarrantyVisitProof1795200000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'warranty_evidence_type_enum') THEN
          CREATE TYPE "warranty_evidence_type_enum" AS ENUM ('checkin_face', 'before', 'after');
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'check_in_result_enum') THEN
          CREATE TYPE "check_in_result_enum" AS ENUM ('valid', 'out_of_geofence', 'low_accuracy', 'failed');
        END IF;
      END $$;
    `);

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "warranty_visit_check_ins" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        "warranty_visit_id" uuid NOT NULL REFERENCES "warranty_visits"("id") ON DELETE CASCADE,
        "technician_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
        "lat" decimal(10,7) NOT NULL,
        "lng" decimal(10,7) NOT NULL,
        "accuracy_meters" decimal(8,2) NOT NULL,
        "distance_meters" decimal(10,2),
        "result" "check_in_result_enum" NOT NULL,
        "checked_in_at" timestamptz NOT NULL DEFAULT now(),
        "device_info" jsonb,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        "updated_at" timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS "ix_warranty_visit_check_ins_visit_checked"
        ON "warranty_visit_check_ins" ("warranty_visit_id", "checked_in_at");
    `);

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "warranty_visit_evidences" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        "warranty_visit_id" uuid NOT NULL REFERENCES "warranty_visits"("id") ON DELETE CASCADE,
        "uploader_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
        "type" "warranty_evidence_type_enum" NOT NULL,
        "media_url" varchar NOT NULL,
        "mime_type" varchar(100),
        "file_size" int,
        "note" text,
        "captured_at" timestamptz,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        "updated_at" timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS "ix_warranty_visit_evidences_visit_type"
        ON "warranty_visit_evidences" ("warranty_visit_id", "type");
    `);

    await queryRunner.query(`
      ALTER TABLE "warranty_visits"
        ADD COLUMN IF NOT EXISTS "proof_required" boolean NOT NULL DEFAULT false,
        ADD COLUMN IF NOT EXISTS "en_route_at" timestamptz,
        ADD COLUMN IF NOT EXISTS "last_lat" decimal(10,7),
        ADD COLUMN IF NOT EXISTS "last_lng" decimal(10,7),
        ADD COLUMN IF NOT EXISTS "location_updated_at" timestamptz,
        ADD COLUMN IF NOT EXISTS "arrival_verified_at" timestamptz,
        ADD COLUMN IF NOT EXISTS "face_cleared_at" timestamptz,
        ADD COLUMN IF NOT EXISTS "complete_lat" decimal(10,7),
        ADD COLUMN IF NOT EXISTS "complete_lng" decimal(10,7),
        ADD COLUMN IF NOT EXISTS "complete_distance_meters" decimal(10,2);
    `);

    await queryRunner.query(`
      DO $$
      DECLARE fk_name text;
      BEGIN
        SELECT c.conname INTO fk_name
        FROM pg_constraint c
        JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
        WHERE c.conrelid = 'checkin_face_reviews'::regclass
          AND c.contype = 'f'
          AND a.attname = 'evidence_id'
          AND c.confrelid = 'repair_evidences'::regclass
        LIMIT 1;
        IF fk_name IS NOT NULL THEN
          EXECUTE format('ALTER TABLE "checkin_face_reviews" DROP CONSTRAINT %I', fk_name);
        END IF;
      END $$;
    `);

    await queryRunner.query(`
      ALTER TABLE "checkin_face_reviews"
        ALTER COLUMN "service_order_id" DROP NOT NULL,
        ADD COLUMN IF NOT EXISTS "warranty_visit_id" uuid REFERENCES "warranty_visits"("id") ON DELETE CASCADE;
    `);

    await queryRunner.query(`
      DO $$ BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint
          WHERE conname = 'ck_cfr_one_subject' AND conrelid = 'checkin_face_reviews'::regclass
        ) THEN
          ALTER TABLE "checkin_face_reviews"
            ADD CONSTRAINT "ck_cfr_one_subject"
            CHECK (("service_order_id" IS NOT NULL) <> ("warranty_visit_id" IS NOT NULL));
        END IF;
      END $$;
    `);

    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "idx_checkin_face_reviews_visit_tech"
        ON "checkin_face_reviews" ("warranty_visit_id", "technician_id", "created_at");
      CREATE UNIQUE INDEX IF NOT EXISTS "idx_one_pending_checkin_face_review_visit"
        ON "checkin_face_reviews" ("warranty_visit_id", "technician_id")
        WHERE "status" = 'pending' AND "warranty_visit_id" IS NOT NULL;
    `);

    await queryRunner.query(`
      INSERT INTO "system_configs" ("key", "value", "value_type", "description")
      VALUES
        ('warranty.before.min_count', '1', 'int',
         'Số ảnh trước khi xử lý tối thiểu cho một lượt kiểm tra bảo hành'),
        ('warranty.after.min_count', '1', 'int',
         'Số ảnh sau khi xử lý tối thiểu cho một lượt hoàn tất bảo hành')
      ON CONFLICT ("key") DO NOTHING;
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM "checkin_face_reviews" WHERE "warranty_visit_id" IS NOT NULL) THEN
          RAISE EXCEPTION 'Refusing to revert WarrantyVisitProof while warranty check-in face reviews exist';
        END IF;
      END $$;
    `);

    await queryRunner.query(`
      DELETE FROM "system_configs"
      WHERE "key" IN ('warranty.before.min_count', 'warranty.after.min_count');
    `);

    await queryRunner.query(`
      DROP INDEX IF EXISTS "idx_one_pending_checkin_face_review_visit";
      DROP INDEX IF EXISTS "idx_checkin_face_reviews_visit_tech";
      ALTER TABLE "checkin_face_reviews" DROP CONSTRAINT IF EXISTS "ck_cfr_one_subject";
      ALTER TABLE "checkin_face_reviews" DROP COLUMN IF EXISTS "warranty_visit_id";
      ALTER TABLE "checkin_face_reviews" ALTER COLUMN "service_order_id" SET NOT NULL;
      DO $$ BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint c
          JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
          WHERE c.conrelid = 'checkin_face_reviews'::regclass
            AND c.contype = 'f'
            AND a.attname = 'evidence_id'
        ) THEN
          ALTER TABLE "checkin_face_reviews"
            ADD CONSTRAINT "checkin_face_reviews_evidence_id_fkey"
            FOREIGN KEY ("evidence_id") REFERENCES "repair_evidences"("id") ON DELETE SET NULL;
        END IF;
      END $$;
    `);

    await queryRunner.query(`
      ALTER TABLE "warranty_visits"
        DROP COLUMN IF EXISTS "complete_distance_meters",
        DROP COLUMN IF EXISTS "complete_lng",
        DROP COLUMN IF EXISTS "complete_lat",
        DROP COLUMN IF EXISTS "face_cleared_at",
        DROP COLUMN IF EXISTS "arrival_verified_at",
        DROP COLUMN IF EXISTS "location_updated_at",
        DROP COLUMN IF EXISTS "last_lng",
        DROP COLUMN IF EXISTS "last_lat",
        DROP COLUMN IF EXISTS "en_route_at",
        DROP COLUMN IF EXISTS "proof_required";
    `);

    await queryRunner.query(`
      DROP TABLE IF EXISTS "warranty_visit_evidences";
      DROP TABLE IF EXISTS "warranty_visit_check_ins";
      DROP TYPE IF EXISTS "warranty_evidence_type_enum";
    `);
  }
}
