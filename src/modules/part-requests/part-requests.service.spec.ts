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
      // W2 pickups at this manager's warehouses, plus every request outside W2 (BUG DETECTOR 75).
      const scope = qb.andWhere.mock.calls.find(([sql]: [string]) => sql.includes('w2w.responsible_user_id = :warehouseSmId'));
      expect(scope?.[0]).toMatch(/^pr\.fulfillmentMethod = :warehousePickup AND \(/);
      expect(scope?.[0]).toContain('OR NOT EXISTS (SELECT 1 FROM part_request_warehouse_allocations');
      expect(scope?.[1]).toEqual({ warehouseSmId: 'sm-owner', warehousePickup: FulfillmentMethod.PICKUP });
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

    it('rejects creating a new pre-repair request with DELIVERY fulfillment method', async () => {
      mockEntityManager.findOne
        .mockResolvedValueOnce({ id: 'order-1', status: ServiceOrderStatus.ACCEPTED })
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ id: 'part-1', name: 'Main Motherboard V2', sellingPrice: 500000, isActive: true });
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
            fulfillmentMethod: FulfillmentMethod.DELIVERY,
          },
          { id: 'tech-1', role: Role.TECHNICIAN },
        ),
      ).rejects.toMatchObject({ status: 422 });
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
});
