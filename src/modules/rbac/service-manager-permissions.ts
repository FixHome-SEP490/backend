// The permissions an admin may switch on or off for the service manager role (BUG 177).
// Only the service manager's own default grants are listed, so an admin can narrow what a
// service manager does and give it back, never hand a service manager an admin-only power.
// Basic access the console cannot work without (profile, orders it handles, service list)
// is not listed and stays granted.
export const SERVICE_MANAGER_ROLE = 'service_manager';

export const SERVICE_MANAGER_TOGGLEABLE_PERMISSIONS: ReadonlyArray<{
  code: string;
  group: string;
  label: string;
}> = [
  { code: 'dashboard:read_operational', group: 'Tổng quan', label: 'Xem tổng quan vận hành' },
  { code: 'booking:read_all', group: 'Đơn sửa chữa', label: 'Xem tất cả đơn đặt' },
  // request 27/12/2026: a role default (was per account only). It books nothing: only the customer's confirmation does.
  { code: 'booking:draft_assist', group: 'Đơn sửa chữa', label: 'Soạn đơn nháp hộ khách' },
  { code: 'order:update_status', group: 'Đơn sửa chữa', label: 'Cập nhật trạng thái đơn' },
  { code: 'order:cancel', group: 'Đơn sửa chữa', label: 'Huỷ đơn thay khách hoặc thợ' },
  { code: 'support:read_all', group: 'Hỗ trợ', label: 'Xem yêu cầu hỗ trợ' },
  { code: 'support:resolve', group: 'Hỗ trợ', label: 'Xử lý yêu cầu hỗ trợ, đối soát tiền mặt' },
  { code: 'compensation:decide', group: 'Hỗ trợ', label: 'Quyết định bồi hoàn' },
  { code: 'strike:read_all', group: 'Vi phạm và uy tín', label: 'Xem vi phạm và điểm uy tín' },
  { code: 'strike:waive', group: 'Vi phạm và uy tín', label: 'Gỡ vi phạm, điều chỉnh điểm uy tín' },
  { code: 'rating:moderate', group: 'Vi phạm và uy tín', label: 'Kiểm duyệt đánh giá' },
  { code: 'user:read_all', group: 'Người dùng', label: 'Xem danh sách người dùng' },
  { code: 'customer_risk:read', group: 'Người dùng', label: 'Xem lý do nhãn khách rủi ro cao và lịch sử gỡ nhãn' },
  { code: 'quote_report:read', group: 'Người dùng', label: 'Xem báo cáo thợ bị khách từ chối báo giá' },
  { code: 'config:read', group: 'Hệ thống', label: 'Xem cấu hình hệ thống' },
  { code: 'audit:read', group: 'Hệ thống', label: 'Xem nhật ký thao tác' },
];

export const SERVICE_MANAGER_TOGGLEABLE_CODES = new Set(
  SERVICE_MANAGER_TOGGLEABLE_PERMISSIONS.map((p) => p.code),
);

/**
 * SM UAT closure 23/12/2026 (DECISIONS_R4 A2): codes an admin grants to one service manager account at a time, never to
 * the role. They count only while that account's own setting is true; a role grant never gives them. They are not on
 * the role-wide screen, and the role-wide toggle refuses them.
 * `refund:approve` left this list on 24/12/2026 (PO: a manager proposes, an admin approves). It is an ordinary permission
 * of the admin role now, and an old `refund:approve` setting on a service manager account grants nothing.
 */
export const SERVICE_MANAGER_ACCOUNT_ONLY_PERMISSIONS: ReadonlyArray<{
  code: string;
  group: string;
  label: string;
}> = [
  { code: 'refund:propose', group: 'Hoàn tiền', label: 'Đề xuất hoàn tiền vào ví khách' },
  { code: 'customer_risk:override', group: 'Người dùng', label: 'Tạm gỡ hoặc khôi phục nhãn khách rủi ro cao' },
  { code: 'user:reveal_customer_contact', group: 'Người dùng', label: 'Xem đầy đủ số điện thoại, email của khách (có lý do, ghi nhật ký)' },
  { code: 'user:reveal_technician_contact', group: 'Người dùng', label: 'Xem đầy đủ số điện thoại, email của thợ (có lý do, ghi nhật ký)' },
];

export const SERVICE_MANAGER_ACCOUNT_ONLY_CODES = new Set(
  SERVICE_MANAGER_ACCOUNT_ONLY_PERMISSIONS.map((p) => p.code),
);
