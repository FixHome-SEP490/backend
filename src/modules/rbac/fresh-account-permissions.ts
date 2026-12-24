import type { EntityManager } from 'typeorm';
import { Role } from '../../shared/enums';
import { effectivePermissions } from './rbac.service';

/**
 * DECISIONS_R4 A3: a service manager's own permissions, read inside the caller's transaction rather than from the
 * 60-second RBAC cache. The user row and the user_scopes row are read FOR SHARE in separate statements, so a revoke
 * or deactivation waits for this transaction (PostgreSQL refuses FOR SHARE with an aggregate). Returns null when the
 * account is not an active service manager or has no scope row; that always means "deny".
 */
export async function freshServiceManagerPermissions(tx: EntityManager, userId: string): Promise<Set<string> | null> {
  const users: { role: string }[] = await tx.query(
    `SELECT role::text AS role FROM users WHERE id = $1 AND is_active = true AND status::text = 'active' FOR SHARE`, [userId]);
  if (users.length !== 1 || users[0].role !== Role.SERVICE_MANAGER) return null;
  const scopes: { overrides: Record<string, boolean> | null }[] = await tx.query(
    `SELECT permission_overrides AS overrides FROM user_scopes WHERE user_id = $1 FOR SHARE`, [userId]);
  if (scopes.length !== 1) return null;
  const role: { code: string }[] = await tx.query(
    `SELECT p.code FROM roles r JOIN role_permissions rp ON rp.role_id = r.id JOIN permissions p ON p.id = rp.permission_id
      WHERE r.code = $1`, [Role.SERVICE_MANAGER]);
  return effectivePermissions(Role.SERVICE_MANAGER, new Set(role.map((row) => row.code)), scopes[0].overrides);
}

export async function hasFreshServiceManagerPermissions(tx: EntityManager, userId: string, codes: readonly string[]): Promise<boolean> {
  const granted = await freshServiceManagerPermissions(tx, userId);
  return !!granted && codes.every((code) => granted.has(code));
}
