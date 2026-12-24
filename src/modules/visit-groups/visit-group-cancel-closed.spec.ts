import { describe, expect, it, vi } from 'vitest';
import { VisitGroupsService } from './visit-groups.service';
import { BookingStatus } from '../../shared/enums';

// BUG 178: a visit whose technician dropped every device (orders cancelled, bookings closed)
// could not be cancelled: the old check saw "orders exist", handed it to the order rules,
// which found no live order and refused with "Chưa có thợ nhận lượt sửa này."
describe('cancel a visit left without a technician', () => {
  function build(liveOrders: number, staleToken = false) {
    const cancelVisit = vi.fn();
    const cancelPreviewDeps = vi.fn(async () => ({ reputation: null, terms: null, delayWindowMinutes: 180 }));
    const assertVisitCancelPreview = vi.fn(async () => { if (staleToken) throw new Error('CANCEL_PREVIEW_STALE'); });
    const update = vi.fn().mockResolvedValue(undefined);
    const count = vi.fn().mockResolvedValue(liveOrders);
    const qb = { update: vi.fn(() => qb), set: vi.fn(() => qb), where: vi.fn(() => qb), execute: vi.fn().mockResolvedValue(undefined) };
    const manager = {
      findOne: vi.fn(async (entity: { name: string }) => (entity.name === 'VisitGroup' ? { id: 'g1', customerId: 'c1', status: 'submitted' } : { bookingId: 'b1', id: 'b1' })),
      find: vi.fn().mockResolvedValue([{ id: 'b1', status: BookingStatus.CLOSED }, { id: 'b2', status: BookingStatus.CLOSED }]),
      count,
      update,
      createQueryBuilder: vi.fn(() => qb),
    };
    const dataSource = {
      query: vi.fn().mockResolvedValue([{ n: liveOrders }]),
      transaction: vi.fn(async (fn: (m: typeof manager) => unknown) => fn(manager)),
    };
    const audit = { logWithManager: vi.fn().mockResolvedValue(undefined) };
    const service = new VisitGroupsService(dataSource as never, {} as never, {} as never, {} as never, {} as never, {} as never, audit as never, {} as never, { cancelVisit, cancelPreviewDeps, assertVisitCancelPreview } as never);
    vi.spyOn(service as unknown as { detail: () => Promise<unknown> }, 'detail').mockResolvedValue({ id: 'g1', status: 'cancelled' });
    return { service, dataSource, cancelVisit, update, count, manager, assertVisitCancelPreview, cancelPreviewDeps, audit };
  }

  it('only counts orders a technician still holds', async () => {
    const { service, dataSource, cancelVisit, update } = build(0);
    await service.cancel('g1', 'Khách huỷ', { id: 'c1', role: 'customer' });
    expect(dataSource.query.mock.calls[0][0]).toMatch(/o\.status <> 'cancelled'/);
    expect(cancelVisit).not.toHaveBeenCalled();
    expect(update).toHaveBeenCalledWith(expect.anything(), expect.anything(), { status: BookingStatus.CANCELLED });
    expect(update).toHaveBeenCalledWith(expect.anything(), 'g1', { status: 'cancelled' });
  });

  it('still hands a visit with a live order to the order rules', async () => {
    const { service, cancelVisit } = build(1);
    await service.cancel('g1', 'Khách huỷ', { id: 'c1', role: 'customer' });
    expect(cancelVisit).toHaveBeenCalledWith('g1', { reason: 'Khách huỷ' }, { id: 'c1', role: 'customer' });
  });

  it('L02: hands the preview token to the order rules', async () => {
    const { service, cancelVisit } = build(1);
    await service.cancel('g1', 'Khách huỷ', { id: 'c1', role: 'customer' }, 'a'.repeat(64));
    expect(cancelVisit).toHaveBeenCalledWith('g1', { reason: 'Khách huỷ', previewToken: 'a'.repeat(64) }, { id: 'c1', role: 'customer' });
  });

  it('L02: checks the token once every row is locked, and a stale one writes nothing', async () => {
    const ok = build(0);
    await ok.service.cancel('g1', 'Khách huỷ', { id: 'c1', role: 'customer' }, 'a'.repeat(64));
    expect(ok.assertVisitCancelPreview).toHaveBeenCalledWith(ok.manager, 'g1', 'a'.repeat(64), { id: 'c1', role: 'customer' }, expect.objectContaining({ terms: null }));
    expect(ok.manager.find.mock.invocationCallOrder[0]).toBeLessThan(ok.assertVisitCancelPreview.mock.invocationCallOrder[0]);
    const stale = build(0, true);
    await expect(stale.service.cancel('g1', 'Khách huỷ', { id: 'c1', role: 'customer' }, 'a'.repeat(64))).rejects.toThrow('CANCEL_PREVIEW_STALE');
    expect(stale.update).not.toHaveBeenCalled();
    const none = build(0);
    await none.service.cancel('g1', 'Khách huỷ', { id: 'c1', role: 'customer' });
    expect(none.cancelPreviewDeps).not.toHaveBeenCalled();
    expect(none.assertVisitCancelPreview).not.toHaveBeenCalled();
  });

  it('customer-risk: the audit says whether every open device was already closed (no technician found)', async () => {
    const closed = build(0);
    await closed.service.cancel('g1', 'Khách huỷ', { id: 'c1', role: 'customer' });
    expect(closed.audit.logWithManager.mock.calls[0][1]).toMatchObject({ action: 'VISIT_GROUP_CANCEL', after: { fromStatus: BookingStatus.CLOSED } });
    const waiting = build(0);
    waiting.manager.find.mockResolvedValue([{ id: 'b1', status: BookingStatus.CLOSED }, { id: 'b2', status: BookingStatus.MATCHING }]);
    await waiting.service.cancel('g1', 'Khách huỷ', { id: 'c1', role: 'customer' });
    expect(waiting.audit.logWithManager.mock.calls[0][1]).toMatchObject({ after: { fromStatus: 'submitted' } });
  });
});
