import type { EntityManager } from 'typeorm';

/**
 * FINAL F04: one rule for "who may take this warranty claim", used by the manager's list and re-checked at the
 * moment of the handover. Each criterion is its own column so a refusal can say which one failed.
 */
export type WarrantyEligibilityContext = {
  serviceId: string | null;
  holderId: string | null;
  declinedById: string | null;
  serviceOrderId: string | null;
  claimId: string | null;
};

export const WARRANTY_ELIGIBILITY_CRITERIA = [
  ['active', 'tài khoản không còn hoạt động'],
  ['verified', 'hồ sơ chưa được xác minh'],
  ['available', 'đang tắt nhận việc'],
  ['notSuspended', 'đang bị tạm ngưng nhận việc'],
  ['funded', 'số dư ví dưới mức tối thiểu'],
  ['skilled', 'chưa có kỹ năng đã xác minh cho dịch vụ này'],
  ['notHolder', 'đang phụ trách yêu cầu này'],
  ['notDecliner', 'đã từ chối yêu cầu này'],
  ['neverHeld', 'đã từng xử lý yêu cầu này'],
  ['cooperating', 'đã dừng hợp tác với FixHome'],
] as const;
export type WarrantyEligibilityCriterion = (typeof WARRANTY_ELIGIBILITY_CRITERIA)[number][0];

export type WarrantyEligibilityRow = {
  id: string; fullName: string; averageRating: number | null; openClaims: number; total?: number;
} & Record<WarrantyEligibilityCriterion, boolean>;

const ALL = WARRANTY_ELIGIBILITY_CRITERIA.map(([key]) => `c."${key}"`).join(' AND ');

function criteriaSql(): string {
  return `WITH c AS (
    SELECT u.id, u.full_name AS "fullName", p.average_rating::float AS "averageRating",
      (SELECT count(*)::int FROM warranty_claims wc WHERE wc.technician_id = u.id AND wc.status NOT IN ('resolved', 'rejected')) AS "openClaims",
      (u.status = 'active' AND u.is_active) AS "active",
      COALESCE(p.verification_status = 'verified', false) AS "verified",
      COALESCE(p.is_available, false) AS "available",
      (p.id IS NOT NULL AND (p.work_suspended_until IS NULL OR p.work_suspended_until < now())) AS "notSuspended",
      COALESCE(w.balance >= $1, false) AS "funded",
      ($2::uuid IS NULL OR EXISTS (SELECT 1 FROM technician_skills s WHERE s.technician_id = p.id AND s.service_id = $2::uuid
        AND s.is_active AND s.verification_status = 'verified')) AS "skilled",
      ($3::uuid IS NULL OR u.id <> $3::uuid) AS "notHolder",
      ($4::uuid IS NULL OR u.id <> $4::uuid) AS "notDecliner",
      ($6::uuid IS NULL OR NOT EXISTS (SELECT 1 FROM warranty_handovers h WHERE h.warranty_claim_id = $6::uuid
        AND (h.from_technician_id = u.id OR h.to_technician_id = u.id))) AS "neverHeld",
      -- V3 C02: a technician who stopped cooperating gets no other technician's claim; the order's own technician still may.
      (NOT EXISTS (SELECT 1 FROM technician_cooperations tc WHERE tc.technician_id = u.id AND tc.state = 'EXITED')
        OR ($5::uuid IS NOT NULL AND EXISTS (SELECT 1 FROM technician_assignments ta WHERE ta.service_order_id = $5::uuid AND ta.technician_id = u.id))) AS "cooperating"
    FROM users u
    LEFT JOIN technician_profiles p ON p.user_id = u.id
    LEFT JOIN wallets w ON w.technician_id = u.id
    WHERE u.role = 'technician' AND ($7::uuid IS NULL OR u.id = $7::uuid)
  )`;
}

async function minimumBalance(manager: EntityManager): Promise<number> {
  const rows = await manager.query(`SELECT value FROM system_configs WHERE key = 'wallet.minimum_balance'`) as Array<{ value: string }>;
  return Number(rows[0]?.value ?? 200000);
}

const params = (ctx: WarrantyEligibilityContext, minimum: number, technicianId: string | null) =>
  [minimum, ctx.serviceId, ctx.holderId, ctx.declinedById, ctx.serviceOrderId, ctx.claimId, technicianId];

/** The eligible technicians, filtered by name and paged; `total` counts every match, not only this page. */
export async function listEligibleWarrantyTechnicians(
  manager: EntityManager, ctx: WarrantyEligibilityContext, page: { search?: string | null; limit: number; offset: number },
): Promise<{ rows: WarrantyEligibilityRow[]; total: number }> {
  const search = page.search?.trim() ? `%${page.search.trim().replace(/[\\%_]/g, (m) => `\\${m}`)}%` : null;
  const rows = await manager.query(
    `${criteriaSql()}
     SELECT c.*, count(*) OVER ()::int AS total FROM c
     WHERE ${ALL} AND ($8::text IS NULL OR c."fullName" ILIKE $8::text)
     ORDER BY c."fullName" ASC, c.id ASC LIMIT $9 OFFSET $10`,
    [...params(ctx, await minimumBalance(manager), null), search, page.limit, page.offset],
  ) as WarrantyEligibilityRow[];
  return { rows, total: rows[0]?.total ?? (page.offset > 0 ? await countEligible(manager, ctx, search) : 0) };
}

async function countEligible(manager: EntityManager, ctx: WarrantyEligibilityContext, search: string | null): Promise<number> {
  const rows = await manager.query(
    `${criteriaSql()} SELECT count(*)::int AS n FROM c WHERE ${ALL} AND ($8::text IS NULL OR c."fullName" ILIKE $8::text)`,
    [...params(ctx, await minimumBalance(manager), null), search],
  ) as Array<{ n: number }>;
  return rows[0]?.n ?? 0;
}

/** Re-checks one technician on current data: null when eligible, otherwise the first criterion that fails. */
export async function warrantyIneligibility(
  manager: EntityManager, ctx: WarrantyEligibilityContext, technicianId: string,
): Promise<{ criterion: WarrantyEligibilityCriterion | 'notTechnician'; reason: string } | null> {
  const [row] = await manager.query(`${criteriaSql()} SELECT * FROM c`, params(ctx, await minimumBalance(manager), technicianId)) as WarrantyEligibilityRow[];
  if (!row) return { criterion: 'notTechnician', reason: 'không phải kỹ thuật viên' };
  const failed = WARRANTY_ELIGIBILITY_CRITERIA.find(([key]) => !row[key]);
  return failed ? { criterion: failed[0], reason: failed[1] } : null;
}
