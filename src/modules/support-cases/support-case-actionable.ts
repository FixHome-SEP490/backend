import { SupportCaseStatus } from '../../shared/enums';

/**
 * V4b B1 (docs/V4-SM-CONSOLE-CONTRACT.md §B1): "Đến lượt bạn". One predicate for the work-summary counter, its items
 * and `GET /support/cases?actionable=true`, so the number, the list behind it and the queue never disagree.
 *
 * A case is the manager's work only when it is open and nobody holds it yet, or held by them and not only waiting on
 * someone else. Waiting only on an admin answer, a customer decision, a customer picking a new schedule or a
 * technician taking the new booking never counts. A callback the same manager asked for counts once its time has
 * come, from the latest call of each side (a later call replaces an earlier callback request); it is only a reason
 * to call, never a right to close. "Đã có đơn mới" needs the new order to exist, not just an accepted proposal.
 * An admin answer is "chờ bạn chốt" only when the case can really be closed (the same rules as canCloseAdminIncident
 * and the workbench: no hold, a reason or interruption on record, no proposal in flight, no safety pause); otherwise
 * it is a result to read, never a Close.
 */
export type ActionableWork = 'UNCLAIMED' | 'ASSIGNED_OPEN' | 'CALLBACK_DUE' | 'ADMIN_RESPONDED' | 'ADMIN_RESULT' | 'REBOOKED'
  | 'CUSTOMER_DECLINED' | 'OWNED';

export const ACTIONABLE_WORK_REASONS: Record<ActionableWork, string> = {
  UNCLAIMED: 'Chưa có người phụ trách',
  ASSIGNED_OPEN: 'Được giao cho bạn, chưa bắt đầu xử lý',
  CALLBACK_DUE: 'Đến hạn gọi lại',
  ADMIN_RESPONDED: 'Quản trị viên đã trả lời, chờ bạn chốt',
  ADMIN_RESULT: 'Quản trị viên đã trả lời, xem kết quả',
  REBOOKED: 'Đã có đơn mới, xác nhận và đóng hồ sơ',
  CUSTOMER_DECLINED: 'Khách chưa đồng ý phương án, liên hệ lại khách',
  OWNED: 'Bạn đang phụ trách',
};

/**
 * Rows `id, work, due_at, service_order_id, updated_at` for every case that is the manager's work now, across the
 * whole set (no paging). `actor` and `now` are SQL placeholders (`$1`, `:actor`), so the raw query and the
 * QueryBuilder list bind the same values. Reads only.
 */
export function actionableCasesSql(actor: string, now: string): string {
  const open = SupportCaseStatus.OPEN;
  const inReview = SupportCaseStatus.IN_REVIEW;
  return `
    SELECT * FROM (
      SELECT c.id, c.service_order_id, c.updated_at,
        CASE
          WHEN c.assigned_manager_id IS NULL THEN 'UNCLAIMED'
          WHEN cb.due_at IS NOT NULL AND cb.due_at <= ${now} THEN 'CALLBACK_DUE'
          WHEN c.resolution_code = 'escalate_admin' THEN NULL
          WHEN c.status::text = '${open}' THEN 'ASSIGNED_OPEN'
          WHEN c.resolution_code = 'admin_responded' AND NOT c.hold_completion
            AND (c.reason_class IS NOT NULL OR c.interruption_command_id IS NOT NULL)
            AND COALESCE(lp.status, '') NOT IN ('PENDING', 'ACCEPTED')
            AND NOT EXISTS (SELECT 1 FROM support_case_safety_pauses sp
              WHERE sp.service_order_id = c.service_order_id AND sp.released_at IS NULL) THEN 'ADMIN_RESPONDED'
          WHEN c.resolution_code = 'admin_responded' THEN 'ADMIN_RESULT'
          WHEN lp.status = 'PENDING' THEN NULL
          WHEN lp.status = 'ACCEPTED' AND nro.id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM support_case_safety_pauses sp
            WHERE sp.service_order_id = c.service_order_id AND sp.released_at IS NULL) THEN 'REBOOKED'
          WHEN lp.status = 'ACCEPTED' THEN NULL
          WHEN lp.status = 'DECLINED' THEN 'CUSTOMER_DECLINED'
          ELSE 'OWNED'
        END AS work,
        CASE WHEN c.assigned_manager_id IS NOT NULL AND cb.due_at IS NOT NULL THEN cb.due_at ELSE c.respond_by END AS due_at
      FROM support_cases c
      LEFT JOIN LATERAL (
        SELECT rp.status FROM support_case_rebook_proposals rp WHERE rp.case_id = c.id
        ORDER BY rp.proposed_at DESC, rp.id DESC LIMIT 1
      ) lp ON true
      LEFT JOIN service_orders nro ON nro.id = c.rebook_service_order_id
      LEFT JOIN LATERAL (
        SELECT min(last.callback_at) AS due_at FROM (
          SELECT DISTINCT ON (a.party) a.outcome, a.callback_at, a.recorded_by
          FROM support_case_contact_attempts a WHERE a.case_id = c.id
          ORDER BY a.party, a.recorded_at DESC, a.id DESC
        ) last
        WHERE last.outcome = 'CALLBACK_REQUESTED' AND last.callback_at IS NOT NULL AND last.recorded_by = ${actor}
      ) cb ON true
      WHERE c.status::text IN ('${open}', '${inReview}')
        AND ((c.assigned_manager_id IS NULL AND c.status::text = '${open}') OR c.assigned_manager_id = ${actor})
    ) scoped
    WHERE scoped.work IS NOT NULL`;
}
