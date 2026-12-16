import { describe, expect, it, vi } from 'vitest';
import { ServiceOrdersService } from './service-orders.service';
import { Role, ServiceOrderStatus } from '../../shared/enums';

describe('legacy manager cancellation during repair', () => {
  it('requires the atomic support case command before touching the order', async () => {
    const order = { id: 'order-1', bookingId: 'booking-1', status: ServiceOrderStatus.UNDER_REPAIR };
    const manager = {
      findOne: vi.fn(async () => order),
      findOneBy: vi.fn(async () => null),
      update: vi.fn(), save: vi.fn(), insert: vi.fn(),
    };
    const service = Object.create(ServiceOrdersService.prototype) as ServiceOrdersService;
    await expect((service as any).cancelLocked(manager, { id: 'booking-1' }, order.id,
      { reason: 'Khách cần thợ khác' }, { id: 'manager-1', role: Role.SERVICE_MANAGER })).rejects.toThrow('resolve-interruption');
    expect(manager.update).not.toHaveBeenCalled();
    expect(manager.save).not.toHaveBeenCalled();
  });
});

describe('manager cancellation snapshot', () => {
  const manager = { id: 'manager-1', role: Role.SERVICE_MANAGER };
  it.each([[{}], [{ expectedAssignmentId: null }], [{ expectedStatus: ServiceOrderStatus.ACCEPTED }]])('refuses a command that never read the order: %j', async body => {
    const transaction = vi.fn();
    const service = Object.assign(Object.create(ServiceOrdersService.prototype), { dataSource: { transaction } }) as ServiceOrdersService;
    await expect(service.cancel('order-1', { reason: 'Khách nhờ huỷ hộ', ...body }, manager)).rejects.toThrow('tải lại đơn');
    expect(transaction).not.toHaveBeenCalled();
  });

  it('publishes nothing when the transaction rolls back', async () => {
    const createNotification = vi.fn(async () => ({}));
    const order = { id: 'order-1', bookingId: 'booking-1', status: ServiceOrderStatus.ACCEPTED };
    const row = { id: 'booking-1', customerId: 'customer-1', visitGroupId: null };
    const tx = { findOne: vi.fn(async () => order), findOneByOrFail: vi.fn(async () => row), findOneOrFail: vi.fn(async (entity: { name: string }) => entity.name === 'Booking' ? row : order),
      find: vi.fn(async () => [{ id: 'assignment-1' }]), queryRunner: { isTransactionActive: true }, query: vi.fn(async () => [{ id: 'customer-1' }]) };
    const service = Object.assign(Object.create(ServiceOrdersService.prototype), {
      dataSource: { manager: tx, transaction: async (work: (m: unknown) => unknown) => { await work(tx); throw new Error('commit failed'); } },
      notificationsService: { createNotification },
    }) as any;
    service.cancelLocked = vi.fn(async (...args: unknown[]) => { (args[7] as unknown[]).push({ userId: 'customer-1' }); return order; });
    await expect(service.cancel('order-1', { reason: 'Khách nhờ huỷ hộ', expectedAssignmentId: 'assignment-1', expectedStatus: ServiceOrderStatus.ACCEPTED }, manager)).rejects.toThrow('commit failed');
    expect(service.cancelLocked).toHaveBeenCalledOnce();
    expect(createNotification).not.toHaveBeenCalled();
  });
});
