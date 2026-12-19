import { SUPPORT_CASE_FINAL_STATUSES, SupportCaseStatus } from '../../shared/enums';
import type { SupportCase } from './entities/support-case.entity';

/** RESOLVED or REJECTED: the case has its outcome. */
export function isFinalCase(supportCase: Pick<SupportCase, 'status'>): boolean {
  return (SUPPORT_CASE_FINAL_STATUSES as readonly SupportCaseStatus[]).includes(supportCase.status);
}

/**
 * What a customer or technician may read of the manager's text. Every writer of resolutionReason closes the case at
 * the same time, except escalate_admin, which keeps the case open and stores the manager's note for the admin there
 * (still there after the admin answers: admin_responded).
 * So while the case is open the field is never the outcome, and its parties do not see it.
 */
export function publicResolutionReason(
  supportCase: Pick<SupportCase, 'status' | 'resolutionReason'> & Partial<Pick<SupportCase, 'resolutionCode'>>,
): string | null {
  // Every closing path today rewrites code and reason together; a future one that only flips the status must still
  // not publish the note written for the admin.
  if (supportCase.resolutionCode === 'escalate_admin' || supportCase.resolutionCode === 'admin_responded') return null;
  return isFinalCase(supportCase) ? supportCase.resolutionReason ?? null : null;
}
