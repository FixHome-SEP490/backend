export interface OperationalDashboardStatusCountDto {
  status: string;
  count: string;
}

export interface OperationalDashboardTrendPointDto {
  date: string;
  count: number;
}

export interface OperationalDashboardTrendDto {
  timeZone: 'Asia/Ho_Chi_Minh';
  fromDate: string;
  toDateExclusive: string;
  points: OperationalDashboardTrendPointDto[];
}

export interface OperationalDashboardSupportByStatusDto {
  open: number;
  inReview: number;
  replacementOpen: number;
  replacementInReview: number;
}

export interface OperationalDashboardRecentOrderDto {
  id: string;
  code: string | null;
  status: string;
  createdAt: string;
  scheduledAt: string | null;
  serviceName: string | null;
  customerName: string | null;
  technicianName: string | null;
}

/** Additive read model for GET /dashboard/operations; optional scopes may be absent. */
export interface OperationalDashboardDto {
  asOf: string;
  ordersByStatus: OperationalDashboardStatusCountDto[];
  activeOrders: number;
  matchingBookings: number;
  pendingCancellations: number;
  openReplacementCases?: number;
  openSupportCases?: number;
  supportByStatus?: OperationalDashboardSupportByStatusDto;
  noDepartureCancellations7d?: number;
  orderTrend?: OperationalDashboardTrendDto;
  recentOrders?: OperationalDashboardRecentOrderDto[];
}
