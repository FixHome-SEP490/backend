import 'reflect-metadata';
import { describe, expect, it, vi } from 'vitest';
import { PaymentStatus, Role, ServiceOrderStatus } from '../../shared/enums';
import { FinanceService } from '../finance/finance.service';
import { ServiceOrdersService } from './service-orders.service';

vi.mock('./order-completion-effects', () => ({ applyOrderCompletionEffects: vi.fn(async () => undefined) }));
vi.mock('./order-access', () => ({ authorizeOrder: vi.fn(async (manager: { order: unknown }) => manager.order) }));

/**
 * D01 regression (contract §3): every place an order becomes COMPLETED reads the safety pause under the order lock.
 * A pause holds only the completion: the payment is still recorded, and nothing else changes.
 */
type Row = Record<string, unknown>;
function world(paused: boolean, amount = 100_000) {
  const order: Row = { id: 'order-1', bookingId: 'booking-1', status: ServiceOrderStatus.UNDER_REPAIR, paymentStatus: PaymentStatus.UNPAID,
    completionRequestedAt: new Date('2026-12-18T01:00:00Z') };
  const invoice: Row = { id: 'invoice-1', serviceOrderId: 'order-1', grandTotal: amount, paymentStatus: PaymentStatus.UNPAID };
  const counted: string[] = [];
  const saved: Array<[string, Row]> = [];
  const repository = (name: string) => ({
    save: vi.fn(async (value: Row) => { saved.push([name, { ...value }]); return value; }),
    update: vi.fn(async (_where: unknown, value: Row) => { if (name === 'ServiceOrder') Object.assign(order, value); }),
    findOne: vi.fn(async () => null), create: (value: Row) => value,
  });
  const manager = {
    order,
    count: vi.fn(async (entity: { name: string }) => { counted.push(entity.name); return entity.name === 'SupportCaseSafetyPause' && paused ? 1 : 0; }),
    findOne: vi.fn(async (entity: { name: string }) => entity.name === 'ServiceOrder' ? order : null),
    findOneBy: vi.fn(async () => null),
    getRepository: (entity: { name: string }) => repository(entity.name),
    insert: vi.fn(async () => undefined),
  };
  return { order, invoice, manager, counted, saved };
}

describe('a safety pause holds every completion path (D01)', () => {
  it('service-orders: the shared completion gate stops before any completion check while paused', async () => {
    for (const paused of [true, false]) {
      const w = world(paused);
      const service = Object.create(ServiceOrdersService.prototype) as ServiceOrdersService;
      const ready = vi.fn(async () => { throw new Error('reached the completion checks'); });
      Object.assign(service, { assertCompletionReady: ready });
      const run = (service as never as { finalizeIfSatisfied: (m: unknown, o: unknown, a: unknown) => Promise<boolean> })
        .finalizeIfSatisfied(w.manager, w.order, { id: null, role: 'system' });
      if (paused) { await expect(run).resolves.toBe(false); expect(ready).not.toHaveBeenCalled(); }
      else await expect(run).rejects.toThrow('reached the completion checks');
      expect(w.counted).toContain('SupportCaseSafetyPause');
    }
  });

  it('service-orders: the technician complete route and the manager retry refuse while paused', async () => {
    const w = world(true);
    const service = Object.create(ServiceOrdersService.prototype) as ServiceOrdersService;
    Object.assign(service, { dataSource: { transaction: (fn: (m: unknown) => unknown) => fn(w.manager) } });
    await expect(service.complete('order-1', {}, { id: 'tech-1', role: Role.TECHNICIAN })).rejects.toThrow('tạm dừng an toàn');
    await expect(service.retryCompletion('order-1', { id: 'manager-1', role: Role.SERVICE_MANAGER })).rejects.toThrow('tạm dừng an toàn');
    expect(w.order.status).toBe(ServiceOrderStatus.UNDER_REPAIR);
  });

  it('service-orders: the paid-order sweep skips a paused order in its query and again under the order lock', async () => {
    const w = world(true);
    const service = Object.create(ServiceOrdersService.prototype) as ServiceOrdersService;
    const finalize = vi.fn(async () => true);
    const query = vi.fn(async () => [{ id: 'order-1' }]);
    Object.assign(service, { paidSweepRetryAt: new Map(), logger: { debug: vi.fn() }, finalizeIfSatisfied: finalize,
      dataSource: { query, transaction: (fn: (m: unknown) => unknown) => fn(w.manager) } });
    const result = await service.sweepPaidOrders(5);
    expect(String((query.mock.calls[0] as unknown[])[0])).toContain('support_case_safety_pauses');
    expect(finalize).not.toHaveBeenCalled();
    expect(result.completed).toBe(0);
  });

  function finance() {
    const service = Object.create(FinanceService.prototype) as Pick<FinanceService, 'applyConfirmedCash'> & { ensureCashPayment: unknown };
    Object.assign(service, { ensureFinancialDues: vi.fn(async () => undefined), ensureCashPayment: vi.fn(async () => undefined),
      settlementService: { trySettleOrder: vi.fn(async () => undefined) } });
    return service;
  }

  it('finance online: the payment is recorded, the completion waits while paused', async () => {
    for (const paused of [true, false]) {
      const w = world(paused);
      await (finance() as never as { markInvoicePaidOnline: (...a: unknown[]) => Promise<void> })
        .markInvoicePaidOnline(w.manager, w.invoice, 'customer-1', new Date());
      expect(w.invoice.paymentStatus).toBe(PaymentStatus.PAID);
      expect(w.order.paymentStatus).toBe(PaymentStatus.PAID);
      expect(w.order.status).toBe(paused ? ServiceOrderStatus.UNDER_REPAIR : ServiceOrderStatus.COMPLETED);
    }
  });

  it('finance cash: the cash is recorded, the completion waits while paused', async () => {
    for (const paused of [true, false]) {
      const w = world(paused);
      const service = finance();
      await service.applyConfirmedCash(w.manager as never, { order: w.order as never, invoice: w.invoice as never,
        settlement: { id: 'cash-1' } as never, actor: { id: 'tech-1', role: Role.TECHNICIAN } as never, now: new Date() });
      expect(w.invoice.paymentStatus).toBe(PaymentStatus.PAID);
      expect(service.ensureCashPayment).toHaveBeenCalled();
      expect(w.order.status).toBe(paused ? ServiceOrderStatus.UNDER_REPAIR : ServiceOrderStatus.COMPLETED);
    }
  });
});
