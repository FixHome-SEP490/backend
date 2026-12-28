import { SupportCaseStatus } from '../../shared/enums';
import type { SupportCase } from './entities/support-case.entity';

/** Records a public support outcome only; never executes the Admin's internal note. */
export function canCloseAdminIncident(item: SupportCase, managerId: string): boolean {
  return item.status === SupportCaseStatus.IN_REVIEW && item.resolutionCode === 'admin_responded'
    && item.assignedManagerId === managerId && !item.holdCompletion
    && (!!item.reasonClass || !!item.interruptionCommandId);
}
