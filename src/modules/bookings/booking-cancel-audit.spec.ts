import { describe, expect, it, vi } from 'vitest';
import { BookingStatus } from '../../shared/enums';
import { BookingsService } from './bookings.service';

// customer-risk: a customer cancelling a booking the system already closed (no technician found) is not counted;
// the audit row carries the status the booking had.
function build(status: BookingStatus) {
  const booking = { id: 'b1', customerId: 'c1', status, visitGroupId: null };
  const qb = { update: vi.fn(() => qb), set: vi.fn(() => qb), where: vi.fn(() => qb), execute: vi.fn(async () => undefined) };
  const manager = {
    findOne: vi.fn(async () => ({ ...booking })),
    findOneBy: vi.fn(async () => null),
    find: vi.fn(async () => []),
    createQueryBuilder: vi.fn(() => qb),
    query: vi.fn(async () => []),
    save: vi.fn(async (row: unknown) => row),
  };
  const audit = { logWithManager: vi.fn(async (_m: unknown, _entry: unknown) => undefined) };
  const service = Object.assign(Object.create(BookingsService.prototype), {
    dataSource: { transaction: vi.fn(async (fn: (m: typeof manager) => unknown) => fn(manager)) },
    auditLogService: audit,
  }) as BookingsService;
  return { service, audit };
}

describe('BOOKING_CANCEL audit fromStatus', () => {
  it.each([BookingStatus.CLOSED, BookingStatus.MATCHING, BookingStatus.SUBMITTED])('records %s', async (status) => {
    const { service, audit } = build(status);
    await service.cancelBooking('b1', 'đổi ý', { id: 'c1' });
    expect(audit.logWithManager.mock.calls[0][1]).toMatchObject({ action: 'BOOKING_CANCEL', after: { reason: 'đổi ý', fromStatus: status } });
  });
});
