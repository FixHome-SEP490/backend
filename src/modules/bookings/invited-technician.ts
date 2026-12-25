import type { EntityManager } from 'typeorm';
import { displayRating } from '../technicians/technician-earnings';

/** FH-08: who the customer is waiting for, as the candidate list already showed them. Never a phone, email or address. */
export interface InvitedTechnicianView {
  id: string;
  fullName: string;
  avatarUrl: string | null;
  /** Null until there is a review. */
  ratingAverage: number | null;
  ratingCount: number;
  /** The service categories of the skills FixHome has verified. */
  trades: string[];
}

interface Row { id: string; fullName: string | null; avatarUrl: string | null; averageRating: string | null; ratingCount: number | null; trades: string[] | null }

/** One read for every invitation of the booking; each gets `invitedTechnician`, null when the account is gone. */
export async function withInvitedTechnicians<T extends { technicianId: string }>(manager: Pick<EntityManager, 'query'>, invitations: T[]):
  Promise<Array<T & { invitedTechnician: InvitedTechnicianView | null }>> {
  const ids = [...new Set(invitations.map((item) => item.technicianId))];
  const rows: Row[] = ids.length ? await manager.query(
    `SELECT u.id, u.full_name AS "fullName", u.avatar_url AS "avatarUrl", tp.average_rating AS "averageRating", tp.rating_count AS "ratingCount",
            ARRAY(SELECT DISTINCT sc.name::text FROM technician_skills ts JOIN services s ON s.id = ts.service_id JOIN service_categories sc ON sc.id = s.category_id
                   WHERE ts.technician_id = tp.id AND ts.is_active AND ts.verification_status::text = 'verified' ORDER BY 1) AS trades
       FROM users u LEFT JOIN technician_profiles tp ON tp.user_id = u.id
      WHERE u.id = ANY($1::uuid[]) AND u.role::text = 'technician'`, [ids]) : [];
  const byId = new Map(rows.map((row) => [row.id, {
    id: row.id, fullName: row.fullName ?? '', avatarUrl: row.avatarUrl ?? null, ratingAverage: displayRating(row.averageRating, row.ratingCount),
    ratingCount: Number(row.ratingCount ?? 0), trades: row.trades ?? [],
  }]));
  return invitations.map((item) => Object.assign(item, { invitedTechnician: byId.get(item.technicianId) ?? null }));
}
