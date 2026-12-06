import { afterEach, describe, expect, it, vi } from 'vitest';
import { ForbiddenException } from '@nestjs/common';
import { PartRequestType, PartSource, Role, ServiceOrderStatus } from '../../shared/enums';
import { PartCustody, PartCustodyEntry } from './entities/part-custody.entity';
import { PartRequest } from './entities/part-request.entity';
import { PartRequestItem } from './entities/part-request-item.entity';
import { PartReturnRequest } from './entities/part-return-request.entity';
import { PartReturnViolation } from './entities/part-return-violation.entity';
import { WarehouseAllocation } from './entities/warehouse-allocation.entity';
import { ServiceOrder } from '../service-orders/entities/service-order.entity';
import { Notification } from '../notifications/entities/notification.entity';
import { User } from '../users/entities/user.entity';
import { Warehouse } from '../warehouses/entities';
import { createPartCustodySnapshot } from './part-custody.rules';
import { PartCustodyService } from './part-custody.service';
import { PartReturnRequestsService } from './part-return-requests.service';
import { PartReturnViolationsService } from './part-return-violations.service';
import { assertWithdrawalCustodyAllowed, hasPartReturnRestriction } from './part-custody.policy';

describe('Lightweight Part Return, Violations & External Compensation', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  function setupHarness() {
    vi.stubEnv('PART_RETURNS_TRACKING_ENABLED', 'true');
    const techActor = { id: 'tech-1', role: Role.TECHNICIAN };
    const smActor = { id: 'sm-1', role: Role.SERVICE_MANAGER };
    const otherSmActor = { id: 'sm-2', role: Role.SERVICE_MANAGER };
    const adminActor = { id: 'admin-1', role: Role.ADMIN };

    const custody = {
      id: 'custody-1',
      trackingOnly: true,
      serviceOrderId: 'order-1',
      partRequestId: 'req-1',
      partRequestItemId: 'item-1',
      technicianId: techActor.id,
      partNameSnapshot: 'Tụ điện 35uF',
      cohortActivatedAt: new Date('2026-12-01T00:00:00Z'),
      handedOverAt: new Date('2026-12-01T01:00:00Z'),
      returnDueAt: new Date('2026-12-03T01:00:00Z'),
      reminderSentAt: null,
      state: createPartCustodySnapshot({
        serviceOrderId: 'order-1',
        partRequestId: 'req-1',
        partRequestItemId: 'item-1',
        requestType: PartRequestType.PRE_REPAIR,
        additionalCostId: null,
        partCatalogId: 'part-cat-1',
        source: PartSource.FIXHOME,
        originalCustodianTechnicianId: techActor.id,
        issuedQty: 5,
        usedQty: 1,
        serviceOrderStatus: ServiceOrderStatus.COMPLETED,
        invoiceFrozen: true,
      }),
    } as PartCustody;

    const order = {
      id: 'order-1',
      status: ServiceOrderStatus.COMPLETED,
      completionRequestedAt: new Date('2026-12-01T02:00:00Z'),
    } as ServiceOrder;

    const partRequest = { id: 'req-1', serviceOrderId: 'order-1', technicianId: techActor.id } as PartRequest;
    const allocation = {
      partRequestId: 'req-1',
      warehouseId: 'wh-1',
      responsibleUserId: smActor.id,
      technicianId: techActor.id,
      status: 'handed_over',
    } as WarehouseAllocation;
    const warehouse = { id: 'wh-1', name: 'Kho Quận 1', responsibleUserId: smActor.id } as Warehouse;

    const entries: PartCustodyEntry[] = [];
    const returnRequests: PartReturnRequest[] = [];
    const violations: PartReturnViolation[] = [];
    const notifications: Array<Record<string, unknown>> = [];
    const auditLogs: Array<Record<string, unknown>> = [];

    const fulfillment = {
      allocation: vi.fn(async () => allocation),
      requireManager: vi.fn(async (_m: unknown, a: WarehouseAllocation, actor: { id: string }) => {
        if (a.responsibleUserId !== actor.id) throw new ForbiddenException('Sai kho quản lý');
        return warehouse;
      }),
      restockReturn: vi.fn(),
    };

    const auditLog = {
      logWithManagerStrict: vi.fn(async (_m: unknown, entry: Record<string, unknown>) => {
        auditLogs.push(entry);
      }),
      logWithManager: vi.fn(async (_m: unknown, entry: Record<string, unknown>) => {
        auditLogs.push(entry);
      }),
    };

    const manager = {
      findOne: vi.fn(async (entity: unknown, opts?: { where?: Record<string, unknown> }) => {
        const w = opts?.where ?? {};
        if (entity === User) return { id: w.id ?? techActor.id };
        if (entity === ServiceOrder) return order;
        if (entity === PartRequest) return partRequest;
        if (entity === WarehouseAllocation) return allocation;
        if (entity === Warehouse) return warehouse;
        if (entity === PartRequestItem) return { id: 'item-1', partRequestId: 'req-1', partCatalogId: 'part-cat-1' };
        if (entity === PartCustody) {
          if (w.id && w.id !== custody.id) return null;
          if (w.partRequestItemId && w.partRequestItemId !== custody.partRequestItemId) return null;
          return custody;
        }
        if (entity === PartCustodyEntry) {
          return entries.find(e => e.custodyId === w.custodyId && e.idempotencyKey === w.idempotencyKey) ?? null;
        }
        if (entity === PartReturnRequest) {
          if (w.id) return returnRequests.find(r => r.id === w.id) ?? null;
          if (w.technicianId && w.idempotencyKey) {
            return returnRequests.find(r => r.technicianId === w.technicianId && r.idempotencyKey === w.idempotencyKey) ?? null;
          }
          return null;
        }
        if (entity === PartReturnViolation) {
          if (w.id) return violations.find(v => v.id === w.id) ?? null;
          if (w.custodyId) return violations.find(v => v.custodyId === w.custodyId && v.status === (w.status ?? v.status)) ?? null;
          return null;
        }
        return null;
      }),
      findOneOrFail: vi.fn(async (entity: unknown, opts?: { where?: Record<string, unknown> }) => {
        const found = await manager.findOne(entity, opts);
        if (!found) throw new Error('NotFound');
        return found;
      }),
      find: vi.fn(async (entity: unknown) => {
        if (entity === User) return [{ id: smActor.id }];
        return [];
      }),
      create: vi.fn((_entity: unknown, data: Record<string, unknown>) => ({ ...data })),
      save: vi.fn(async (entity: unknown, row: Record<string, unknown>) => {
        if (entity === PartReturnRequest) {
          if (!row.id) {
            row.id = `rr-${returnRequests.length + 1}`;
            row.createdAt = new Date();
            returnRequests.push(row as unknown as PartReturnRequest);
          }
          return row;
        }
        if (entity === PartReturnViolation) {
          if (!row.id) {
            row.id = `viol-${violations.length + 1}`;
            row.createdAt = new Date();
            violations.push(row as unknown as PartReturnViolation);
          }
          return row;
        }
        return row;
      }),
      insert: vi.fn(async (entity: unknown, data: Record<string, unknown> | Array<Record<string, unknown>>) => {
        if (entity === PartCustodyEntry) entries.push(data as unknown as PartCustodyEntry);
        if (entity === Notification) {
          const list = Array.isArray(data) ? data : [data];
          notifications.push(...list);
        }
      }),
      query: vi.fn(async (sql: string, params?: unknown[]): Promise<Record<string, unknown>[]> => {
        if (sql.includes('FROM part_return_requests') && sql.includes('SUM(declared_qty)')) {
          const qty = returnRequests
            .filter(r => r.custodyId === params?.[0] && r.status === 'PENDING')
            .reduce((s, r) => s + r.declaredQty, 0);
          return [{ qty }];
        }
        if (sql.includes('FROM part_return_requests r') && sql.includes('WHERE r.id = $1')) {
          const r = returnRequests.find(x => x.id === params?.[0]);
          return r ? [{ ...r, custodyOutstandingQty: custody.state.outstandingQty, custodyVersion: custody.state.version, returnDueAt: custody.returnDueAt, warehouseName: warehouse.name, technicianName: 'Nguyễn Văn Thợ', technicianPhone: '0901234567', reviewedByName: 'SM Kho 1' }] : [];
        }
        return [];
      }),
    };

    const dataSource = {
      manager,
      transaction: vi.fn(async (cb: (m: typeof manager) => Promise<unknown>) => cb(manager)),
    };

    const custodyService = new PartCustodyService(dataSource as never, fulfillment as never);
    const returnRequestsService = new PartReturnRequestsService(
      dataSource as never,
      custodyService,
      fulfillment as never,
      auditLog as never,
    );
    const violationsService = new PartReturnViolationsService(
      dataSource as never,
      custodyService,
      fulfillment as never,
      undefined,
      auditLog as never,
    );

    return {
      techActor,
      smActor,
      otherSmActor,
      adminActor,
      custody,
      returnRequests,
      violations,
      notifications,
      auditLogs,
      fulfillment,
      manager,
      custodyService,
      returnRequestsService,
      violationsService,
    };
  }

  it('supports submit -> partial accept -> reject -> re-declare, putting only undamaged accepted parts back in stock', async () => {
    const h = setupHarness();

    // Custody starts with issued=5, used=1 => returnDue=4, outstanding=4.
    const sub1 = await h.returnRequestsService.submitReturnRequest(
      {
        partRequestId: 'req-1',
        partRequestItemId: 'item-1',
        quantity: 3,
        condition: 'GOOD',
        note: 'Thợ khai báo trả 3 tụ điện',
        idempotencyKey: 'submit-return-0001',
      },
      h.techActor,
    );
    expect(sub1).toMatchObject({ status: 'PENDING', issuedQty: 5, usedQty: 1, returnDueQty: 4, declaredQty: 3 });

    // Idempotent replay returns same request
    const replay = await h.returnRequestsService.submitReturnRequest(
      {
        partRequestId: 'req-1',
        partRequestItemId: 'item-1',
        quantity: 3,
        condition: 'GOOD',
        idempotencyKey: 'submit-return-0001',
      },
      h.techActor,
    );
    expect(replay.id).toBe(sub1.id);
    expect(h.returnRequests).toHaveLength(1);

    // Other SM cannot review request for wh-1
    await expect(
      h.returnRequestsService.reviewReturnRequest(
        sub1.id,
        { acceptedQty: 2, condition: 'GOOD', rejectionReason: 'Khác kho không được nhận' },
        h.otherSmActor,
      ),
    ).rejects.toMatchObject({ status: 403 });

    // Partial accept requires rejectionReason
    await expect(
      h.returnRequestsService.reviewReturnRequest(
        sub1.id,
        { acceptedQty: 2, condition: 'GOOD' },
        h.smActor,
      ),
    ).rejects.toMatchObject({ status: 400 });

    // SM accepts 2, rejects 1 with mandatory reason & photo
    const reviewed1 = await h.returnRequestsService.reviewReturnRequest(
      sub1.id,
      {
        acceptedQty: 2,
        condition: 'SCRATCHED',
        rejectionReason: '1 tụ bị móp nặng do không bảo quản',
        evidenceUrls: ['/uploads/return-proof-1.jpg'],
      },
      h.smActor,
    );
    expect(reviewed1).toMatchObject({
      status: 'PARTIALLY_ACCEPTED',
      declaredQty: 3,
      acceptedQty: 2,
      rejectedQty: 1,
      condition: 'SCRATCHED',
      rejectionReason: '1 tụ bị móp nặng do không bảo quản',
      reviewedByUserId: h.smActor.id,
    });
    // The accepted (undamaged) quantity goes back on the warehouse shelf.
    expect(h.fulfillment.restockReturn).toHaveBeenCalledTimes(1);
    expect(h.fulfillment.restockReturn.mock.calls[0][3]).toMatchObject({ quantity: 2 });
    // Rejected 1 + undeclared 1 => still owes 2!
    expect(h.custody.state.outstandingQty).toBe(2);

    // Tech submits remaining 2, SM rejects all 2 with reason -> still owes 2!
    const sub2 = await h.returnRequestsService.submitReturnRequest(
      { partRequestId: 'req-1', partRequestItemId: 'item-1', quantity: 2, idempotencyKey: 'submit-return-0002' },
      h.techActor,
    );
    const rejected2 = await h.returnRequestsService.reviewReturnRequest(
      sub2.id,
      { acceptedQty: 0, condition: 'DAMAGED', rejectionReason: 'Linh kiện không đúng chủng loại đã xuất' },
      h.smActor,
    );
    expect(rejected2).toMatchObject({ status: 'REJECTED', acceptedQty: 0, rejectedQty: 2 });
    expect(h.custody.state.outstandingQty).toBe(2);
    expect(h.fulfillment.restockReturn).toHaveBeenCalledTimes(1);

    // Tech re-declares 2 again (not locked out by earlier rejection) and SM accepts 2 -> settled!
    const sub3 = await h.returnRequestsService.submitReturnRequest(
      { partRequestId: 'req-1', partRequestItemId: 'item-1', quantity: 2, idempotencyKey: 'submit-return-0003' },
      h.techActor,
    );
    const accepted3 = await h.returnRequestsService.reviewReturnRequest(
      sub3.id,
      { acceptedQty: 2, condition: 'GOOD', evidenceUrls: ['/uploads/return-proof-2.jpg'] },
      h.smActor,
    );
    expect(accepted3).toMatchObject({ status: 'ACCEPTED', acceptedQty: 2, rejectedQty: 0 });
    expect(h.custody.state.outstandingQty).toBe(0);
    expect(h.fulfillment.restockReturn).toHaveBeenCalledTimes(2);
  });

  it('does not restock a damaged part and counts a waiting request as declared and unavailable', async () => {
    const h = setupHarness();
    const sub = await h.returnRequestsService.submitReturnRequest(
      { partRequestId: 'req-1', partRequestItemId: 'item-1', quantity: 4, idempotencyKey: 'submit-return-0010' },
      h.techActor,
    );
    // 4 are waiting for the manager, nothing is left to declare.
    await expect(h.returnRequestsService.submitReturnRequest(
      { partRequestId: 'req-1', partRequestItemId: 'item-1', quantity: 1, idempotencyKey: 'submit-return-0011' },
      h.techActor,
    )).rejects.toMatchObject({ status: 409 });
    await h.returnRequestsService.reviewReturnRequest(sub.id, { acceptedQty: 4, condition: 'DAMAGED' }, h.smActor);
    expect(h.fulfillment.restockReturn).not.toHaveBeenCalled();
    expect(h.custody.state.outstandingQty).toBe(0);
  });

  it('records external compensation cleanly, resolves linked open violation without auto wallet debit, and enforces withdrawal lock while restricted', async () => {
    const h = setupHarness();
    h.violations.push({
      id: 'viol-1',
      custodyId: h.custody.id,
      serviceOrderId: 'order-1',
      partRequestId: 'req-1',
      warehouseId: 'wh-1',
      technicianId: h.techActor.id,
      partNameSnapshot: 'Tụ điện 35uF',
      outstandingQtySnapshot: 4,
      dueAt: new Date('2026-12-02T00:00:00Z'),
      status: 'OPEN',
      resolutionType: null,
      resolvedAt: null,
      resolvedByUserId: null,
      resolutionReason: null,
      evidenceUrls: [],
      createdAt: new Date('2026-12-02T00:05:00Z'),
    } as PartReturnViolation);

    // Withdrawal blocked when tracking restriction is active
    h.manager.query.mockResolvedValueOnce([{ blocked: true }]);
    await expect(assertWithdrawalCustodyAllowed(h.manager as never, h.techActor.id)).rejects.toMatchObject({ status: 409 });

    // Technician cannot resolve violation or compensate externally
    await expect(
      h.violationsService.resolveViolation(
        'viol-1',
        { resolutionType: 'COMPENSATED_EXTERNAL', reason: 'Tự mở khóa', idempotencyKey: 'tech-unlock-01' },
        h.techActor,
      ),
    ).rejects.toMatchObject({ status: 403 });

    // SM cannot waive violation without settlement (WAIVED is Admin only)
    await expect(
      h.violationsService.resolveViolation(
        'viol-1',
        { resolutionType: 'WAIVED', reason: 'Miễn trừ nội bộ', idempotencyKey: 'sm-waive-01' },
        h.smActor,
      ),
    ).rejects.toMatchObject({ status: 403 });

    // Admin settles violation via COMPENSATED_EXTERNAL
    const resolved = await h.violationsService.resolveViolation(
      'viol-1',
      {
        resolutionType: 'COMPENSATED_EXTERNAL',
        reason: 'Kỹ thuật viên đã chuyển khoản bồi hoàn tiền mặt trực tiếp tại phòng kế toán',
        evidenceUrls: ['/uploads/compensation-receipt.jpg'],
        idempotencyKey: 'admin-comp-0001',
      },
      h.adminActor,
    );

    expect(resolved).toMatchObject({
      status: 'RESOLVED',
      resolutionType: 'COMPENSATED_EXTERNAL',
      resolvedByUserId: h.adminActor.id,
    });
    expect(h.custody.state.compensatedQty).toBe(4);
    expect(h.custody.state.outstandingQty).toBe(0);
    expect(h.fulfillment.restockReturn).not.toHaveBeenCalled();
    expect(h.auditLogs.some(l => l.action === 'PART_RETURN_VIOLATION_RESOLVED')).toBe(true);

    // After settlement, no remaining restriction -> withdrawal passes
    h.manager.query.mockResolvedValueOnce([{ blocked: false }]).mockResolvedValueOnce([{ blocked: false }]);
    expect(await hasPartReturnRestriction(h.manager as never, h.techActor.id)).toBe(false);
    await assertWithdrawalCustodyAllowed(h.manager as never, h.techActor.id);
  });

  it('keeps technician restricted until ALL open violations are resolved and sweep creates reminders & violations', async () => {
    const h = setupHarness();
    h.violations.push(
      {
        id: 'viol-a',
        custodyId: h.custody.id,
        serviceOrderId: 'order-1',
        partRequestId: 'req-1',
        warehouseId: 'wh-1',
        technicianId: h.techActor.id,
        partNameSnapshot: 'Tụ điện 35uF',
        outstandingQtySnapshot: 4,
        dueAt: new Date('2026-12-02T00:00:00Z'),
        status: 'OPEN',
        resolutionType: null,
        resolvedAt: null,
        resolvedByUserId: null,
        resolutionReason: null,
        evidenceUrls: [],
        createdAt: new Date('2026-12-02T00:05:00Z'),
      } as PartReturnViolation,
      {
        id: 'viol-b',
        custodyId: 'custody-2',
        serviceOrderId: 'order-2',
        partRequestId: 'req-2',
        warehouseId: 'wh-1',
        technicianId: h.techActor.id,
        partNameSnapshot: 'Van tiết lưu',
        outstandingQtySnapshot: 1,
        dueAt: new Date('2026-12-02T00:00:00Z'),
        status: 'OPEN',
        resolutionType: null,
        resolvedAt: null,
        resolvedByUserId: null,
        resolutionReason: null,
        evidenceUrls: [],
        createdAt: new Date('2026-12-02T00:05:00Z'),
      } as PartReturnViolation,
    );

    await h.violationsService.resolveViolation(
      'viol-a',
      { resolutionType: 'COMPENSATED_EXTERNAL', reason: 'Đã bồi hoàn món A', idempotencyKey: 'resolve-viol-a-01' },
      h.smActor,
    );
    expect(h.violations.find(v => v.id === 'viol-a')?.status).toBe('RESOLVED');
    expect(h.violations.find(v => v.id === 'viol-b')?.status).toBe('OPEN');

    // Still has viol-b OPEN -> still restricted!
    h.manager.query.mockResolvedValueOnce([{ blocked: true }]);
    expect(await hasPartReturnRestriction(h.manager as never, h.techActor.id)).toBe(true);

    // Test overdue sweep behavior
    h.manager.query
      .mockResolvedValueOnce([{ id: h.custody.id }]) // stamped return_due_at
      .mockResolvedValueOnce([
        { id: h.custody.id, technicianId: h.techActor.id, partName: 'Tụ điện 35uF', partRequestId: 'req-1', returnDueAt: new Date(), outstandingQty: 2 },
      ]) // reminder
      .mockResolvedValueOnce([
        { custodyId: 'custody-3', serviceOrderId: 'order-3', partRequestId: 'req-3', warehouseId: 'wh-1', technicianId: h.techActor.id, partNameSnapshot: 'Bo mạch', outstandingQty: 1, dueAt: new Date('2026-12-01T00:00:00Z') },
      ]) // overdue
      .mockResolvedValueOnce([{ id: 'viol-sweep-1' }]); // inserted violation

    const sweepResult = await h.violationsService.sweep();
    expect(sweepResult).toEqual({ stamped: 1, reminded: 1, created: 1 });
    expect(h.auditLogs.some(l => l.action === 'PART_RETURN_VIOLATION_CREATED')).toBe(true);
  });
});
