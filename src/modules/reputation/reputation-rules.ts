/**
 * Reputation points (PO 08/10/2026), for customers and technicians alike.
 * Everyone starts at 100; each violation (cancelling an order a technician
 * already holds) costs `reputation.violation_points` (10). The score after the
 * change decides the penalty:
 *   below 70  -> no new bookings / jobs for 72 hours
 *   below 40  -> 7 days
 *   20 or less -> 30 days
 *   0          -> account locked for good
 * Every `reputation.reset_months` (2) months the score goes back to 100; a
 * locked account stays locked.
 * Since 23/12/2026 the admin sets the three thresholds and ban lengths in
 * system config (reputation.penalty_*); the values above are the defaults.
 * Reaching 0 always locks the account.
 */
export type ReputationPenalty =
  | { kind: 'none' }
  | { kind: 'suspend'; hours: number; label: string }
  | { kind: 'lock' };

export const REPUTATION_START = 100;

/** The three penalty steps: below `suspendBelow`, below `longBelow`, at or below `maxAtMost` (points). */
export interface PenaltyRules {
  suspendBelow: number;
  suspendHours: number;
  longBelow: number;
  longHours: number;
  maxAtMost: number;
  maxHours: number;
}

export const DEFAULT_PENALTY_RULES: PenaltyRules = {
  suspendBelow: 70, suspendHours: 72,
  longBelow: 40, longHours: 7 * 24,
  maxAtMost: 20, maxHours: 30 * 24,
};

/** System config key of each step value, read by ReputationService and validated by the admin config page. */
export const PENALTY_RULE_KEYS: Record<keyof PenaltyRules, string> = {
  suspendBelow: 'reputation.penalty_1_below_points',
  suspendHours: 'reputation.penalty_1_hours',
  longBelow: 'reputation.penalty_2_below_points',
  longHours: 'reputation.penalty_2_hours',
  maxAtMost: 'reputation.penalty_3_at_most_points',
  maxHours: 'reputation.penalty_3_hours',
};

export const PENALTY_HOURS_MAX = 8760;

/**
 * Why a set of steps cannot apply, or null. The steps must go down in points
 * (100 >= first > second > third >= 1) and never get shorter as the score falls.
 */
export function penaltyRulesProblem(r: PenaltyRules): string | null {
  const ints = Object.values(r).every((v) => Number.isInteger(v));
  if (!ints) return 'Các mức phạt phải là số nguyên.';
  if (!(r.suspendBelow <= REPUTATION_START && r.suspendBelow > r.longBelow && r.longBelow > r.maxAtMost && r.maxAtMost >= 1)) {
    return 'Ngưỡng điểm phải giảm dần: mức 1 cao hơn mức 2, mức 2 cao hơn mức 3, trong khoảng 1 đến 100.';
  }
  if (!(r.suspendHours >= 1 && r.suspendHours <= r.longHours && r.longHours <= r.maxHours && r.maxHours <= PENALTY_HOURS_MAX)) {
    return `Thời gian khoá phải tăng dần theo mức: mức 2 không ít hơn mức 1, mức 3 không ít hơn mức 2, từ 1 đến ${PENALTY_HOURS_MAX} giờ.`;
  }
  return null;
}

/** "72 giờ", "7 ngày": whole days from 4 days up, hours below that (the wording the rules used before 23/12/2026). */
export function banLabel(hours: number): string {
  return hours > 72 && hours % 24 === 0 ? `${hours / 24} ngày` : `${hours} giờ`;
}

export function penaltyFor(points: number, rules: PenaltyRules = DEFAULT_PENALTY_RULES): ReputationPenalty {
  const step = (hours: number): ReputationPenalty => ({ kind: 'suspend', hours, label: banLabel(hours) });
  if (points <= 0) return { kind: 'lock' };
  if (points <= rules.maxAtMost) return step(rules.maxHours);
  if (points < rules.longBelow) return step(rules.longHours);
  if (points < rules.suspendBelow) return step(rules.suspendHours);
  return { kind: 'none' };
}

/** What one violation does to a score: the single rule shared by the real deduction and its preview (L02). */
export interface ViolationOutcome {
  pointsBefore: number;
  cost: number;
  pointsAfter: number;
  delta: number;
  penalty: ReputationPenalty;
}

export function violationOutcome(pointsBefore: number, cost: number, rules: PenaltyRules = DEFAULT_PENALTY_RULES): ViolationOutcome {
  const pointsAfter = clampPoints(pointsBefore - cost);
  return { pointsBefore, cost, pointsAfter, delta: pointsAfter - pointsBefore, penalty: penaltyFor(pointsAfter, rules) };
}

export function clampPoints(value: number): number {
  return Math.max(0, Math.min(REPUTATION_START, Math.round(value)));
}

/** Later of the current suspension end and the new one: a fresh violation never shortens a ban. */
export function suspensionEnd(current: Date | null | undefined, hours: number, now: Date = new Date()): Date {
  const next = new Date(now.getTime() + hours * 3600_000);
  return current && current > next ? current : next;
}
