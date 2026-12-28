import type { EntityManager } from 'typeorm';
import { Role } from '../../shared/enums';
import { effectivePermissions } from './rbac.service';

/**
 * DECISIONS_R4 A3: a service manager's own permissions, read inside the caller's transaction rather than from the
 * 60-second RBAC cache. The user row and the user_scopes row are read FOR SHARE in separate statements, so a revoke
 * or deactivation waits for this transaction (PostgreSQL refuses FOR SHARE with an aggregate). Returns null when the
 * account is not an active service manager or has no scope row; that always means "deny". `roleDefaults` is for a
 * permission the role itself carries: an account with no scope row then has exactly the role's, as the guard reads it.
 */
export async function freshServiceManagerPermissions(tx: EntityManager, userId: string, options: { roleDefaults?: boolean } = {}): Promise<Set<string> | null> {
  const users: { role: string }[] = await tx.query(
    `SELECT role::text AS role FROM users WHERE id = $1 AND is_active = true AND status::text = 'active' FOR SHARE`, [userId]);
  if (users.length !== 1 || users[0].role !== Role.SERVICE_MANAGER) return null;
  const scopes: { overrides: Record<string, boolean> | null }[] = await tx.query(
    `SELECT permission_overrides AS overrides FROM user_scopes WHERE user_id = $1 FOR SHARE`, [userId]);
  if (scopes.length !== 1 && !(options.roleDefaults && scopes.length === 0)) return null;
  const role: { code: string }[] = await tx.query(
    `SELECT p.code FROM roles r JOIN role_permissions rp ON rp.role_id = r.id JOIN permissions p ON p.id = rp.permission_id
      WHERE r.code = $1`, [Role.SERVICE_MANAGER]);
  return effectivePermissions(Role.SERVICE_MANAGER, new Set(role.map((row) => row.code)), scopes[0]?.overrides ?? null);
}

/**
 * The same fresh read for an admin (PO 24/12/2026: an admin approves refunds). Admins have no per-account setting, so the
 * codes come from the role; the user row and the role grants are held FOR SHARE, so a lock of the account or a revoke of
 * the grant either is seen here or waits for this transaction.
 */
export async function hasFreshAdminPermissions(tx: EntityManager, userId: string, codes: readonly string[]): Promise<boolean> {
  const users: { role: string }[] = await tx.query(
    `SELECT role::text AS role FROM users WHERE id = $1 AND is_active = true AND status::text = 'active' FOR SHARE`, [userId]);
  if (users.length !== 1 || users[0].role !== Role.ADMIN) return false;
  const rows: { code: string }[] = await tx.query(
    `SELECT p.code FROM role_permissions rp JOIN roles r ON r.id = rp.role_id JOIN permissions p ON p.id = rp.permission_id
      WHERE r.code = $1 AND p.code = ANY($2::text[]) FOR SHARE OF rp`, [Role.ADMIN, [...codes]]);
  const granted = effectivePermissions(Role.ADMIN, new Set(rows.map((row) => row.code)), null);
  return codes.every((code) => granted.has(code));
}

export async function hasFreshServiceManagerPermissions(tx: EntityManager, userId: string, codes: readonly string[], options: { roleDefaults?: boolean } = {}): Promise<boolean> {
  const granted = await freshServiceManagerPermissions(tx, userId, options);
  return !!granted && codes.every((code) => granted.has(code));
}
