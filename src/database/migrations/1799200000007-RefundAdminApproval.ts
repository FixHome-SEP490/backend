import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * PO 24/12/2026 (replaces DECISIONS_R4 C8): a service manager proposes a wallet refund and an ADMIN approves it.
 * `refund:approve` becomes a permission of the admin role only. No table changes, and `user_scopes` is left as it is: an
 * old `refund:approve` setting on a manager account simply stops counting (it is on no service manager list any more).
 */
export class RefundAdminApproval1799200000007 implements MigrationInterface {
  name = 'RefundAdminApproval1799200000007';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      INSERT INTO permissions (code, resource, action, description) VALUES
        ('refund:approve', 'refund', 'approve', 'Approve or reject a wallet refund proposal')
        ON CONFLICT (code) DO NOTHING;
      INSERT INTO role_permissions (role_id, permission_id)
        SELECT r.id, p.id FROM roles r CROSS JOIN permissions p
        WHERE r.code = 'admin' AND p.code = 'refund:approve'
        ON CONFLICT DO NOTHING;
      DELETE FROM role_permissions rp USING roles r, permissions p
        WHERE rp.role_id = r.id AND rp.permission_id = p.id AND r.code <> 'admin' AND p.code = 'refund:approve';
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DELETE FROM role_permissions WHERE permission_id IN (SELECT id FROM permissions WHERE code = 'refund:approve');
      DELETE FROM permissions WHERE code = 'refund:approve';
    `);
  }
}
