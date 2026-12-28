import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * V3 C: technician_cooperation:read for service managers and admins, technician_cooperation:decide for service managers
 * only (admins read). Idempotent; down removes exactly these two permissions.
 */
export class TechnicianCooperationPermissions1798800000002 implements MigrationInterface {
  name = 'TechnicianCooperationPermissions1798800000002';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      INSERT INTO permissions (code, resource, action, description) VALUES
        ('technician_cooperation:read', 'technician_cooperation', 'read', 'Read technician exits and return requests'),
        ('technician_cooperation:decide', 'technician_cooperation', 'decide', 'Decide technician return requests')
        ON CONFLICT (code) DO NOTHING;
      INSERT INTO role_permissions (role_id, permission_id)
        SELECT r.id, p.id FROM roles r CROSS JOIN permissions p
        WHERE (r.code IN ('service_manager', 'admin') AND p.code = 'technician_cooperation:read')
           OR (r.code = 'service_manager' AND p.code = 'technician_cooperation:decide')
        ON CONFLICT DO NOTHING;
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DELETE FROM role_permissions WHERE permission_id IN (SELECT id FROM permissions
        WHERE code IN ('technician_cooperation:read', 'technician_cooperation:decide'));
      DELETE FROM permissions WHERE code IN ('technician_cooperation:read', 'technician_cooperation:decide');
    `);
  }
}
