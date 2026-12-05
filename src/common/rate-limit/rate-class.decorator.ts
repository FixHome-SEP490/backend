import { SetMetadata } from '@nestjs/common';
import type { RateClass } from '../../modules/security/security-monitor';

export const RATE_CLASS_KEY = 'fixhome:rate-class';
export const SKIP_GLOBAL_LIMIT_KEY = 'fixhome:skip-global-limit';

/**
 * Put a route in a stricter group than its HTTP method gives it. `heavy` is for
 * searching, sorting and picking technicians: each call is an expensive query,
 * and doing it over and over is what a scraper or a stuck page does.
 */
export const RateClassOf = (rateClass: RateClass) => SetMetadata(RATE_CLASS_KEY, rateClass);

/**
 * Not counted by the global limit: called by machines (health checks, VNPay,
 * Google), or a video stream whose player asks for many byte ranges.
 */
export const SkipGlobalLimit = () => SetMetadata(SKIP_GLOBAL_LIMIT_KEY, true);
