/**
 * Bounds for the AI keys the admin sets (PO 23/12/2026). The admin config page refuses values
 * outside them, and the readers clamp to them as well, so a bad stored value can never stop
 * the booking flow: AI failing must never block a booking.
 */

/** ai.timeout_ms: what the code used before the key was wired (30 s, measured round trips 0.3 to 2.4 s). */
export const AI_TIMEOUT_DEFAULT_MS = 30000;
export const AI_TIMEOUT_MIN_MS = 5000;
/** Also the HTTP client's own timeout, so the admin's value is the one that applies. */
export const AI_TIMEOUT_MAX_MS = 60000;

/**
 * ai.rate_limit_per_user_per_hour. Before the key was wired there was no hourly cap, only the
 * per-minute ones (20 analyses, 30 questions); the default keeps that: a person typing never
 * comes near it, a script does. The admin can lower it.
 */
export const AI_HOURLY_DEFAULT = 1000;
export const AI_HOURLY_MIN = 10;
export const AI_HOURLY_MAX = 1000;
