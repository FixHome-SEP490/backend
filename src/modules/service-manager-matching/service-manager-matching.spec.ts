import 'reflect-metadata';
import { describe, expect, it, vi } from 'vitest';
import { Role } from '../../shared/enums';
import { ServiceManagerMatchingService } from './service-manager-matching.service';

const granted = {
  role: Role.SERVICE_MANAGER, isActive: true, status: 'active',
  permissions: ['booking:read_all', 'order:read_related'], permissionOverrides: null,
};
const revoked = { ...granted, permissions: ['order:read_related'] };

function makeService(responses: unknown[][], bookings = { getCandidatesWithDiagnostics: vi.fn() }) {
  const dataSource = { query: vi.fn(async () => responses.shift() ?? []) };
  const service = new ServiceManagerMatchingService(dataSource as never, bookings as never);
  return { service, dataSource };
}

function safeGroupRow() {
  return {
    unit_id: '11111111-1111-4111-8111-111111111111', unit_type: 'visit_group', lead_id: '22222222-2222-4222-8222-222222222222',
    customer_id: '33333333-3333-4333-8333-333333333333', customer_name: 'Nguyễn An', customer_phone: '0901234567',
    booking_status: 'matching', booking_mode: 'scheduled', slot: 'morning', preferred_start_at: null, preferred_end_at: null,
    created_at: new Date('2026-01-01T00:00:00Z'), device_count: 2, service_names: ['Điều hòa'], province_name: 'Hà Nội', district_name: 'Ba Đình',
    overdue: false, invite_count: 1, declined_count: 0, expired_count: 0, cancelled_count: 0, pending_count: 1, standby_count: 0,
    has_expired_pending: false, current_priority: 1, current_expires: null, order_id: null, order_code: null, order_status: null,
    has_exhausted_notice: false, has_conflicting_notice: false,
  };
}

describe('ServiceManagerMatchingService', () => {
  it('counts grouped units before paging and returns privacy-minimized rows', async () => {
    const { service } = makeService([[granted], [safeGroupRow()], [{ total: 1 }], [granted]]);
    const result = await service.queue('staff-id', { page: 1, pageSize: 20 } as never);
    expect(result.meta.total).toBe(1);
    expect(result.data[0]).toMatchObject({ unitType: 'visit_group', deviceCount: 2, unitCode: 'VG-11111111' });
    expect(result.data[0].customer.maskedPhone).not.toBe('0901234567');
    for (const forbidden of ['description', 'customerNote', 'addressTextSnapshot', 'latitudeSnapshot', 'longitudeSnapshot', 'deviceLabel', 'email']) {
      expect(result.data[0]).not.toHaveProperty(forbidden);
    }
  });

  it('returns the filtered total even when the requested page has no rows', async () => {
    const { service } = makeService([[granted], [], [{ total: 41 }], [granted]]);
    const result = await service.queue('staff-id', { page: 3, pageSize: 20 } as never);
    expect(result.data).toEqual([]);
    expect(result.meta).toMatchObject({ page: 3, total: 41, totalPages: 3 });
  });

  it('keeps CLOSED with a cancelled historical order unknown in detail and exhaustion evidence', async () => {
    const closed = { ...safeGroupRow(), unit_type: 'booking', unit_id: '22222222-2222-4222-8222-222222222222', lead_id: '22222222-2222-4222-8222-222222222222', booking_status: 'closed', effective_status: 'closed', device_count: 1, order_id: '55555555-5555-4555-8555-555555555555', order_code: 'SO-1', order_status: 'cancelled', has_exhausted_notice: false };
    const { service } = makeService([[granted], [closed], [], [], [{ id: closed.order_id, code: 'SO-1', status: 'cancelled' }], [granted]]);
    const result = await service.detail('staff-id', closed.unit_id);
    expect(result.matchingState).toBe('closed_unknown');
    expect(result.exhaustionEvidence).toMatchObject({ isVerifiedExhausted: false, reasonCode: 'UNKNOWN_CLOSED' });
  });

  it('never verifies group exhaustion when any device has an order', async () => {
    const group = {
      ...safeGroupRow(),
      booking_status: 'closed',
      effective_status: 'accepted',
      has_exhausted_notice: true,
      pending_count: 0,
      declined_count: 1,
      has_group_order: true,
    };
    const { service } = makeService([[granted], [group], [], [], [{ id: 'child-order' }], [], [granted]]);
    const result = await service.detail('staff-id', group.unit_id);
    expect(result.matchingState).toBe('closed_unknown');
    expect(result.exhaustionEvidence).toMatchObject({ isVerifiedExhausted: false, reasonCode: 'UNKNOWN_CLOSED' });
  });

  it('rechecks booking permission after reading and withholds the response on revocation', async () => {
    const { service } = makeService([[granted], [], [{ total: 0 }], [revoked]]);
    await expect(service.queue('staff-id', { page: 1, pageSize: 20 } as never)).rejects.toThrow();
  });

  it('uses the lead candidate method with asVisit and exposes only safe candidate fields', async () => {
    const row = { ...safeGroupRow(), has_expired_pending: true };
    const getCandidatesWithDiagnostics = vi.fn(async () => ({
      emptyReason: null,
      candidates: [{ userId: '44444444-4444-4444-8444-444444444444', fullName: 'Kỹ thuật viên', distanceKm: 2.2, averageRating: 4.7, ratingCount: 10, reliabilityScore: 90, isAvailable: true, bio: 'private', listedLaborPrice: 900000 }],
    }));
    const { service } = makeService([[granted], [row], [granted]], { getCandidatesWithDiagnostics });
    const result = await service.candidateDiagnostics('staff-id', Role.SERVICE_MANAGER, row.unit_id);
    expect(getCandidatesWithDiagnostics).toHaveBeenCalledWith(row.lead_id, { id: 'staff-id', role: Role.SERVICE_MANAGER }, { asVisit: true });
    expect(result).toMatchObject({ skilledCount: null, locationEligibleCount: null, eligibleCount: null, topRejectionSummary: null });
    expect(result.candidates[0]).toHaveProperty('distanceBand', { minKm: 1, maxKm: 3 });
    expect(result.candidates[0]).not.toHaveProperty('bio');
    expect(result.candidates[0]).not.toHaveProperty('listedLaborPrice');
  });
});
