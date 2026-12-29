// src/modules/technicians/technicians.service.spec.ts
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { TechniciansService } from './technicians.service';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { CommissionDueStatus } from '../../shared/enums';

describe('TechniciansService', () => {
  let service: TechniciansService;
  let mockProfileRepo: any;
  let mockSkillRepo: any;
  let mockScheduleRepo: any;
  let mockTimeOffRepo: any;
  let mockAreaRepo: any;
  let mockAssignmentRepo: any;
  let mockOrderRepo: any;
  let mockCommissionDueRepo: any;

  const mockProfile = {
    id: 'tech-profile-uuid',
    userId: 'user-tech-uuid',
    bio: 'Thợ điện lạnh',
    yearsExperience: 4,
    averageRating: 4.9,
    ratingCount: 15,
    reliabilityScore: 98,
    isAvailable: true,
  };

  beforeEach(() => {
    mockProfileRepo = {
      findOne: vi.fn().mockResolvedValue(mockProfile),
      create: vi.fn((data) => ({ ...data, id: 'new-profile-uuid' })),
      save: vi.fn((data) => Promise.resolve(data)),
    };

    mockSkillRepo = {
      find: vi.fn().mockResolvedValue([]),
      findOne: vi.fn().mockResolvedValue(null),
      create: vi.fn((data) => data),
      save: vi.fn((data) => Promise.resolve(data)),
    };

    mockScheduleRepo = {
      find: vi.fn().mockResolvedValue([]),
      delete: vi.fn().mockResolvedValue({ affected: 1 }),
      create: vi.fn((data) => data),
      save: vi.fn((data) => Promise.resolve(data)),
    };
    mockScheduleRepo.manager = {
      transaction: vi.fn(async (work: (m: unknown) => unknown) => work({ getRepository: () => mockScheduleRepo })),
    };

    mockTimeOffRepo = {
      manager: { query: vi.fn().mockResolvedValue([]) },
      find: vi.fn().mockResolvedValue([]),
      findOne: vi.fn().mockResolvedValue(null),
      create: vi.fn((data) => data),
      save: vi.fn((data) => Promise.resolve(data)),
      remove: vi.fn().mockResolvedValue(true),
    };

    mockAreaRepo = {
      find: vi.fn().mockResolvedValue([]),
      delete: vi.fn().mockResolvedValue({ affected: 1 }),
      create: vi.fn((data) => data),
      save: vi.fn((data) => Promise.resolve(data)),
    };

    mockAssignmentRepo = {
      manager: {
        query: vi.fn(async (sql: string) =>
          sql.includes('system_configs')
            ? [{ value: '1000' }]
            : sql.includes('platform_dues') ? [{ owed: '30000' }] : sql.includes('booking_guarantees') ? []
            : [{ orderId: 'order-1', code: 'FH-001', completedAt: new Date('2026-09-10'), customerName: 'Nguyen Van A', laborTotal: '300000', commission: '30000' }]),
      },
      createQueryBuilder: vi.fn(() => ({
        innerJoinAndSelect: vi.fn().mockReturnThis(),
        leftJoinAndSelect: vi.fn().mockReturnThis(),
        where: vi.fn().mockReturnThis(),
        andWhere: vi.fn().mockReturnThis(),
        orderBy: vi.fn().mockReturnThis(),
        getRawMany: vi.fn().mockResolvedValue([
          {
            so_id: 'order-1',
            so_code: 'FH-001',
            so_labor_total: '300000',
            so_grand_total: '300000',
            so_completed_at: new Date('2026-09-10'),
            u_full_name: 'Nguyen Van A',
          },
        ]),
      })),
    };

    mockOrderRepo = {};
    mockCommissionDueRepo = {
      find: vi.fn().mockResolvedValue([
        {
          id: 'due-1',
          technicianId: 'user-tech-uuid',
          dueAmount: '30000',
          status: CommissionDueStatus.PENDING,
        },
      ]),
    };

    service = new TechniciansService(
      mockProfileRepo,
      mockSkillRepo,
      mockScheduleRepo,
      mockTimeOffRepo,
      mockAreaRepo,
      mockAssignmentRepo,
      mockOrderRepo,
      mockCommissionDueRepo,
    );
  });

  describe('updateMySchedule', () => {
    it('refuses a window that ends before it starts, without touching the saved schedule', async () => {
      await expect(
        service.updateMySchedule('tech-user-uuid', [{ dayOfWeek: 1, startTime: '18:00', endTime: '08:00' }]),
      ).rejects.toThrow('Giờ bắt đầu phải trước giờ kết thúc');
      expect(mockScheduleRepo.delete).not.toHaveBeenCalled();
    });

    it('should save valid schedules', async () => {
      const schedules = [
        { dayOfWeek: 1, startTime: '08:00', endTime: '18:00' },
        { dayOfWeek: 2, startTime: '08:00', endTime: '18:00' },
      ];

      const result = await service.updateMySchedule('user-tech-uuid', schedules);
      expect(mockScheduleRepo.delete).toHaveBeenCalledWith({ technicianId: 'tech-profile-uuid' });
      expect(result).toHaveLength(2);
    });

    it('should reject invalid dayOfWeek (< 0 or > 6)', async () => {
      const schedules = [{ dayOfWeek: 7, startTime: '08:00', endTime: '18:00' }];
      await expect(service.updateMySchedule('user-tech-uuid', schedules)).rejects.toThrow(
        BadRequestException,
      );
    });
  });

  describe('createTimeOff', () => {
    const inDays = (days: number) => new Date(Date.now() + days * 86400000).toISOString();

    it('should create time-off when endAt > startAt', async () => {
      const result = await service.createTimeOff('user-tech-uuid', {
        startAt: inDays(3),
        endAt: inDays(4),
        reason: 'Nghỉ phép',
      });

      expect(result.reason).toBe('Nghỉ phép');
      expect(mockTimeOffRepo.save).toHaveBeenCalled();
    });

    it('should reject a time off that is already over', async () => {
      await expect(
        service.createTimeOff('user-tech-uuid', { startAt: inDays(-3), endAt: inDays(-2) }),
      ).rejects.toThrow('Thời gian nghỉ đã qua');
      expect(mockTimeOffRepo.save).not.toHaveBeenCalled();
    });

    it('should accept a time off that already started but is still running', async () => {
      await service.createTimeOff('user-tech-uuid', { startAt: inDays(-0.1), endAt: inDays(1) });
      expect(mockTimeOffRepo.save).toHaveBeenCalled();
    });

    it('should reject if endAt <= startAt', async () => {
      await expect(
        service.createTimeOff('user-tech-uuid', {
          startAt: '2026-10-02T18:00:00Z',
          endAt: '2026-10-01T08:00:00Z',
        }),
      ).rejects.toThrow(BadRequestException);
    });

    it('should reject a time off over an accepted job and name the order (bug 444)', async () => {
      mockTimeOffRepo.manager.query.mockResolvedValueOnce([{ kind: 'order', code: 'FH-20261226-37F8B6FF' }]);
      await expect(service.createTimeOff('user-tech-uuid', { startAt: inDays(1), endAt: inDays(2) }))
        .rejects.toThrow('FH-20261226-37F8B6FF');
      expect(mockTimeOffRepo.save).not.toHaveBeenCalled();
      const [sql, params] = mockTimeOffRepo.manager.query.mock.calls[0];
      expect(sql).toContain('technician_assignments');
      expect(params.slice(0, 2)).toEqual(['user-tech-uuid', 'tech-profile-uuid']);
    });

    it('should reject a time off overlapping one already declared', async () => {
      mockTimeOffRepo.manager.query.mockResolvedValueOnce([{ kind: 'time_off', code: null }]);
      await expect(service.createTimeOff('user-tech-uuid', { startAt: inDays(1), endAt: inDays(2) }))
        .rejects.toThrow('khoảng nghỉ đã khai');
      expect(mockTimeOffRepo.save).not.toHaveBeenCalled();
    });
  });

  describe('deleteTimeOff', () => {
    it('should throw NotFoundException if time off not found', async () => {
      mockTimeOffRepo.findOne.mockResolvedValueOnce(null);
      await expect(service.deleteTimeOff('user-tech-uuid', 'invalid-id')).rejects.toThrow(
        NotFoundException,
      );
    });

    it('should remove if owned by technician', async () => {
      mockTimeOffRepo.findOne.mockResolvedValueOnce({ id: 'timeoff-1', technicianId: 'tech-profile-uuid' });
      const result = await service.deleteTimeOff('user-tech-uuid', 'timeoff-1');
      expect(result.success).toBe(true);
      expect(mockTimeOffRepo.remove).toHaveBeenCalled();
    });
  });

  describe('getMyEarnings', () => {
    it('should calculate real earnings, commission, and pending dues', async () => {
      const earnings = await service.getMyEarnings('user-tech-uuid');

      expect(earnings.totalCompletedOrders).toBe(1);
      expect(earnings.totalGross).toBe(300000);
      expect(earnings.totalCommission).toBe(30000);
      expect(earnings.totalNet).toBe(270000);
      expect(earnings.pendingDueCount).toBe(1);
      expect(earnings.pendingDueAmount).toBe(30000);
      expect(earnings.payouts).toHaveLength(1);
      expect(earnings.payouts[0].customer).toBe('Nguyen Van A');
      expect(earnings.commissionRatePercent).toBe(10);
    });

    it('bug 429: splits revenue into labour and parts, and the fee into the service fee and the parts fee', async () => {
      mockAssignmentRepo.manager.query = vi.fn(async (sql: string) =>
        sql.includes('system_configs')
          ? [{ value: '1000' }]
          : sql.includes('platform_dues') ? [] : sql.includes('booking_guarantees') ? []
          : [{ orderId: 'order-3', code: 'FH-003', completedAt: new Date('2026-12-21'), customerName: 'C', laborTotal: '350000', partsTotal: '150000', partsOpsFee: '2250', commission: '35000' }]);
      const earnings = await service.getMyEarnings('user-tech-uuid');
      expect(earnings).toMatchObject({ totalGross: 500000, totalLabor: 350000, totalParts: 150000, totalServiceFee: 35000, totalPartsFee: 2250, totalCommission: 37250, totalNet: 462750 });
      expect(earnings.payouts[0]).toMatchObject({ gross: 500000, laborTotal: 350000, partsTotal: 150000, serviceFee: 35000, partsFee: 2250, net: 462750 });
    });

    it('reads labour and commission from the invoice, never a fixed 10% or the parts total', async () => {
      mockAssignmentRepo.manager.query = vi.fn(async (sql: string) =>
        sql.includes('system_configs')
          ? [{ value: '1500' }]
          : sql.includes('platform_dues') ? [] : sql.includes('booking_guarantees') ? []
          : [{ orderId: 'order-2', code: 'FH-002', completedAt: new Date('2026-09-11'), customerName: 'B', laborTotal: '200000', commission: '30000' }]);
      const earnings = await service.getMyEarnings('user-tech-uuid');
      expect(earnings.totalGross).toBe(200000);
      expect(earnings.totalCommission).toBe(30000);
      expect(earnings.totalNet).toBe(170000);
      expect(earnings.commissionRatePercent).toBe(15);
      // the shared query only counts orders this technician still held when completed
      const sql = (mockAssignmentRepo.manager.query.mock.calls as unknown as Array<[string]>).map(([text]) => text).join(' ');
      expect(sql).toContain('ta.is_active = true');
      expect(sql).toContain('LEFT JOIN invoices i');
    });

    it('takes the technician share of a W3 shipping fee out of the payout (W-17)', async () => {
      mockAssignmentRepo.manager.query = vi.fn(async (sql: string) =>
        sql.includes('system_configs')
          ? [{ value: '1000' }]
          : sql.includes('platform_dues') ? [] : sql.includes('booking_guarantees') ? []
          : [{ orderId: 'order-3', code: 'FH-003', completedAt: new Date('2026-11-12'), customerName: 'C', laborTotal: '300000', commission: '30000', shippingShare: '10500', orderValue: '379500', paid: true }]);
      const earnings = await service.getMyEarnings('user-tech-uuid');
      expect(earnings.payouts[0]).toMatchObject({ gross: 300000, platformFee: 30000, shippingShare: 10500, net: 259500 });
      expect(earnings.totalShippingShare).toBe(10500);
      expect(earnings.totalNet).toBe(259500);
    });

    it('counts declared parts as income and takes the warranty-operations fee out of the payout (PO 21/12/2026)', async () => {
      mockAssignmentRepo.manager.query = vi.fn(async (sql: string) =>
        sql.includes('system_configs')
          ? [{ value: '1000' }]
          : sql.includes('platform_dues') ? [] : sql.includes('booking_guarantees') ? []
          : [{ orderId: 'order-4', code: 'FH-004', completedAt: new Date('2026-12-22'), customerName: 'D', laborTotal: '500000', partsTotal: '200000', partsOpsFee: '3000', commission: '50000', shippingShare: '0', orderValue: '700000', paid: true }]);
      const earnings = await service.getMyEarnings('user-tech-uuid');
      expect(earnings.payouts[0]).toMatchObject({ gross: 700000, platformFee: 53000, net: 647000, orderValue: 700000 });
      expect(earnings.totalGross).toBe(700000);
      expect(earnings.totalNet).toBe(647000);
    });

    it('limits to a Vietnam calendar period and pages the list, totals over the whole period (PO 12/10/2026)', async () => {
      const rows = Array.from({ length: 25 }, (_, i) => ({
        orderId: `o-${i}`, code: `FH-${i}`, completedAt: new Date('2026-10-08T03:00:00Z'), customerName: 'C', serviceName: 'Sửa quạt',
        laborTotal: '100000', commission: '10000', orderValue: '150000', paid: i % 5 !== 0,
      }));
      mockAssignmentRepo.manager.query = vi.fn(async (sql: string) => (sql.includes('system_configs') ? [{ value: '1000' }] : sql.includes('platform_dues') || sql.includes('booking_guarantees') ? [] : rows));

      const earnings = await service.getMyEarnings('user-tech-uuid', { from: '2026-10-06', to: '2026-10-12', page: 2, pageSize: 20 });

      const [sql, params] = (mockAssignmentRepo.manager.query.mock.calls as unknown as Array<[string, unknown[]]>).find(([text]) => text.includes('technician_assignments'))!;
      expect(sql).toContain('so.completed_at >= $3');
      expect(sql).toContain('so.completed_at < $4');
      // Monday 06/10 00:00 and Monday 13/10 00:00 in Vietnam time.
      expect((params[2] as Date).toISOString()).toBe('2026-10-05T17:00:00.000Z');
      expect((params[3] as Date).toISOString()).toBe('2026-10-12T17:00:00.000Z');
      expect(earnings).toMatchObject({ from: '2026-10-06', to: '2026-10-12', totalCompletedOrders: 25, totalGross: 2500000, totalOrderValue: 3750000, paidOrders: 20, page: 2, pageSize: 20, total: 25 });
      expect(earnings.payouts.map((p) => p.orderId)).toEqual(['o-20', 'o-21', 'o-22', 'o-23', 'o-24']);
      expect(earnings.payouts[0]).toMatchObject({ serviceName: 'Sửa quạt', orderValue: 150000, paid: false });
    });

    it('bug 471: the amount owed is the whole platform due (service fee and parts fee), less what was paid on its own', async () => {
      mockAssignmentRepo.manager.query = vi.fn(async (sql: string) =>
        sql.includes('system_configs') ? [{ value: '1000' }]
          : sql.includes('platform_dues') ? [{ owed: '65000' }, { owed: '0' }, { owed: '20000' }]
          : sql.includes('booking_guarantees') ? [] : []);
      const earnings = await service.getMyEarnings('user-tech-uuid');
      expect(earnings).toMatchObject({ pendingDueCount: 2, pendingDueAmount: 85000 });
      const sql = (mockAssignmentRepo.manager.query.mock.calls as unknown as Array<[string, unknown[]]>).find(([text]) => text.includes('platform_dues'))!;
      expect(sql[0]).toContain("NOT LIKE 'SETTLED_VIA_WALLET%'");
      expect(sql[1]).toEqual(['user-tech-uuid']);
      expect(mockCommissionDueRepo.find).not.toHaveBeenCalled();
    });

    it('bug 469: paid inspection fees and kept-guarantee shares are their own lines, apart from the order totals', async () => {
      mockAssignmentRepo.manager.query = vi.fn(async (sql: string) =>
        sql.includes('system_configs') ? [{ value: '1000' }]
          : sql.includes('platform_dues') ? []
          : sql.includes('booking_guarantees') ? [
            { kind: 'INSPECTION_FEE', referenceId: 'o-9', orderCode: 'FH-009', at: '2026-12-29T03:00:00Z', customerName: 'E', serviceName: 'Sửa máy giặt', gross: '50000', platformFee: '5000', net: '45000' },
            { kind: 'GUARANTEE_COMPENSATION', referenceId: 'o-10', orderCode: 'FH-010', at: '2026-12-28T03:00:00Z', customerName: 'F', serviceName: null, gross: '50000', platformFee: '5000', net: '45000' },
          ]
          : [{ orderId: 'order-4', code: 'FH-004', completedAt: new Date('2026-12-22'), customerName: 'D', laborTotal: '500000', partsTotal: '200000', partsOpsFee: '3000', commission: '50000', orderValue: '700000', paid: true }]);
      const earnings = await service.getMyEarnings('user-tech-uuid', { from: '2026-12-01', to: '2026-12-31' });
      expect(earnings).toMatchObject({
        totalCompletedOrders: 1, totalNet: 647000,
        inspectionFees: { count: 1, gross: 50000, serviceFee: 5000, net: 45000 },
        guaranteeCompensation: { count: 1, amount: 45000 },
        totalNetWithOther: 737000,
      });
      expect(earnings.otherEarnings).toHaveLength(2);
      expect(earnings.otherEarnings[0]).toMatchObject({ kind: 'INSPECTION_FEE', orderCode: 'FH-009', net: 45000, date: '29/12/2026' });
      const [sql, params] = (mockAssignmentRepo.manager.query.mock.calls as unknown as Array<[string, unknown[]]>).find(([text]) => text.includes('booking_guarantees'))!;
      expect(sql).toContain("i.kind::text = 'INSPECTION'");
      expect(sql).toContain("g.status = 'RETAINED'");
      expect(sql).toContain('i.paid_at >= $2');
      expect(sql).toContain('g.settled_at < $5');
      expect(params).toHaveLength(5);
    });

    it('refuses a period that ends before it starts', async () => {
      await expect(service.getMyEarnings('user-tech-uuid', { from: '2026-10-12', to: '2026-10-06' })).rejects.toThrow();
    });
  });
});
