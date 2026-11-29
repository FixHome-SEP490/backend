import { describe, expect, it, vi } from 'vitest';
import { type QueryRunner } from 'typeorm';
import { WarrantyVisitProof1795200000000 } from './1795200000000-WarrantyVisitProof';

const normalize = (sql: string) => sql.replace(/\s+/g, ' ').trim();

describe('WarrantyVisitProof1795200000000 migration', () => {
  it('creates check-in/evidence tables, visit proof columns, polymorphic checkin_face_reviews constraint and configs', async () => {
    const statements: string[] = [];
    const query = vi.fn(async (sql: string) => {
      statements.push(normalize(sql));
      return [];
    });

    await new WarrantyVisitProof1795200000000().up({ query } as unknown as QueryRunner);
    const sql = statements.join('\n');

    expect(sql).toContain("CREATE TYPE \"warranty_evidence_type_enum\" AS ENUM ('checkin_face', 'before', 'after')");
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS "warranty_visit_check_ins"');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS "warranty_visit_evidences"');
    expect(sql).toContain('ALTER TABLE "warranty_visits"');
    expect(sql).toContain('ADD COLUMN IF NOT EXISTS "proof_required" boolean NOT NULL DEFAULT false');
    expect(sql).toContain('ADD COLUMN IF NOT EXISTS "en_route_at" timestamptz');
    expect(sql).toContain('ADD COLUMN IF NOT EXISTS "arrival_verified_at" timestamptz');
    expect(sql).toContain('ADD COLUMN IF NOT EXISTS "face_cleared_at" timestamptz');
    expect(sql).toContain('ALTER COLUMN "service_order_id" DROP NOT NULL');
    expect(sql).toContain('ADD COLUMN IF NOT EXISTS "warranty_visit_id" uuid REFERENCES "warranty_visits"("id") ON DELETE CASCADE');
    expect(sql).toContain('ADD CONSTRAINT "ck_cfr_one_subject" CHECK (("service_order_id" IS NOT NULL) <> ("warranty_visit_id" IS NOT NULL))');
    expect(sql).toContain('CREATE INDEX IF NOT EXISTS "idx_checkin_face_reviews_visit_tech"');
    expect(sql).toContain("'warranty.before.min_count'");
    expect(sql).toContain("'warranty.after.min_count'");
  });

  it('reverts in reverse order while preserving existing data', async () => {
    const statements: string[] = [];
    const query = vi.fn(async (sql: string) => {
      statements.push(normalize(sql));
      return [];
    });

    await new WarrantyVisitProof1795200000000().down({ query } as unknown as QueryRunner);
    const sql = statements.join('\n');

    expect(sql).toContain('DROP CONSTRAINT IF EXISTS "ck_cfr_one_subject"');
    expect(sql).toContain('DROP COLUMN IF EXISTS "warranty_visit_id"');
    expect(sql).toContain('ALTER COLUMN "service_order_id" SET NOT NULL');
    expect(sql).toContain('DROP COLUMN IF EXISTS "proof_required"');
    expect(sql).toContain('DROP TABLE IF EXISTS "warranty_visit_evidences"');
    expect(sql).toContain('DROP TABLE IF EXISTS "warranty_visit_check_ins"');
    expect(sql).toContain('DROP TYPE IF EXISTS "warranty_evidence_type_enum"');
    expect(sql).not.toContain('DELETE FROM "checkin_face_reviews"');
  });
});
