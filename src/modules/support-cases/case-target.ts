import { In, type EntityManager } from 'typeorm';
import { SupportCaseType } from '../../shared/enums';
import { QuoteDispute, type QuoteDisputeTargetType } from '../booking-guarantee/entities/quote-dispute.entity';
import type { SupportCase } from './entities/support-case.entity';

/** What a quote dispute case is about; the same shape as `subject.target` of the manager inbox. */
export interface CaseTarget { type: QuoteDisputeTargetType; id: string }

/** The same for a list query, as JSON; `c` is the case. Null on every other case. */
export const CASE_TARGET_SQL = `SELECT json_build_object('type', q.target_type, 'id', COALESCE(q.additional_cost_request_id, q.quotation_id))
            FROM quote_disputes q WHERE q.support_case_id = c.id ORDER BY q.created_at DESC, q.id DESC LIMIT 1`;

/** Newest dispute first, as the inbox reads it. No query when none of the cases is a quote dispute. */
export async function caseTargets(manager: EntityManager, cases: readonly Pick<SupportCase, 'id' | 'caseType'>[]): Promise<Map<string, CaseTarget>> {
  const ids = cases.filter(c => c.caseType === SupportCaseType.QUOTE_DISPUTE).map(c => c.id);
  const targets = new Map<string, CaseTarget>();
  if (!ids.length) return targets;
  const disputes = await manager.find(QuoteDispute, { where: { supportCaseId: In(ids) }, order: { createdAt: 'DESC', id: 'DESC' } });
  for (const dispute of disputes) {
    const id = dispute.additionalCostRequestId ?? dispute.quotationId;
    if (id && !targets.has(dispute.supportCaseId)) targets.set(dispute.supportCaseId, { type: dispute.targetType, id });
  }
  return targets;
}
