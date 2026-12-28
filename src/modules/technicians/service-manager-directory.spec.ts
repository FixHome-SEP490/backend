import { HEADERS_METADATA, HTTP_CODE_METADATA, METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { RequestMethod } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { describe, expect, it, vi } from 'vitest';
import { RISK_RATE_LIMITS } from '../../common/rate-limit/risk-rate-limit';
import { AccountStatus, Role, VerificationStatus } from '../../shared/enums';
import { DirectoryContactLookupDto } from './dto/service-manager-directory.dto';
import { ServiceManagerDirectoryController } from './service-manager-directory.controller';
import { ServiceManagerDirectoryService, contactLookupMatch, parentContext, vietnamDateBounds } from './service-manager-directory.service';

const ACTOR = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const uuid = (n: number) => `00000000-0000-4000-8000-${n.toString().padStart(12, '0')}`;
const staffAccess = (permissions: string[], role = Role.SERVICE_MANAGER, permissionOverrides: Record<string, boolean> | null = null) => ({
  role,
  isActive: true,
  status: AccountStatus.ACTIVE,
  permissions,
  permissionOverrides,
});

class FakeQueryBuilder {
  conditions: Array<{ sql: string; params?: Record<string, unknown> }> = [];
  selects: string[] = [];
  limitValue = 0;
  offsetValue = 0;
  countSnapshot: string[] = [];
  orderBys: unknown[][] = [];

  constructor(private readonly rows: Record<string, unknown>[], private readonly calls: { countConditions: string[][] }) {}
  clone() {
    const copy = new FakeQueryBuilder(this.rows, this.calls);
    copy.conditions = [...this.conditions];
    copy.selects = [...this.selects];
    return copy;
  }
  leftJoin() { return this; }
  where(sql: string, params?: Record<string, unknown>) { this.conditions.push({ sql, params }); return this; }
  andWhere(sql: string, params?: Record<string, unknown>) { this.conditions.push({ sql, params }); return this; }
  select(sql: string) { this.selects = [sql]; if (sql.includes('COUNT(')) this.countSnapshot = this.conditions.map((condition) => condition.sql); return this; }
  addSelect(sql: string) { this.selects.push(sql); return this; }
  orderBy(...args: unknown[]) { this.orderBys.push(args); return this; }
  addOrderBy() { return this; }
  limit(value: number) { this.limitValue = value; return this; }
  offset(value: number) { this.offsetValue = value; return this; }
  setParameters() { return this; }
  async getRawOne<T>() {
    this.calls.countConditions.push([...this.countSnapshot]);
    return (this.selects.some((select) => select.includes('COUNT('))
      ? { total: this.rows.length }
      : this.rows[0]) as T;
  }
  async getRawMany<T>() { return this.rows.slice(this.offsetValue, this.offsetValue + this.limitValue) as T[]; }
}

function fixture(options: {
  rows?: Record<string, unknown>[];
  access?: Record<string, unknown>;
  accessSnapshots?: Record<string, unknown>[];
  authFailureOn?: number;
  customerRow?: Record<string, unknown>;
  currentVisitFacts?: Record<string, unknown>[];
  selectedVisitFacts?: Record<string, unknown>[];
  officeVisitHistory?: Record<string, unknown>[];
  kycRows?: Record<string, unknown>[];
  schedules?: Record<string, unknown>[];
  supportRows?: Record<string, unknown>[];
  warrantyRows?: Record<string, unknown>[];
  audit?: { logWithManagerStrict: ReturnType<typeof vi.fn> } | null;
} = {}) {
  const rows = options.rows ?? [];
  const calls = { countConditions: [] as string[][], sql: [] as string[], params: [] as unknown[][], authReads: 0 };
  const qb = new FakeQueryBuilder(rows, calls);
  const dataSource = {
    getRepository: vi.fn(() => ({ createQueryBuilder: vi.fn(() => qb) })),
    query: vi.fn(async (sql: string, params: unknown[] = []) => {
      calls.sql.push(sql);
      calls.params.push(params);
      if (sql.includes('FROM users u') && sql.includes('permission_overrides')) {
        calls.authReads += 1;
        if (options.authFailureOn === calls.authReads) throw new Error('simulated authorization read failure');
        return [options.accessSnapshots?.[calls.authReads - 1] ?? options.access ?? {
          role: Role.SERVICE_MANAGER,
          isActive: true,
          status: AccountStatus.ACTIVE,
          permissions: ['user:read_all'],
          permissionOverrides: null,
        }];
      }
      if (sql.includes('FROM users WHERE id = $1::uuid')) return options.customerRow ? [options.customerRow] : [];
      if (sql.includes('FROM unnest($1::uuid[]) AS requested(technician_id)')) return options.officeVisitHistory ?? [];
      if (sql.includes('AS "hasScheduledVisit"') && sql.includes('next_visit')) {
        return sql.includes('FROM unnest($1::uuid[], $2::uuid[]) AS selected(user_id, review_attempt_id)')
          ? options.selectedVisitFacts ?? []
          : options.currentVisitFacts ?? [];
      }
      if (sql.includes('FROM technician_verifications tv')) return options.kycRows ?? [];
      if (sql.includes('FROM technician_schedules')) return options.schedules ?? [];
      if (sql.includes('FROM support_cases sc')) return options.supportRows ?? [];
      if (sql.includes('warranty_claims wc')) return options.warrantyRows ?? [];
      return [];
    }),
    transaction: vi.fn(async (work: (manager: unknown) => Promise<unknown>) => work({ transactional: true })),
  };
  const audit = options.audit === undefined ? { logWithManagerStrict: vi.fn(async () => undefined) } : options.audit;
  return { service: new ServiceManagerDirectoryService(dataSource as never, (audit ?? undefined) as never), dataSource, qb, calls, audit };
}

function technicianRow(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    profileId: null,
    fullName: 'Nguyễn An',
    email: 'an@example.com',
    phoneNumber: '0901234567',
    accountStatus: AccountStatus.ACTIVE,
    isActive: true,
    reputationPoints: 100,
    createdAt: new Date('2026-12-01T00:00:00.000Z'),
    verificationStatus: null,
    onboardingStatus: null,
    identityVerifiedAt: null,
    reviewMode: null,
    reviewAttemptId: null,
    profileRejectionReason: null,
    isAvailable: null,
    workSuspendedUntil: null,
    averageRating: null,
    ratingCount: 0,
    reliabilityScore: null,
    yearsExperience: null,
    serviceRadiusKm: null,
    priorityBoostUntil: null,
    ...overrides,
  };
}

describe('ServiceManagerDirectoryService', () => {
  it('counts filtered technician results before paging and caps pages at 100 via DTO contract', async () => {
    const rows = Array.from({ length: 150 }, (_, i) => technicianRow(uuid(i + 1)));
    const { service, qb, calls } = fixture({ rows });
    const result = await service.listTechnicians(ACTOR, { availability: 'receiving', page: 2, pageSize: 20 } as never);

    expect(result.meta).toEqual({ page: 2, pageSize: 20, total: 150, totalPages: 8 });
    expect(result.data).toHaveLength(20);
    expect(qb.limitValue).toBe(20);
    expect(qb.offsetValue).toBe(20);
    expect(calls.countConditions[0].some((condition) => condition.includes("'time_off'") && condition.includes("= 'receiving'"))).toBe(true);
    const scheduleState = qb.conditions.find((condition) => condition.sql.includes('tp.is_available IS NOT TRUE'));
    expect(scheduleState?.sql).toContain('tp.onboarding_status::text IS DISTINCT FROM :availabilityOnboardingApproval');
    expect(scheduleState?.params?.availabilityOnboardingApproval).toBe('approved');
    const receivingCondition = qb.conditions.find((condition) => condition.params?.availabilityAccountStatus);
    expect(receivingCondition?.sql).toContain('u.status::text');
    expect(receivingCondition?.sql).toContain('u.is_active IS TRUE');
    expect(receivingCondition?.sql).toContain('tp.verification_status::text');
    expect(receivingCondition?.sql).toContain('tp.work_suspended_until');
  });

  it('FH-10: each card group follows the other filters, not its own; identity counts need the identity permission', async () => {
    const { service, calls, qb } = fixture({ rows: [technicianRow(uuid(1))] });
    const { data } = await service.technicianCounts(ACTOR, { availability: 'paused', verificationStatus: 'verified', provinceCode: '01' } as never);
    expect(Object.keys(data.availability)).toEqual(['all', 'receiving', 'paused', 'off_hours', 'time_off', 'no_schedule']);
    expect(Object.keys(data.verificationStatus)).toEqual(['all', 'pending', 'verified', 'rejected']);
    expect(calls.countConditions).toHaveLength(2);
    expect(qb.conditions.filter((condition) => condition.sql.includes('tsa.province_code'))).toHaveLength(2);
    // Each filter is applied once: to the other group.
    expect(qb.conditions.filter((condition) => condition.sql.includes("= 'paused'"))).toHaveLength(1);
    expect(qb.conditions.filter((condition) => condition.sql.includes(':verificationStatus'))).toHaveLength(1);

    expect((await service.customerCounts(ACTOR, {} as never)).data).toMatchObject({ status: { all: 0 }, identityStatus: null });
    await expect(service.customerCounts(ACTOR, { identityStatus: 'pending' } as never)).rejects.toMatchObject({ response: { code: 'RBAC_FORBIDDEN' } });
  });

  it('keeps a verified identity out of receiving state before final profile approval', async () => {
    const profileId = uuid(101);
    const schedules = Array.from({ length: 7 }, (_, dayOfWeek) => ({
      profileId, dayOfWeek, startTime: '00:00', endTime: '23:59:59',
    }));
    const { service } = fixture({
      rows: [technicianRow(uuid(1), {
        profileId, isAvailable: true, verificationStatus: VerificationStatus.VERIFIED, onboardingStatus: 'submitted',
      })],
      schedules,
    });

    const result = await service.listTechnicians(ACTOR, {} as never);
    expect(result.data[0].availability).toMatchObject({ state: 'paused', receiving: false, isManualAvailable: true });
  });

  it('uses accent-folded name and normalized phone search without searching identity or address fields', async () => {
    const { service, qb, calls } = fixture({ rows: [technicianRow(uuid(1))] });
    await service.listTechnicians(ACTOR, { search: 'Nguyễn' } as never);
    const nameSearch = qb.conditions.find((condition) => condition.sql.includes('translate(lower(COALESCE'));
    expect(nameSearch?.params?.directoryFolded).toBe('%nguyen%');
    expect(qb.conditions.some((condition) => /citizen_id_number|full_address|address_text_snapshot/i.test(condition.sql))).toBe(false);

    await service.listTechnicians(ACTOR, { search: '+84 90 123 4567' } as never);
    const phoneSearch = qb.conditions.find((condition) => condition.params?.directoryPhoneDigits);
    expect(phoneSearch?.params?.directoryPhoneDigits).toBe('%0901234567%');
    expect(phoneSearch?.sql).toContain(' OR ');
    expect(phoneSearch?.sql).toContain('u.phone_number');
    expect(calls.sql.some((sql) => /citizen_id_number|full_address|address_text_snapshot/i.test(sql))).toBe(false);
  });

  it('revalidates the base permission from the direct database snapshot and rejects revocation', async () => {
    const { service } = fixture({ access: {
      role: Role.SERVICE_MANAGER,
      isActive: true,
      status: AccountStatus.ACTIVE,
      permissions: ['user:read_all'],
      permissionOverrides: { 'user:read_all': false },
    } });
    await expect(service.listCustomers(ACTOR, {} as never)).rejects.toMatchObject({ response: { code: 'RBAC_FORBIDDEN' } });
  });

  it('rejects wrong-role access even when the permission code is present', async () => {
    const { service } = fixture({ access: {
      role: Role.CUSTOMER,
      isActive: true,
      status: AccountStatus.ACTIVE,
      permissions: ['user:read_all'],
      permissionOverrides: null,
    } });
    await expect(service.listCustomers(ACTOR, {} as never)).rejects.toMatchObject({ response: { code: 'RBAC_FORBIDDEN' } });
  });

  it('returns null for sections whose fresh permission is unavailable and skips their reads', async () => {
    const { service, calls } = fixture({
      rows: [technicianRow(uuid(1))],
      access: {
        role: Role.SERVICE_MANAGER,
        isActive: true,
        status: AccountStatus.ACTIVE,
        permissions: ['user:read_all'],
        permissionOverrides: null,
      },
    });
    const detail = await service.technicianDetail(ACTOR, uuid(1));

    expect(detail.availableSections).toEqual({ orders: false, bookings: false, support: false, warranty: false, reputation: false, kyc: false });
    expect(detail.availableSections).not.toHaveProperty('role');
    expect(detail.orderCounts).toBeNull();
    expect(detail.recentOrders).toBeNull();
    expect(detail.supportCases).toBeNull();
    expect(detail.warrantyClaims).toBeNull();
    expect(detail.reputationEvents).toBeNull();
    expect(detail.officeVisits).toBeNull();
    expect(calls.sql.some((sql) => /FROM service_orders|FROM support_cases|FROM warranty_claims|FROM reputation_events|FROM technician_office_visits/i.test(sql))).toBe(false);
  });

  it('performs a final authorization read for each of the five directory responses', async () => {
    const technician = technicianRow(uuid(1), { profileId: uuid(101) });
    const customer = {
      id: uuid(2), fullName: 'Mai An', email: 'mai@example.com', phoneNumber: '0912345678',
      accountStatus: AccountStatus.ACTIVE, bookingSuspendedUntil: null, reputationPoints: 0,
      createdAt: new Date('2026-12-01T00:00:00.000Z'),
    };
    const { service, calls } = fixture({ rows: [technician], customerRow: customer });

    await service.listTechnicians(ACTOR, {} as never);
    await service.technicianSchedule(ACTOR, technician.id, {} as never);
    await service.technicianDetail(ACTOR, technician.id);
    await service.listCustomers(ACTOR, {} as never);
    await service.customerDetail(ACTOR, customer.id);

    expect(calls.authReads).toBe(10);
  });

  it('fails closed on role or base-permission loss after reading directory data', async () => {
    const roleChange = fixture({ rows: [technicianRow(uuid(1))], accessSnapshots: [
      staffAccess(['user:read_all']),
      staffAccess(['user:read_all'], Role.ADMIN),
    ] });
    await expect(roleChange.service.listCustomers(ACTOR, {} as never)).rejects.toMatchObject({ response: { code: 'RBAC_FORBIDDEN' } });
    expect(roleChange.calls.authReads).toBe(2);

    const permissionLoss = fixture({ rows: [technicianRow(uuid(1))], accessSnapshots: [
      staffAccess(['user:read_all']),
      staffAccess(['user:read_all'], Role.SERVICE_MANAGER, { 'user:read_all': false }),
    ] });
    await expect(permissionLoss.service.listCustomers(ACTOR, {} as never)).rejects.toMatchObject({ response: { code: 'RBAC_FORBIDDEN' } });
    expect(permissionLoss.calls.authReads).toBe(2);
  });

  it('returns 503 when the final authorization read fails after data was read', async () => {
    const { service, calls } = fixture({ rows: [technicianRow(uuid(1))], authFailureOn: 2 });
    await expect(service.listCustomers(ACTOR, {} as never)).rejects.toMatchObject({
      status: 503,
      response: { message: 'Unable to verify directory authorization' },
    });
    expect(calls.authReads).toBe(2);
    expect(calls.sql.some((sql) => sql.includes('FROM customer_verifications'))).toBe(true);
  });

  it('intersects section permission at both reads and never adopts a permission granted mid-request', async () => {
    const techId = uuid(1);
    const fullPermissions = ['user:read_all', 'order:read_related', 'booking:read_all', 'support:read_all', 'strike:read_all', 'technician:verify'];
    const revoked = fixture({ rows: [technicianRow(techId)], accessSnapshots: [
      staffAccess(fullPermissions),
      staffAccess(['user:read_all']),
    ] });
    const revokedDetail = await revoked.service.technicianDetail(ACTOR, techId);
    expect(revokedDetail.availableSections).toEqual({ orders: false, bookings: false, support: false, warranty: false, reputation: false, kyc: false });
    expect(revokedDetail.availableSections).not.toHaveProperty('role');
    expect(revokedDetail.orderCounts).toBeNull();
    expect(revokedDetail.recentOrders).toBeNull();
    expect(revokedDetail.supportCases).toBeNull();
    expect(revokedDetail.warrantyClaims).toBeNull();
    expect(revokedDetail.reputationEvents).toBeNull();
    expect(revokedDetail.officeVisits).toBeNull();
    expect(revoked.calls.sql.some((sql) => /FROM service_orders|FROM support_cases|FROM warranty_claims|FROM reputation_events|FROM technician_office_visits/i.test(sql))).toBe(true);

    const granted = fixture({ rows: [technicianRow(techId)], accessSnapshots: [
      staffAccess(['user:read_all']),
      staffAccess(fullPermissions),
    ] });
    const grantedDetail = await granted.service.technicianDetail(ACTOR, techId);
    expect(grantedDetail.availableSections).toEqual({ orders: false, bookings: false, support: false, warranty: false, reputation: false, kyc: false });
    expect(grantedDetail.orderCounts).toBeNull();
    expect(granted.calls.sql.some((sql) => /FROM service_orders|FROM support_cases|FROM warranty_claims|FROM reputation_events|FROM technician_office_visits/i.test(sql))).toBe(false);
  });

  it('protects KYC-filter membership and totals at both authorization reads', async () => {
    const denied = fixture({ access: staffAccess(['user:read_all']) });
    await expect(denied.service.listCustomers(ACTOR, { identityStatus: 'verified' } as never)).rejects.toMatchObject({ response: { code: 'RBAC_FORBIDDEN' } });
    expect(denied.calls.authReads).toBe(1);

    const revoked = fixture({ rows: [technicianRow(uuid(1))], accessSnapshots: [
      staffAccess(['user:read_all', 'technician:verify']),
      staffAccess(['user:read_all'], Role.SERVICE_MANAGER, { 'technician:verify': false }),
    ] });
    await expect(revoked.service.listCustomers(ACTOR, { identityStatus: 'verified' } as never)).rejects.toMatchObject({ response: { code: 'RBAC_FORBIDDEN' } });
    expect(revoked.calls.authReads).toBe(2);
  });

  it('nulls customer counts and nested links when section permission is lost at the final check', async () => {
    const customer = {
      id: uuid(2), fullName: 'Mai An', email: 'mai@example.com', phoneNumber: '0912345678',
      accountStatus: AccountStatus.ACTIVE, bookingSuspendedUntil: null, reputationPoints: 0,
      createdAt: new Date('2026-12-01T00:00:00.000Z'),
    };
    const fullPermissions = ['user:read_all', 'order:read_related', 'booking:read_all', 'support:read_all', 'strike:read_all', 'technician:verify'];
    const directory = fixture({ rows: [customer], accessSnapshots: [staffAccess(fullPermissions), staffAccess(['user:read_all'])] });
    const list = await directory.service.listCustomers(ACTOR, {} as never);
    expect(list.data[0]).toMatchObject({ activeBookingsCount: null, activeOrdersCount: null, latestOrderAt: null });

    const detailFixture = fixture({ customerRow: customer, accessSnapshots: [staffAccess(fullPermissions), staffAccess(['user:read_all'])] });
    const detail = await detailFixture.service.customerDetail(ACTOR, customer.id);
    expect(detail.availableSections).toEqual({ orders: false, bookings: false, support: false, warranty: false, reputation: false, kyc: false });
    expect(detail.identityReviewedAt).toBeNull();
    expect(detail.recentBookings).toBeNull();
    expect(detail.recentOrders).toBeNull();
    expect(detail.supportCases).toBeNull();
    expect(detail.warrantyClaims).toBeNull();
  });

  it('requires order permission before orders_desc and fails if it is revoked before return', async () => {
    const denied = fixture({ access: staffAccess(['user:read_all']) });
    await expect(denied.service.listTechnicians(ACTOR, { sort: 'orders_desc' } as never)).rejects.toMatchObject({ response: { code: 'RBAC_FORBIDDEN' } });
    expect(denied.qb.orderBys).toHaveLength(0);

    const revoked = fixture({ rows: [technicianRow(uuid(1))], accessSnapshots: [
      staffAccess(['user:read_all', 'order:read_related']),
      staffAccess(['user:read_all'], Role.SERVICE_MANAGER, { 'order:read_related': false }),
    ] });
    await expect(revoked.service.listTechnicians(ACTOR, { sort: 'orders_desc' } as never)).rejects.toMatchObject({ response: { code: 'RBAC_FORBIDDEN' } });
    expect(revoked.calls.authReads).toBe(2);
  });

  it('finds current-attempt legacy visit facts even when bounded history contains only older visits', async () => {
    const techId = uuid(1);
    const olderHistory = Array.from({ length: 10 }, (_, index) => ({
      id: uuid(200 + index), technicianId: techId, reviewAttemptId: 'older-attempt', status: 'attended',
      scheduledAt: new Date(`2026-10-${String(index + 1).padStart(2, '0')}T10:00:00.000Z`), officeName: 'Old office',
    }));
    const { service, calls } = fixture({
      rows: [technicianRow(techId, {
        profileId: uuid(101), reviewAttemptId: null, onboardingStatus: 'submitted',
        verificationStatus: VerificationStatus.PENDING, identityVerifiedAt: new Date('2026-09-01T00:00:00.000Z'),
        reviewMode: 'in_person',
      })],
      access: staffAccess(['user:read_all', 'technician:verify']),
      kycRows: [{ id: techId, status: VerificationStatus.VERIFIED }],
      officeVisitHistory: olderHistory,
      selectedVisitFacts: [{
        id: techId, hasScheduledVisit: true, hasAttendedVisit: false, nextVisitId: uuid(250),
        nextVisitStatus: 'scheduled', nextVisitAt: new Date('2099-01-01T03:00:00.000Z'), nextVisitOfficeName: 'Current office',
      }],
    });

    const detail = await service.technicianDetail(ACTOR, techId);
    const factsIndex = calls.sql.findIndex((sql) => sql.includes('AS "hasScheduledVisit"') && sql.includes('next_visit'));
    const factsSql = calls.sql[factsIndex];
    expect(factsSql).toContain('IS NOT DISTINCT FROM selected.review_attempt_id');
    expect(calls.params[factsIndex][1]).toEqual([null]);
    expect(detail.profileStatus.reviewStage).toBe('visit_scheduled');
    expect(detail.nextOfficeVisit).toMatchObject({ id: uuid(250), officeName: 'Current office', isCurrentAttempt: true });
    expect(detail.officeVisits).toHaveLength(10);
    expect(detail.officeVisits.every((visit) => visit.isCurrentAttempt === false)).toBe(true);
  });

  it('uses the review-attempt id captured with the technician row when the profile changes during the read', async () => {
    const techId = uuid(1);
    const currentVisit = {
      id: uuid(251), technicianId: techId, reviewAttemptId: 'attempt-new', status: 'scheduled',
      scheduledAt: new Date('2099-01-01T03:00:00.000Z'), officeName: 'New attempt office',
    };
    const { service, calls } = fixture({
      rows: [technicianRow(techId, {
        profileId: uuid(101), reviewAttemptId: 'attempt-old', onboardingStatus: 'submitted',
        verificationStatus: VerificationStatus.PENDING, identityVerifiedAt: new Date('2026-09-01T00:00:00.000Z'),
        reviewMode: 'in_person',
      })],
      access: staffAccess(['user:read_all', 'technician:verify']),
      kycRows: [{ id: techId, status: VerificationStatus.VERIFIED }],
      officeVisitHistory: [currentVisit],
      currentVisitFacts: [{
        id: techId, hasScheduledVisit: true, hasAttendedVisit: false, nextVisitId: currentVisit.id,
        nextVisitStatus: 'scheduled', nextVisitAt: currentVisit.scheduledAt, nextVisitOfficeName: currentVisit.officeName,
      }],
      selectedVisitFacts: [{ id: techId, hasScheduledVisit: false, hasAttendedVisit: false, nextVisitId: null,
        nextVisitStatus: null, nextVisitAt: null, nextVisitOfficeName: null }],
    });

    const detail = await service.technicianDetail(ACTOR, techId);
    const factsIndex = calls.sql.findIndex((sql) => sql.includes('AS "hasScheduledVisit"') && sql.includes('next_visit'));
    expect(calls.sql[factsIndex]).toContain('FROM unnest($1::uuid[], $2::uuid[]) AS selected(user_id, review_attempt_id)');
    expect(calls.sql[factsIndex]).toContain('IS NOT DISTINCT FROM selected.review_attempt_id');
    expect(calls.sql[factsIndex]).not.toContain('FROM technician_profiles tp');
    expect(calls.params[factsIndex][0]).toEqual([techId]);
    expect(calls.params[factsIndex][1]).toEqual(['attempt-old']);
    expect(detail.profileStatus.reviewStage).toBe('visit_required');
    expect(detail.nextOfficeVisit).toBeNull();
    expect(detail.officeVisits[0]).toMatchObject({ id: currentVisit.id, isCurrentAttempt: false });
  });

  it('groups name, phone, UUID and directory display-code search terms under the role predicate', async () => {
    const { service, qb } = fixture({ rows: [technicianRow(uuid(1))] });
    await service.listTechnicians(ACTOR, { search: '0901234567' } as never);
    const phoneGroup = qb.conditions.find((condition) => condition.params?.directoryPhoneDigits);
    expect(phoneGroup?.sql).toContain(' OR ');
    expect(phoneGroup?.params?.directoryPhoneDigits).toBe('%0901234567%');
    expect(phoneGroup?.sql).toContain(' OR u.id::text LIKE :directoryIdPrefix');
    expect(qb.conditions[0].sql).toContain('u.role');

    await service.listTechnicians(ACTOR, { search: uuid(1) } as never);
    const idGroup = qb.conditions.filter((condition) => condition.params?.directoryFolded).at(-1);
    expect(idGroup?.params?.directoryIdPrefix).toBe(`${uuid(1)}%`);

    await service.listTechnicians(ACTOR, { search: uuid(1).slice(0, 12) } as never);
    const prefixGroup = qb.conditions.filter((condition) => condition.params?.directoryFolded).at(-1);
    expect(prefixGroup?.params?.directoryIdPrefix).toBe(`${uuid(1).slice(0, 12)}%`);

    await service.listTechnicians(ACTOR, { search: 'KTV-00000000' } as never);
    const techCodeGroup = qb.conditions.filter((condition) => condition.params?.directoryFolded).at(-1);
    expect(techCodeGroup?.params?.directoryDisplayCodePrefix).toBe('00000000%');

    await service.listTechnicians(ACTOR, { search: 'KH-00000000' } as never);
    const foreignCodeGroup = qb.conditions.filter((condition) => condition.params?.directoryFolded).at(-1);
    expect(foreignCodeGroup?.params?.directoryDisplayCodePrefix).toBeUndefined();
    expect(foreignCodeGroup?.params?.directoryIdPrefix).toBeUndefined();
  });

  it('only uses the KTV/KH code prefix in its corresponding directory', async () => {
    const { service, qb } = fixture({ rows: [technicianRow(uuid(1))] });
    await service.listCustomers(ACTOR, { search: 'KH-00000000' } as never);
    const customerCodeGroup = qb.conditions.filter((condition) => condition.params?.directoryFolded).at(-1);
    expect(customerCodeGroup?.params?.directoryDisplayCodePrefix).toBe('00000000%');

    await service.listCustomers(ACTOR, { search: 'KTV-00000000' } as never);
    const foreignCodeGroup = qb.conditions.filter((condition) => condition.params?.directoryFolded).at(-1);
    expect(foreignCodeGroup?.params?.directoryDisplayCodePrefix).toBeUndefined();
  });

  it('returns masked contact fields and omits private columns from technician list rows', async () => {
    const { service } = fixture({ rows: [technicianRow(uuid(1))] });
    const result = await service.listTechnicians(ACTOR, {} as never);
    expect(result.data[0]).toMatchObject({ maskedPhone: '090••••567', maskedEmail: 'a***@example.com', averageRating: null, ratingCount: 0 });
    expect(result.data[0]).not.toHaveProperty('phoneNumber');
    expect(result.data[0]).not.toHaveProperty('email');
    for (const key of ['citizenIdNumber', 'dateOfBirth', 'gender', 'fullAddress', 'latitude', 'longitude', 'walletBalance', 'grandTotal']) {
      expect(result.data[0]).not.toHaveProperty(key);
    }
  });

  it('uses strict Vietnam calendar dates and half-open ICT range bounds', () => {
    expect(() => vietnamDateBounds('2026-02-31', 7)).toThrow(/valid YYYY-MM-DD/);
    const bounds = vietnamDateBounds('2026-03-01', 7);
    expect(bounds.from.toISOString()).toBe('2026-02-28T17:00:00.000Z');
    expect(bounds.toExclusive.toISOString()).toBe('2026-03-07T17:00:00.000Z');
    expect(vietnamDateBounds('0004-02-29', 1).toDateExclusive).toBe('0004-03-01');
    expect(() => vietnamDateBounds('2026-03-01', 15)).toThrow(/between 1 and 14/);
  });
});

describe('L07 parent context and exact contact lookup (SM UAT closure 23/12)', () => {
  const FULL = ['user:read_all', 'order:read_related', 'booking:read_all', 'support:read_all', 'strike:read_all', 'technician:verify'];
  const customerRow = (id: string) => ({
    id, fullName: 'Mai An', email: 'an@example.com', phoneNumber: '0901234567',
    accountStatus: AccountStatus.ACTIVE, bookingSuspendedUntil: null, reputationPoints: 0,
    createdAt: new Date('2026-12-01T00:00:00.000Z'),
  });
  const orderParent = {
    serviceOrderId: uuid(9), orderFound: uuid(9), orderCode: 'SO-9', orderStatus: 'cancelled',
    orderServiceName: 'Vệ sinh điều hòa', orderCreatedAt: new Date('2026-12-20T01:00:00.000Z'),
  };

  it('F4: the order is the parent when set, else the booking; general only when both are null', () => {
    const both = { ...orderParent, bookingId: uuid(8), bookingFound: uuid(8), bookingStatus: 'matched', bookingServiceName: 'Vệ sinh điều hòa' };
    expect(parentContext(both, { orders: true, bookings: true })).toEqual({
      kind: 'order',
      order: { id: uuid(9), code: 'SO-9', status: 'cancelled', serviceName: 'Vệ sinh điều hòa', createdAt: '2026-12-20T01:00:00.000Z' },
      booking: { id: uuid(8), status: 'matched', serviceName: 'Vệ sinh điều hòa', createdAt: null },
      orderMissing: false,
      bookingMissing: false,
    });
    expect(parentContext(both, { orders: true, bookings: false })).toMatchObject({ kind: 'order', booking: null });
    expect(parentContext({ serviceOrderId: null, bookingId: uuid(8), bookingFound: uuid(8), bookingStatus: 'closed' }, { orders: false, bookings: true }))
      .toMatchObject({ kind: 'booking', order: null, booking: { id: uuid(8), status: 'closed' } });
    expect(parentContext({ serviceOrderId: null, bookingId: null }, { orders: false, bookings: false }))
      .toEqual({ kind: 'general', order: null, booking: null, orderMissing: false, bookingMissing: false });
  });

  it('F4: a parent the viewer may not read is restricted and says nothing about it', () => {
    const hidden = { kind: 'restricted', order: null, booking: null, orderMissing: false, bookingMissing: false };
    expect(parentContext({ ...orderParent, bookingId: uuid(8), bookingFound: uuid(8) }, { orders: false, bookings: true })).toEqual(hidden);
    expect(parentContext({ serviceOrderId: null, bookingId: uuid(8), bookingFound: uuid(8) }, { orders: true, bookings: false })).toEqual(hidden);
    expect(parentContext({ serviceOrderId: uuid(9), orderFound: null }, { orders: false, bookings: false })).toEqual(hidden);
  });

  it('flags a reference whose row is gone instead of inventing a code', () => {
    expect(parentContext({ serviceOrderId: uuid(9), orderFound: null, orderCode: null }, { orders: true, bookings: true })).toEqual({
      kind: 'order', order: { id: uuid(9), code: null, status: null, serviceName: null, createdAt: null }, booking: null,
      orderMissing: true, bookingMissing: false,
    });
    expect(parentContext({ serviceOrderId: null, bookingId: uuid(8), bookingFound: null }, { orders: false, bookings: true }))
      .toMatchObject({ kind: 'booking', bookingMissing: true, booking: { id: uuid(8), status: null } });
  });

  it('detail support and warranty refs carry the context under the final sections and never read the free-text reason', async () => {
    const supportRows = [{
      id: uuid(30), status: 'open', type: 'quality', createdAt: new Date('2026-12-21T01:00:00.000Z'),
      reasonCode: 'TECH_LATE', resolutionCode: null, ...orderParent, bookingId: null, bookingFound: null,
    }, {
      id: uuid(31), status: 'open', type: 'other', createdAt: new Date('2026-12-21T02:00:00.000Z'),
      reasonCode: null, resolutionCode: null, serviceOrderId: null, bookingId: null,
    }];
    const warrantyRows = [{ id: uuid(40), status: 'pending', scheduledAt: null, createdAt: new Date('2026-12-22T01:00:00.000Z'), ...orderParent, orderStatus: 'completed' }];
    const kept = fixture({ rows: [technicianRow(uuid(1))], access: staffAccess(FULL), supportRows, warrantyRows });
    const detail = await kept.service.technicianDetail(ACTOR, uuid(1));
    expect(detail.supportCases?.[0]).toMatchObject({
      id: uuid(30), code: null, reasonCode: 'TECH_LATE', context: { kind: 'order', order: { code: 'SO-9', status: 'cancelled' }, orderMissing: false },
    });
    expect(detail.supportCases?.[0]).not.toHaveProperty('reason');
    expect(detail.supportCases?.[1].context).toMatchObject({ kind: 'general', order: null, booking: null });
    expect(detail.warrantyClaims?.[0]).toMatchObject({ code: null, context: { kind: 'order', order: { code: 'SO-9', status: 'completed' } } });
    const supportSql = kept.calls.sql.find((sql) => sql.includes('FROM support_cases sc')) ?? '';
    expect(supportSql).toContain('sc.technician_id = $1');
    expect(supportSql).not.toMatch(/\bsc\.reason\b|\bdescription\b/);

    const ordersRevoked = fixture({
      rows: [technicianRow(uuid(1))],
      accessSnapshots: [staffAccess(FULL), staffAccess(FULL.filter((code) => code !== 'order:read_related'))],
      supportRows, warrantyRows,
    });
    const revoked = await ordersRevoked.service.technicianDetail(ACTOR, uuid(1));
    expect(revoked.supportCases?.[0].context).toEqual({ kind: 'restricted', order: null, booking: null, orderMissing: false, bookingMissing: false });
    expect(revoked.supportCases?.[1].context.kind).toBe('general');
    expect(revoked.warrantyClaims?.[0].context.kind).toBe('restricted');
  });

  it('customer detail and the technician schedule use the same context', async () => {
    const supportRows = [{ id: uuid(32), status: 'open', type: 'quality', createdAt: null, serviceOrderId: null, bookingId: uuid(8), bookingFound: uuid(8), bookingStatus: 'closed' }];
    const customer = fixture({ customerRow: customerRow(uuid(2)), access: staffAccess(FULL), supportRows });
    const detail = await customer.service.customerDetail(ACTOR, uuid(2));
    expect(detail.supportCases?.[0].context).toMatchObject({ kind: 'booking', booking: { id: uuid(8), status: 'closed' } });
    expect(customer.calls.sql.find((sql) => sql.includes('FROM support_cases sc'))).toContain('sc.customer_id = $1');

    const warrantyRows = [{ id: uuid(41), status: 'scheduled', scheduledAt: new Date('2026-12-24T02:00:00.000Z'), createdAt: null, ...orderParent }];
    const schedule = fixture({ rows: [technicianRow(uuid(1), { profileId: uuid(101) })], access: staffAccess(FULL), warrantyRows });
    const result = await schedule.service.technicianSchedule(ACTOR, uuid(1), {} as never);
    expect(result.warrantyVisits?.[0].context).toMatchObject({ kind: 'order', order: { code: 'SO-9' } });
  });

  it('B6: looks a phone up whole in every stored form on the raw column, never by substring', async () => {
    for (const phone of ['+84 90 123 4567', '84901234567', '090.123.4567', '0901234567']) {
      const { service, qb } = fixture({ rows: [technicianRow(uuid(1))] });
      const result = await service.contactLookup(ACTOR, 'technician', { phone } as never);
      const exact = qb.conditions.find((condition) => condition.params?.contactLookupPhones);
      expect(exact?.sql).toBe('u.phone_number IN (:...contactLookupPhones)');
      expect(exact?.params?.contactLookupPhones).toEqual(['0901234567', '+84901234567', '84901234567']);
      expect(qb.conditions.some((condition) => /LIKE|regexp_replace/.test(condition.sql))).toBe(false);
      expect(qb.conditions[0].sql).toContain('u.role');
      expect(result.meta).toEqual({ page: 1, pageSize: 20, total: 1, totalPages: 1, match: 'phone' });
      expect(result.data[0]).toMatchObject({ maskedPhone: '090••••567', maskedEmail: 'a***@example.com' });
      expect(result.data[0]).not.toHaveProperty('phoneNumber');
      expect(result.data[0]).not.toHaveProperty('email');
    }
  });

  it('B6: looks an email up lower-cased and trimmed, as it is stored', async () => {
    const { service, qb } = fixture({ rows: [customerRow(uuid(2))] });
    const result = await service.contactLookup(ACTOR, 'customer', { email: '  An@Example.COM ' } as never);
    const exact = qb.conditions.find((condition) => condition.params?.contactLookupEmail);
    expect(exact?.sql).toBe('u.email = :contactLookupEmail');
    expect(exact?.params?.contactLookupEmail).toBe('an@example.com');
    expect(qb.conditions[0].params).toEqual({ customerRole: Role.CUSTOMER });
    expect(result.meta.match).toBe('email');
    expect(result.data[0]).toMatchObject({ code: `KH-${uuid(2).slice(0, 8).toUpperCase()}`, maskedEmail: 'a***@example.com' });
    expect(result.data[0]).not.toHaveProperty('email');
  });

  it('refuses anything but exactly one whole phone number or one email, before any user is read or audited', async () => {
    for (const body of [{}, { phone: '0901234567', email: 'an@example.com' }, { phone: '0901' }, { phone: '1900 1234' }, { phone: '  ' }]) {
      const { service, qb, audit, calls } = fixture({ rows: [customerRow(uuid(2))] });
      await expect(service.contactLookup(ACTOR, 'customer', body as never)).rejects.toMatchObject({ status: 400 });
      expect(qb.conditions).toHaveLength(0);
      expect(audit?.logWithManagerStrict).not.toHaveBeenCalled();
      expect(calls.authReads).toBe(1);
    }
  });

  it('B2: audits who looked up, how, which ids and how many, never the text searched', async () => {
    const { service, audit, dataSource, calls } = fixture({ rows: [technicianRow(uuid(1))] });
    await service.contactLookup(ACTOR, 'technician', { phone: '+84 90 123 4567' } as never);
    expect(dataSource.transaction).toHaveBeenCalledTimes(1);
    expect(audit?.logWithManagerStrict).toHaveBeenCalledTimes(1);
    const [manager, entry] = audit!.logWithManagerStrict.mock.calls[0] as [unknown, Record<string, unknown>];
    expect(manager).toEqual({ transactional: true });
    expect(entry).toMatchObject({
      actorUserId: ACTOR, actorRole: Role.SERVICE_MANAGER, action: 'SM_DIRECTORY_CONTACT_LOOKUP', resourceType: 'user_directory', resourceId: null,
      after: { method: 'phone', targetRole: 'technician', resultCount: 1, matchedIds: [uuid(1)] },
    });
    expect(JSON.stringify(entry)).not.toMatch(/90 123|901234567|an@example/);
    expect(calls.authReads).toBe(2);

    const byEmail = fixture({ rows: [] });
    const empty = await byEmail.service.contactLookup(ACTOR, 'customer', { email: 'an@example.com' } as never);
    expect(empty).toEqual({ data: [], meta: { page: 1, pageSize: 20, total: 0, totalPages: 0, match: 'email' } });
    expect(byEmail.audit?.logWithManagerStrict.mock.calls[0][1]).toMatchObject({ after: { method: 'email', targetRole: 'customer', resultCount: 0, matchedIds: [] } });
    expect(JSON.stringify(byEmail.audit?.logWithManagerStrict.mock.calls[0][1])).not.toContain('example');
  });

  it('B2: returns 503 and no rows when the lookup cannot be audited', async () => {
    const failing = fixture({ rows: [technicianRow(uuid(1))], audit: { logWithManagerStrict: vi.fn(async () => { throw new Error('audit insert failed'); }) } });
    await expect(failing.service.contactLookup(ACTOR, 'technician', { phone: '0901234567' } as never)).rejects.toMatchObject({ status: 503 });
    expect(failing.calls.authReads).toBe(1);

    const missing = fixture({ rows: [technicianRow(uuid(1))], audit: null });
    await expect(missing.service.contactLookup(ACTOR, 'technician', { phone: '0901234567' } as never)).rejects.toMatchObject({ status: 503 });
  });

  it('L07 review 3: a database error while reading the lookup rows is 503, never 500, and nothing is audited', async () => {
    for (const target of ['technician', 'customer'] as const) {
      const failing = fixture({ rows: [target === 'technician' ? technicianRow(uuid(1)) : customerRow(uuid(2))] });
      failing.qb.getRawMany = vi.fn(async () => { throw new Error('connection reset'); }) as never;
      await expect(failing.service.contactLookup(ACTOR, target, { phone: '0901234567' } as never)).rejects.toMatchObject({ status: 503 });
      expect(failing.audit?.logWithManagerStrict).not.toHaveBeenCalled();
    }
  });

  it('withholds lookup rows when the base permission is revoked before return, after recording the lookup', async () => {
    const revoked = fixture({ rows: [technicianRow(uuid(1))], accessSnapshots: [
      staffAccess(['user:read_all']),
      staffAccess(['user:read_all'], Role.SERVICE_MANAGER, { 'user:read_all': false }),
    ] });
    await expect(revoked.service.contactLookup(ACTOR, 'technician', { phone: '0901234567' } as never))
      .rejects.toMatchObject({ response: { code: 'RBAC_FORBIDDEN' } });
    expect(revoked.audit?.logWithManagerStrict).toHaveBeenCalledTimes(1);

    const denied = fixture({ access: staffAccess(['user:read_all'], Role.SERVICE_MANAGER, { 'user:read_all': false }) });
    await expect(denied.service.contactLookup(ACTOR, 'customer', { phone: '0901234567' } as never))
      .rejects.toMatchObject({ response: { code: 'RBAC_FORBIDDEN' } });
    expect(denied.audit?.logWithManagerStrict).not.toHaveBeenCalled();
  });

  it('B7: the GET search keeps its partial phone match until the web has moved to the POST lookup', async () => {
    const { service, qb } = fixture({ rows: [technicianRow(uuid(1))] });
    await service.listTechnicians(ACTOR, { search: '0901' } as never);
    expect(qb.conditions.find((condition) => condition.params?.directoryPhoneDigits)?.params?.directoryPhoneDigits).toBe('%0901%');
  });

  it('serves the lookup as POST, status 200, no-store, with its own risk bucket longer than a minute', () => {
    const proto = ServiceManagerDirectoryController.prototype;
    const routes: Array<[Function, string]> = [
      [proto.technicianContactLookup, 'technicians/contact-lookup'],
      [proto.customerContactLookup, 'customers/contact-lookup'],
    ];
    for (const [handler, path] of routes) {
      expect(Reflect.getMetadata(PATH_METADATA, handler)).toBe(path);
      expect(Reflect.getMetadata(METHOD_METADATA, handler)).toBe(RequestMethod.POST);
      expect(Reflect.getMetadata(HTTP_CODE_METADATA, handler)).toBe(200);
      expect(Reflect.getMetadata(HEADERS_METADATA, handler)).toEqual([{ name: 'Cache-Control', value: 'no-store' }]);
      expect(Reflect.getMetadata('fixhome:risk-limit-bucket', handler)).toBe('contact-lookup');
    }
    expect(RISK_RATE_LIMITS['contact-lookup'].windowMs).toBeGreaterThan(60_000);
  });

  it('the lookup body takes phone or email, lower-cases the email and caps the page size', async () => {
    const options = { whitelist: true, forbidNonWhitelisted: true };
    const email = plainToInstance(DirectoryContactLookupDto, { email: ' An@Example.com ' });
    expect(await validate(email, options)).toHaveLength(0);
    expect(email.email).toBe('an@example.com');
    expect(await validate(plainToInstance(DirectoryContactLookupDto, { email: 'not-an-email' }), options)).not.toHaveLength(0);
    expect(await validate(plainToInstance(DirectoryContactLookupDto, { phone: '0901234567', pageSize: 51 }), options)).not.toHaveLength(0);
    expect(await validate(plainToInstance(DirectoryContactLookupDto, { phone: '0901234567', search: '0901' }), options)).not.toHaveLength(0);
    // L07 review: a form sending both keys leaves the unused one blank; blank reads as absent, for either field.
    for (const body of [{ phone: '0901234567', email: '' }, { phone: '0901234567', email: '   ' }, { email: 'an@example.com', phone: ' ' }]) {
      const dto = plainToInstance(DirectoryContactLookupDto, body);
      expect(await validate(dto, options), JSON.stringify(body)).toHaveLength(0);
      expect(contactLookupMatch(dto).method).toBe('email' in body && body.email?.trim() ? 'email' : 'phone');
    }
  });
});
