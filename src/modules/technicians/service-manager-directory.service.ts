import { BadRequestException, HttpException, Injectable, Logger, NotFoundException, Optional, ServiceUnavailableException } from '@nestjs/common';
import { DataSource, SelectQueryBuilder } from 'typeorm';
import { BusinessException } from '../../common/exceptions/business.exception';
import { ErrorCodes } from '../../shared/constants';
import { AccountStatus, BookingStatus, OnboardingStatus, Role, ServiceOrderStatus, VerificationStatus } from '../../shared/enums';
import { phoneSearchDigits } from '../../shared/utils/list-search';
import { AuditLogService } from '../audit-log/audit-log.service';
import { canonicalLookupPhone, rawStoredPhoneForms } from '../service-orders/order-phone-lookup';
import { VN_FROM, VN_TO, foldVietnamese } from './admin-technicians.service';
import { User } from '../users/entities/user.entity';
import { TechnicianProfile } from './entities/technician-profile.entity';
import { availabilityNow, type WeeklySlot } from './availability-now';
import { effectivePermissions } from '../rbac/rbac.service';
import { currentAttemptVisits } from '../technician-office-visits/review-attempt';
import { deriveReviewStage } from '../technician-office-visits/office-visit-rules';
import { OfficeVisitStatus } from '../technician-office-visits/entities/office-visit.entity';
import { displayRating } from './technician-earnings';
import { customerHighRiskAfterOverride } from '../customer-risk/customer-risk';
import { technicianQuoteStats } from '../quote-report/quote-report.service';
import {
  CustomerDirectoryCountsQueryDto,
  CustomerDirectorySort,
  CustomerDirectoryQueryDto,
  DirectoryAvailability,
  DirectoryContactLookupDto,
  DirectoryIdentityStatus,
  TechnicianDirectoryCountsQueryDto,
  TechnicianDirectoryQueryDto,
  TechnicianDirectorySort,
  TechnicianScheduleQueryDto,
} from './dto/service-manager-directory.dto';

const FRESH_PERMISSION_CODES = [
  'user:read_all',
  'order:read_related',
  'booking:read_all',
  'support:read_all',
  'strike:read_all',
  'technician:verify',
  'customer_risk:read',
  'quote_report:read',
] as const;
const ACTIVE_ORDER_STATUSES = [ServiceOrderStatus.ACCEPTED, ServiceOrderStatus.EN_ROUTE, ServiceOrderStatus.UNDER_REPAIR];
const ACTIVE_BOOKING_STATUSES = [BookingStatus.SUBMITTED, BookingStatus.MATCHING];
const AVAILABILITY_STATES: DirectoryAvailability[] = ['receiving', 'paused', 'off_hours', 'time_off', 'no_schedule'];
const IDENTITY_STATUSES: DirectoryIdentityStatus[] = ['verified', 'pending', 'rejected', 'none'];
/** The customer's latest identity check; none when there never was one. */
const CUSTOMER_IDENTITY_SQL = `COALESCE((SELECT cv.status FROM customer_verifications cv WHERE cv.customer_id = u.id ORDER BY cv.submitted_at DESC, cv.created_at DESC, cv.id DESC LIMIT 1), 'none')`;
const UUID_PREFIX = /^[0-9a-f-]{6,36}$/i;
const VN_OFFSET_MS = 7 * 60 * 60_000;

type DbRow = Record<string, unknown>;
type DirectorySections = {
  orders: boolean;
  bookings: boolean;
  support: boolean;
  warranty: boolean;
  reputation: boolean;
  kyc: boolean;
};
// Phần A: `risk` gates the customer list's highRisk column (customer_risk:read); absent in older test doubles.
// Phần B: `quotes` gates the technician drawer's quoteStats30d (quote_report:read).
type DirectoryAccess = DirectorySections & { role: string; risk?: boolean; quotes?: boolean };
type TechListRow = DbRow & {
  id: string;
  profileId: string | null;
  fullName: string;
  email: string | null;
  phoneNumber: string | null;
  accountStatus: AccountStatus;
  isActive: boolean;
  reputationPoints: number | string;
  createdAt: Date | string;
  verificationStatus: string | null;
  onboardingStatus: string | null;
  identityVerifiedAt: Date | string | null;
  reviewMode: string | null;
  reviewAttemptId: string | null;
  profileRejectionReason: string | null;
  isAvailable: boolean | null;
  workSuspendedUntil: Date | string | null;
  newJobBannedUntil: Date | string | null;
  averageRating: number | string | null;
  ratingCount: number | string | null;
  reliabilityScore: number | string | null;
  yearsExperience: number | string | null;
  serviceRadiusKm: number | string | null;
  priorityBoostUntil: Date | string | null;
};
type CustomerListRow = DbRow & {
  id: string;
  fullName: string;
  email: string | null;
  phoneNumber: string | null;
  accountStatus: AccountStatus;
  bookingSuspendedUntil: Date | string | null;
  reputationPoints: number | string;
  createdAt: Date | string;
};
type ScheduleRow = { profileId: string; dayOfWeek: number | string; startTime: string; endTime: string };
type TimeOffRow = { id: string; profileId: string; startAt: Date | string; endAt: Date | string };
type OfficeVisitRow = {
  id: string;
  technicianId: string;
  reviewAttemptId: string | null;
  status: string;
  scheduledAt: Date | string;
  officeName: string;
};
type CurrentVisitFacts = DbRow & {
  id: string;
  hasScheduledVisit: boolean;
  hasAttendedVisit: boolean;
  nextVisitId: string | null;
  nextVisitStatus: string | null;
  nextVisitAt: Date | string | null;
  nextVisitOfficeName: string | null;
};

function numberOr(value: unknown, fallback = 0): number {
  const result = Number(value);
  return Number.isFinite(result) ? result : fallback;
}

function nullableNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const result = Number(value);
  return Number.isFinite(result) ? result : null;
}

function nullableString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null;
}

function iso(value: unknown): string | null {
  if (value === null || value === undefined || value === '') return null;
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/** Also used by GET /users for a service manager (D4 B1). */
export function maskPhone(value: string | null): string | null {
  if (!value) return null;
  const digits = value.replace(/\D/g, '');
  if (!digits) return null;
  if (digits.length >= 10) return `${digits.slice(0, 3)}${'•'.repeat(Math.max(1, digits.length - 6))}${digits.slice(-3)}`;
  if (digits.length > 4) return `••••${digits.slice(-4)}`;
  return '••••';
}

export function maskEmail(value: string | null): string | null {
  if (!value) return null;
  const at = value.lastIndexOf('@');
  if (at <= 0 || at === value.length - 1) return null;
  return `${value.slice(0, 1)}***${value.slice(at)}`;
}

function identityStatus(value: unknown): DirectoryIdentityStatus {
  return value === 'verified' || value === 'pending' || value === 'rejected' ? value : 'none';
}

function dateOnlyAtVietnam(now: Date): string {
  const vn = new Date(now.getTime() + VN_OFFSET_MS);
  return `${vn.getUTCFullYear().toString().padStart(4, '0')}-${(vn.getUTCMonth() + 1).toString().padStart(2, '0')}-${vn.getUTCDate().toString().padStart(2, '0')}`;
}

export interface VietnamDateBounds {
  fromDate: string;
  toDateExclusive: string;
  from: Date;
  toExclusive: Date;
}

/** Strict calendar parsing: Date.UTC alone normalizes overflow such as February 31. */
export function vietnamDateBounds(fromDate: string | undefined, days: number | undefined, now = new Date()): VietnamDateBounds {
  const normalizedDate = fromDate ?? dateOnlyAtVietnam(now);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(normalizedDate)) {
    throw new BadRequestException('fromDate must be a valid YYYY-MM-DD Vietnam calendar date');
  }
  const [year, month, day] = normalizedDate.split('-').map(Number);
  const calendar = new Date(0);
  calendar.setUTCHours(0, 0, 0, 0);
  calendar.setUTCFullYear(year, month - 1, day);
  if (calendar.getUTCFullYear() !== year || calendar.getUTCMonth() !== month - 1 || calendar.getUTCDate() !== day) {
    throw new BadRequestException('fromDate must be a valid YYYY-MM-DD Vietnam calendar date');
  }
  const count = days ?? 7;
  if (!Number.isInteger(count) || count < 1 || count > 14) {
    throw new BadRequestException('days must be between 1 and 14');
  }
  const endCalendar = new Date(calendar);
  endCalendar.setUTCDate(endCalendar.getUTCDate() + count);
  if (endCalendar.getUTCFullYear() > 9999) throw new BadRequestException('Date range is out of bounds');
  const toDateExclusive = `${endCalendar.getUTCFullYear().toString().padStart(4, '0')}-${(endCalendar.getUTCMonth() + 1).toString().padStart(2, '0')}-${endCalendar.getUTCDate().toString().padStart(2, '0')}`;
  return {
    fromDate: normalizedDate,
    toDateExclusive,
    from: new Date(calendar.getTime() - VN_OFFSET_MS),
    toExclusive: new Date(endCalendar.getTime() - VN_OFFSET_MS),
  };
}

export const SM_DIRECTORY_CONTACT_LOOKUP_ACTION = 'SM_DIRECTORY_CONTACT_LOOKUP';
export type ContactLookupTarget = 'technician' | 'customer';
export type ContactLookupMatch = { method: 'phone'; phones: string[] } | { method: 'email'; email: string };

/**
 * L07(b) B6: exactly one of phone or email, matched whole. A phone is any written form of one Vietnamese number and is
 * compared with the raw values it may be stored as; an email is compared lower-cased and trimmed, as it is stored.
 */
export function contactLookupMatch(input: { phone?: unknown; email?: unknown }): ContactLookupMatch {
  const hasPhone = typeof input.phone === 'string' && input.phone.trim() !== '';
  const hasEmail = typeof input.email === 'string' && input.email.trim() !== '';
  if (hasPhone === hasEmail) throw new BadRequestException('Nhập đúng một trong hai: số điện thoại hoặc email.');
  if (hasPhone) {
    const canonical = canonicalLookupPhone(input.phone);
    if (!canonical) throw new BadRequestException('Nhập đủ một số điện thoại Việt Nam.');
    return { method: 'phone', phones: rawStoredPhoneForms(canonical) };
  }
  return { method: 'email', email: String(input.email).trim().toLowerCase() };
}

/**
 * L07(a): the order or booking a support case belongs to. The free-text reason is never read; the order and booking
 * rows are joined so the mapper can tell a real parent from a dangling reference without guessing.
 */
const supportRefSql = (owner: 'technician_id' | 'customer_id') => `SELECT sc.id, sc.status::text AS status,
    sc.case_type::text AS type, sc.created_at AS "createdAt", sc.reason_code AS "reasonCode", sc.resolution_code AS "resolutionCode",
    sc.service_order_id AS "serviceOrderId", so.id AS "orderFound", so.code AS "orderCode", so.status::text AS "orderStatus",
    so.created_at AS "orderCreatedAt", COALESCE(ob.service_name_snapshot, os.name) AS "orderServiceName",
    sc.booking_id AS "bookingId", bb.id AS "bookingFound", bb.status::text AS "bookingStatus", bb.created_at AS "bookingCreatedAt",
    COALESCE(bb.service_name_snapshot, bs.name) AS "bookingServiceName"
  FROM support_cases sc
  LEFT JOIN service_orders so ON so.id = sc.service_order_id
  LEFT JOIN bookings ob ON ob.id = so.booking_id LEFT JOIN services os ON os.id = ob.service_id
  LEFT JOIN bookings bb ON bb.id = sc.booking_id LEFT JOIN services bs ON bs.id = bb.service_id
  WHERE sc.${owner} = $1 ORDER BY sc.created_at DESC, sc.id DESC LIMIT 10`;

/** L07(a): a warranty claim always belongs to one order (warranty_claims.service_order_id is NOT NULL). */
const WARRANTY_PARENT_SELECT = `wc.service_order_id AS "serviceOrderId", so.id AS "orderFound", so.code AS "orderCode",
    so.status::text AS "orderStatus", so.created_at AS "orderCreatedAt", COALESCE(ob.service_name_snapshot, os.name) AS "orderServiceName"`;
const WARRANTY_PARENT_JOINS = `LEFT JOIN service_orders so ON so.id = wc.service_order_id
    LEFT JOIN bookings ob ON ob.id = so.booking_id LEFT JOIN services os ON os.id = ob.service_id`;

export type ParentContextKind = 'order' | 'booking' | 'general' | 'restricted';
export interface ParentContext {
  kind: ParentContextKind;
  order: { id: string; code: string | null; status: string | null; serviceName: string | null; createdAt: string | null } | null;
  booking: { id: string; status: string | null; serviceName: string | null; createdAt: string | null } | null;
  /** The reference is set but the row is gone: shown as such, never given an invented code. */
  orderMissing: boolean;
  bookingMissing: boolean;
}

/**
 * F4 (DECISIONS_R4): the order is the parent when set, else the booking. 'general' only when both references are null;
 * 'restricted' when there is a parent the viewer may not read, so nothing about it is returned.
 */
export function parentContext(row: DbRow, sections: Pick<DirectorySections, 'orders' | 'bookings'>): ParentContext {
  const orderId = nullableString(row.serviceOrderId);
  const bookingId = nullableString(row.bookingId);
  const none = { order: null, booking: null, orderMissing: false, bookingMissing: false };
  if (!orderId && !bookingId) return { kind: 'general', ...none };
  const kind: ParentContextKind = orderId ? 'order' : 'booking';
  if (kind === 'order' ? !sections.orders : !sections.bookings) return { kind: 'restricted', ...none };
  const booking = bookingId && sections.bookings ? {
    id: bookingId,
    status: nullableString(row.bookingStatus),
    serviceName: nullableString(row.bookingServiceName),
    createdAt: iso(row.bookingCreatedAt),
  } : null;
  return {
    kind,
    order: orderId ? {
      id: orderId,
      code: nullableString(row.orderCode),
      status: nullableString(row.orderStatus),
      serviceName: nullableString(row.orderServiceName),
      createdAt: iso(row.orderCreatedAt),
    } : null,
    booking,
    orderMissing: !!orderId && !row.orderFound,
    bookingMissing: !!booking && !row.bookingFound,
  };
}

@Injectable()
export class ServiceManagerDirectoryService {
  private readonly logger = new Logger(ServiceManagerDirectoryService.name);

  constructor(
    private readonly dataSource: DataSource,
    @Optional() private readonly auditLogService?: AuditLogService,
  ) {}

  private async query<T extends DbRow = DbRow>(sql: string, params: unknown[] = []): Promise<T[]> {
    try {
      return (await this.dataSource.query(sql, params)) as T[];
    } catch {
      this.logger.warn('Service Manager directory read failed');
      throw new ServiceUnavailableException('Unable to read the operational directory');
    }
  }

  /** L07 review 3: a query-builder read that fails is the same 503 as this.query(), never a bare 500. */
  private async readOrUnavailable<T>(read: () => Promise<T>): Promise<T> {
    try {
      return await read();
    } catch (error) {
      if (error instanceof HttpException) throw error;
      this.logger.warn('Service Manager directory read failed');
      throw new ServiceUnavailableException('Unable to read the operational directory');
    }
  }

  private async currentAccess(actorId: string): Promise<DirectoryAccess> {
    let row: DbRow | undefined;
    try {
      const rows = (await this.dataSource.query(
        `SELECT u.role::text AS role,
                u.is_active AS "isActive",
                u.status::text AS status,
                COALESCE(array_agg(DISTINCT p.code::text) FILTER (WHERE p.code IS NOT NULL), ARRAY[]::text[]) AS permissions,
                us.permission_overrides AS "permissionOverrides"
           FROM users u
           LEFT JOIN roles r ON r.code = u.role::text
           LEFT JOIN role_permissions rp ON rp.role_id = r.id
           LEFT JOIN permissions p ON p.id = rp.permission_id AND p.code = ANY($2::text[])
           LEFT JOIN user_scopes us ON us.user_id = u.id
          WHERE u.id = $1::uuid
            AND u.role::text = ANY($3::text[])
            AND u.is_active IS TRUE
            AND u.status::text = $4
          GROUP BY u.id, u.role, u.is_active, u.status, us.permission_overrides`,
        [actorId, [...FRESH_PERMISSION_CODES], [Role.SERVICE_MANAGER, Role.ADMIN], AccountStatus.ACTIVE],
      )) as DbRow[];
      row = rows[0];
    } catch {
      this.logger.warn('Service Manager directory authorization could not be verified');
      throw new ServiceUnavailableException('Unable to verify directory authorization');
    }

    if (!row || ![Role.SERVICE_MANAGER, Role.ADMIN].includes(String(row.role) as Role) ||
        row.isActive !== true || row.status !== AccountStatus.ACTIVE) {
      throw new BusinessException(ErrorCodes.RBAC_FORBIDDEN, 'Bạn không có quyền xem danh bạ vận hành.');
    }
    const permissionCodes = new Set(Array.isArray(row.permissions) ? row.permissions.map(String) : []);
    let overrides = row.permissionOverrides as Record<string, boolean> | null;
    if (typeof overrides === 'string') {
      try { overrides = JSON.parse(overrides) as Record<string, boolean>; } catch { overrides = null; }
    }
    const permissions = effectivePermissions(String(row.role), permissionCodes, overrides);
    if (!permissions.has('user:read_all')) {
      throw new BusinessException(ErrorCodes.RBAC_FORBIDDEN, 'Bạn không có quyền xem danh bạ vận hành.');
    }
    const support = permissions.has('support:read_all');
    return {
      role: String(row.role),
      orders: permissions.has('order:read_related'),
      bookings: permissions.has('booking:read_all'),
      support,
      warranty: support,
      reputation: permissions.has('strike:read_all'),
      kyc: permissions.has('technician:verify'),
      risk: permissions.has('customer_risk:read'),
      quotes: permissions.has('quote_report:read'),
    };
  }

  private async finalAccess(actorId: string, initial: DirectoryAccess): Promise<DirectorySections> {
    const latest = await this.currentAccess(actorId);
    if (initial.role !== latest.role) {
      throw new BusinessException(ErrorCodes.RBAC_FORBIDDEN, 'Your role changed while this directory request was in progress.');
    }
    return {
      orders: initial.orders && latest.orders,
      bookings: initial.bookings && latest.bookings,
      support: initial.support && latest.support,
      warranty: initial.warranty && latest.warranty,
      reputation: initial.reputation && latest.reputation,
      kyc: initial.kyc && latest.kyc,
    };
  }

  private requireOrdersPermission(access: DirectorySections): void {
    if (!access.orders) {
      throw new BusinessException(ErrorCodes.RBAC_FORBIDDEN, 'Bạn không có quyền xem đơn vận hành.');
    }
  }

  private restrictTechnicianSectionFields<T extends DbRow>(row: T, access: DirectorySections): T {
    const profileStatus = row.profileStatus && typeof row.profileStatus === 'object'
      ? row.profileStatus as DbRow
      : {};
    return {
      ...row,
      profileStatus: { ...profileStatus, reviewStage: access.kyc ? profileStatus.reviewStage ?? null : null },
      currentOrder: access.orders ? row.currentOrder ?? null : null,
      completedOrdersCount: access.orders ? row.completedOrdersCount ?? null : null,
      nextOfficeVisit: access.kyc ? row.nextOfficeVisit ?? null : null,
      ...(Object.prototype.hasOwnProperty.call(row, 'officeVisits')
        ? { officeVisits: access.kyc ? row.officeVisits ?? null : null }
        : {}),
    } as T;
  }

  private technicianQuery(search?: string): SelectQueryBuilder<User> {
    const qb = this.dataSource.getRepository(User)
      .createQueryBuilder('u')
      .leftJoin(TechnicianProfile, 'tp', 'tp.user_id = u.id')
      .where('u.role = :technicianRole', { technicianRole: Role.TECHNICIAN });
    this.addDirectorySearch(qb, search, 'KTV');
    return qb;
  }

  private customerQuery(search?: string): SelectQueryBuilder<User> {
    const qb = this.dataSource.getRepository(User)
      .createQueryBuilder('u')
      .where('u.role = :customerRole', { customerRole: Role.CUSTOMER });
    this.addDirectorySearch(qb, search, 'KH');
    return qb;
  }

  private addDirectorySearch(qb: SelectQueryBuilder<User>, search: string | undefined, displayCode: 'KTV' | 'KH'): void {
    // Match the shared search helper's control-character stripping, Vietnamese folding, phone normalization, and wildcard escaping.
    // eslint-disable-next-line no-control-regex
    const text = (search ?? '').replace(/[\u0000-\u001F\u007F]/g, '').trim();
    const folded = foldVietnamese(text);
    if (!folded) return;

    const escaped = folded.replace(/[\\%_]/g, (character) => `\\${character}`);
    const clauses = [
      `translate(lower(COALESCE(u.full_name, '')), :directoryVnFrom, :directoryVnTo) LIKE :directoryFolded ESCAPE '\\'`,
    ];
    const params: Record<string, unknown> = {
      directoryVnFrom: VN_FROM,
      directoryVnTo: VN_TO,
      directoryFolded: `%${escaped}%`,
    };
    const phoneDigits = phoneSearchDigits(text);
    if (phoneDigits) {
      clauses.push(`regexp_replace(COALESCE(u.phone_number, ''), '[^0-9]', '', 'g') LIKE :directoryPhoneDigits`);
      params.directoryPhoneDigits = `%${phoneDigits}%`;
    }
    if (UUID_PREFIX.test(text)) {
      clauses.push('u.id::text LIKE :directoryIdPrefix');
      params.directoryIdPrefix = `${text.toLowerCase()}%`;
    }
    const codeMatch = new RegExp(`^${displayCode}-([0-9a-f]{8})$`, 'i').exec(text);
    if (codeMatch) {
      clauses.push('u.id::text LIKE :directoryDisplayCodePrefix');
      params.directoryDisplayCodePrefix = `${codeMatch[1].toLowerCase()}%`;
    }
    qb.andWhere(`(${clauses.join(' OR ')})`, params);
  }

  /** One condition per state, for the filter and the cards alike; the values are bound by availabilityParams. */
  private availabilitySql(availability: DirectoryAvailability): string {
    const localNow = `(CAST(:directoryNow AS timestamptz) AT TIME ZONE 'Asia/Ho_Chi_Minh')`;
    const state = `CASE
      WHEN EXISTS (SELECT 1 FROM technician_time_off tto WHERE tto.technician_id = tp.id AND tto.start_at <= CAST(:directoryNow AS timestamptz) AND tto.end_at > CAST(:directoryNow AS timestamptz)) THEN 'time_off'
      WHEN NOT EXISTS (SELECT 1 FROM technician_schedules ts WHERE ts.technician_id = tp.id) THEN 'no_schedule'
      WHEN tp.is_available IS NOT TRUE
        OR tp.onboarding_status::text IS DISTINCT FROM :availabilityOnboardingApproval THEN 'paused'
      WHEN EXISTS (SELECT 1 FROM technician_schedules ts WHERE ts.technician_id = tp.id
        AND ts.day_of_week = EXTRACT(DOW FROM ${localNow})::int
        AND ts.start_time::time <= ${localNow}::time AND ts.end_time::time > ${localNow}::time) THEN 'receiving'
      ELSE 'off_hours' END`;
    if (availability !== 'receiving') return `${state} = '${availability}'`;
    return `${state} = 'receiving' AND u.status::text = :availabilityAccountStatus
        AND u.is_active IS TRUE
        AND tp.verification_status::text = :availabilityVerificationStatus
        AND (tp.work_suspended_until IS NULL OR tp.work_suspended_until <= CAST(:directoryNow AS timestamptz))`;
  }

  private availabilityParams(now: Date): Record<string, unknown> {
    return { directoryNow: now, availabilityOnboardingApproval: OnboardingStatus.APPROVED,
      availabilityAccountStatus: AccountStatus.ACTIVE, availabilityVerificationStatus: VerificationStatus.VERIFIED };
  }

  private addTechnicianFilters(qb: SelectQueryBuilder<User>, query: TechnicianDirectoryCountsQueryDto, now: Date): SelectQueryBuilder<User> {
    if (query.verificationStatus) qb.andWhere('tp.verification_status::text = :verificationStatus', { verificationStatus: query.verificationStatus });
    if (query.serviceCode) {
      qb.andWhere(`EXISTS (SELECT 1 FROM technician_skills ts JOIN services s ON s.id = ts.service_id
        WHERE ts.technician_id = tp.id AND ts.is_active IS TRUE AND lower(s.code) = lower(:serviceCode))`, { serviceCode: query.serviceCode });
    }
    if (query.provinceCode) {
      qb.andWhere('EXISTS (SELECT 1 FROM technician_service_areas tsa WHERE tsa.technician_id = tp.id AND tsa.province_code = :provinceCode)', { provinceCode: query.provinceCode });
    }
    if (query.availability) qb.andWhere(`(${this.availabilitySql(query.availability)})`, this.availabilityParams(now));
    return qb;
  }

  private addCustomerFilters(qb: SelectQueryBuilder<User>, query: CustomerDirectoryCountsQueryDto): SelectQueryBuilder<User> {
    if (query.status) qb.andWhere('u.status = :customerStatus', { customerStatus: query.status });
    if (query.identityStatus) qb.andWhere(`${CUSTOMER_IDENTITY_SQL} = :customerIdentityStatus`, { customerIdentityStatus: query.identityStatus });
    return qb;
  }

  /** `all` and one number per card, over the whole filtered set. */
  private async cardCounts<K extends string>(qb: SelectQueryBuilder<User>, cards: ReadonlyArray<readonly [K, string]>, params: Record<string, unknown> = {}):
  Promise<Record<'all' | K, number>> {
    qb.select('COUNT(DISTINCT u.id)', 'all');
    for (const [key, condition] of cards) qb.addSelect(`COUNT(DISTINCT u.id) FILTER (WHERE ${condition})`, key);
    const row = await this.readOrUnavailable(() => qb.setParameters(params).getRawOne<Record<string, string | number>>());
    return Object.fromEntries(['all', ...cards.map(([key]) => key)].map((key) => [key, numberOr(row?.[key])])) as Record<'all' | K, number>;
  }

  /**
   * FH-10: the cards above the technician list, over every page. A group follows the search and the other filters but not
   * its own, so each card says how many rows clicking it shows.
   */
  async technicianCounts(actorId: string, query: TechnicianDirectoryCountsQueryDto) {
    const access = await this.currentAccess(actorId);
    const now = new Date();
    const group = (without: 'availability' | 'verificationStatus') =>
      this.addTechnicianFilters(this.technicianQuery(query.search), { ...query, [without]: undefined }, now);
    const [availability, verificationStatus] = await Promise.all([
      this.cardCounts(group('availability'), AVAILABILITY_STATES.map((state) => [state, this.availabilitySql(state)] as const), this.availabilityParams(now)),
      this.cardCounts(group('verificationStatus'), Object.values(VerificationStatus).map((status) => [status, `tp.verification_status::text = '${status}'`] as const)),
    ]);
    await this.finalAccess(actorId, access);
    return { data: { availability, verificationStatus } };
  }

  /** The same for customers; `identityStatus` is null for an account that may not filter by it. */
  async customerCounts(actorId: string, query: CustomerDirectoryCountsQueryDto) {
    const access = await this.currentAccess(actorId);
    if (query.identityStatus) this.requireKycPermission(access);
    const group = (without: 'status' | 'identityStatus') => this.addCustomerFilters(this.customerQuery(query.search), { ...query, [without]: undefined });
    const [status, identity] = await Promise.all([
      this.cardCounts(group('status'), Object.values(AccountStatus).map((value) => [value, `u.status::text = '${value}'`] as const)),
      access.kyc ? this.cardCounts(group('identityStatus'), IDENTITY_STATUSES.map((value) => [value, `${CUSTOMER_IDENTITY_SQL} = '${value}'`] as const)) : null,
    ]);
    const sections = await this.finalAccess(actorId, access);
    if (query.identityStatus) this.requireKycPermission(sections);
    return { data: { status, identityStatus: sections.kyc ? identity : null } };
  }

  private requireKycPermission(access: DirectorySections): void {
    if (!access.kyc) throw new BusinessException(ErrorCodes.RBAC_FORBIDDEN, 'Bạn không có quyền lọc theo trạng thái định danh.');
  }

  async listTechnicians(actorId: string, query: TechnicianDirectoryQueryDto) {
    const access = await this.currentAccess(actorId);
    if (query.sort === 'orders_desc') this.requireOrdersPermission(access);
    const now = new Date();
    const page = query.page ?? 1;
    const pageSize = query.pageSize ?? 20;
    const qb = this.addTechnicianFilters(this.technicianQuery(query.search), query, now);
    const { data, total } = await this.technicianPage(qb, access, now, query.sort ?? 'name_asc', page, pageSize);
    const sections = await this.finalAccess(actorId, access);
    if (query.sort === 'orders_desc') this.requireOrdersPermission(sections);
    const safeData = data.map((row) => this.restrictTechnicianSectionFields(row as unknown as DbRow, sections));
    return { data: safeData, meta: { page, pageSize, total, totalPages: Math.ceil(total / pageSize) } };
  }

  /** Count before paging, then one page of mapped rows; shared by the list and the exact contact lookup. */
  private async technicianPage(
    qb: SelectQueryBuilder<User>, access: DirectoryAccess, now: Date, sort: TechnicianDirectorySort, page: number, pageSize: number,
  ) {
    const count = await qb.clone().select('COUNT(DISTINCT u.id)', 'total').getRawOne<{ total: string | number }>();
    qb.select('u.id', 'id')
      .addSelect('tp.id', 'profileId')
      .addSelect('u.fullName', 'fullName')
      .addSelect('u.email', 'email')
      .addSelect('u.phoneNumber', 'phoneNumber')
      .addSelect('u.status', 'accountStatus')
      .addSelect('u.isActive', 'isActive')
      .addSelect('u.reputationPoints', 'reputationPoints')
      .addSelect('u.createdAt', 'createdAt')
      .addSelect('tp.verificationStatus', 'verificationStatus')
      .addSelect('tp.onboardingStatus', 'onboardingStatus')
      .addSelect('tp.identityVerifiedAt', 'identityVerifiedAt')
      .addSelect('tp.reviewMode', 'reviewMode')
      .addSelect('tp.reviewAttemptId', 'reviewAttemptId')
      .addSelect('tp.profileReviewRejectionReason', 'profileRejectionReason')
      .addSelect('tp.isAvailable', 'isAvailable')
      .addSelect('tp.workSuspendedUntil', 'workSuspendedUntil')
      .addSelect('tp.newJobBannedUntil', 'newJobBannedUntil')
      .addSelect('tp.averageRating', 'averageRating')
      .addSelect('tp.ratingCount', 'ratingCount')
      .addSelect('tp.reliabilityScore', 'reliabilityScore')
      .addSelect('tp.yearsExperience', 'yearsExperience')
      .addSelect('tp.serviceRadiusKm', 'serviceRadiusKm')
      .addSelect('tp.priorityBoostUntil', 'priorityBoostUntil');

    switch (sort) {
      case 'rating_desc': qb.orderBy('CASE WHEN COALESCE(tp.ratingCount, 0) > 0 THEN tp.averageRating END', 'DESC', 'NULLS LAST'); break;
      case 'orders_desc': qb.orderBy(`(SELECT COUNT(DISTINCT so.id) FROM service_orders so JOIN technician_assignments ta ON ta.service_order_id = so.id WHERE ta.technician_id = u.id AND so.status::text = 'completed')`, 'DESC'); break;
      case 'created_desc': qb.orderBy('u.createdAt', 'DESC'); break;
      default: qb.orderBy('u.fullName', 'ASC'); break;
    }
    qb.addOrderBy('u.id', 'ASC').limit(pageSize).offset((page - 1) * pageSize);
    const rows = (await qb.getRawMany()) as TechListRow[];
    const data = await this.mapTechnicianRows(rows, access, now);
    return { data, total: numberOr(count?.total) };
  }

  async listCustomers(actorId: string, query: CustomerDirectoryQueryDto) {
    const access = await this.currentAccess(actorId);
    const page = query.page ?? 1;
    const pageSize = query.pageSize ?? 20;
    if (query.identityStatus) this.requireKycPermission(access);
    const qb = this.addCustomerFilters(this.customerQuery(query.search), query);
    const { data, total } = await this.customerPage(qb, access, query.sort ?? 'created_desc', page, pageSize);
    const sections = await this.finalAccess(actorId, access);
    if (query.identityStatus) this.requireKycPermission(sections);
    return { data: this.restrictCustomerSectionFields(data, sections), meta: { page, pageSize, total, totalPages: Math.ceil(total / pageSize) } };
  }

  private async customerPage(
    qb: SelectQueryBuilder<User>, access: DirectoryAccess, sort: CustomerDirectorySort, page: number, pageSize: number,
  ) {
    const count = await qb.clone().select('COUNT(DISTINCT u.id)', 'total').getRawOne<{ total: string | number }>();
    qb.select('u.id', 'id')
      .addSelect('u.fullName', 'fullName')
      .addSelect('u.email', 'email')
      .addSelect('u.phoneNumber', 'phoneNumber')
      .addSelect('u.status', 'accountStatus')
      .addSelect('u.bookingSuspendedUntil', 'bookingSuspendedUntil')
      .addSelect('u.reputationPoints', 'reputationPoints')
      .addSelect('u.createdAt', 'createdAt')
      .orderBy(sort === 'name_asc' ? 'u.fullName' : 'u.createdAt', sort === 'name_asc' ? 'ASC' : 'DESC')
      .addOrderBy('u.id', 'ASC')
      .limit(pageSize)
      .offset((page - 1) * pageSize);
    const rows = (await qb.getRawMany()) as CustomerListRow[];
    const mapped = await this.mapCustomerRows(rows, access);
    // Phần A: the label after any active override, batched for the page; null when the account may not read it.
    const risk = access.risk && rows.length
      ? await customerHighRiskAfterOverride(this.dataSource.manager, rows.map((row) => row.id))
      : null;
    const data = mapped.map((row) => ({ ...row, highRisk: risk ? risk.get(row.id) === true : null }));
    return { data, total: numberOr(count?.total) };
  }

  private restrictCustomerSectionFields<T extends { activeBookingsCount: number | null; activeOrdersCount: number | null; latestOrderAt: string | null }>(
    rows: T[], sections: DirectorySections,
  ): T[] {
    return rows.map((row) => ({
      ...row,
      activeBookingsCount: sections.bookings ? row.activeBookingsCount : null,
      activeOrdersCount: sections.orders ? row.activeOrdersCount : null,
      latestOrderAt: sections.orders ? row.latestOrderAt : null,
    }));
  }

  /**
   * L07(b) B2/B6: exact lookup by one whole phone number or email. Only the masked list rows come back. Every lookup
   * that reached the database is audited (who, how, which ids and how many, never the text searched) before anything is
   * returned; when that record cannot be written the caller gets 503 and no rows.
   */
  async contactLookup(actorId: string, target: ContactLookupTarget, dto: DirectoryContactLookupDto) {
    const access = await this.currentAccess(actorId);
    const match = contactLookupMatch(dto);
    const page = dto.page ?? 1;
    const pageSize = dto.pageSize ?? 20;
    const qb = target === 'technician' ? this.technicianQuery() : this.customerQuery();
    if (match.method === 'phone') qb.andWhere('u.phone_number IN (:...contactLookupPhones)', { contactLookupPhones: match.phones });
    else qb.andWhere('u.email = :contactLookupEmail', { contactLookupEmail: match.email });
    const meta = (total: number) => ({ page, pageSize, total, totalPages: Math.ceil(total / pageSize), match: match.method });

    if (target === 'technician') {
      const { data, total } = await this.readOrUnavailable(() => this.technicianPage(qb, access, new Date(), 'name_asc', page, pageSize));
      await this.recordContactLookup(actorId, access.role, target, match.method, total, data.map((row) => row.id));
      const sections = await this.finalAccess(actorId, access);
      return { data: data.map((row) => this.restrictTechnicianSectionFields(row as unknown as DbRow, sections)), meta: meta(total) };
    }
    const { data, total } = await this.readOrUnavailable(() => this.customerPage(qb, access, 'name_asc', page, pageSize));
    await this.recordContactLookup(actorId, access.role, target, match.method, total, data.map((row) => row.id));
    const sections = await this.finalAccess(actorId, access);
    return { data: this.restrictCustomerSectionFields(data, sections), meta: meta(total) };
  }

  private async recordContactLookup(
    actorId: string, actorRole: string, targetRole: ContactLookupTarget, method: ContactLookupMatch['method'], total: number, ids: string[],
  ): Promise<void> {
    try {
      const audit = this.auditLogService;
      if (!audit) throw new Error('audit service unavailable');
      await this.dataSource.transaction(async (manager) => {
        await audit.logWithManagerStrict(manager, {
          actorUserId: actorId,
          actorRole,
          action: SM_DIRECTORY_CONTACT_LOOKUP_ACTION,
          resourceType: 'user_directory',
          resourceId: null,
          before: null,
          after: { method, targetRole, resultCount: total, matchedIds: ids },
        });
      });
    } catch {
      this.logger.warn('Service Manager contact lookup could not be audited');
      throw new ServiceUnavailableException('Unable to record the contact lookup');
    }
  }

  private async mapTechnicianRows(rows: TechListRow[], access: DirectoryAccess, now: Date, detail = false) {
    if (!rows.length) return [];
    const ids = rows.map((row) => row.id);
    const profileIds = rows.map((row) => row.profileId).filter((id): id is string => !!id);
    const empty: DbRow[] = [];
    const [areas, categories, kyc, schedules, timeOff, officeVisits, currentVisitFacts, missedCounts, maxMissedRow, orders, orderCounts] = await Promise.all([
      profileIds.length ? this.query(`SELECT tsa.technician_id AS "profileId", tsa.province_code AS "provinceCode",
          COALESCE(sa.province_name, tsa.province_code) AS "provinceName", tsa.district_code AS "districtCode",
          COALESCE(sa.district_name, tsa.district_code) AS "districtName"
        FROM technician_service_areas tsa
        LEFT JOIN service_areas sa ON sa.province_code = tsa.province_code AND sa.district_code = tsa.district_code
        WHERE tsa.technician_id = ANY($1::uuid[])
        ORDER BY tsa.province_code, tsa.district_code`, [profileIds]) : Promise.resolve(empty),
      profileIds.length ? this.query(`SELECT DISTINCT ts.technician_id AS "profileId", sc.code, sc.name
        FROM technician_skills ts JOIN services s ON s.id = ts.service_id
        JOIN service_categories sc ON sc.id = s.category_id
        WHERE ts.technician_id = ANY($1::uuid[]) AND ts.is_active IS TRUE
        ORDER BY sc.name, sc.code`, [profileIds]) : Promise.resolve(empty),
      this.query(`SELECT DISTINCT ON (tv.technician_id) tv.technician_id AS id, tv.status::text AS status, tv.reviewed_at AS "reviewedAt"
        FROM technician_verifications tv WHERE tv.technician_id = ANY($1::uuid[])
        ORDER BY tv.technician_id, tv.submitted_at DESC, tv.created_at DESC, tv.id DESC`, [ids]),
      profileIds.length ? this.query<ScheduleRow>(`SELECT technician_id AS "profileId", day_of_week AS "dayOfWeek", start_time AS "startTime", end_time AS "endTime"
        FROM technician_schedules WHERE technician_id = ANY($1::uuid[]) ORDER BY technician_id, day_of_week, start_time`, [profileIds]) : Promise.resolve([]),
      profileIds.length ? this.query<TimeOffRow>(`SELECT id, technician_id AS "profileId", start_at AS "startAt", end_at AS "endAt"
        FROM technician_time_off WHERE technician_id = ANY($1::uuid[]) AND end_at > $2::timestamptz
          AND start_at < ($2::timestamptz + interval '14 days') ORDER BY technician_id, start_at, id`, [profileIds, now]) : Promise.resolve([]),
      access.kyc && ids.length ? this.query<OfficeVisitRow>(`SELECT history.id, history."technicianId", history."reviewAttemptId",
          history.status, history."scheduledAt", history."officeName"
        FROM unnest($1::uuid[]) AS requested(technician_id)
        CROSS JOIN LATERAL (
          SELECT ov.id, ov.technician_id AS "technicianId", ov.review_attempt_id AS "reviewAttemptId",
              ov.status::text AS status, ov.scheduled_at AS "scheduledAt", vo.name AS "officeName"
          FROM technician_office_visits ov JOIN technician_visit_offices vo ON vo.id = ov.office_id
          WHERE ov.technician_id = requested.technician_id
          ORDER BY ov.scheduled_at DESC, ov.id DESC LIMIT $2
        ) history
        ORDER BY history."technicianId", history."scheduledAt" DESC, history.id DESC`, [ids, detail ? 10 : 30]) : Promise.resolve([]),
      access.kyc && ids.length ? this.query<CurrentVisitFacts>(`SELECT selected.user_id AS id,
          COALESCE(facts."hasScheduledVisit", FALSE) AS "hasScheduledVisit",
          COALESCE(facts."hasAttendedVisit", FALSE) AS "hasAttendedVisit",
          next_visit.id AS "nextVisitId", next_visit.status::text AS "nextVisitStatus",
          next_visit.scheduled_at AS "nextVisitAt", next_visit.office_name AS "nextVisitOfficeName"
        FROM unnest($1::uuid[], $2::uuid[]) AS selected(user_id, review_attempt_id)
        CROSS JOIN LATERAL (
          SELECT BOOL_OR(ov.status::text = $3::text) AS "hasScheduledVisit",
              BOOL_OR(ov.status::text = $4::text) AS "hasAttendedVisit"
          FROM technician_office_visits ov
          WHERE ov.technician_id = selected.user_id
            AND ov.review_attempt_id IS NOT DISTINCT FROM selected.review_attempt_id
        ) facts
        LEFT JOIN LATERAL (
          SELECT ov.id, ov.status, ov.scheduled_at, vo.name AS office_name
          FROM technician_office_visits ov JOIN technician_visit_offices vo ON vo.id = ov.office_id
          WHERE ov.technician_id = selected.user_id
            AND ov.review_attempt_id IS NOT DISTINCT FROM selected.review_attempt_id
            AND ov.status::text = $3::text AND ov.scheduled_at >= $5::timestamptz
          ORDER BY ov.scheduled_at, ov.id LIMIT 1
        ) next_visit ON TRUE`, [ids, rows.map((row) => row.reviewAttemptId ?? null), OfficeVisitStatus.SCHEDULED, OfficeVisitStatus.ATTENDED, now]) : Promise.resolve([]),
      access.kyc && ids.length ? this.query(`SELECT technician_id AS id, COUNT(*) FILTER (WHERE status = 'missed')::int AS "missedVisits"
        FROM technician_office_visits WHERE technician_id = ANY($1::uuid[]) GROUP BY technician_id`, [ids]) : Promise.resolve(empty),
      access.kyc ? this.query(`SELECT value FROM system_configs WHERE key = 'office.max_missed_visits' LIMIT 1`) : Promise.resolve(empty),
      access.orders && ids.length ? this.query(`SELECT id, technician_id AS "technicianId", code, status::text AS status,
          "serviceName", "scheduledAt"
        FROM (SELECT so.id, ta.technician_id, so.code, so.status, COALESCE(b.service_name_snapshot, s.name) AS "serviceName",
            so.scheduled_at AS "scheduledAt", row_number() OVER (PARTITION BY ta.technician_id ORDER BY ta.assigned_at DESC, so.created_at DESC, so.id DESC) AS rn
          FROM technician_assignments ta JOIN service_orders so ON so.id = ta.service_order_id
          JOIN bookings b ON b.id = so.booking_id LEFT JOIN services s ON s.id = b.service_id
          WHERE ta.technician_id = ANY($1::uuid[]) AND ta.is_active IS TRUE
            AND so.status::text = ANY($2::text[])) active_orders
        WHERE rn = 1`, [ids, ACTIVE_ORDER_STATUSES]) : Promise.resolve(empty),
      access.orders && ids.length ? this.query(`SELECT ta.technician_id AS id, COUNT(DISTINCT so.id) FILTER (WHERE so.status::text = $2)::int AS completed
        FROM technician_assignments ta JOIN service_orders so ON so.id = ta.service_order_id
        WHERE ta.technician_id = ANY($1::uuid[]) GROUP BY ta.technician_id`, [ids, ServiceOrderStatus.COMPLETED]) : Promise.resolve(empty),
    ]);

    const byProfile = <T extends DbRow>(items: T[], key: string) => {
      const map = new Map<string, T[]>();
      for (const item of items) {
        const id = String(item[key]);
        const list = map.get(id) ?? [];
        list.push(item);
        map.set(id, list);
      }
      return map;
    };
    const areasByProfile = byProfile(areas, 'profileId');
    const categoriesByProfile = byProfile(categories, 'profileId');
    const schedulesByProfile = byProfile(schedules, 'profileId');
    const timeOffByProfile = byProfile(timeOff, 'profileId');
    const visitsByTechnician = byProfile(officeVisits, 'technicianId');
    const visitFactsByTechnician = new Map(currentVisitFacts.map((item) => [String(item.id), item]));
    const kycByTechnician = new Map(kyc.map((item) => [String(item.id), item]));
    const orderByTechnician = new Map(orders.map((item) => [String(item.technicianId), item]));
    const completedByTechnician = new Map(orderCounts.map((item) => [String(item.id), numberOr(item.completed)]));
    const missedByTechnician = new Map(missedCounts.map((item) => [String(item.id), numberOr(item.missedVisits)]));
    const maxMissed = numberOr(maxMissedRow[0]?.value, 2);

    return rows.map((row) => {
      const profileId = row.profileId ?? '';
      const technicianVisits = visitsByTechnician.get(row.id) ?? [];
      const currentVisits = currentAttemptVisits(
        { reviewAttemptId: row.reviewAttemptId } as TechnicianProfile,
        technicianVisits as never[],
      );
      const visitFacts = visitFactsByTechnician.get(row.id);
      const kycStatus = kycByTechnician.get(row.id)?.status ?? null;
      const weekly = (schedulesByProfile.get(profileId) ?? []).map((item) => ({
        dayOfWeek: numberOr(item.dayOfWeek), startTime: String(item.startTime), endTime: String(item.endTime),
      }));
      const spans = (timeOffByProfile.get(profileId) ?? []).map((item) => ({ startAt: item.startAt, endAt: item.endAt }));
      const availability = availabilityNow({
        manual: row.isAvailable === true && row.onboardingStatus === OnboardingStatus.APPROVED,
        schedules: weekly,
        timeOff: spans,
        now,
      });
      const workSuspendedUntil = iso(row.workSuspendedUntil);
      const certainty = row.accountStatus !== AccountStatus.ACTIVE || row.isActive !== true ||
        row.verificationStatus !== VerificationStatus.VERIFIED ||
        (!!workSuspendedUntil && new Date(workSuspendedUntil).getTime() > now.getTime()) || availability.state === 'no_schedule'
        ? 'unknown' : 'known';
      const profileStatus = {
        verificationStatus: row.verificationStatus ?? null,
        onboardingStatus: row.onboardingStatus ?? null,
        reviewMode: row.reviewMode === 'online' || row.reviewMode === 'in_person' ? row.reviewMode : null,
        reviewStage: access.kyc ? deriveReviewStage({
          onboardingStatus: String(row.onboardingStatus ?? ''),
          profileVerified: row.verificationStatus === VerificationStatus.VERIFIED,
          identityVerified: !!row.identityVerifiedAt && kycStatus === VerificationStatus.VERIFIED,
          kycRejected: kycStatus === VerificationStatus.REJECTED,
          profileRejectionReason: row.profileRejectionReason ?? null,
          reviewMode: row.reviewMode === 'online' || row.reviewMode === 'in_person' ? row.reviewMode : null,
          hasScheduledVisit: visitFacts?.hasScheduledVisit === true,
          hasAttendedVisit: visitFacts?.hasAttendedVisit === true,
          missedVisits: missedByTechnician.get(row.id) ?? 0,
          maxMissedVisits: maxMissed,
        }) : null,
      };
      const visitRef = (visit: OfficeVisitRow) => ({
        id: visit.id,
        status: visit.status,
        scheduledAt: iso(visit.scheduledAt) ?? '',
        officeName: visit.officeName,
        isCurrentAttempt: currentVisits.some((current) => current.id === visit.id),
      });
      const currentOrder = orderByTechnician.get(row.id);
      const ratingCount = numberOr(row.ratingCount);
      return {
        id: row.id,
        code: `KTV-${row.id.slice(0, 8).toUpperCase()}`,
        fullName: row.fullName,
        maskedPhone: maskPhone(row.phoneNumber),
        maskedEmail: maskEmail(row.email),
        accountStatus: row.accountStatus,
        profileStatus,
        identityStatus: identityStatus(kycStatus),
        availability: {
          state: availability.state,
          receiving: availability.receiving,
          until: iso(availability.until),
          nextStartAt: iso(availability.nextStartAt),
          certainty,
          isManualAvailable: row.isAvailable === true,
          workSuspendedUntil,
          newJobBannedUntil: iso(row.newJobBannedUntil),
        },
        serviceAreas: (areasByProfile.get(profileId) ?? []).map((area) => ({
          provinceCode: String(area.provinceCode), provinceName: String(area.provinceName),
          districtCode: String(area.districtCode), districtName: String(area.districtName),
        })),
        categories: (categoriesByProfile.get(profileId) ?? []).map((category) => ({ code: String(category.code), name: String(category.name) })),
        currentOrder: access.orders && currentOrder ? {
          id: String(currentOrder.id), code: nullableString(currentOrder.code), status: String(currentOrder.status),
          serviceName: nullableString(currentOrder.serviceName), scheduledAt: iso(currentOrder.scheduledAt),
        } : null,
        nextOfficeVisit: access.kyc && visitFacts?.nextVisitId ? {
          id: String(visitFacts.nextVisitId), status: String(visitFacts.nextVisitStatus),
          scheduledAt: iso(visitFacts.nextVisitAt) ?? '', officeName: String(visitFacts.nextVisitOfficeName ?? ''),
          isCurrentAttempt: true,
        } : null,
        completedOrdersCount: access.orders ? (completedByTechnician.get(row.id) ?? 0) : null,
        averageRating: displayRating(row.averageRating, ratingCount),
        ratingCount,
        reliabilityScore: nullableNumber(row.reliabilityScore),
        reputationPoints: numberOr(row.reputationPoints),
        createdAt: iso(row.createdAt) ?? '',
        ...(detail ? {
          yearsExperience: nullableNumber(row.yearsExperience),
          serviceRadiusKm: nullableNumber(row.serviceRadiusKm),
          priorityBoostUntil: iso(row.priorityBoostUntil),
          officeVisits: access.kyc ? technicianVisits.map(visitRef) : null,
        } : {}),
      };
    });
  }

  private async findTechnicianBase(id: string): Promise<TechListRow> {
    const qb = this.technicianQuery();
    qb.andWhere('u.id = :technicianId', { technicianId: id })
      .select('u.id', 'id')
      .addSelect('tp.id', 'profileId')
      .addSelect('u.fullName', 'fullName')
      .addSelect('u.email', 'email')
      .addSelect('u.phoneNumber', 'phoneNumber')
      .addSelect('u.status', 'accountStatus')
      .addSelect('u.isActive', 'isActive')
      .addSelect('u.reputationPoints', 'reputationPoints')
      .addSelect('u.createdAt', 'createdAt')
      .addSelect('tp.verificationStatus', 'verificationStatus')
      .addSelect('tp.onboardingStatus', 'onboardingStatus')
      .addSelect('tp.identityVerifiedAt', 'identityVerifiedAt')
      .addSelect('tp.reviewMode', 'reviewMode')
      .addSelect('tp.reviewAttemptId', 'reviewAttemptId')
      .addSelect('tp.profileReviewRejectionReason', 'profileRejectionReason')
      .addSelect('tp.isAvailable', 'isAvailable')
      .addSelect('tp.workSuspendedUntil', 'workSuspendedUntil')
      .addSelect('tp.newJobBannedUntil', 'newJobBannedUntil')
      .addSelect('tp.averageRating', 'averageRating')
      .addSelect('tp.ratingCount', 'ratingCount')
      .addSelect('tp.reliabilityScore', 'reliabilityScore')
      .addSelect('tp.yearsExperience', 'yearsExperience')
      .addSelect('tp.serviceRadiusKm', 'serviceRadiusKm')
      .addSelect('tp.priorityBoostUntil', 'priorityBoostUntil');
    const row = await qb.getRawOne<TechListRow>();
    if (!row) throw new NotFoundException('Không tìm thấy kỹ thuật viên.');
    return row;
  }

  private async mapCustomerRows(rows: CustomerListRow[], access: DirectoryAccess) {
    if (!rows.length) return [];
    const ids = rows.map((row) => row.id);
    const [kycRows, bookingCounts, orderCounts] = await Promise.all([
      this.query(`SELECT DISTINCT ON (cv.customer_id) cv.customer_id AS id, cv.status, cv.reviewed_at AS "reviewedAt"
        FROM customer_verifications cv WHERE cv.customer_id = ANY($1::uuid[])
        ORDER BY cv.customer_id, cv.submitted_at DESC, cv.created_at DESC, cv.id DESC`, [ids]),
      access.bookings ? this.query(`SELECT customer_id AS id, COUNT(*)::int AS count FROM bookings
        WHERE customer_id = ANY($1::uuid[]) AND status::text = ANY($2::text[]) GROUP BY customer_id`, [ids, ACTIVE_BOOKING_STATUSES]) : Promise.resolve([]),
      access.orders ? this.query(`SELECT b.customer_id AS id, COUNT(*) FILTER (WHERE so.status::text = ANY($2::text[]))::int AS count,
          MAX(so.created_at) AS "latestOrderAt"
        FROM service_orders so JOIN bookings b ON b.id = so.booking_id
        WHERE b.customer_id = ANY($1::uuid[]) GROUP BY b.customer_id`, [ids, ACTIVE_ORDER_STATUSES]) : Promise.resolve([]),
    ]);
    const kycById = new Map(kycRows.map((row) => [String(row.id), row]));
    const bookingById = new Map(bookingCounts.map((row) => [String(row.id), numberOr(row.count)]));
    const orderById = new Map(orderCounts.map((row) => [String(row.id), row]));
    return rows.map((row) => {
      const latest = kycById.get(row.id);
      const counts = orderById.get(row.id);
      return {
        id: row.id,
        code: `KH-${row.id.slice(0, 8).toUpperCase()}`,
        fullName: row.fullName,
        maskedPhone: maskPhone(row.phoneNumber),
        maskedEmail: maskEmail(row.email),
        accountStatus: row.accountStatus,
        bookingSuspendedUntil: iso(row.bookingSuspendedUntil),
        identityStatus: identityStatus(latest?.status),
        reputationPoints: numberOr(row.reputationPoints),
        activeBookingsCount: access.bookings ? (bookingById.get(row.id) ?? 0) : null,
        activeOrdersCount: access.orders ? (numberOr(counts?.count)) : null,
        latestOrderAt: access.orders ? iso(counts?.latestOrderAt) : null,
        createdAt: iso(row.createdAt) ?? '',
      };
    });
  }

  async technicianDetail(actorId: string, id: string) {
    const access = await this.currentAccess(actorId);
    const now = new Date();
    const base = await this.findTechnicianBase(id);
    const [mapped] = await this.mapTechnicianRows([base], access, now, true);
    const profileId = base.profileId;
    const [skills, schedules, timeOff, orderCounts, recentOrders, supportCases, warrantyClaims, reputationEvents] = await Promise.all([
      profileId ? this.query(`SELECT ts.id, ts.service_id AS "serviceId", s.code AS "serviceCode", s.name AS "serviceName",
          sc.code AS "categoryCode", sc.name AS "categoryName", ts.level, ts.verification_status AS "verificationStatus", ts.is_active AS "isActive"
        FROM technician_skills ts JOIN services s ON s.id = ts.service_id JOIN service_categories sc ON sc.id = s.category_id
        WHERE ts.technician_id = $1 ORDER BY ts.is_active DESC, s.name, ts.id`, [profileId]) : Promise.resolve([]),
      profileId ? this.query(`SELECT day_of_week AS "dayOfWeek", start_time AS "startTime", end_time AS "endTime"
        FROM technician_schedules WHERE technician_id = $1 ORDER BY day_of_week, start_time`, [profileId]) : Promise.resolve([]),
      profileId ? this.query(`SELECT id, start_at AS "startAt", end_at AS "endAt" FROM technician_time_off
        WHERE technician_id = $1 AND end_at > $2::timestamptz ORDER BY start_at, id LIMIT 50`, [profileId, now]) : Promise.resolve([]),
      access.orders ? this.query(`SELECT so.status::text AS status, COUNT(DISTINCT so.id)::int AS count
        FROM technician_assignments ta JOIN service_orders so ON so.id = ta.service_order_id
        WHERE ta.technician_id = $1 GROUP BY so.status ORDER BY so.status::text`, [id]) : Promise.resolve([]),
      access.orders ? this.query(`SELECT id, code, status, "serviceName", "scheduledAt", "createdAt"
        FROM (SELECT so.id, so.code, so.status::text AS status, COALESCE(b.service_name_snapshot, s.name) AS "serviceName",
            so.scheduled_at AS "scheduledAt", so.created_at AS "createdAt",
            row_number() OVER (PARTITION BY so.id ORDER BY ta.assigned_at DESC, ta.id DESC) AS assignment_rank
          FROM technician_assignments ta JOIN service_orders so ON so.id = ta.service_order_id
          JOIN bookings b ON b.id = so.booking_id LEFT JOIN services s ON s.id = b.service_id
          WHERE ta.technician_id = $1) assigned_orders
        WHERE assignment_rank = 1 ORDER BY "createdAt" DESC, id DESC LIMIT 10`, [id]) : Promise.resolve([]),
      access.support ? this.query(supportRefSql('technician_id'), [id]) : Promise.resolve([]),
      access.warranty ? this.query(`SELECT wc.id, wc.status::text AS status, wv.scheduled_at AS "scheduledAt", wc.created_at AS "createdAt",
          ${WARRANTY_PARENT_SELECT}
        FROM warranty_claims wc LEFT JOIN LATERAL (
          SELECT scheduled_at FROM warranty_visits WHERE warranty_claim_id = wc.id ORDER BY created_at DESC, id DESC LIMIT 1
        ) wv ON TRUE
        ${WARRANTY_PARENT_JOINS}
        WHERE wc.technician_id = $1 ORDER BY wc.created_at DESC, wc.id DESC LIMIT 10`, [id]) : Promise.resolve([]),
      access.reputation ? this.query(`SELECT kind::text AS kind, delta, points_after AS "pointsAfter", reason, created_at AS "createdAt"
        FROM reputation_events WHERE user_id = $1 ORDER BY created_at DESC, id DESC LIMIT 10`, [id]) : Promise.resolve([]),
    ]);
    const orderCountsMap = access.orders
      ? Object.fromEntries(orderCounts.map((row) => [String(row.status), numberOr(row.count)])) as Record<string, number>
      : null;
    // Phần B: the last 30 days of official quotations, same counting as the quote refusal report; null without the permission.
    const quoteStats30d = access.quotes ? await technicianQuoteStats(this.dataSource.manager, id, now) : null;
    const sections = await this.finalAccess(actorId, access);
    return {
      ...this.restrictTechnicianSectionFields(mapped as unknown as typeof mapped, sections),
      quoteStats30d,
      skills: skills.map((row) => ({
        id: String(row.id), serviceId: String(row.serviceId), serviceCode: String(row.serviceCode), serviceName: String(row.serviceName),
        categoryCode: String(row.categoryCode), categoryName: String(row.categoryName), level: String(row.level),
        verificationStatus: String(row.verificationStatus), isActive: row.isActive === true,
      })),
      schedules: schedules.map((row) => ({ dayOfWeek: numberOr(row.dayOfWeek), startTime: String(row.startTime), endTime: String(row.endTime) })),
      upcomingTimeOff: timeOff.map((row) => ({ id: String(row.id), startAt: iso(row.startAt) ?? '', endAt: iso(row.endAt) ?? '' })),
      orderCounts: sections.orders ? orderCountsMap : null,
      recentOrders: sections.orders ? recentOrders.map((row) => this.orderRef(row)) : null,
      supportCases: sections.support ? supportCases.map((row) => this.supportRef(row, sections)) : null,
      warrantyClaims: sections.warranty ? warrantyClaims.map((row) => this.warrantyRef(row, sections)) : null,
      reputationEvents: sections.reputation ? reputationEvents.map((row) => ({
        kind: String(row.kind), delta: numberOr(row.delta), pointsAfter: nullableNumber(row.pointsAfter) ?? undefined,
        reason: String(row.reason ?? ''), createdAt: iso(row.createdAt) ?? '',
      })) : null,
      availableSections: sections,
    };
  }

  async customerDetail(actorId: string, id: string) {
    const access = await this.currentAccess(actorId);
    const userRows = await this.query<CustomerListRow>(`SELECT id, full_name AS "fullName", email, phone_number AS "phoneNumber",
        status::text AS "accountStatus", booking_suspended_until AS "bookingSuspendedUntil", reputation_points AS "reputationPoints", created_at AS "createdAt"
      FROM users WHERE id = $1::uuid AND role::text = $2`, [id, Role.CUSTOMER]);
    const user = userRows[0];
    if (!user) throw new NotFoundException('Không tìm thấy khách hàng.');
    const [row] = await this.mapCustomerRows([user], access);
    const [latestKyc, recentBookings, recentOrders, supportCases, warrantyClaims] = await Promise.all([
      access.kyc ? this.query(`SELECT reviewed_at AS "identityReviewedAt" FROM customer_verifications
        WHERE customer_id = $1 ORDER BY submitted_at DESC, created_at DESC, id DESC LIMIT 1`, [id]) : Promise.resolve([]),
      access.bookings ? this.query(`SELECT b.id, NULL::text AS code, b.status::text AS status,
          COALESCE(b.service_name_snapshot, s.name) AS "serviceName", b.preferred_start_at AS "scheduledAt", b.created_at AS "createdAt"
        FROM bookings b LEFT JOIN services s ON s.id = b.service_id
        WHERE b.customer_id = $1 ORDER BY b.created_at DESC, b.id DESC LIMIT 10`, [id]) : Promise.resolve([]),
      access.orders ? this.query(`SELECT so.id, so.code, so.status::text AS status,
          COALESCE(b.service_name_snapshot, s.name) AS "serviceName", so.scheduled_at AS "scheduledAt", so.created_at AS "createdAt"
        FROM service_orders so JOIN bookings b ON b.id = so.booking_id LEFT JOIN services s ON s.id = b.service_id
        WHERE b.customer_id = $1 ORDER BY so.created_at DESC, so.id DESC LIMIT 10`, [id]) : Promise.resolve([]),
      access.support ? this.query(supportRefSql('customer_id'), [id]) : Promise.resolve([]),
      access.warranty ? this.query(`SELECT wc.id, wc.status::text AS status, wv.scheduled_at AS "scheduledAt", wc.created_at AS "createdAt",
          ${WARRANTY_PARENT_SELECT}
        FROM warranty_claims wc LEFT JOIN LATERAL (
          SELECT scheduled_at FROM warranty_visits WHERE warranty_claim_id = wc.id ORDER BY created_at DESC, id DESC LIMIT 1
        ) wv ON TRUE
        ${WARRANTY_PARENT_JOINS}
        WHERE wc.customer_id = $1 ORDER BY wc.created_at DESC, wc.id DESC LIMIT 10`, [id]) : Promise.resolve([]),
    ]);
    const sections = await this.finalAccess(actorId, access);
    return {
      ...row,
      activeBookingsCount: sections.bookings ? row.activeBookingsCount : null,
      activeOrdersCount: sections.orders ? row.activeOrdersCount : null,
      latestOrderAt: sections.orders ? row.latestOrderAt : null,
      identityReviewedAt: sections.kyc ? iso(latestKyc[0]?.identityReviewedAt) : null,
      recentBookings: sections.bookings ? recentBookings.map((item) => this.orderRef(item)) : null,
      recentOrders: sections.orders ? recentOrders.map((item) => this.orderRef(item)) : null,
      supportCases: sections.support ? supportCases.map((item) => this.supportRef(item, sections)) : null,
      warrantyClaims: sections.warranty ? warrantyClaims.map((item) => this.warrantyRef(item, sections)) : null,
      availableSections: sections,
    };
  }

  private orderRef(row: DbRow) {
    return {
      id: String(row.id),
      code: nullableString(row.code),
      status: String(row.status),
      serviceName: nullableString(row.serviceName),
      scheduledAt: iso(row.scheduledAt),
      createdAt: iso(row.createdAt),
    };
  }

  private supportRef(row: DbRow, sections: DirectorySections) {
    return {
      id: String(row.id),
      code: nullableString(row.code),
      status: String(row.status),
      type: nullableString(row.type),
      createdAt: iso(row.createdAt),
      reasonCode: nullableString(row.reasonCode),
      resolutionCode: nullableString(row.resolutionCode),
      context: parentContext(row, sections),
    };
  }

  private warrantyRef(row: DbRow, sections: DirectorySections) {
    return {
      id: String(row.id),
      code: nullableString(row.code),
      status: String(row.status),
      scheduledAt: iso(row.scheduledAt),
      createdAt: iso(row.createdAt),
      context: parentContext(row, sections),
    };
  }

  async technicianSchedule(actorId: string, technicianId: string, query: TechnicianScheduleQueryDto) {
    const access = await this.currentAccess(actorId);
    const now = new Date();
    const bounds = vietnamDateBounds(query.fromDate, query.days, now);
    const profile = await this.findTechnicianBase(technicianId);
    if (!profile.profileId) throw new NotFoundException('Không tìm thấy lịch kỹ thuật viên.');
    const profileId = profile.profileId;
    const [scheduleRows, timeOffRows, availabilityTimeOffRows, officeRows, orderRows, warrantyRows] = await Promise.all([
      this.query<ScheduleRow>(`SELECT day_of_week AS "dayOfWeek", start_time AS "startTime", end_time AS "endTime"
        FROM technician_schedules WHERE technician_id = $1 ORDER BY day_of_week, start_time`, [profileId]),
      this.query<TimeOffRow>(`SELECT id, technician_id AS "profileId", start_at AS "startAt", end_at AS "endAt"
        FROM technician_time_off WHERE technician_id = $1 AND start_at < $3::timestamptz AND end_at > $2::timestamptz
        ORDER BY start_at, id LIMIT 50`, [profileId, bounds.from, bounds.toExclusive]),
      this.query<TimeOffRow>(`SELECT id, technician_id AS "profileId", start_at AS "startAt", end_at AS "endAt"
        FROM technician_time_off WHERE technician_id = $1 AND end_at > $2::timestamptz
          AND start_at < ($2::timestamptz + interval '14 days') ORDER BY start_at, id`, [profileId, now]),
      access.kyc ? this.query<OfficeVisitRow>(`SELECT ov.id, ov.technician_id AS "technicianId", ov.review_attempt_id AS "reviewAttemptId",
          ov.status::text AS status, ov.scheduled_at AS "scheduledAt", vo.name AS "officeName"
        FROM technician_office_visits ov JOIN technician_visit_offices vo ON vo.id = ov.office_id
        WHERE ov.technician_id = $1 AND ov.scheduled_at >= $2::timestamptz AND ov.scheduled_at < $3::timestamptz
        ORDER BY ov.scheduled_at, ov.id LIMIT 20`, [technicianId, bounds.from, bounds.toExclusive]) : Promise.resolve([]),
      access.orders ? this.query(`SELECT so.id, so.code, so.status::text AS status,
          COALESCE(b.service_name_snapshot, s.name) AS "serviceName", so.scheduled_at AS "scheduledAt", so.created_at AS "createdAt"
        FROM technician_assignments ta JOIN service_orders so ON so.id = ta.service_order_id
        JOIN bookings b ON b.id = so.booking_id LEFT JOIN services s ON s.id = b.service_id
        WHERE ta.technician_id = $1 AND ta.is_active IS TRUE AND so.status::text = ANY($4::text[])
          AND so.scheduled_at >= $2::timestamptz AND so.scheduled_at < $3::timestamptz
        ORDER BY so.scheduled_at, so.id LIMIT 50`, [technicianId, bounds.from, bounds.toExclusive, ACTIVE_ORDER_STATUSES]) : Promise.resolve(null),
      access.warranty ? this.query(`SELECT wc.id, wc.status::text AS status, wv.scheduled_at AS "scheduledAt", wc.created_at AS "createdAt",
          ${WARRANTY_PARENT_SELECT}
        FROM warranty_visits wv JOIN warranty_claims wc ON wc.id = wv.warranty_claim_id
        ${WARRANTY_PARENT_JOINS}
        WHERE wv.technician_id = $1 AND wv.scheduled_at >= $2::timestamptz AND wv.scheduled_at < $3::timestamptz
        ORDER BY wv.scheduled_at, wv.id LIMIT 20`, [technicianId, bounds.from, bounds.toExclusive]) : Promise.resolve(null),
    ]);
    const weeklySchedules: WeeklySlot[] = scheduleRows.map((row) => ({
      dayOfWeek: numberOr(row.dayOfWeek), startTime: String(row.startTime), endTime: String(row.endTime),
    }));
    const availability = availabilityNow({
      manual: profile.isAvailable === true && profile.onboardingStatus === OnboardingStatus.APPROVED,
      schedules: weeklySchedules,
      timeOff: availabilityTimeOffRows.map((row) => ({ startAt: row.startAt, endAt: row.endAt })),
      now,
    });
    const workSuspendedUntil = iso(profile.workSuspendedUntil);
    const certainty = profile.accountStatus !== AccountStatus.ACTIVE || profile.isActive !== true ||
      profile.verificationStatus !== VerificationStatus.VERIFIED ||
      (!!workSuspendedUntil && new Date(workSuspendedUntil).getTime() > now.getTime()) || availability.state === 'no_schedule'
      ? 'unknown' : 'known';
    const currentVisits = currentAttemptVisits(
      { reviewAttemptId: profile.reviewAttemptId } as TechnicianProfile,
      officeRows as never[],
    );
    const officeVisitRefs = officeRows.map((visit) => ({
      id: visit.id,
      status: visit.status,
      scheduledAt: iso(visit.scheduledAt) ?? '',
      officeName: visit.officeName,
      isCurrentAttempt: currentVisits.some((current) => current.id === visit.id),
    }));
    const sections = await this.finalAccess(actorId, access);
    return {
      technicianId,
      timeZone: 'Asia/Ho_Chi_Minh',
      fromDate: bounds.fromDate,
      toDateExclusive: bounds.toDateExclusive,
      availability: {
        state: availability.state,
        receiving: availability.receiving,
        until: iso(availability.until),
        nextStartAt: iso(availability.nextStartAt),
        certainty,
        isManualAvailable: profile.isAvailable === true,
        workSuspendedUntil,
        newJobBannedUntil: iso(profile.newJobBannedUntil),
      },
      weeklySchedules,
      timeOffs: timeOffRows.map((row) => ({ id: row.id, startAt: iso(row.startAt) ?? '', endAt: iso(row.endAt) ?? '' })),
      officeVisits: sections.kyc ? officeVisitRefs : null,
      scheduledOrders: sections.orders ? (orderRows ?? []).map((row) => this.orderRef(row)) : null,
      warrantyVisits: sections.warranty ? (warrantyRows ?? []).map((row) => this.warrantyRef(row, sections)) : null,
      availableSections: sections,
    };
  }
}
