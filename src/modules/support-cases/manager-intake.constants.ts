import { SupportCaseType } from '../../shared/enums';

/** How a manager-opened case came in (QD-01). */
export const SUPPORT_CASE_CONTACT_SOURCES = ['customer_call', 'technician_call', 'manager_initiated', 'other'] as const;
export type SupportCaseContactSource = (typeof SUPPORT_CASE_CONTACT_SOURCES)[number];

/**
 * Types a manager may open from an order. Types with their own workflow stay out: a stop or replacement case unlocks
 * resolve-interruption (reassign or close the order), and delay, matching and cash cases are opened by the system.
 */
export const MANAGER_OPENABLE_CASE_TYPES = [
  SupportCaseType.ARRIVAL_ABNORMAL,
  SupportCaseType.CANCELLATION_REVIEW,
  SupportCaseType.PARTS_DISPUTE,
  SupportCaseType.WARRANTY_DISPUTE,
  SupportCaseType.PROPERTY_DAMAGE,
  SupportCaseType.QUALITY,
  SupportCaseType.PRICING_DISPUTE,
  SupportCaseType.CONDUCT,
  SupportCaseType.OTHER,
] as const;
export type ManagerOpenableCaseType = (typeof MANAGER_OPENABLE_CASE_TYPES)[number];
