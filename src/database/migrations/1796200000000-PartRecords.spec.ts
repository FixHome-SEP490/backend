import { describe, expect, it, vi } from 'vitest';
import { type QueryRunner } from 'typeorm';
import { PartRecords1796200000000 } from './1796200000000-PartRecords';

const run = async (dir: 'up' | 'down') => {
  const statements: string[] = [];
  const query = vi.fn(async (sql: string) => { statements.push(sql.replace(/\s+/g, ' ').trim()); return []; });
  await new PartRecords1796200000000()[dir]({ query } as unknown as QueryRunner);
  return statements.join('\n');
};

describe('PartRecords1796200000000 migration', () => {
  it('creates the declaration table, evidence link, order and visit columns, evidence values and configs', async () => {
    const sql = await run('up');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS "order_part_declarations"');
    expect(sql).toContain('CONSTRAINT "ck_part_declaration_one_source" CHECK (("quotation_id" IS NULL) <> ("additional_cost_request_id" IS NULL))');
    for (const v of ['part_old', 'part_new', 'part_installed', 'part_receipt']) expect(sql).toContain(`ALTER TYPE "evidence_type_enum" ADD VALUE IF NOT EXISTS '${v}'`);
    expect(sql).toContain('ALTER TABLE "repair_evidences" ADD COLUMN IF NOT EXISTS "part_declaration_id"');
    expect(sql).toContain('"customer_reported_parts_paid_vnd" bigint');
    expect(sql).toContain('ALTER TABLE "warranty_visits" ADD COLUMN IF NOT EXISTS "part_checks" jsonb');
    for (const k of ['parts.receipt_required_from_vnd', 'parts.markup_flag_pct', 'parts.reference_ratio_flag', 'parts.customer_paid_mismatch_pct']) expect(sql).toContain(k);
  });

  it('reverts by keeping the photos as additional evidence and dropping the table', async () => {
    const sql = await run('down');
    expect(sql).toContain('SET "type" = \'additional\'');
    expect(sql).toContain('DROP TABLE IF EXISTS "order_part_declarations"');
    expect(sql.indexOf('DROP COLUMN IF EXISTS "part_declaration_id"')).toBeLessThan(sql.indexOf('DROP TABLE IF EXISTS "order_part_declarations"'));
  });
});
