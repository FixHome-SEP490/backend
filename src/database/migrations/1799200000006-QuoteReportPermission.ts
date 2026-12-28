import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Phần B (PO 24/12/2026): the quote refusal report. One permission code, granted to service managers and admins
 * (toggleable per service manager account); no table changes.
 */
export class QuoteReportPermission1799200000006 implements MigrationInterface {
  name = 'QuoteReportPermission1799200000006';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      INSERT INTO permissions (code, resource, action, description) VALUES
        ('quote_report:read', 'quote_report', 'read', 'Read the technicians'' quote refusal report')
        ON CONFLICT (code) DO NOTHING;
      INSERT INTO role_permissions (role_id, permission_id)
        SELECT r.id, p.id FROM roles r CROSS JOIN permissions p
        WHERE r.code IN ('service_manager', 'admin') AND p.code = 'quote_report:read'
        ON CONFLICT DO NOTHING;
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DELETE FROM role_permissions WHERE permission_id IN (SELECT id FROM permissions WHERE code = 'quote_report:read');
      DELETE FROM permissions WHERE code = 'quote_report:read';
    `);
  }
}
