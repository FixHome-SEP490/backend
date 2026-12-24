import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * D4 (SM UAT closure 23/12/2026): two permission codes to open one full contact field of a customer or a technician.
 * Granted to one service manager account at a time and off by default, so no role gets them. No table changes.
 */
export class ContactRevealPermissions1799200000008 implements MigrationInterface {
  name = 'ContactRevealPermissions1799200000008';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      INSERT INTO permissions (code, resource, action, description) VALUES
        ('user:reveal_customer_contact', 'user', 'reveal_customer_contact', 'Open one full contact field of a customer (per account only)'),
        ('user:reveal_technician_contact', 'user', 'reveal_technician_contact', 'Open one full contact field of a technician (per account only)')
        ON CONFLICT (code) DO NOTHING;
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DELETE FROM role_permissions WHERE permission_id IN (SELECT id FROM permissions
        WHERE code IN ('user:reveal_customer_contact', 'user:reveal_technician_contact'));
      DELETE FROM permissions WHERE code IN ('user:reveal_customer_contact', 'user:reveal_technician_contact');
    `);
  }
}
