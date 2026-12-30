import { initialRating } from '../technicians/initial-rating';
// src/modules/dashboard/dashboard.service.ts
import { completedOrderEarnings, displayRating, earningNet, startOfVietnamMonth } from '../technicians/technician-earnings';
import { ForbiddenException, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Booking } from '../bookings/entities/booking.entity';
import { ServiceOrder } from '../service-orders/entities/service-order.entity';
import { BookingInvitation } from '../bookings/entities/booking-invitation.entity';
import { TechnicianAssignment } from '../service-orders/entities/technician-assignment.entity';
import { Invoice } from '../service-orders/entities/invoice.entity';
import { Cancellation } from '../service-orders/entities/cancellation.entity';
import { NO_DEPARTURE_CANCEL_REASON } from '../service-orders/no-departure';
import { BOOST_PENDING_SQL } from '../service-orders/boost-pending';
import { User } from '../users/entities/user.entity';
import { TechnicianProfile } from '../technicians/entities/technician-profile.entity';
import {
  BookingStatus,
  AccountStatus,
  Role,
  ServiceOrderStatus,
  InvitationStatus,
  PaymentStatus,
  SupportCaseStatus,
  SupportCaseType,
} from '../../shared/enums';
import { tidyAddressText } from '../../shared/utils/address-text';
import { VN_OFFSET_MS } from '../../shared/utils/vn-time';
import { effectivePermissions } from '../rbac/rbac.service';
import {
  OperationalDashboardDto,
  OperationalDashboardRecentOrderDto,
  OperationalDashboardSupportByStatusDto,
  OperationalDashboardTrendDto,
} from './dto/operational-dashboard.dto';

const OPERATIONAL_DASHBOARD_PERMISSION = 'dashboard:read_operational';
const SUPPORT_READ_PERMISSION = 'support:read_all';
const ORDER_READ_PERMISSION = 'order:read_related';
const RECENT_ORDER_LIMIT = 6;
const ORDER_TREND_DAYS = 30;

interface OperationalAccessRow {
  role: string;
  isActive: boolean;
  status: string;
  permissions: string[];
  permissionOverrides: Record<string, boolean> | null;
}

interface CountRow {
  count: string | number;
}

interface TrendRow {
  date: string;
  count: string | number;
}

interface SupportStatusRow {
  open: string | number;
  inReview: string | number;
  replacementOpen: string | number;
  replacementInReview: string | number;
}

function addCalendarDays(date: string, days: number): string {
  const value = new Date(`${date}T00:00:00.000Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}

function vietnamOrderTrendRange(asOf: Date) {
  const today = new Date(asOf.getTime() + VN_OFFSET_MS).toISOString().slice(0, 10);
  const toDateExclusive = addCalendarDays(today, 1);
  const fromDate = addCalendarDays(today, -(ORDER_TREND_DAYS - 1));
  return {
    fromDate,
    toDateExclusive,
    startAt: `${fromDate}T00:00:00.000+07:00`,
    endAt: `${toDateExclusive}T00:00:00.000+07:00`,
  };
}

function orderTrendPoints(fromDate: string, rows: TrendRow[]) {
  const countsByDate = new Map(rows.map((row) => [row.date, Number(row.count)]));
  return Array.from({ length: ORDER_TREND_DAYS }, (_, index) => {
    const date = addCalendarDays(fromDate, index);
    return { date, count: countsByDate.get(date) ?? 0 };
  });
}

function isoOrNull(value: Date | string | null | undefined): string | null {
  if (value == null) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

@Injectable()
export class DashboardService {
  private readonly logger = new Logger(DashboardService.name);

  constructor(
    @InjectRepository(Booking)
    private readonly bookingRepo: Repository<Booking>,
    @InjectRepository(ServiceOrder)
    private readonly orderRepo: Repository<ServiceOrder>,
    @InjectRepository(BookingInvitation)
    private readonly invitationRepo: Repository<BookingInvitation>,
    @InjectRepository(TechnicianAssignment)
    private readonly assignmentRepo: Repository<TechnicianAssignment>,
    @InjectRepository(Invoice)
    private readonly invoiceRepo: Repository<Invoice>,
    @InjectRepository(Cancellation)
    private readonly cancellationRepo: Repository<Cancellation>,
    @InjectRepository(User)
    private readonly userRepo: Repository<User>,
    @InjectRepository(TechnicianProfile)
    private readonly profileRepo: Repository<TechnicianProfile>,
  ) {}

  /**
   * Customer dashboard: active bookings, recent orders, total spent.
   */
  async getCustomerDashboard(userId: string) {
    const activeBookings = await this.bookingRepo.count({
      where: [
        { customerId: userId, status: BookingStatus.SUBMITTED },
        { customerId: userId, status: BookingStatus.MATCHING },
      ],
    });

    const recentBookings = await this.bookingRepo.find({
      where: { customerId: userId },
      order: { createdAt: 'DESC' },
      take: 5,
    });

    // Recent orders
    const orders = await this.orderRepo
      .createQueryBuilder('o')
      .innerJoin('bookings', 'b', 'b.id = o.booking_id')
      .where('b.customer_id = :userId', { userId })
      .orderBy('o.createdAt', 'DESC')
      .take(5)
      .getMany();

    const activeOrdersCount = await this.orderRepo
      .createQueryBuilder('o')
      .innerJoin('bookings', 'b', 'b.id = o.booking_id')
      .where('b.customer_id = :userId', { userId })
      .andWhere('o.status IN (:...statuses)', {
        statuses: [
          ServiceOrderStatus.ACCEPTED,
          ServiceOrderStatus.EN_ROUTE,
          ServiceOrderStatus.UNDER_REPAIR,
        ],
      })
      .getCount();

    return {
      activeBookings,
      activeOrdersCount,
      recentBookings,
      recentOrders: orders,
    };
  }

  /**
   * Technician dashboard: pending invitations, active orders, today's schedule, real metrics.
   */
  async getTechnicianDashboard(userId: string) {
    const pendingInvitations = await this.invitationRepo.count({
      where: {
        technicianId: userId,
        status: InvitationStatus.PENDING,
      },
    });

    const activeAssignments = await this.assignmentRepo
      .createQueryBuilder('ta')
      .innerJoinAndSelect('service_orders', 'so', 'so.id = ta.service_order_id')
      .leftJoinAndSelect('bookings', 'b', 'b.id = so.booking_id')
      .leftJoinAndSelect('users', 'c', 'c.id = b.customer_id')
      .where('ta.technician_id = :userId', { userId })
      .andWhere('ta.is_active = true')
      .andWhere('so.status IN (:...statuses)', {
        statuses: [
          ServiceOrderStatus.ACCEPTED,
          ServiceOrderStatus.EN_ROUTE,
          ServiceOrderStatus.UNDER_REPAIR,
        ],
      })
      .orderBy('so.created_at', 'DESC')
      .getRawMany();

    const profile = await this.profileRepo.findOne({
      where: { userId },
      relations: ['serviceAreas', 'user'],
    });

    // #21: completed orders the technician held, and this month's labour after
    // the snapshotted commission (it used to be all time at a hard-coded 90%).
    const completedOrders = await completedOrderEarnings(this.assignmentRepo.manager, userId);
    const completedOrdersCount = completedOrders.length;
    const monthStart = startOfVietnamMonth();
    const monthlyEarnings = completedOrders
      .filter((row) => row.completedAt && row.completedAt >= monthStart)
      .reduce((sum, row) => sum + earningNet(row), 0);

    const latestInvitation = await this.invitationRepo.findOne({
      where: {
        technicianId: userId,
        status: InvitationStatus.PENDING,
      },
      relations: ['booking'],
      order: { createdAt: 'DESC' },
    });

    let activeJob: any = null;
    if (activeAssignments.length > 0) {
      const first = activeAssignments[0];
      activeJob = {
        id: first.so_id,
        orderCode: first.so_code || `#ORD-${String(first.so_id).slice(0, 8)}`,
        status: first.so_status,
        serviceTitle: first.b_service_name_snapshot || first.b_description || 'Dịch vụ sửa chữa FixHome',
        customerName: first.c_full_name || 'Khách hàng FixHome',
        customerPhone: first.c_phone_number || '',
        address: tidyAddressText(first.b_address_text_snapshot) || 'Địa chỉ khách hàng',
        createdAt: first.so_created_at,
      };
    }

    let invitationDetail: any = null;
    if (latestInvitation && latestInvitation.booking) {
      const b = latestInvitation.booking;
      invitationDetail = {
        id: latestInvitation.id,
        bookingId: b.id,
        serviceTitle: b.serviceNameSnapshot || b.description || 'Yêu cầu sửa chữa',
        address: b.addressTextSnapshot || null,
        preferredStartAt: b.preferredStartAt,
        preferredEndAt: b.preferredEndAt,
        expiresAt: latestInvitation.expiresAt,
        estimatedTotal: Number(b.fixedUnitPriceSnapshot || 0) * (b.quantity || 1),
      };
    }

    return {
      pendingInvitations,
      activeOrdersCount: activeAssignments.length,
      completedOrdersCount,
      rating: displayRating(profile?.averageRating, profile?.ratingCount),
      initialRating: initialRating(profile, profile?.user),
      ratingCount: profile?.ratingCount || 0,
      reliabilityScore: profile?.reliabilityScore ?? null,
      monthlyEarnings,
      activeJob,
      latestInvitation: invitationDetail,
      serviceAreas: profile?.serviceAreas || [],
      isAvailable: profile?.isAvailable ?? true,
    };
  }

  private async currentOperationalAccess(actorId: string): Promise<{ support: boolean; orders: boolean }> {
    let row: OperationalAccessRow | undefined;
    try {
      const rows = (await this.orderRepo.manager.query(
        `SELECT u.role::text AS role,
                u.is_active AS "isActive",
                u.status::text AS status,
                COALESCE(array_agg(DISTINCT p.code::text) FILTER (WHERE p.code IS NOT NULL), ARRAY[]::text[]) AS permissions,
                us.permission_overrides AS "permissionOverrides"
           FROM users u
           LEFT JOIN roles r ON r.code = u.role::text
           LEFT JOIN role_permissions rp ON rp.role_id = r.id
           LEFT JOIN permissions p ON p.id = rp.permission_id
                                AND p.code = ANY($3::text[])
           LEFT JOIN user_scopes us ON us.user_id = u.id
          WHERE u.id = $1::uuid
            AND u.role::text = ANY($2::text[])
            AND u.is_active IS TRUE
            AND u.status::text = $4
          GROUP BY u.id, u.role, u.is_active, u.status, us.permission_overrides`,
        [
          actorId,
          [Role.SERVICE_MANAGER, Role.ADMIN],
          [OPERATIONAL_DASHBOARD_PERMISSION, SUPPORT_READ_PERMISSION, ORDER_READ_PERMISSION],
          AccountStatus.ACTIVE,
        ],
      )) as OperationalAccessRow[];
      row = rows[0];
    } catch {
      this.logger.warn('Operational dashboard authorization could not be verified');
      throw new ServiceUnavailableException('Unable to verify dashboard authorization');
    }

    if (!row || row.isActive !== true || row.status !== AccountStatus.ACTIVE) {
      throw new ForbiddenException('You do not have permission to view the operational dashboard');
    }
    const permissions = effectivePermissions(row.role, new Set(row.permissions ?? []), row.permissionOverrides);
    if (!permissions.has(OPERATIONAL_DASHBOARD_PERMISSION)) {
      throw new ForbiddenException('You do not have permission to view the operational dashboard');
    }
    return {
      support: permissions.has(SUPPORT_READ_PERMISSION),
      orders: permissions.has(ORDER_READ_PERMISSION),
    };
  }

  private async readOperationalSupportCounts(): Promise<OperationalDashboardSupportByStatusDto | null> {
    try {
      const rows = (await this.orderRepo.manager.query(
        `SELECT COUNT(*) FILTER (WHERE status = $1::support_case_status_enum)::int AS "open",
                COUNT(*) FILTER (WHERE status = $2::support_case_status_enum)::int AS "inReview",
                COUNT(*) FILTER (WHERE status = $1::support_case_status_enum
                                      AND case_type = $3::support_case_type_enum)::int AS "replacementOpen",
                COUNT(*) FILTER (WHERE status = $2::support_case_status_enum
                                      AND case_type = $3::support_case_type_enum)::int AS "replacementInReview"
           FROM support_cases
          WHERE status IN ($1::support_case_status_enum, $2::support_case_status_enum)`,
        [SupportCaseStatus.OPEN, SupportCaseStatus.IN_REVIEW, SupportCaseType.TECHNICIAN_REPLACEMENT],
      )) as SupportStatusRow[];
      const row = rows[0];
      if (!row) return null;
      return {
        open: Number(row.open),
        inReview: Number(row.inReview),
        replacementOpen: Number(row.replacementOpen),
        replacementInReview: Number(row.replacementInReview),
      };
    } catch {
      this.logger.warn('Operational dashboard support metrics are unavailable');
      return null;
    }
  }

  private async readOrderTrend(asOf: Date): Promise<OperationalDashboardTrendDto | null> {
    const range = vietnamOrderTrendRange(asOf);
    try {
      const rows = (await this.orderRepo.manager.query(
        `SELECT to_char(o.created_at AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM-DD') AS date,
                COUNT(*)::int AS count
           FROM service_orders o
          WHERE o.created_at >= $1::timestamptz
            AND o.created_at < $2::timestamptz
          GROUP BY to_char(o.created_at AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM-DD')
          ORDER BY date`,
        [range.startAt, range.endAt],
      )) as TrendRow[];
      return {
        timeZone: 'Asia/Ho_Chi_Minh',
        fromDate: range.fromDate,
        toDateExclusive: range.toDateExclusive,
        points: orderTrendPoints(range.fromDate, rows),
      };
    } catch {
      this.logger.warn('Operational dashboard order trend is unavailable');
      return null;
    }
  }

  private async readRecentOrders(): Promise<OperationalDashboardRecentOrderDto[] | null> {
    try {
      const rows = (await this.orderRepo.manager.query(
        `WITH recent_orders AS (
           SELECT o.id, o.booking_id, o.code, o.status, o.created_at, o.scheduled_at
             FROM service_orders o
            WHERE EXISTS (
                    SELECT 1 FROM bookings eligible_booking
                     WHERE eligible_booking.id = o.booking_id
                  )
            ORDER BY o.created_at DESC, o.id DESC
            LIMIT $1::int
         )
         SELECT recent_orders.id AS id,
                recent_orders.code AS code,
                recent_orders.status::text AS status,
                recent_orders.created_at AS "createdAt",
                recent_orders.scheduled_at AS "scheduledAt",
                b.service_name_snapshot AS "serviceName",
                customer.full_name AS "customerName",
                technician.full_name AS "technicianName"
           FROM recent_orders
           INNER JOIN bookings b ON b.id = recent_orders.booking_id
           LEFT JOIN users customer ON customer.id = b.customer_id
           LEFT JOIN LATERAL (
             SELECT ta.technician_id
               FROM technician_assignments ta
              WHERE ta.service_order_id = recent_orders.id
                AND (ta.is_active IS TRUE OR recent_orders.status::text = $2)
              ORDER BY ta.is_active DESC, ta.assigned_at DESC, ta.id DESC
              LIMIT 1
           ) selected_assignment ON TRUE
           LEFT JOIN users technician ON technician.id = selected_assignment.technician_id
          ORDER BY recent_orders.created_at DESC, recent_orders.id DESC`,
        [RECENT_ORDER_LIMIT, ServiceOrderStatus.COMPLETED],
      )) as Array<{
        id: string;
        code: string | null;
        status: string;
        createdAt: Date | string;
        scheduledAt: Date | string | null;
        serviceName: string | null;
        customerName: string | null;
        technicianName: string | null;
      }>;
      return rows.map((row) => {
        const createdAt = isoOrNull(row.createdAt);
        if (!createdAt) throw new Error('Invalid order timestamp');
        return {
          id: row.id,
          code: row.code ?? null,
          status: row.status,
          createdAt,
          scheduledAt: isoOrNull(row.scheduledAt),
          serviceName: row.serviceName ?? null,
          customerName: row.customerName ?? null,
          technicianName: row.technicianName ?? null,
        };
      });
    } catch {
      this.logger.warn('Operational dashboard recent orders are unavailable');
      return null;
    }
  }

  /**
   * Operations dashboard (Service Manager / Admin): preserves legacy totals and
   * adds permission-scoped support/order details plus an independently aggregated ICT trend.
   */
  async getOperationalDashboard(actorId: string): Promise<OperationalDashboardDto> {
    const access = await this.currentOperationalAccess(actorId);
    const asOf = new Date();
    const ordersByStatus = await this.orderRepo
      .createQueryBuilder('o')
      .select('o.status', 'status')
      .addSelect('COUNT(*)', 'count')
      .groupBy('o.status')
      .getRawMany<OperationalDashboardDto['ordersByStatus'][number]>();

    const activeStatuses = new Set([
      ServiceOrderStatus.ACCEPTED,
      ServiceOrderStatus.EN_ROUTE,
      ServiceOrderStatus.UNDER_REPAIR,
    ]);
    const activeOrders = ordersByStatus.reduce(
      (total, row) => total + (activeStatuses.has(row.status as ServiceOrderStatus) ? Number(row.count) : 0),
      0,
    );

    // 30/12/2026: the cancellations a manager still has to review are the Boost ones, the same rule as the
    // cancellation list's "Chờ xét Boost" tab; counting every unreviewed cancellation read 102 against a tab of 0.
    const [boostPending] = await this.cancellationRepo.manager.query(
      `SELECT COUNT(*)::int AS "boostPending" FROM cancellations c WHERE ${BOOST_PENDING_SQL}`,
    ) as Array<{ boostPending: number | string }>;
    const pendingCancellations = Number(boostPending?.boostPending ?? 0);

    const matchingBookings = await this.bookingRepo.count({
      where: [
        { status: BookingStatus.SUBMITTED },
        { status: BookingStatus.MATCHING },
      ],
    });

    // Keep the historical cancellation metric separate from open work and anchor
    // its rolling window to this response's exact 168-hour UTC interval.
    let noDepartureCancellations7d: number | null = null;
    try {
      const [noDeparture] = (await this.cancellationRepo.manager.query(
        `SELECT COUNT(*)::int AS count
           FROM cancellations
          WHERE reason = $2
            AND created_at >= ($1::timestamptz - interval '168 hours')
            AND created_at < $1::timestamptz`,
        [asOf.toISOString(), NO_DEPARTURE_CANCEL_REASON],
      )) as CountRow[];
      if (noDeparture?.count !== undefined && noDeparture.count !== null) {
        const count = Number(noDeparture.count);
        if (Number.isFinite(count)) noDepartureCancellations7d = count;
      }
    } catch {
      this.logger.warn('Operational dashboard no-departure cancellations are unavailable');
    }

    const [trend, recentOrders, supportByStatus] = await Promise.all([
      this.readOrderTrend(asOf),
      access.orders ? this.readRecentOrders() : Promise.resolve(null),
      access.support ? this.readOperationalSupportCounts() : Promise.resolve(null),
    ]);

    // Make one final current-principal snapshot the cutoff for this in-flight response.
    const finalAccess = await this.currentOperationalAccess(actorId);
    const result: OperationalDashboardDto = {
      asOf: asOf.toISOString(),
      ordersByStatus,
      activeOrders,
      matchingBookings,
      pendingCancellations,
    };
    if (noDepartureCancellations7d !== null) {
      result.noDepartureCancellations7d = noDepartureCancellations7d;
    }
    if (trend) result.orderTrend = trend;
    if (access.orders && finalAccess.orders && recentOrders) result.recentOrders = recentOrders;
    if (access.support && finalAccess.support && supportByStatus) {
      result.supportByStatus = supportByStatus;
      result.openSupportCases = supportByStatus.open + supportByStatus.inReview;
      result.openReplacementCases = supportByStatus.replacementOpen + supportByStatus.replacementInReview;
    }
    return result;
  }

  /**
   * System dashboard (Admin):
   * Total users by role, revenue, platform health metrics.
   */
  async getSystemDashboard() {
    const usersByRole = await this.userRepo
      .createQueryBuilder('u')
      .select('u.role', 'role')
      .addSelect('COUNT(*)', 'count')
      .groupBy('u.role')
      .getRawMany();

    const totalOrders = await this.orderRepo.count();
    const completedOrders = await this.orderRepo.count({
      where: { status: ServiceOrderStatus.COMPLETED },
    });

    const revenueResult = await this.invoiceRepo
      .createQueryBuilder('i')
      .select('SUM(i.grand_total)', 'totalRevenue')
      .addSelect('SUM(i.commission_amount)', 'totalCommission')
      .where('i.payment_status = :status', { status: PaymentStatus.PAID })
      .getRawOne();

    return {
      usersByRole,
      totalOrders,
      completedOrders,
      totalRevenue: Number(revenueResult?.totalRevenue || 0),
      totalCommission: Number(revenueResult?.totalCommission || 0),
    };
  }
}
