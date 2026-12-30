import type { EntityManager } from 'typeorm';
import { WarrantyClaimStatus } from '../../shared/enums';
import type { AuditEntry } from '../audit-log/audit-log.service';
import { AuditLog } from '../audit-log/entities/audit-log.entity';
import type { WarrantyClaim } from './entities/warranty-claim.entity';

/**
 * A reason a technician gave (cannot come) that no manager had judged when the claim was handed to somebody else. The claim row
 * holds one review, the one of its current technician, so the earlier one is carried by two events in the claim's own
 * append-only history: CARRIED, written with the handover and holding the reason, note and evidence, and JUDGED, written with
 * the verdict. Carried and not judged means it still waits. Both are written in the transaction that moves the claim or the money.
 * REMINDED records that the managers were told once that nobody judged it in time.
 */
const CARRIED = 'WARRANTY_DECLINE_CARRIED';
const JUDGED = 'WARRANTY_CARRIED_DECLINE_REVIEWED';
const REMINDED = 'WARRANTY_DECLINE_REVIEW_REMINDED';
const RESOURCE = 'warranty_claim';

export interface FormerDecline {
  claimId: string;
  /** The handover that took the claim from this technician. */
  sequence: number;
  technicianId: string;
  reasonCode: string | null;
  note: string | null;
  evidenceRefs: string[] | null;
  declinedAt: string | null;
}

const JUDGEABLE: readonly WarrantyClaimStatus[] = [WarrantyClaimStatus.SUBMITTED, WarrantyClaimStatus.ACCEPTED, WarrantyClaimStatus.INSPECTED, WarrantyClaimStatus.IN_PROGRESS];

/**
 * The review on the claim row (its current technician's) can still be judged. Once the work is reported done or the claim is
 * closed there is nobody left to judge there, so a former technician's waiting reason must not stay hidden behind it.
 */
export const ownDeclineJudgeable = (claim: Pick<WarrantyClaim, 'status' | 'declineReview'>): boolean =>
  claim.declineReview === 'pending' && JUDGEABLE.includes(claim.status);

/** The carried reviews still waiting on the rows aliased `d`, for the claim id expression given (text). */
const waitingOf = (claimId: string) => `d.resource_type = '${RESOURCE}' AND d.resource_id = ${claimId} AND d.action = '${CARRIED}'
    AND NOT EXISTS (SELECT 1 FROM audit_logs j WHERE j.resource_type = d.resource_type AND j.resource_id = d.resource_id
      AND j.action = '${JUDGED}' AND j.before->>'sequence' = d.before->>'sequence')`;

/**
 * Needs the `claim` alias; true or false, never NULL. Only a claim that was handed over has any history to look up. Written as a
 * one-row subquery, not EXISTS: PostgreSQL answers EXISTS here by hashing the whole audit log, this one by claim through ix_audit_resource.
 */
const waitingClaim = (more = '') => `(claim.handover_count >= 1 AND (SELECT true FROM audit_logs d WHERE ${waitingOf('claim.id::text')}${more} LIMIT 1) IS TRUE)`;
export const FORMER_DECLINE_WAITING_SQL = waitingClaim();
export const FORMER_DECLINE_SINCE_SQL = `(SELECT min((d.before->>'declinedAt')::timestamptz) FROM audit_logs d WHERE ${waitingOf('claim.id::text')})`;

/** The reviews of earlier technicians still waiting on these claims, oldest handover first. */
export async function waitingFormerDeclines(manager: Pick<EntityManager, 'query'>, claimIds: string[]): Promise<Map<string, FormerDecline[]>> {
  const byClaim = new Map<string, FormerDecline[]>();
  if (!claimIds.length) return byClaim;
  const rows = await manager.query(
    `SELECT d.resource_id AS "claimId", d.before AS decline FROM audit_logs d WHERE ${waitingOf('ANY($1::text[])')} ORDER BY (d.before->>'sequence')::int`,
    [claimIds],
  ) as Array<{ claimId: string; decline: Omit<FormerDecline, 'claimId'> }>;
  for (const row of rows) byClaim.set(row.claimId, [...(byClaim.get(row.claimId) ?? []), { ...row.decline, claimId: row.claimId }]);
  return byClaim;
}

/** On the rows aliased `d`: given before `cutoff` and the managers not reminded yet. */
const overdueOf = (cutoff: string) => `(d.before->>'declinedAt')::timestamptz < ${cutoff}
    AND NOT EXISTS (SELECT 1 FROM audit_logs r WHERE r.resource_type = d.resource_type AND r.resource_id = d.resource_id
      AND r.action = '${REMINDED}' AND r.before->>'sequence' = d.before->>'sequence')`;

/** Claims, open or closed, with a carried review nobody judged since $1 and no reminder sent; at most $2. */
export const FORMER_DECLINE_DUE_SQL = `SELECT claim.id FROM warranty_claims claim WHERE ${waitingClaim(` AND ${overdueOf('$1::timestamptz')}`)} LIMIT $2`;

/** Marks the overdue reviews of one claim (locked by the caller) as reminded; false when there is none left to remind of. */
export async function markFormerDeclinesReminded(manager: EntityManager, claimId: string, cutoff: Date): Promise<boolean> {
  const rows = await manager.query(
    `SELECT d.before->'sequence' AS sequence, d.before->>'technicianId' AS "technicianId" FROM audit_logs d WHERE ${waitingOf('$1::text')} AND ${overdueOf('$2::timestamptz')}`,
    [claimId, cutoff],
  ) as Array<{ sequence: number; technicianId: string }>;
  if (rows.length) {
    await manager.insert(AuditLog, rows.map((before) => ({ actorUserId: null, actorRole: null, action: REMINDED, resourceType: RESOURCE, resourceId: claimId, before: { ...before } })));
  }
  return rows.length > 0;
}

type Actor = { id: string; role: string };

/** The event that keeps the review waiting; written with the handover. */
export function carriedDecline(actor: Actor, decline: FormerDecline): AuditEntry {
  const { claimId, ...before } = decline;
  return { actorUserId: actor.id, actorRole: actor.role, action: CARRIED, resourceType: RESOURCE, resourceId: claimId, before };
}

/** The event that closes it; written with the refund or the penalty. */
export function judgedDecline(actor: Actor, decline: FormerDecline, after: Record<string, unknown>): AuditEntry {
  return { actorUserId: actor.id, actorRole: actor.role, action: JUDGED, resourceType: RESOURCE, resourceId: decline.claimId,
    before: { sequence: decline.sequence, technicianId: decline.technicianId, declineReview: 'pending' }, after };
}
