// src/database/seeds/seed-config.ts
// P2.3: Seed 24 system_config keys with defaults.
// Run via: npx ts-node src/database/seeds/seed-config.ts
// Also called by seed:demo script.

import { DataSource } from 'typeorm';

export interface ConfigSeedItem {
  key: string;
  value: string;
  valueType: 'int' | 'bigint' | 'string' | 'enum' | 'boolean';
  description: string;
}

/**
 * All 24 config keys from P2.3 of BUILD-BRIEF v2.0.
 * None of these values should be hard-coded anywhere in the application.
 */
export const CONFIG_SEED: ConfigSeedItem[] = [
  { key: 'matching.max_shortlist', value: '2', valueType: 'int', description: 'Maximum number of technicians in shortlist (fixed at 1 or 2 by product decision)' },
  // v1.4 §10: Invitation is sequential (not simultaneous). Corrected from legacy SIMULTANEOUS default.
  { key: 'matching.mode', value: 'SEQUENTIAL', valueType: 'enum', description: 'Matching mode: SEQUENTIAL (v1.4 canonical). SIMULTANEOUS is removed.' },
  { key: 'matching.invitation_ttl_minutes', value: '30', valueType: 'int', description: 'Invitation expiration in minutes' },
  { key: 'order.departure_grace_minutes', value: '15', valueType: 'int', description: 'Minutes after the appointment time before warning a technician who has not set out (BRX-063)' },
  { key: 'order.departure_cancel_minutes', value: '10', valueType: 'int', description: 'Minutes after that warning before the order and booking are cancelled (BRX-063)' },
  { key: 'geofence.radius_meters', value: '5000', valueType: 'int', description: 'Geofence radius for arrival check-in' },
  { key: 'geofence.min_gps_accuracy_meters', value: '5000', valueType: 'int', description: 'Minimum GPS accuracy for valid check-in' },
  { key: 'evidence.before.min_count', value: '1', valueType: 'int', description: 'Minimum BEFORE evidence photos required' },
  { key: 'evidence.after.min_count', value: '1', valueType: 'int', description: 'Minimum AFTER evidence photos required' },
  { key: 'parts.receipt_required_from_vnd', value: '500000', valueType: 'int', description: 'Linh kiện kỹ thuật viên mua hộ có giá tham khảo từ mức này phải có ảnh hóa đơn và số tiền trên hóa đơn' },
  { key: 'parts.warranty_ops_fee_bps', value: '150', valueType: 'int', description: 'Phí vận hành bảo hành thu trên tiền linh kiện, trừ vào tiền kỹ thuật viên nhận (150 = 1,5%). FixHome không bảo hành linh kiện' },
  { key: 'parts.markup_flag_pct', value: '30', valueType: 'int', description: 'Giá tham khảo cao hơn hóa đơn quá tỷ lệ % này thì gắn cờ cho quản lý dịch vụ' },
  { key: 'parts.reference_ratio_flag', value: '3', valueType: 'int', description: 'Tổng giá linh kiện cao hơn tiền công quá số lần này thì gắn cờ cho quản lý dịch vụ' },
  { key: 'parts.customer_paid_mismatch_pct', value: '10', valueType: 'int', description: 'Legacy (trước 21/12/2026, khách trả linh kiện trực tiếp cho thợ): số tiền khách báo lệch với khai báo quá tỷ lệ % này thì gắn cờ cho quản lý dịch vụ. Không còn dùng cho đơn mới' },
  { key: 'warranty.customer_reschedule.max_count', value: '1', valueType: 'int', description: 'How many times a customer may move a warranty visit session' },
  { key: 'warranty.before.min_count', value: '1', valueType: 'int', description: 'Minimum BEFORE evidence photos required for a warranty visit' },
  { key: 'warranty.after.min_count', value: '1', valueType: 'int', description: 'Minimum AFTER evidence photos required for a warranty visit' },
  { key: 'evidence.max_file_mb', value: '10', valueType: 'int', description: 'Maximum file size for evidence uploads (MB)' },
  { key: 'strike.window.days', value: '30', valueType: 'int', description: 'Strike expiration window in days' },
  { key: 'strike.customer.threshold', value: '2', valueType: 'int', description: 'Customer strike threshold before suspension' },
  { key: 'strike.technician.threshold', value: '2', valueType: 'int', description: 'Technician strike threshold before suspension' },
  { key: 'customer.suspension.hours', value: '72', valueType: 'int', description: 'Customer suspension duration in hours' },
  { key: 'technician.suspension.hours', value: '72', valueType: 'int', description: 'Technician suspension duration in hours' },
  { key: 'cancel.grace_minutes_after_accept', value: '15', valueType: 'int', description: 'Grace period for free cancellation after accept (minutes)' },
  // v1.4 §4: Monetary Customer arrival-cancellation compensation removed. Value set to 0; key preserved for any reader.
  { key: 'compensation.arrival.amount', value: '0', valueType: 'bigint', description: 'Arrival compensation amount (VND) — set to 0 per v1.4 (monetary compensation removed)' },
  // v1.4 §3: Commission base is LABOR only. Parts are non-commissionable.
  { key: 'commission.base', value: 'LABOR', valueType: 'enum', description: 'Commission base: LABOR (v1.4 canonical — Parts excluded)' },
  // v1.4: 10% commission = 1000 bps. Snapshot required at invoice finalization.
  { key: 'commission.rate_bps', value: '1000', valueType: 'int', description: 'Commission rate in basis points (1000 = 10% labor). Must be snapshotted at invoice finalization.' },
  { key: 'additional_cost.approval_ttl_minutes', value: '60', valueType: 'int', description: 'Additional cost approval timeout (minutes)' },
  { key: 'warranty.default_days', value: '30', valueType: 'int', description: 'Default warranty period in days' },
  { key: 'warranty.tech_remind_hours', value: '12', valueType: 'int', description: 'Hours after which a technician who has not accepted a warranty claim is reminded once' },
  { key: 'warranty.tech_response_hours', value: '24', valueType: 'int', description: 'Hours a technician has to accept a warranty claim before a manager is told' },
  { key: 'warranty.replacement_labor_cap', value: '500000', valueType: 'bigint', description: 'Labour cap (VND) paid to a technician a warranty claim is handed to; also what is charged to the original technician' },
  { key: 'warranty.replacement_visit_fee', value: '100000', valueType: 'bigint', description: 'Fixed visit fee (VND) paid to the new technician when the claim is concluded not covered' },
  { key: 'warranty.unavailable_review_hours', value: '12', valueType: 'int', description: 'Hours a manager has to judge a technician unavailability report before being reminded' },
  { key: 'warranty.inspection_hours', value: '72', valueType: 'int', description: 'Hours a technician has to check in after accepting a warranty claim' },
  { key: 'warranty.customer_slot_expire_days', value: '7', valueType: 'int', description: 'Days a customer has to pick a new warranty session (after a handover or an accepted technician reason) before the claim closes itself' },
  { key: 'warranty.decline_ban_days', value: '7', valueType: 'int', description: 'Số ngày kỹ thuật viên bị cấm nhận đơn mới khi từ chối bảo hành không chính đáng (0 = tắt). Bảo hành vẫn nhận bình thường' },
  { key: 'warranty.customer_response_hours', value: '72', valueType: 'int', description: 'Hours a customer has to answer before a warranty claim closes itself' },
  { key: 'reputation.warranty_violation_points', value: '5', valueType: 'int', description: 'Reputation points lost when a manager confirms an unjustified warranty decline, a no-show or an unfixed claim' },
  { key: 'reputation.penalty_1_below_points', value: '70', valueType: 'int', description: 'Reputation points below this suspend booking or new jobs (step 1)' },
  { key: 'reputation.penalty_1_hours', value: '72', valueType: 'int', description: 'Step 1 suspension in hours' },
  { key: 'reputation.penalty_2_below_points', value: '40', valueType: 'int', description: 'Reputation points below this give the step 2 suspension' },
  { key: 'reputation.penalty_2_hours', value: '168', valueType: 'int', description: 'Step 2 suspension in hours' },
  { key: 'reputation.penalty_3_at_most_points', value: '20', valueType: 'int', description: 'Reputation points at or below this give the longest suspension (step 3); 0 locks the account' },
  { key: 'reputation.penalty_3_hours', value: '720', valueType: 'int', description: 'Step 3 suspension in hours' },
  { key: 'warranty.max_days', value: '365', valueType: 'int', description: 'Maximum warranty period in days' },
  { key: 'ai.provider', value: 'stub', valueType: 'enum', description: 'AI provider: stub | gemini | openai | fixhome' },
  { key: 'ai.timeout_ms', value: '30000', valueType: 'int', description: 'AI service timeout (milliseconds)' },
  { key: 'ai.rate_limit_per_user_per_hour', value: '1000', valueType: 'int', description: 'AI requests per user per hour' },
  { key: 'payment.mode', value: 'DEMO', valueType: 'enum', description: 'Payment mode: DEMO (manual marking) or LIVE' },
  { key: 'wallet.minimum_balance', value: '200000', valueType: 'bigint', description: 'Minimum wallet balance required for technician job eligibility (VND)' },
];

export async function seedConfig(dataSource: DataSource): Promise<void> {
  const repo = dataSource.getRepository('system_configs');

  for (const item of CONFIG_SEED) {
    const exists = await repo.findOneBy({ key: item.key });
    if (!exists) {
      await repo.insert({
        key: item.key,
        value: item.value,
        valueType: item.valueType,
        description: item.description,
      });
    }
  }

  console.log(`✅ Seeded ${CONFIG_SEED.length} system_config keys`);
}
