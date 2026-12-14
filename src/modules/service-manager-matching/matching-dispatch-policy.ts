import { AccountStatus } from '../../shared/enums';

export type DispatchCapabilityReasonCode =
  | 'INSUFFICIENT_PERMISSION'
  | 'UNIT_GROUP_UNSUPPORTED'
  | 'EXISTING_SERVICE_ORDER'
  | 'ACTIVE_STAFF_INVITATION'
  | 'INVALID_BOOKING_STATUS'
  | 'UNVERIFIED_CLOSED_EXHAUSTION'
  | 'WINDOW_EXPIRED'
  | 'CUSTOMER_INELIGIBLE';

export interface DispatchCapability {
  allowed: boolean;
  reasonCode: DispatchCapabilityReasonCode | null;
}

export interface MatchingUnitDispatchFacts {
  unitType: string;
  bookingStatus: string;
  preferredStartAt: Date | string | null;
  preferredEndAt: Date | string | null;
  overdue: boolean;
  pendingCount: number;
  standbyCount: number;
  acceptedCount: number;
  hasLiveStaffInvite: boolean;
  hasOrder: boolean;
  hasGroupStatusInconsistency: boolean;
  hasGroupWindowInvalid: boolean;
  latestGroupExhaustedAt: Date | string | null;
  latestInviteGroupId: string | null;
  latestGroupInviteCount: number;
  latestGroupTerminalCustomerCount: number;
  customerStatus: string | null;
  customerIsActive: boolean | null;
  customerSuspendedUntil: Date | string | null;
  customerPhoneVerified: boolean | null;
  customerOtherPendingVisits: number;
}

export interface VisitGroupWindowFacts {
  preferredStartAt: Date | string | null;
  preferredEndAt: Date | string | null;
  bookingMode: string | null;
  slot: string | null;
}

function toDate(value: Date | string | null | undefined): Date | null {
  if (value == null) return null;
  const parsed = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

/**
 * R4.42: the GET unit capability must mirror the POST canonical VisitGroup check.
 * The group row itself has a finite future window, and every member booking carries
 * exactly the same start/end/mode/NULL-safe slot as the locked group.
 */
export function isCanonicalVisitGroupWindowInvalid(
  group: VisitGroupWindowFacts,
  members: VisitGroupWindowFacts[],
  now: Date,
): boolean {
  const groupStart = toDate(group.preferredStartAt);
  const groupEnd = toDate(group.preferredEndAt);
  if (!groupStart || !groupEnd || groupStart.getTime() >= groupEnd.getTime() || groupEnd.getTime() <= now.getTime()) {
    return true;
  }
  if (members.length === 0) return true;
  return members.some((member) => {
    const start = toDate(member.preferredStartAt);
    const end = toDate(member.preferredEndAt);
    if (!start || !end || start.getTime() >= end.getTime() || end.getTime() <= now.getTime()) {
      return true;
    }
    return (
      start.toISOString() !== groupStart.toISOString() ||
      end.toISOString() !== groupEnd.toISOString() ||
      member.bookingMode !== group.bookingMode ||
      (member.slot ?? null) !== (group.slot ?? null)
    );
  });
}

export function hasDurableGroupExhaustion(facts: MatchingUnitDispatchFacts): boolean {
  return (
    facts.bookingStatus === 'closed' &&
    toDate(facts.latestGroupExhaustedAt) !== null &&
    facts.latestInviteGroupId != null &&
    facts.latestGroupInviteCount > 0 &&
    facts.latestGroupInviteCount === facts.latestGroupTerminalCustomerCount &&
    facts.pendingCount === 0 &&
    facts.standbyCount === 0 &&
    facts.acceptedCount === 0 &&
    !facts.hasOrder
  );
}

export function hasValidFutureArrivalWindow(facts: MatchingUnitDispatchFacts, now: Date): boolean {
  if (facts.overdue || facts.hasGroupWindowInvalid) return false;
  const end = toDate(facts.preferredEndAt);
  if (!end || end.getTime() <= now.getTime()) return false;
  const start = toDate(facts.preferredStartAt);
  if (start && start.getTime() >= end.getTime()) return false;
  return true;
}

export function isVerifiedExhaustedUnit(facts: MatchingUnitDispatchFacts, now: Date): boolean {
  return hasDurableGroupExhaustion(facts) && hasValidFutureArrivalWindow(facts, now);
}

export function evaluateDispatchCapability(
  facts: MatchingUnitDispatchFacts,
  options: {
    canDispatch: boolean;
    ttlMinutes: number;
    requirePhoneVerified: boolean;
    now?: Date;
  },
): DispatchCapability {
  const now = options.now ?? new Date();
  if (!options.canDispatch) {
    return { allowed: false, reasonCode: 'INSUFFICIENT_PERMISSION' };
  }
  if (facts.hasOrder) {
    return { allowed: false, reasonCode: 'EXISTING_SERVICE_ORDER' };
  }
  if (
    !['submitted', 'matching', 'closed'].includes(facts.bookingStatus) ||
    facts.acceptedCount > 0 ||
    facts.hasGroupStatusInconsistency
  ) {
    return { allowed: false, reasonCode: 'INVALID_BOOKING_STATUS' };
  }
  if (facts.hasLiveStaffInvite) {
    return { allowed: false, reasonCode: 'ACTIVE_STAFF_INVITATION' };
  }
  if (facts.bookingStatus === 'closed' && !hasDurableGroupExhaustion(facts)) {
    return { allowed: false, reasonCode: 'UNVERIFIED_CLOSED_EXHAUSTION' };
  }
  if (!hasValidFutureArrivalWindow(facts, now) || !Number.isFinite(options.ttlMinutes) || options.ttlMinutes <= 0) {
    return { allowed: false, reasonCode: 'WINDOW_EXPIRED' };
  }
  const suspendedUntil = toDate(facts.customerSuspendedUntil);
  const customerActive = facts.customerStatus === AccountStatus.ACTIVE && facts.customerIsActive === true;
  const customerSuspended = suspendedUntil !== null && suspendedUntil.getTime() > now.getTime();
  const phoneBlocked = options.requirePhoneVerified && facts.customerPhoneVerified !== true;
  const quotaBlocked = facts.bookingStatus === 'closed' && facts.customerOtherPendingVisits >= 2;
  if (!customerActive || customerSuspended || phoneBlocked || quotaBlocked) {
    return { allowed: false, reasonCode: 'CUSTOMER_INELIGIBLE' };
  }
  return { allowed: true, reasonCode: null };
}
