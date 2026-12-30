import { describe, expect, it, vi } from 'vitest';
import { Role } from '../../shared/enums';
import { WarrantyClaimReadService } from './warranty-claim-read.service';
import { WarrantyNotifier } from './warranty-notifier.service';

const claim = {
  id: 'claim-1',
  serviceOrderId: 'order-1',
  warrantyCoverageId: 'cov-1',
  status: 'accepted',
  description: 'Vòi nước rò rỉ',
  evidenceRefs: null,
  submittedAfterExpiry: false,
  customerResponse: null,
  awaitingPrompt: null,
  resolutionNotes: null,
  submittedAt: new Date('2026-09-29T08:00:00.000Z'),
  resolvedAt: null,
  technician: { id: 'tech-1', fullName: 'Kỹ thuật viên A', phoneNumber: '0900', passwordHash: 'x' },
} as any;

const MANAGER = (invoices: unknown[] = [], requests: unknown[] = []) => ({
  find: vi.fn(async (entity: { name: string }) => (entity.name === 'Invoice' ? invoices : entity.name === 'PartRequest' ? requests : [])),
});

describe('WarrantyClaimReadService', () => {
  it('joins order, customer, coverage and the latest visit without leaking technician contact data', async () => {
    const repos = {
      order: {
        find: vi.fn().mockResolvedValue([{ id: 'order-1', code: 'SO-1', bookingId: 'booking-1' }]),
        manager: MANAGER([{ id: 'inv-1', serviceOrderId: 'order-1' }], [{
          id: 'pr-1', warrantyClaimId: 'claim-1', status: 'received', faultyReturnDueAt: new Date('2026-11-12T00:00:00.000Z'), faultyReturnedAt: null,
          faultyReturnChargedAt: null, faultyInspectionResult: null, chargeTechnician: false,
        }]),
      },
      booking: {
        find: vi.fn().mockResolvedValue([
          { id: 'booking-1', customerId: 'customer-1', serviceNameSnapshot: 'Sửa đường nước', addressTextSnapshot: '12 Lê Lợi' },
        ]),
      },
      user: { find: vi.fn().mockResolvedValue([{ id: 'customer-1', fullName: 'Khách A', phoneNumber: '0911' }]) },
      coverage: {
        find: vi.fn().mockResolvedValue([{ id: 'cov-1', serviceOrderId: 'order-1', status: 'active', note: 'Vòi sen', expiresAt: new Date('2026-10-30T00:00:00.000Z') }]),
      },
      invoiceItem: { find: vi.fn(async (query: any) => (query?.where?.invoiceId ? [
        { id: 'part-1', invoiceId: 'inv-1', description: 'Tụ khởi động', quantity: 2, partSource: 'fixhome' },
        { id: 'part-2', invoiceId: 'inv-other', description: 'Của đơn khác', quantity: 1, partSource: 'fixhome' },
      ] : [])) },
      visit: {
        find: vi.fn().mockResolvedValue([
          { id: 'visit-new', warrantyClaimId: 'claim-1', status: 'checked_in', createdAt: new Date('2026-09-30') },
          { id: 'visit-old', warrantyClaimId: 'claim-1', status: 'cancelled', createdAt: new Date('2026-09-29') },
        ]),
      },
    };
    const service = new WarrantyClaimReadService(
      repos.order as any,
      repos.booking as any,
      repos.user as any,
      repos.coverage as any,
      repos.visit as any,
      repos.invoiceItem as any,
    );

    const [view] = await service.toStaffViews([claim]);

    expect(view.order).toEqual({
      id: 'order-1',
      code: 'SO-1',
      bookingId: 'booking-1',
      serviceName: 'Sửa đường nước',
      addressSummary: '12 Lê Lợi',
      customerName: 'Khách A',
      customerPhone: '0911',
      partLines: [{ id: 'part-1', name: 'Tụ khởi động', quantity: 2, partSource: 'fixhome' }],
      warrantyLines: [{
        id: 'cov-1', kind: 'labor', name: 'Vòi sen', invoiceItemId: null, quantity: 1, warrantyDays: undefined,
        expiresAt: new Date('2026-10-30T00:00:00.000Z'), status: 'expired', eligible: true,
      }],
    });
    expect(view.coverage).toMatchObject({ id: 'cov-1', itemDescription: 'Vòi sen' });
    expect(view.visit?.id).toBe('visit-new');
    expect(view.technician).toEqual({ id: 'tech-1', fullName: 'Kỹ thuật viên A' });
    expect(JSON.stringify(view)).not.toContain('passwordHash');
    expect(JSON.stringify(view)).not.toContain('0900');
  });

  it('names the covered item after its invoice line, so the manager and the technician see what is claimed', async () => {
    const find = (rows: unknown[]) => ({ find: vi.fn().mockResolvedValue(rows) });
    const service = new WarrantyClaimReadService(
      { ...find([{ id: 'order-1', code: 'SO-1', bookingId: 'booking-1' }]), manager: MANAGER() } as any,
      find([{ id: 'booking-1', customerId: 'customer-1' }]) as any,
      find([{ id: 'customer-1', fullName: 'Khách A' }]) as any,
      find([
        { id: 'cov-line', invoiceItemId: 'line-2', note: null, expiresAt: new Date() },
        { id: 'cov-note', invoiceItemId: null, note: 'Ghi chú cũ', expiresAt: new Date() },
        { id: 'cov-none', invoiceItemId: null, note: null, expiresAt: new Date() },
      ]) as any,
      find([]) as any,
      find([{ id: 'line-2', description: 'Board X' }]) as any,
    );
    const claim = (coverageId: string) => ({ id: `c-${coverageId}`, serviceOrderId: 'order-1', warrantyCoverageId: coverageId, technician: null, status: 'submitted', submittedAt: new Date() }) as any;

    const views = await service.toStaffViews([claim('cov-line'), claim('cov-note'), claim('cov-none')]);

    expect(views.map((v) => v.coverage?.itemDescription)).toEqual(['Board X', 'Ghi chú cũ', 'Bảo hành dịch vụ']);
  });

  it('L05: says whether each claim waits for a manager, why, and since when (the queue rule)', async () => {
    const find = (rows: unknown[]) => ({ find: vi.fn().mockResolvedValue(rows) });
    const service = new WarrantyClaimReadService(
      { ...find([{ id: 'order-1', code: 'SO-1', bookingId: 'booking-1' }]), manager: MANAGER() } as any,
      find([{ id: 'booking-1', customerId: 'customer-1' }]) as any,
      find([]) as any, find([]) as any,
      // Newest first, as the service asks: the inspected claim's latest inspected visit is the one reported on 12-02.
      find([
        { id: 'visit-new', warrantyClaimId: 'inspected', status: 'inspected', updatedAt: new Date('2026-12-02T01:00:00.000Z') },
        { id: 'visit-old', warrantyClaimId: 'inspected', status: 'inspected', updatedAt: new Date('2026-12-01T05:00:00.000Z') },
      ]) as any,
      find([]) as any,
    );
    const base = { serviceOrderId: 'order-1', warrantyCoverageId: null, submittedAt: new Date('2026-12-01T01:00:00.000Z'), updatedAt: new Date('2026-12-05T01:00:00.000Z') };
    const views = await service.toStaffViews([
      { ...base, id: 'refused', status: 'accepted', technicianId: 't-1', technician: { status: 'active', isActive: true },
        declineReview: 'pending', declineReasonCode: 'busy', declinedAt: new Date('2026-12-03T01:00:00.000Z') },
      { ...base, id: 'locked', status: 'in_progress', technicianId: 't-2', technician: { status: 'locked', isActive: true } },
      // The unfixable report on 12-05 moved updated_at; the wait still starts at the inspection report.
      { ...base, id: 'inspected', status: 'inspected', technicianId: 't-1', technician: { status: 'active', isActive: true }, unfixableReportedAt: new Date('2026-12-05T01:00:00.000Z') },
      { ...base, id: 'inspected-legacy', status: 'inspected', technicianId: 't-1', technician: { status: 'active', isActive: true } },
      { ...base, id: 'legacy', status: 'awaiting_customer', customerResponse: 'agreed', awaitingPrompt: null, technicianId: 't-1', technician: null },
      { ...base, id: 'working', status: 'accepted', technicianId: 't-1', technician: { status: 'active', isActive: true } },
      { ...base, id: 'closed', status: 'resolved', technicianId: null, technician: null, declineReview: 'pending', declineReasonCode: 'no_show' },
    ] as any);

    expect(views.map((v) => [v.id, v.needsAction, v.needsActionReason, v.needsActionSince])).toEqual([
      ['refused', true, 'declined', '2026-12-03T01:00:00.000Z'],
      ['locked', true, 'technician_locked', '2026-12-01T01:00:00.000Z'],
      ['inspected', true, 'inspected', '2026-12-02T01:00:00.000Z'],
      ['inspected-legacy', true, 'inspected', '2026-12-05T01:00:00.000Z'],
      ['legacy', true, 'customer_agreed', '2026-12-05T01:00:00.000Z'],
      ['working', false, null, null],
      ['closed', false, null, null],
    ]);
  });

  it('returns nothing without querying when there are no claims', async () => {
    const find = vi.fn();
    const service = new WarrantyClaimReadService({ find } as any, { find } as any, { find } as any, { find } as any, { find } as any, { find } as any);
    expect(await service.toStaffViews([])).toEqual([]);
    expect(find).not.toHaveBeenCalled();
  });

  it('batches proof.summaryOf in a single call and attaches arrivalResult flags for staff', async () => {
    const find = (rows: unknown[]) => ({ find: vi.fn().mockResolvedValue(rows) });
    const proof = {
      summaryOf: vi.fn().mockResolvedValue(
        new Map([
          ['v-1', { proofRequired: true, enRouteAt: null, departAvailableAt: null, arrivalVerifiedAt: null, arrivalResult: 'out_of_geofence', distanceMeters: 8500, faceStatus: 'none', faceClearedAt: null, beforeCount: 0, afterCount: 0, completeDistanceMeters: null }],
        ]),
      ),
    };
    const service = new WarrantyClaimReadService(
      { ...find([{ id: 'order-1', code: 'SO-1', bookingId: 'booking-1' }]), manager: MANAGER() } as any,
      find([{ id: 'booking-1', customerId: 'customer-1' }]) as any,
      find([{ id: 'customer-1', fullName: 'Khách A' }]) as any,
      find([{ id: 'cov-1', invoiceItemId: null, note: null, expiresAt: new Date() }]) as any,
      find([{ id: 'v-1', warrantyClaimId: 'c-1', status: 'scheduled', createdAt: new Date() }]) as any,
      find([]) as any,
      proof as any,
    );

    const [view] = await service.toStaffViews([
      { id: 'c-1', serviceOrderId: 'order-1', warrantyCoverageId: 'cov-1', technician: null, status: 'accepted', submittedAt: new Date() } as any,
    ]);
    expect(proof.summaryOf).toHaveBeenCalledTimes(1);
    expect(view.visit?.proof?.arrivalResult).toBe('out_of_geofence');
    expect(view.visit?.proof?.distanceMeters).toBe(8500);
  });
});

describe('WarrantyNotifier', () => {
  it('notifies every service manager and swallows a delivery failure', async () => {
    const userRepo = { find: vi.fn().mockResolvedValue([{ id: 'sm-1' }, { id: 'sm-2' }]) };
    const notifications = { createManyNotifications: vi.fn().mockResolvedValue([]), createNotification: vi.fn() };
    const notifier = new WarrantyNotifier(userRepo as any, notifications as any);

    await notifier.toManagers('Tiêu đề', 'Nội dung', 'WARRANTY_PROPOSAL_READY', 'order-1');
    expect(userRepo.find).toHaveBeenCalledWith({ where: { role: Role.SERVICE_MANAGER }, select: ['id'] });
    expect(notifications.createManyNotifications).toHaveBeenCalledWith([
      expect.objectContaining({ userId: 'sm-1', type: 'WARRANTY_PROPOSAL_READY', referenceId: 'order-1' }),
      expect.objectContaining({ userId: 'sm-2' }),
    ]);

    notifications.createNotification.mockRejectedValueOnce(new Error('down'));
    await expect(notifier.toUser('user-1', 'a', 'b', 'T', 'order-1')).resolves.toBeUndefined();
    await expect(notifier.toUser(null, 'a', 'b', 'T', 'order-1')).resolves.toBeUndefined();
    expect(notifications.createNotification).toHaveBeenCalledTimes(1);
  });

  it('does nothing when notifications are not available', async () => {
    const notifier = new WarrantyNotifier({ find: vi.fn() } as any);
    await expect(notifier.toUser('user-1', 'a', 'b', 'T', 'order-1')).resolves.toBeUndefined();
    await expect(notifier.toManagers('a', 'b', 'T', 'order-1')).resolves.toBeUndefined();
  });
});

describe('WarrantyClaimReadService warranty lines', () => {
  it('lists every warranty line of the order with its kind and whether it is eligible for the claim', async () => {
    const FUTURE = new Date(Date.now() + 90 * 86_400_000);
    const filed = new Date('2026-12-01T00:00:00Z');
    const coverages = [
      { id: 'cov-labor', serviceOrderId: 'order-1', invoiceItemId: 'it-labor', warrantyDaysSnapshot: 30, expiresAt: FUTURE, status: 'active' },
      { id: 'cov-part', serviceOrderId: 'order-1', invoiceItemId: 'it-part', warrantyDaysSnapshot: 90, expiresAt: FUTURE, status: 'active' },
      { id: 'cov-voided', serviceOrderId: 'order-1', invoiceItemId: 'it-old', warrantyDaysSnapshot: 90, expiresAt: FUTURE, status: 'voided' },
      { id: 'cov-before', serviceOrderId: 'order-1', invoiceItemId: null, note: 'Bảo hành bổ sung', warrantyDaysSnapshot: 7, expiresAt: new Date('2026-11-20T00:00:00Z'), status: 'active' },
    ];
    const items = [
      { id: 'it-labor', description: 'Việc 1', type: 'labor', quantity: 1 },
      { id: 'it-part', description: 'Bạc đạn quạt trần', type: 'parts_equipment', quantity: 2 },
      { id: 'it-old', description: 'Bạc thau', type: 'parts_equipment', quantity: 1 },
    ];
    const service = new WarrantyClaimReadService(
      { find: vi.fn().mockResolvedValue([{ id: 'order-1', code: 'SO-1', bookingId: 'b-1' }]), manager: MANAGER() } as any,
      { find: vi.fn().mockResolvedValue([{ id: 'b-1', customerId: 'c-1' }]) } as any,
      { find: vi.fn().mockResolvedValue([]) } as any,
      { find: vi.fn().mockResolvedValue(coverages) } as any,
      { find: vi.fn().mockResolvedValue([]) } as any,
      { find: vi.fn(async (query: any) => (query?.where?.id ? items : [])) } as any,
    );
    const [view] = await service.toStaffViews([{ ...claim, submittedAt: filed }]);
    const byId = Object.fromEntries(view.order.warrantyLines.map((line) => [line.id, line]));
    expect(byId['cov-labor']).toMatchObject({ kind: 'labor', name: 'Việc 1', eligible: true, quantity: 1 });
    expect(byId['cov-part']).toMatchObject({ kind: 'part', name: 'Bạc đạn quạt trần', quantity: 2, invoiceItemId: 'it-part', eligible: true });
    expect(byId['cov-voided']).toMatchObject({ status: 'voided', eligible: false });
    expect(byId['cov-before']).toMatchObject({ name: 'Bảo hành bổ sung', eligible: false }); // expired before the claim was filed
  });
});

describe('WarrantyClaimReadService face match', () => {
  const build = () => {
    const proof = { summaryOf: vi.fn(async () => new Map([['visit-1', { proofRequired: true, faceStatus: 'approved', faceSimilarity: 82 }]])) };
    return new WarrantyClaimReadService(
      { find: vi.fn().mockResolvedValue([{ id: 'order-1', code: 'SO-1', bookingId: 'b-1' }]), manager: MANAGER() } as any,
      { find: vi.fn().mockResolvedValue([{ id: 'b-1', customerId: 'c-1' }]) } as any,
      { find: vi.fn().mockResolvedValue([{ id: 'c-1', fullName: 'Khách A', phoneNumber: '0911' }]) } as any,
      { find: vi.fn().mockResolvedValue([]) } as any,
      { find: vi.fn().mockResolvedValue([{ id: 'visit-1', warrantyClaimId: 'claim-1', status: 'checked_in', createdAt: new Date() }]) } as any,
      { find: vi.fn().mockResolvedValue([]) } as any,
      proof as any,
    );
  };

  it('gives managers the match score and hides it from the technician, who only sees the status', async () => {
    const [manager] = await build().toStaffViews([claim]);
    expect(manager.visit?.proof).toMatchObject({ faceStatus: 'approved', faceSimilarity: 82 });
    const [technician] = await build().toStaffViews([claim], { hideFaceSimilarity: true });
    expect(technician.visit?.proof).toMatchObject({ faceStatus: 'approved', faceSimilarity: null });
  });

  it('P1-03: blanks the customer phone for a technician once the claim is closed or handed away, never for managers', async () => {
    const phone = async (status: string, options?: Parameters<WarrantyClaimReadService['toStaffViews']>[1]) =>
      (await build().toStaffViews([{ ...claim, status }], options))[0].order.customerPhone;
    for (const status of ['accepted', 'inspected', 'in_progress', 'awaiting_customer', 'disputed']) {
      expect(await phone(status, { hideFaceSimilarity: true })).toBe('0911');
      expect(await phone(status, { hideFaceSimilarity: true, formerTechnician: true })).toBe('');
    }
    for (const status of ['resolved', 'rejected']) {
      expect(await phone(status, { hideFaceSimilarity: true })).toBe('');
      expect(await phone(status)).toBe('0911');
    }
  });

  it('keeps the manager-queue fields out of technician reads', async () => {
    const [manager] = await build().toStaffViews([claim]);
    expect(manager).toHaveProperty('needsAction');
    expect(manager).toHaveProperty('needsActionReason');
    expect(manager).toHaveProperty('needsActionSince');
    const [technician] = await build().toStaffViews([claim], { hideFaceSimilarity: true });
    expect(technician).not.toHaveProperty('needsAction');
    expect(technician).not.toHaveProperty('needsActionReason');
    expect(technician).not.toHaveProperty('needsActionSince');
  });
});
