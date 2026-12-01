// src/modules/part-requests/part-requests.service.spec.ts
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { PartRequestsService } from './part-requests.service';
import {
  PartRequestStatus,
  PartRequestType,
  FulfillmentMethod,
  PartUsageStatus,
  PartSource,
  Role,
  ServiceOrderStatus,
} from '../../shared/enums';
import { PartRequestStateMachine } from './part-request-state-machine';
import { ServiceOrder } from '../service-orders/entities/service-order.entity';
import { PartRequestItem } from './entities/part-request-item.entity';
import { BusinessException } from '../../common/exceptions/business.exception';
import { Quotation } from '../quotations/entities/quotation.entity';
import { PartRequest } from './entities/part-request.entity';
import { Warehouse } from '../warehouses/entities';
import { User } from '../users/entities/user.entity';
import { AdditionalCostRequest } from '../service-orders/entities/additional-cost-request.entity';

describe('PartRequestStateMachine', () => {
  it('should allow valid transitions for PICKUP', () => {
    expect(
      PartRequestStateMachine.canTransitionWithFulfillment(
        PartRequestStatus.REQUESTED,
        PartRequestStatus.READY,
        FulfillmentMethod.PICKUP,
        Role.SERVICE_MANAGER,
      ),
    ).toBe(true);

    expect(
      PartRequestStateMachine.canTransitionWithFulfillment(
        PartRequestStatus.READY,
        PartRequestStatus.RECEIVED,
        FulfillmentMethod.PICKUP,
        Role.TECHNICIAN,
      ),
    ).toBe(true);

    expect(
      PartRequestStateMachine.canTransitionWithFulfillment(
        PartRequestStatus.RECEIVED,
        PartRequestStatus.COMPLETED,
        FulfillmentMethod.PICKUP,
      ),
    ).toBe(true);
  });

  it('should enforce DELIVERY transitions: READY -> DELIVERING -> RECEIVED', () => {
    // Cannot jump READY -> DELIVERING for PICKUP
    expect(
      PartRequestStateMachine.canTransitionWithFulfillment(
        PartRequestStatus.READY,
        PartRequestStatus.DELIVERING,
        FulfillmentMethod.PICKUP,
        Role.SERVICE_MANAGER,
      ),
    ).toBe(false);

    // Can transition READY -> DELIVERING for DELIVERY
    expect(
      PartRequestStateMachine.canTransitionWithFulfillment(
        PartRequestStatus.READY,
        PartRequestStatus.DELIVERING,
        FulfillmentMethod.DELIVERY,
        Role.SERVICE_MANAGER,
      ),
    ).toBe(true);

    // Can transition DELIVERING -> RECEIVED for DELIVERY
    expect(
      PartRequestStateMachine.canTransitionWithFulfillment(
        PartRequestStatus.DELIVERING,
        PartRequestStatus.RECEIVED,
        FulfillmentMethod.DELIVERY,
        Role.TECHNICIAN,
      ),
    ).toBe(true);
  });

  it('should block unauthorized role transitions', () => {
    // Technician cannot mark READY
    expect(
      PartRequestStateMachine.canTransition(
        PartRequestStatus.REQUESTED,
        PartRequestStatus.READY,
        Role.TECHNICIAN,
      ),
    ).toBe(false);

    // Customer cannot transition any part request state
    expect(
      PartRequestStateMachine.canTransition(
        PartRequestStatus.REQUESTED,
        PartRequestStatus.READY,
        Role.CUSTOMER,
      ),
    ).toBe(false);
  });

  it('blocks delivery shortcuts, terminal transitions and Admin operations', () => {
    expect(PartRequestStateMachine.canTransitionWithFulfillment(PartRequestStatus.READY, PartRequestStatus.RECEIVED, FulfillmentMethod.DELIVERY, Role.TECHNICIAN)).toBe(false);
    expect(PartRequestStateMachine.canTransition(PartRequestStatus.CANCELLED, PartRequestStatus.READY, Role.SERVICE_MANAGER)).toBe(false);
    expect(PartRequestStateMachine.canTransition(PartRequestStatus.REQUESTED, PartRequestStatus.READY, Role.ADMIN)).toBe(false);
  });
});

describe('PartRequestsService', () => {
  let service: PartRequestsService;
  let mockPartRequestRepo: any;
  let mockPartRequestItemRepo: any;
  let mockFixHomePartRepo: any;
  let mockAuditLogService: any;
  let mockNotificationsService: any;
  let mockDataSource: any;
  let mockEntityManager: any;

  beforeEach(() => {
    mockEntityManager = {
      query: vi.fn().mockResolvedValue([]),
      findOne: vi.fn(),
      findOneOrFail: vi.fn(),
      findOneBy: vi.fn(),
      find: vi.fn().mockResolvedValue([]),
      create: vi.fn((entityClass, data) => ({ ...data, id: 'pr-uuid-1' })),
      save: vi.fn((entityClass, data) => Promise.resolve(data)),
    };

    mockDataSource = {
      transaction: vi.fn((cb) => cb(mockEntityManager)),
    };

    mockPartRequestRepo = {
      findOne: vi.fn(),
      find: vi.fn(),
      createQueryBuilder: vi.fn(),
    };

    mockPartRequestItemRepo = {
      save: vi.fn(),
    };

    mockFixHomePartRepo = {
      findOne: vi.fn(),
    };

    mockAuditLogService = {
      logWithManager: vi.fn().mockResolvedValue(undefined),
    };

    mockNotificationsService = {
      createNotification: vi.fn().mockResolvedValue({}),
    };

    service = new PartRequestsService(
      mockDataSource,
      mockPartRequestRepo,
      mockPartRequestItemRepo,
      mockFixHomePartRepo,
      mockAuditLogService,
      mockNotificationsService,
    );
  });

  describe('findWarehouseTasks (W2 assigned warehouse queue)', () => {
    it('denies non-SM access without querying global requests', async () => {
      await expect(service.findWarehouseTasks({}, { id: 'admin', role: Role.ADMIN })).rejects.toThrow();
      expect(mockPartRequestRepo.createQueryBuilder).not.toHaveBeenCalled();
    });

    it('filters W2 PICKUP tasks by the current warehouse owner inside SQL and keeps legacy list separate', async () => {
      const qb: any = {
        leftJoinAndSelect: vi.fn().mockReturnThis(),
        orderBy: vi.fn().mockReturnThis(),
        skip: vi.fn().mockReturnThis(),
        take: vi.fn().mockReturnThis(),
        innerJoin: vi.fn().mockReturnThis(),
        andWhere: vi.fn().mockReturnThis(),
        getManyAndCount: vi.fn().mockResolvedValue([[], 0]),
      };
      const counting: any = { getRawMany: vi.fn().mockResolvedValue([{ status: 'requested', n: '7' }, { status: 'ready', n: 2 }]) };
      for (const step of ['orderBy', 'skip', 'take', 'select', 'addSelect', 'groupBy']) counting[step] = vi.fn().mockReturnValue(counting);
      qb.clone = vi.fn().mockReturnValue(counting);
      mockPartRequestRepo.createQueryBuilder.mockReturnValue(qb);
      // BUG DETECTOR 89: status totals cover the whole filtered list, not the page.
      await expect(service.findWarehouseTasks({ status: 'ready' } as never, { id: 'sm-owner', role: Role.SERVICE_MANAGER }))
        .resolves.toEqual({ data: [], total: 0, statusCounts: { requested: 7, ready: 2 } });
      expect(counting.groupBy).toHaveBeenCalledWith('pr.status');
      expect(qb.clone.mock.invocationCallOrder[0]).toBeLessThan(qb.andWhere.mock.invocationCallOrder[qb.andWhere.mock.calls.findIndex(([sql]: [string]) => sql === 'pr.status = :status')]);
      // W2 allocations (pickup & delivery) at this manager's warehouses, plus every unallocated request (BUG DETECTOR 75).
      const scope = qb.andWhere.mock.calls.find(([sql]: [string]) => sql.includes('w2w.responsible_user_id = :warehouseSmId'));
      expect(scope?.[0]).toContain('pr.fulfillmentMethod IN (:...warehouseMethods)');
      expect(scope?.[0]).toContain('OR NOT EXISTS (SELECT 1 FROM part_request_warehouse_allocations');
      expect(scope?.[1]).toEqual({ warehouseSmId: 'sm-owner', warehouseMethods: [FulfillmentMethod.PICKUP, FulfillmentMethod.DELIVERY] });
      qb.andWhere.mockClear();
      await service.findAll({}, { id: 'admin', role: Role.ADMIN });
      expect(qb.andWhere.mock.calls.some(([sql]: [string]) => sql.includes('warehouseSmId'))).toBe(false);
      // The technician's list shows no tiles, so it costs no counting query (free tier, PO 11/11).
      qb.clone.mockClear();
      await expect(service.findAll({}, { id: 'tech-1', role: Role.TECHNICIAN })).resolves.toMatchObject({ statusCounts: {} });
      expect(qb.clone).not.toHaveBeenCalled();
    });

    it("gives the Admin's list each row's W2 allocation in one read for the page, and the technician's list none", async () => {
      const rows = () => [{ id: 'pr-1' }, { id: 'pr-2' }];
      const qb: any = { getManyAndCount: vi.fn(async () => [rows(), 2]) };
      for (const step of ['leftJoinAndSelect', 'orderBy', 'skip', 'take', 'innerJoin', 'andWhere']) qb[step] = vi.fn().mockReturnValue(qb);
      const counting: any = { getRawMany: vi.fn().mockResolvedValue([]) };
      for (const step of ['orderBy', 'skip', 'take', 'select', 'addSelect', 'groupBy']) counting[step] = vi.fn().mockReturnValue(counting);
      qb.clone = vi.fn().mockReturnValue(counting);
      mockPartRequestRepo.createQueryBuilder.mockReturnValue(qb);
      const views = vi.fn(async (_manager: unknown, ids: string[]) => new Map(ids.map(id => [id, { partRequestId: id, mode: 'legacy', status: null }])));
      (service as any).warehouseFulfillment = { views };

      const admin = await service.findForList({}, { id: 'admin', role: Role.ADMIN });
      expect(views).toHaveBeenCalledTimes(1);
      expect(views.mock.calls[0][1]).toEqual(['pr-1', 'pr-2']);
      expect(admin.data.map((row: any) => row.warehouseAllocation)).toEqual([
        { partRequestId: 'pr-1', mode: 'legacy', status: null }, { partRequestId: 'pr-2', mode: 'legacy', status: null },
      ]);

      views.mockClear();
      const tech = await service.findForList({}, { id: 'tech-1', role: Role.TECHNICIAN });
      expect(views).not.toHaveBeenCalled();
      expect(tech.data.every((row: any) => !('warehouseAllocation' in row))).toBe(true);
    });
  });

  describe('createPreRepairRequest', () => {
    it('should reject if order is not in ACCEPTED status', async () => {
      mockEntityManager.findOne.mockResolvedValueOnce({
        id: 'order-1',
        status: ServiceOrderStatus.EN_ROUTE,
      });
      mockEntityManager.findOneBy.mockResolvedValueOnce({
        serviceOrderId: 'order-1',
        technicianId: 'tech-1',
        isActive: true,
      });

      await expect(
        service.createPreRepairRequest(
          'order-1',
          {
            items: [{ partCatalogId: 'part-1', quantity: 1 }],
          },
          { id: 'tech-1', role: Role.TECHNICIAN },
        ),
      ).rejects.toThrow(BusinessException);
    });

    it('should reject if an active pre-repair request already exists for this order', async () => {
      mockEntityManager.findOne
        // authorizeOrder findOne ServiceOrder
        .mockResolvedValueOnce({
          id: 'order-1',
          status: ServiceOrderStatus.ACCEPTED,
        })
        // existingActive findOne PartRequest
        .mockResolvedValueOnce({
          id: 'existing-pr',
          status: PartRequestStatus.REQUESTED,
          requestType: PartRequestType.PRE_REPAIR,
        });
      mockEntityManager.findOneBy.mockResolvedValueOnce({
        serviceOrderId: 'order-1',
        technicianId: 'tech-1',
        isActive: true,
      });

      await expect(
        service.createPreRepairRequest(
          'order-1',
          {
            items: [{ partCatalogId: 'part-1', quantity: 1 }],
          },
          { id: 'tech-1', role: Role.TECHNICIAN },
        ),
      ).rejects.toThrow('A pre-repair parts request already exists for this order');
    });

    it('should successfully create pre-repair parts request with catalog snapshot', async () => {
      mockEntityManager.findOne
        // ServiceOrder
        .mockResolvedValueOnce({
          id: 'order-1',
          status: ServiceOrderStatus.ACCEPTED,
        })
        // existingActive: null
        .mockResolvedValueOnce(null)
        // FixHomePart lookup
        .mockResolvedValueOnce({
          id: 'part-1',
          name: 'Main Motherboard V2',
          sellingPrice: 500000,
          isActive: true,
        });

      mockEntityManager.findOneBy.mockResolvedValueOnce({
        serviceOrderId: 'order-1',
        technicianId: 'tech-1',
        isActive: true,
      });

      mockEntityManager.find.mockResolvedValueOnce([]); // SM users

      const result = await service.createPreRepairRequest(
        'order-1',
        {
          items: [{ partCatalogId: 'part-1', quantity: 2, note: 'Need 2 boards' }],
          reason: 'Initial diagnosis shows board failure',
        },
        { id: 'tech-1', role: Role.TECHNICIAN },
      );

      expect(result).toBeDefined();
      expect(mockAuditLogService.logWithManager).toHaveBeenCalled();
    });
  });

  function mockMutation(request: any, item?: any, order: any = { id: 'order-1', status: ServiceOrderStatus.UNDER_REPAIR }) {
    mockEntityManager.findOne.mockImplementation(async (entity: any) => entity === ServiceOrder ? order : entity === PartRequestItem ? item : request);
    mockEntityManager.findOneOrFail.mockResolvedValue(request);
    mockEntityManager.findOneBy.mockResolvedValue({ technicianId: 'tech-1', isActive: true });
  }

  it('denies request detail to an unrelated Customer and strips handover token from owner reads', async () => {
    const request = { id: 'pr-1', serviceOrderId: 'order-1', qrToken: 'secret', items: [] };
    mockPartRequestRepo.findOne.mockResolvedValue(request);
    mockDataSource.manager = mockEntityManager;
    mockEntityManager.findOne.mockResolvedValue({ id: 'order-1', bookingId: 'booking-1' });
    mockEntityManager.findOneBy.mockResolvedValue(null);
    await expect(service.getById('pr-1', { id: 'outsider', role: Role.CUSTOMER })).rejects.toThrow('access denied');
    mockEntityManager.findOneBy.mockResolvedValue({ customerId: 'owner' });
    expect((await service.getById('pr-1', { id: 'owner', role: Role.CUSTOMER })).qrToken).toBeNull();
  });

  it('blocks mutations after cancellation, reassignment, or invoice freeze', async () => {
    const request = { id: 'pr-1', serviceOrderId: 'order-1', technicianId: 'tech-1', status: PartRequestStatus.REQUESTED };
    mockMutation(request, undefined, { status: ServiceOrderStatus.CANCELLED });
    await expect(service.markReady('pr-1', { id: 'sm', role: Role.SERVICE_MANAGER })).rejects.toThrow('immutable');
    mockMutation(request, undefined, { status: ServiceOrderStatus.UNDER_REPAIR, completionRequestedAt: new Date() });
    await expect(service.updateItemUsage('pr-1', 'item', { usageStatus: PartUsageStatus.RETURNED }, { id: 'tech-1', role: Role.TECHNICIAN })).rejects.toThrow('immutable');
    mockMutation(request);
    mockEntityManager.findOneBy.mockResolvedValue(null);
    await expect(service.receiveByQr('pr-1', { qrToken: 'token' }, { id: 'tech-1', role: Role.TECHNICIAN })).rejects.toThrow('access denied');
  });

  it('rejects expired QR and resetting usage to PENDING', async () => {
    mockMutation({ id: 'pr-1', technicianId: 'tech-1', status: PartRequestStatus.READY, fulfillmentMethod: FulfillmentMethod.PICKUP, qrToken: 'token', qrGeneratedAt: new Date(Date.now() - 49 * 3600000) });
    await expect(service.receiveByQr('pr-1', { qrToken: 'token' }, { id: 'tech-1', role: Role.TECHNICIAN })).rejects.toThrow('expired');
    await expect(service.updateItemUsage('pr-1', 'item', { usageStatus: PartUsageStatus.PENDING }, { id: 'tech-1', role: Role.TECHNICIAN })).rejects.toThrow('USED or RETURNED');
  });

  describe('markReady', () => {
    it('should generate secure QR token and update status to READY', async () => {
      const existingRequest = {
        id: 'pr-12345678-abcd',
        status: PartRequestStatus.REQUESTED,
        fulfillmentMethod: FulfillmentMethod.PICKUP,
        technicianId: 'tech-1',
        serviceOrderId: 'order-1',
      };

      mockMutation(existingRequest);

      const result = await service.markReady(
        'pr-1',
        { id: 'sm-1', role: Role.SERVICE_MANAGER },
        { note: 'Parts assembled' },
      );

      expect(result.status).toBe(PartRequestStatus.READY);
      expect(result.qrToken).toBeDefined();
      expect(result.qrToken).toMatch(/^FH-PR-/);
      expect(result.preparedByUserId).toBe('sm-1');
      expect(mockNotificationsService.createNotification).toHaveBeenCalled();
    });

    it('refuses the old QR path for a W3 delivery request with a 409, never a DB 500 (W-6)', async () => {
      mockMutation({ id: 'pr-w3', status: PartRequestStatus.REQUESTED, fulfillmentMethod: FulfillmentMethod.DELIVERY, technicianId: 'tech-1', serviceOrderId: 'order-1' });
      mockEntityManager.query.mockResolvedValueOnce([{ '?column?': 1 }]);
      await expect(service.markReady('pr-w3', { id: 'sm-1', role: Role.SERVICE_MANAGER })).rejects.toMatchObject({ status: 409 });
      expect(mockEntityManager.save).not.toHaveBeenCalled();
    });
  });

  describe('receiveByQr', () => {
    it('should successfully receive parts with valid token', async () => {
      const validToken = 'FH-PR-pr-1234-token123';
      const request = {
        id: 'pr-1',
        technicianId: 'tech-1',
        serviceOrderId: 'order-1',
        status: PartRequestStatus.READY,
        fulfillmentMethod: FulfillmentMethod.PICKUP,
        qrToken: validToken,
        qrGeneratedAt: new Date(),
        receivedAt: null,
      };

      mockMutation(request);

      const result = await service.receiveByQr(
        'pr-1',
        { qrToken: validToken },
        { id: 'tech-1', role: Role.TECHNICIAN },
      );

      expect(result.status).toBe(PartRequestStatus.RECEIVED);
      expect(result.receivedAt).toBeDefined();
      expect(result.qrToken).toBeNull();
      await expect(service.receiveByQr('pr-1', { qrToken: validToken }, { id: 'tech-1', role: Role.TECHNICIAN })).rejects.toThrow('already been received');
    });

    it('should reject if scanned by another technician', async () => {
      const request = {
        id: 'pr-1',
        technicianId: 'tech-1',
        serviceOrderId: 'order-1',
        status: PartRequestStatus.READY,
        fulfillmentMethod: FulfillmentMethod.PICKUP,
        qrToken: 'valid-token',
      };

      mockMutation(request);

      await expect(
        service.receiveByQr(
          'pr-1',
          { qrToken: 'valid-token' },
          { id: 'tech-2-impostor', role: Role.TECHNICIAN },
        ),
      ).rejects.toThrow('This part request belongs to another technician');
    });

    it('should reject if QR token does not match', async () => {
      const request = {
        id: 'pr-1',
        technicianId: 'tech-1',
        serviceOrderId: 'order-1',
        status: PartRequestStatus.READY,
        fulfillmentMethod: FulfillmentMethod.PICKUP,
        qrToken: 'correct-token',
      };

      mockMutation(request);

      await expect(
        service.receiveByQr(
          'pr-1',
          { qrToken: 'wrong-token' },
          { id: 'tech-1', role: Role.TECHNICIAN },
        ),
      ).rejects.toThrow('Invalid QR token for this part request');
    });

    it.each(['TEST_SCAN', 'TEST_RECEIVED', 'TEST'])('rejects the removed test token %s; parts are only received with the issued QR', async (qrToken) => {
      const request = {
        id: 'pr-1',
        technicianId: 'tech-1',
        serviceOrderId: 'order-1',
        status: PartRequestStatus.REQUESTED,
        fulfillmentMethod: FulfillmentMethod.PICKUP,
      };

      mockMutation(request);

      await expect(
        service.receiveByQr('pr-1', { qrToken }, { id: 'tech-1', role: Role.TECHNICIAN }),
      ).rejects.toThrow(BusinessException);
      expect(request.status).toBe(PartRequestStatus.REQUESTED);
    });
  });

  describe('updateItemUsage', () => {
    it.each([false, true])('caps total SKU usage when base supply already serves an additional approval (additional first: %s)', async additionalFirst => {
      const line = (id: string, quantity: number, usageStatus: PartUsageStatus) => ({ id, quantity, partSource: PartSource.FIXHOME, partCatalogId: 'sku', usageStatus });
      const base: any = { id: 'base', serviceOrderId: 'order-1', technicianId: 'tech-1', requestType: PartRequestType.PRE_REPAIR,
        status: PartRequestStatus.RECEIVED, items: [line('base-item', 2, additionalFirst ? PartUsageStatus.PENDING : PartUsageStatus.USED)] };
      const extra: any = { ...base, id: 'extra', requestType: PartRequestType.ADDITIONAL, additionalCostId: 'cost',
        items: [line('extra-item', 1, additionalFirst ? PartUsageStatus.USED : PartUsageStatus.PENDING)] };
      const request = additionalFirst ? base : extra;
      const item = request.items[0];
      mockMutation(request, item);
      mockEntityManager.findOne.mockImplementation(async (entity: any) => entity === ServiceOrder ? { id: 'order-1', status: ServiceOrderStatus.UNDER_REPAIR }
        : entity === PartRequestItem ? item : entity === Quotation ? { id: 'quote', items: [line('qi', 1, PartUsageStatus.PENDING)] } : request);
      mockEntityManager.find.mockImplementation(async (entity: any) => entity === PartRequest ? [base, extra]
        : entity === AdditionalCostRequest ? [{ id: 'cost', items: [line('aci', 1, PartUsageStatus.PENDING)] }] : []);
      await expect(service.updateItemUsage(request.id, item.id, { usageStatus: PartUsageStatus.USED }, { id: 'tech-1', role: Role.TECHNICIAN }))
        .rejects.toMatchObject({ status: 422 });
      expect(item.usageStatus).toBe(PartUsageStatus.PENDING);
      expect(mockEntityManager.save).not.toHaveBeenCalled();
    });

    it.each([
      { approved: 0, otherUsed: 0, quantity: 1, requestType: 'pre_repair' },
      { approved: 1, otherUsed: 1, quantity: 1, requestType: 'quotation' },
      { approved: 1, otherUsed: 0, quantity: 2, requestType: 'additional' },
    ])('P013 prevents unapproved and excess USED across the same cost source: %j', async scenario => {
      const request: any = { id: 'pr', serviceOrderId: 'order-1', technicianId: 'tech-1', status: PartRequestStatus.RECEIVED,
        requestType: scenario.requestType, quotationId: scenario.requestType === 'quotation' ? 'quote' : null,
        additionalCostId: scenario.requestType === 'additional' ? 'cost' : null, items: [] };
      const item: any = { id: 'item', partRequestId: 'pr', quantity: scenario.quantity, partSource: PartSource.FIXHOME,
        partCatalogId: 'sku', usageStatus: PartUsageStatus.PENDING };
      request.items = [item];
      const approved = { id: scenario.requestType === 'additional' ? 'cost' : 'quote', items: [{ partSource: 'fixhome', partCatalogId: 'sku', quantity: scenario.approved }] };
      mockMutation(request, item);
      mockEntityManager.findOne.mockImplementation(async (entity: any) => entity === ServiceOrder ? { id: 'order-1', status: ServiceOrderStatus.UNDER_REPAIR }
        : entity === PartRequestItem ? item : [Quotation, AdditionalCostRequest].includes(entity) ? approved : request);
      mockEntityManager.find.mockImplementation(async (entity: any) => entity === PartRequest ? [request, { ...request, id: 'other',
        items: [{ ...item, id: 'other-item', quantity: scenario.otherUsed, usageStatus: PartUsageStatus.USED }] }] : []);
      await expect(service.updateItemUsage('pr', 'item', { usageStatus: PartUsageStatus.USED }, { id: 'tech-1', role: Role.TECHNICIAN })).rejects.toThrow();
      expect(item.usageStatus).toBe(PartUsageStatus.PENDING);
    });

    it('should update item status to USED or RETURNED', async () => {
      const request = {
        id: 'pr-1',
        technicianId: 'tech-1',
        status: PartRequestStatus.RECEIVED,
      };
      const item = {
        id: 'item-1',
        partRequestId: 'pr-1',
        usageStatus: PartUsageStatus.PENDING,
      };

      mockMutation(request, item);

      const result = await service.updateItemUsage(
        'pr-1',
        'item-1',
        { usageStatus: PartUsageStatus.USED },
        { id: 'tech-1', role: Role.TECHNICIAN },
      );

      expect(result.usageStatus).toBe(PartUsageStatus.USED);
    });
  });

  describe('W2 post-commit notifications & metadata RBAC', () => {
    it('sends PART_REQUEST_READY after commit only when W2 qr() transitions reserved -> ready', async () => {
      const request: any = {
        id: 'pr-w2',
        serviceOrderId: 'order-1',
        technicianId: 'tech-1',
        requestType: PartRequestType.PRE_REPAIR,
        fulfillmentMethod: FulfillmentMethod.PICKUP,
        status: PartRequestStatus.REQUESTED,
        items: [],
      };
      const order = { id: 'order-1', code: 'SO-999', status: ServiceOrderStatus.ACCEPTED };
      mockEntityManager.findOne.mockImplementation(async (entity: any) =>
        entity === ServiceOrder ? order : entity === User ? { id: 'tech-1' } : request,
      );
      mockEntityManager.findOneOrFail.mockResolvedValue(request);
      mockEntityManager.findOneBy.mockResolvedValue({ serviceOrderId: 'order-1', technicianId: 'tech-1', isActive: true });

      const allocation = vi.fn().mockResolvedValueOnce({ status: 'reserved' }).mockResolvedValueOnce({ status: 'handed_over' });
      const qr = vi
        .fn()
        .mockResolvedValueOnce({ allocation: { status: 'ready', warehouseName: 'Kho B' }, qrToken: 'pickup-1' })
        .mockResolvedValueOnce({ allocation: { status: 'handed_over', warehouseName: 'Kho B' }, qrToken: 'receipt-2' });
      (service as any).warehouseFulfillment = { allocation, qr };

      await service.warehouseCommand('pr-w2', 'qr', { idempotencyKey: 'k1' }, { id: 'sm-1', role: Role.SERVICE_MANAGER });
      expect(mockNotificationsService.createNotification).toHaveBeenCalledTimes(1);
      expect(mockNotificationsService.createNotification).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: 'tech-1',
          type: 'PART_REQUEST_READY',
          referenceId: 'pr-w2',
          referenceType: 'part_request',
        }),
      );

      // Reissuing receipt token after handed_over must NOT fire PART_REQUEST_READY again.
      mockNotificationsService.createNotification.mockClear();
      await service.warehouseCommand('pr-w2', 'qr', { idempotencyKey: 'k2' }, { id: 'sm-1', role: Role.SERVICE_MANAGER });
      expect(mockNotificationsService.createNotification).not.toHaveBeenCalled();
    });

    it('notifies the warehouse current Service Manager after commit on receiveByQr', async () => {
      const request: any = {
        id: 'pr-rec',
        serviceOrderId: 'order-1',
        technicianId: 'tech-1',
        requestType: PartRequestType.PRE_REPAIR,
        fulfillmentMethod: FulfillmentMethod.PICKUP,
        status: PartRequestStatus.READY,
        preparedByUserId: 'old-sm',
        items: [],
      };
      const order = { id: 'order-1', code: 'SO-100', status: ServiceOrderStatus.UNDER_REPAIR };
      mockEntityManager.findOne.mockImplementation(async (entity: any) =>
        entity === ServiceOrder ? order :
        entity === Warehouse ? { id: 'wh-1', responsibleUserId: 'current-sm' } :
        request,
      );
      mockEntityManager.findOneOrFail.mockResolvedValue(request);
      mockEntityManager.findOneBy.mockResolvedValue({ serviceOrderId: 'order-1', technicianId: 'tech-1', isActive: true });
      (service as any).warehouseFulfillment = {
        acknowledge: vi.fn().mockResolvedValue(true),
        allocation: vi.fn().mockResolvedValue({ partRequestId: 'pr-rec', warehouseId: 'wh-1', responsibleUserId: 'old-sm' }),
      };

      await service.receiveByQr('pr-rec', { qrToken: 'valid-receipt' }, { id: 'tech-1', role: Role.TECHNICIAN });
      expect(mockNotificationsService.createNotification).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: 'current-sm',
          type: 'PART_REQUEST_RECEIVED',
          referenceId: 'pr-rec',
        }),
      );
    });

    it('strips technicianName and technicianPhone for Customer in getById while keeping serviceOrderCode', async () => {
      const request: any = { id: 'pr-cust', serviceOrderId: 'order-1', technicianId: 'tech-1', qrToken: 'secret', items: [] };
      mockPartRequestRepo.findOne.mockResolvedValue(request);
      mockDataSource.manager = mockEntityManager;
      mockDataSource.query = vi.fn().mockResolvedValue([
        { id: 'pr-cust', serviceOrderCode: 'SO-888', technicianName: 'Anh Thợ', technicianPhone: '0901234567' },
      ]);
      mockEntityManager.findOne.mockResolvedValue({ id: 'order-1', bookingId: 'booking-1' });
      mockEntityManager.findOneBy.mockResolvedValue({ customerId: 'cust-1' });

      const custView: any = await service.getById('pr-cust', { id: 'cust-1', role: Role.CUSTOMER });
      expect(custView.serviceOrderCode).toBe('SO-888');
      expect(custView.technicianName).toBeUndefined();
      expect(custView.technicianPhone).toBeUndefined();

      mockEntityManager.findOneBy.mockResolvedValue({ technicianId: 'tech-1', isActive: true });
      const smView: any = await service.getById('pr-cust', { id: 'sm-1', role: Role.SERVICE_MANAGER });
      expect(smView.serviceOrderCode).toBe('SO-888');
      expect(smView.technicianName).toBe('Anh Thợ');
      expect(smView.technicianPhone).toBe('0901234567');
    });

    it('supports SM delivery fee adjustment, dual consent (customer + technician), prepare QR, photo-required dispatch, and QR receive', async () => {
      const request: any = {
        id: 'pr-del',
        serviceOrderId: 'order-1',
        technicianId: 'tech-1',
        additionalCostId: 'cost-1',
        requestType: PartRequestType.ADDITIONAL,
        fulfillmentMethod: FulfillmentMethod.DELIVERY,
        status: PartRequestStatus.REQUESTED,
        shippingFee: 15000,
        items: [],
      };
      const order = { id: 'order-1', code: 'SO-777', bookingId: 'booking-1', status: ServiceOrderStatus.UNDER_REPAIR };
      const booking = { id: 'booking-1', customerId: 'cust-1' };
      const allocation = { partRequestId: 'pr-del', warehouseId: 'wh-1', responsibleUserId: 'sm-1', technicianId: 'tech-1', status: 'reserved' };
      mockEntityManager.findOne.mockImplementation(async (entity: any) =>
        entity === ServiceOrder ? order :
        entity === Warehouse ? { id: 'wh-1', responsibleUserId: 'sm-1', status: 'active' } :
        entity?.name === 'Booking' ? booking :
        request,
      );
      mockEntityManager.findOneOrFail.mockResolvedValue(request);
      mockEntityManager.findOneBy.mockImplementation(async (_entity: any, where: any) => {
        if (where?.customerId === 'cust-1') return booking;
        return { serviceOrderId: 'order-1', technicianId: 'tech-1', isActive: true };
      });
      mockEntityManager.update = vi.fn().mockResolvedValue({});
      (service as any).warehouseFulfillment = {
        allocation: vi.fn().mockResolvedValue(allocation),
        requireManager: vi.fn().mockResolvedValue({ id: 'wh-1', responsibleUserId: 'sm-1', status: 'active' }),
        prepareDeliveryQr: vi.fn().mockImplementation(async (_m: any, req: any) => {
          req.status = PartRequestStatus.READY;
          req.qrToken = 'FH-DEL-pr-del-abcd';
          req.qrGeneratedAt = new Date();
          return { allocation: { ...allocation, status: 'ready' }, qrToken: req.qrToken, replayed: false };
        }),
        dispatchDelivery: vi.fn().mockImplementation(async (_m: any, req: any, _a: any, input: any) => {
          req.status = PartRequestStatus.DELIVERING;
          req.deliveryDispatchPhotoRef = input.photoRef;
          req.deliveryDispatchedAt = new Date();
          return { allocation: { ...allocation, status: 'handed_over' }, replayed: false };
        }),
        acknowledgeDelivery: vi.fn().mockResolvedValue(true),
      };

      // 1. SM adjusts fee -> notifies Customer & Technician
      await service.adjustDeliveryFee('pr-del', { shippingFee: 28000, note: 'Phí Grab giao xa' }, { id: 'sm-1', role: Role.SERVICE_MANAGER });
      expect(request.deliveryFeeStatus).toBe('pending_consent');
      expect(request.deliveryProposedShippingFee).toBe(28000);
      expect(mockNotificationsService.createNotification).toHaveBeenCalledTimes(2);

      // 2. Customer + Technician agree -> updates shippingFee & additionalCost and notifies SM
      mockNotificationsService.createNotification.mockClear();
      await service.consentDeliveryFee('pr-del', { accepted: true, expectedFee: 28000 }, { id: 'cust-1', role: Role.CUSTOMER });
      expect(request.deliveryFeeStatus).toBe('pending_consent');
      await service.consentDeliveryFee('pr-del', { accepted: true, expectedFee: 28000 }, { id: 'tech-1', role: Role.TECHNICIAN });
      expect(request.deliveryFeeStatus).toBe('agreed');
      expect(request.shippingFee).toBe(28000);
      expect(mockEntityManager.update).toHaveBeenCalled();
      expect(mockNotificationsService.createNotification).toHaveBeenCalledWith(
        expect.objectContaining({ userId: 'sm-1', type: 'PART_REQUEST_SHIPPING_FEE_AGREED' }),
      );

      // 3. SM prepares parcel -> issues 1 QR
      mockNotificationsService.createNotification.mockClear();
      const prep = await service.prepareDelivery('pr-del', { idempotencyKey: '11111111-1111-4111-8111-111111111111' }, { id: 'sm-1', role: Role.SERVICE_MANAGER });
      expect(prep.qrToken).toBe('FH-DEL-pr-del-abcd');
      expect(mockNotificationsService.createNotification).toHaveBeenCalledWith(
        expect.objectContaining({ userId: 'tech-1', type: 'PART_REQUEST_READY' }),
      );

      // 4. SM dispatches -> rejects missing storage / invalid file, succeeds with uploaded image
      mockPartRequestRepo.findOne.mockResolvedValue(request);
      mockDataSource.manager = mockEntityManager;
      (service as any).orderEvidenceStorage = {
        validate: vi.fn((file: any) => { if (!file) throw new Error('Select an image'); }),
        upload: vi.fn().mockResolvedValue('cloudinary://evidence/dispatch-photo'),
      };
      await expect(
        service.dispatchDelivery('pr-del', undefined, { idempotencyKey: '22222222-2222-4222-8222-222222222222' }, { id: 'sm-1', role: Role.SERVICE_MANAGER }),
      ).rejects.toThrow('Select an image');
      mockNotificationsService.createNotification.mockClear();
      const dispatched = await service.dispatchDelivery(
        'pr-del',
        { buffer: Buffer.from([255, 216, 255]), mimetype: 'image/jpeg', size: 3 },
        { idempotencyKey: '22222222-2222-4222-8222-222222222222', courierReference: 'GRAB-99' },
        { id: 'sm-1', role: Role.SERVICE_MANAGER },
      );
      expect((dispatched.request as any).hasDeliveryDispatchPhoto).toBe(true);
      expect((dispatched.request as any).deliveryDispatchPhotoRef).toBeUndefined();
      expect(mockNotificationsService.createNotification).toHaveBeenCalledWith(
        expect.objectContaining({ userId: 'tech-1', type: 'PART_REQUEST_DELIVERING' }),
      );

      // 5. Tech scans QR -> RECEIVED and notifies warehouse SM
      mockNotificationsService.createNotification.mockClear();
      await service.receiveByQr('pr-del', { qrToken: 'FH-DEL-pr-del-abcd' }, { id: 'tech-1', role: Role.TECHNICIAN });
      expect(request.status).toBe(PartRequestStatus.RECEIVED);
      expect(request.qrToken).toBeNull();
      expect(mockNotificationsService.createNotification).toHaveBeenCalledWith(
        expect.objectContaining({ userId: 'sm-1', type: 'PART_REQUEST_RECEIVED' }),
      );
    });
  });
});
