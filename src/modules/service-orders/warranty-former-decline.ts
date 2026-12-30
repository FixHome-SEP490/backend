import type { EntityManager } from 'typeorm';
import type { AuditEntry } from '../audit-log/audit-log.service';

/**
 * A reason a technician gave (cannot come) that no manager had judged when the claim was handed to somebody else. The claim row
 * holds one review, the one of its current technician, so the earlier one is carried by two events in the claim's own
 * append-only history: CARRIED, written with the handover and holding the reason, note and evidence, and JUDGED, written with
 * the verdict. Carried and not judged means it still waits. Both are written in the transaction that moves the claim or the money.
 */
const CARRIED = 'WARRANTY_DECLINE_CARRIED';
const JUDGED = 'WARRANTY_CARRIED_DECLINE_REVIEWED';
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

/** The carried reviews still waiting on the rows aliased `d`, for the claim id expression given (text). */
const waitingOf = (claimId: string) => `d.resource_type = '${RESOURCE}' AND d.resource_id = ${claimId} AND d.action = '${CARRIED}'
    AND NOT EXISTS (SELECT 1 FROM audit_logs j WHERE j.resource_type = d.resource_type AND j.resource_id = d.resource_id
      AND j.action = '${JUDGED}' AND j.before->>'sequence' = d.before->>'sequence')`;

/** Needs the `claim` alias. */
export const FORMER_DECLINE_WAITING_SQL = `EXISTS (SELECT 1 FROM audit_logs d WHERE ${waitingOf('claim.id::text')})`;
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
