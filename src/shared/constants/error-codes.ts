// src/shared/constants/error-codes.ts
// Error code catalog — P4.2 of BUILD-BRIEF v2.0
// Every error code used in the application must be defined here.
// Web must use these same codes for error handling.

export const ErrorCodes = {
  // Auth
  AUTH_INVALID_CREDENTIALS: 'AUTH_INVALID_CREDENTIALS',
  AUTH_ACCOUNT_SUSPENDED: 'AUTH_ACCOUNT_SUSPENDED',

  // RBAC
  RBAC_FORBIDDEN: 'RBAC_FORBIDDEN',
  OWNERSHIP_DENIED: 'OWNERSHIP_DENIED',

  // Matching
  SHORTLIST_LIMIT_EXCEEDED: 'SHORTLIST_LIMIT_EXCEEDED',
  PENDING_VISIT_LIMIT_REACHED: 'PENDING_VISIT_LIMIT_REACHED',
  /** More physical devices than one visit takes (PO 21/10/2026: three). */
  VISIT_GROUP_DEVICE_LIMIT: 'VISIT_GROUP_DEVICE_LIMIT',
  /** A feature switched off in system_configs. */
  FEATURE_DISABLED: 'FEATURE_DISABLED',
  INVITATION_EXPIRED: 'INVITATION_EXPIRED',
  INVITATION_ALREADY_TAKEN: 'INVITATION_ALREADY_TAKEN',

  // Order state
  ORDER_INVALID_TRANSITION: 'ORDER_INVALID_TRANSITION',
  EVIDENCE_REQUIRED_BEFORE: 'EVIDENCE_REQUIRED_BEFORE',
  EVIDENCE_REQUIRED_AFTER: 'EVIDENCE_REQUIRED_AFTER',
  PART_RECORD_INCOMPLETE: 'PART_RECORD_INCOMPLETE',
  PART_DECLARATION_LOCKED: 'PART_DECLARATION_LOCKED',
  LABOR_BELOW_SERVICE_MINIMUM: 'LABOR_BELOW_SERVICE_MINIMUM',

  // Check-in
  CHECKIN_OUT_OF_GEOFENCE: 'CHECKIN_OUT_OF_GEOFENCE',
  CHECKIN_LOW_ACCURACY: 'CHECKIN_LOW_ACCURACY',

  // Additional cost
  ADDITIONAL_COST_ALREADY_DECIDED: 'ADDITIONAL_COST_ALREADY_DECIDED',
  ADDITIONAL_COST_IMMUTABLE: 'ADDITIONAL_COST_IMMUTABLE',
  EXTRA_LABOR_OPTION_INVALID: 'EXTRA_LABOR_OPTION_INVALID',

  // W3 shipping safety cap (does not authorize financial execution)
  W3_SHIPPING_CAP_EXCEEDED: 'W3_SHIPPING_CAP_EXCEEDED',

  // Parts: no FixHome warehouse holds the approved parts (F3), so the approval is not kept
  PARTS_SOURCE_UNAVAILABLE: 'PARTS_SOURCE_UNAVAILABLE',

  // Warranty
  WARRANTY_CANNOT_SHORTEN: 'WARRANTY_CANNOT_SHORTEN',

  // Suspension
  BOOKING_SUSPENDED: 'BOOKING_SUSPENDED',
  PHONE_NOT_VERIFIED: 'PHONE_NOT_VERIFIED',
  WORK_SUSPENDED: 'WORK_SUSPENDED',
  TECHNICIAN_NOT_ELIGIBLE: 'TECHNICIAN_NOT_ELIGIBLE',

  // AI
  AI_UNAVAILABLE: 'AI_UNAVAILABLE',

  // Service & Rebook
  SERVICE_INACTIVE: 'SERVICE_INACTIVE',
  /** FINAL F05: the address lies in a paused service area; new repair orders are refused there. */
  SERVICE_AREA_PAUSED: 'SERVICE_AREA_PAUSED',
  /** FINAL F03: a check-in face cannot be approved without its check-in photo and the registered face it was compared with. */
  CHECKIN_FACE_EVIDENCE_INCOMPLETE: 'CHECKIN_FACE_EVIDENCE_INCOMPLETE',
  REBOOK_SOURCE_NOT_FOUND: 'REBOOK_SOURCE_NOT_FOUND',

  // Chat
  /** The order is completed and no warranty claim is open on it, so the chat is closed (PO 18/10/2026). */
  CONVERSATION_CLOSED: 'CONVERSATION_CLOSED',
  /** B7: this support case thread is read-only for the caller (case closed, unclaimed, another manager's, admin). */
  SUPPORT_CHAT_READ_ONLY: 'SUPPORT_CHAT_READ_ONLY',
  /** B7: the clientMessageId was already used by this sender on this thread with different text. */
  SUPPORT_CHAT_CLIENT_ID_REUSED: 'SUPPORT_CHAT_CLIENT_ID_REUSED',

  // Support case commands (SM R2 phase 2)
  /** expectedVersion is stale; nothing was written. Read again, never replay. */
  SUPPORT_CASE_VERSION_CHANGED: 'SUPPORT_CASE_VERSION_CHANGED',
  /** The manager no longer owns the case. */
  SUPPORT_CASE_NOT_OWNER: 'SUPPORT_CASE_NOT_OWNER',
  /** The case, order or proposal no longer allows this action; nothing was written. */
  SUPPORT_ACTION_UNAVAILABLE: 'SUPPORT_ACTION_UNAVAILABLE',
  /** The commandId was already used with different content. */
  SUPPORT_COMMAND_REUSED: 'SUPPORT_COMMAND_REUSED',
  /** N01: the customer or technician already has the most open general support cases allowed. */
  SUPPORT_OPEN_CASE_LIMIT: 'SUPPORT_OPEN_CASE_LIMIT',
  /** D3: the approved refund was refused by the refund rules; the proposal is now FAILED. */
  REFUND_EXECUTION_FAILED: 'REFUND_EXECUTION_FAILED',
  /** D3: the case, the invoice or the refunds of the order changed after the proposal; propose again. */
  REFUND_PROPOSAL_STALE: 'REFUND_PROPOSAL_STALE',
  /** PO 24/12/2026: money goes back only through a proposal an admin approves, never by closing the case. */
  REFUND_REQUIRES_APPROVAL: 'REFUND_REQUIRES_APPROVAL',
  /** D2: the price or scope changed after the service manager prepared the draft; nothing was created. */
  ASSISTED_DRAFT_QUOTE_CHANGED: 'ASSISTED_DRAFT_QUOTE_CHANGED',
  /** Phần A: the customer's risk override changed (one is already active, or none is left to revoke). */
  CUSTOMER_RISK_OVERRIDE_STATE_CHANGED: 'CUSTOMER_RISK_OVERRIDE_STATE_CHANGED',
  /** Phần A: a requestId already used for a different command. */
  CUSTOMER_RISK_REQUEST_REUSED: 'CUSTOMER_RISK_REQUEST_REUSED',

  // Technician cooperation (V3 C)
  /** technician.cooperation_exit_enabled is off: no new exit can start. */
  COOPERATION_EXIT_DISABLED: 'COOPERATION_EXIT_DISABLED',
  /** The exit preview expired or what it showed changed; preview again. */
  COOPERATION_PREVIEW_STALE: 'COOPERATION_PREVIEW_STALE',
  /** What the cancel preview showed (status, holder, points) changed before confirm; preview again. */
  CANCEL_PREVIEW_STALE: 'CANCEL_PREVIEW_STALE',
  /** The technician has already stopped cooperating. */
  COOPERATION_ALREADY_EXITED: 'COOPERATION_ALREADY_EXITED',
  /** A return request is already open for this exit, or there is no exit to return from. */
  COOPERATION_RETURN_OPEN: 'COOPERATION_RETURN_OPEN',
  /** The return request changed since it was read (expectedVersion) or is already decided. */
  COOPERATION_VERSION_CHANGED: 'COOPERATION_VERSION_CHANGED',
  /** The requestId/commandId was already used with different content. */
  COOPERATION_COMMAND_REUSED: 'COOPERATION_COMMAND_REUSED',
  /** A path that hands out new work met a technician who stopped cooperating. */
  TECHNICIAN_COOPERATION_EXITED: 'TECHNICIAN_COOPERATION_EXITED',

  // Media
  /** A video of the problem is longer than a minute (PO 18/10/2026). */
  VIDEO_TOO_LONG: 'VIDEO_TOO_LONG',

  // Generic
  PAYMENT_IDEMPOTENCY_CONFLICT: 'PAYMENT_IDEMPOTENCY_CONFLICT',
  PAYMENT_PROVIDER_UNAVAILABLE: 'PAYMENT_PROVIDER_UNAVAILABLE',
  PAYMENT_AMOUNT_MISMATCH: 'PAYMENT_AMOUNT_MISMATCH',
  CASH_SETTLEMENT_MISMATCH: 'CASH_SETTLEMENT_MISMATCH',
  VALIDATION_FAILED: 'VALIDATION_FAILED',
  CONFLICT: 'CONFLICT',
  /** The order still holds a voucher reservation, so a payment without that voucher is refused until it is released or expires. */
  VOUCHER_HOLD_ACTIVE: 'VOUCHER_HOLD_ACTIVE',
  // Inspection fee (INSPECTION-FEE-PROPOSAL bản 5)
  INSPECTION_FEE_CONSENT_REQUIRED: 'INSPECTION_FEE_CONSENT_REQUIRED',
  INSPECTION_FEE_POLICY_CHANGED: 'INSPECTION_FEE_POLICY_CHANGED',
  INSPECTION_FEE_ACK_REQUIRED: 'INSPECTION_FEE_ACK_REQUIRED',
  // Optional booking guarantee and quote disputes (PO 24/12/2026).
  GUARANTEE_NOT_OFFERED: 'GUARANTEE_NOT_OFFERED',
  GUARANTEE_POLICY_CHANGED: 'GUARANTEE_POLICY_CHANGED',
  GUARANTEE_INSUFFICIENT_BALANCE: 'GUARANTEE_INSUFFICIENT_BALANCE',
  GUARANTEE_DECISION_REQUIRED: 'GUARANTEE_DECISION_REQUIRED',
  QUOTATION_UNDER_REVIEW: 'QUOTATION_UNDER_REVIEW',
  VOUCHER_NOT_APPLICABLE_INSPECTION_FEE: 'VOUCHER_NOT_APPLICABLE_INSPECTION_FEE',
  NOT_FOUND: 'NOT_FOUND',
  INTERNAL_SERVER_ERROR: 'INTERNAL_SERVER_ERROR',
} as const;

export type ErrorCode = (typeof ErrorCodes)[keyof typeof ErrorCodes];

/**
 * Map of error codes to their default HTTP status codes.
 * Used by the global exception filter for consistent status mapping.
 */
export const ErrorCodeHttpStatus: Record<string, number> = {
  [ErrorCodes.AUTH_INVALID_CREDENTIALS]: 401,
  [ErrorCodes.AUTH_ACCOUNT_SUSPENDED]: 403,
  [ErrorCodes.RBAC_FORBIDDEN]: 403,
  [ErrorCodes.OWNERSHIP_DENIED]: 404, // 404 not 403, to avoid revealing existence (P5.3)
  [ErrorCodes.SHORTLIST_LIMIT_EXCEEDED]: 422,
  [ErrorCodes.PENDING_VISIT_LIMIT_REACHED]: 409,
  [ErrorCodes.VISIT_GROUP_DEVICE_LIMIT]: 422,
  [ErrorCodes.FEATURE_DISABLED]: 403,
  [ErrorCodes.INVITATION_EXPIRED]: 409,
  [ErrorCodes.INVITATION_ALREADY_TAKEN]: 409,
  [ErrorCodes.ORDER_INVALID_TRANSITION]: 409,
  [ErrorCodes.EVIDENCE_REQUIRED_BEFORE]: 409,
  [ErrorCodes.EVIDENCE_REQUIRED_AFTER]: 409,
  [ErrorCodes.PART_RECORD_INCOMPLETE]: 409,
  [ErrorCodes.SUPPORT_CHAT_READ_ONLY]: 403,
  [ErrorCodes.SUPPORT_CHAT_CLIENT_ID_REUSED]: 409,
  [ErrorCodes.SUPPORT_CASE_VERSION_CHANGED]: 409,
  [ErrorCodes.SUPPORT_CASE_NOT_OWNER]: 409,
  [ErrorCodes.SUPPORT_ACTION_UNAVAILABLE]: 409,
  [ErrorCodes.SUPPORT_COMMAND_REUSED]: 409,
  [ErrorCodes.SUPPORT_OPEN_CASE_LIMIT]: 409,
  [ErrorCodes.REFUND_EXECUTION_FAILED]: 409,
  [ErrorCodes.REFUND_PROPOSAL_STALE]: 409,
  [ErrorCodes.REFUND_REQUIRES_APPROVAL]: 409,
  [ErrorCodes.ASSISTED_DRAFT_QUOTE_CHANGED]: 409,
  [ErrorCodes.CUSTOMER_RISK_OVERRIDE_STATE_CHANGED]: 409,
  [ErrorCodes.CUSTOMER_RISK_REQUEST_REUSED]: 409,
  [ErrorCodes.COOPERATION_EXIT_DISABLED]: 409,
  [ErrorCodes.COOPERATION_PREVIEW_STALE]: 409,
  [ErrorCodes.CANCEL_PREVIEW_STALE]: 409,
  [ErrorCodes.COOPERATION_ALREADY_EXITED]: 409,
  [ErrorCodes.COOPERATION_RETURN_OPEN]: 409,
  [ErrorCodes.COOPERATION_VERSION_CHANGED]: 409,
  [ErrorCodes.COOPERATION_COMMAND_REUSED]: 409,
  [ErrorCodes.TECHNICIAN_COOPERATION_EXITED]: 409,
  [ErrorCodes.PART_DECLARATION_LOCKED]: 409,
  [ErrorCodes.LABOR_BELOW_SERVICE_MINIMUM]: 422,
  [ErrorCodes.CHECKIN_OUT_OF_GEOFENCE]: 422,
  [ErrorCodes.CHECKIN_LOW_ACCURACY]: 422,
  [ErrorCodes.ADDITIONAL_COST_ALREADY_DECIDED]: 409,
  [ErrorCodes.ADDITIONAL_COST_IMMUTABLE]: 409,
  [ErrorCodes.EXTRA_LABOR_OPTION_INVALID]: 422,
  [ErrorCodes.W3_SHIPPING_CAP_EXCEEDED]: 409,
  [ErrorCodes.PARTS_SOURCE_UNAVAILABLE]: 409,
  [ErrorCodes.WARRANTY_CANNOT_SHORTEN]: 409,
  [ErrorCodes.BOOKING_SUSPENDED]: 403,
  [ErrorCodes.SERVICE_AREA_PAUSED]: 422,
  [ErrorCodes.CHECKIN_FACE_EVIDENCE_INCOMPLETE]: 409,
  [ErrorCodes.PHONE_NOT_VERIFIED]: 403,
  [ErrorCodes.WORK_SUSPENDED]: 403,
  [ErrorCodes.TECHNICIAN_NOT_ELIGIBLE]: 409,
  [ErrorCodes.PAYMENT_IDEMPOTENCY_CONFLICT]: 409,
  [ErrorCodes.PAYMENT_PROVIDER_UNAVAILABLE]: 503,
  [ErrorCodes.PAYMENT_AMOUNT_MISMATCH]: 409,
  [ErrorCodes.CASH_SETTLEMENT_MISMATCH]: 409,
  [ErrorCodes.AI_UNAVAILABLE]: 503,
  [ErrorCodes.CONVERSATION_CLOSED]: 409,
  [ErrorCodes.VIDEO_TOO_LONG]: 422,
  [ErrorCodes.VALIDATION_FAILED]: 422,
  [ErrorCodes.CONFLICT]: 409,
  [ErrorCodes.VOUCHER_HOLD_ACTIVE]: 409,
  [ErrorCodes.INSPECTION_FEE_CONSENT_REQUIRED]: 422,
  [ErrorCodes.INSPECTION_FEE_POLICY_CHANGED]: 409,
  [ErrorCodes.INSPECTION_FEE_ACK_REQUIRED]: 422,
  [ErrorCodes.GUARANTEE_NOT_OFFERED]: 409,
  [ErrorCodes.GUARANTEE_POLICY_CHANGED]: 409,
  [ErrorCodes.GUARANTEE_INSUFFICIENT_BALANCE]: 422,
  [ErrorCodes.GUARANTEE_DECISION_REQUIRED]: 409,
  [ErrorCodes.QUOTATION_UNDER_REVIEW]: 409,
  [ErrorCodes.VOUCHER_NOT_APPLICABLE_INSPECTION_FEE]: 422,
  [ErrorCodes.NOT_FOUND]: 404,
  [ErrorCodes.INTERNAL_SERVER_ERROR]: 500,
};
