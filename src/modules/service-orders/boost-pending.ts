import { CancelActor, CompensationStatus, ServiceOrderStatus } from '../../shared/enums';

/**
 * isPriorityBoostEligible plus "not reviewed, assignment recorded", in SQL over `cancellations c`:
 * one fragment for the cancellation list filter, its count and the dashboard row (30/12/2026).
 */
export const BOOST_PENDING_SQL = `c.reviewed_by_user_id IS NULL AND c.technician_assignment_id IS NOT NULL AND c.reason <> 'SUPPORT_REBOOK_CONSENT'
  AND (c.compensation_status = '${CompensationStatus.ELIGIBLE}' OR (c.actor = '${CancelActor.CUSTOMER}' AND c.state_at_cancel = '${ServiceOrderStatus.UNDER_REPAIR}'))`;
