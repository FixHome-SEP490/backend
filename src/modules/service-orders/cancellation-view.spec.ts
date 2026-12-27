import { describe, expect, it, vi } from 'vitest';
import { CancelActor, Role, ServiceOrderStatus, SupportCaseType } from '../../shared/enums';
import { QuoteDispute } from '../booking-guarantee/entities/quote-dispute.entity';
import { QUOTE_REJECTED_REASON } from '../finance/inspection-fee-terms';
import { Quotation } from '../quotations/entities/quotation.entity';
import { QUOTE_UNREASONABLE_REASON } from './cancel-reasons';
import { cancellationView } from './cancellation-view';

const AT = new Date('2026-12-25T10:00:00Z');
const order = { id: 'o1', status: ServiceOrderStatus.CANCELLED, cancelledAt: AT } as never;
const customer = { id: 'c1', role: Role.CUSTOMER };
const technician = { id: 't1', role: Role.TECHNICIAN };
const manager = { id: 'm1', role: Role.SERVICE_MANAGER };
const byManager = (reason: string) => ({ actor: CancelActor.SERVICE_MANAGER, actorUserId: 'm1', reason, createdAt: AT }) as never;
const dispute = { quotationId: 'q1', supportCaseId: 'case1', status: 'UNREASONABLE', decidedAt: AT, conclusionText: 'Giá cao hơn thị trường' };

const db = (quoteOwner = 't1', disputes = [dispute]) => ({
  find: vi.fn(async (entity: unknown) => (entity === QuoteDispute ? disputes : entity === Quotation && quoteOwner === 't1' ? [{ id: 'q1' }] : [])),
  findOne: vi.fn(async () => ({ id: 'case1', customerId: 'c1', technicianId: quoteOwner, caseType: SupportCaseType.QUOTE_DISPUTE })),
}) as never;

describe('FH-03 cancellation explained', () => {
  it('tells every party the manager concluded the quotation was unreasonable, with a case they may open', async () => {
    const expected = { by: 'service_manager', reason: QUOTE_UNREASONABLE_REASON, at: AT.toISOString(),
      quoteDispute: { decision: 'UNREASONABLE', decidedAt: AT.toISOString(), caseId: 'case1', conclusionText: 'Giá cao hơn thị trường' } };
    for (const reader of [customer, technician]) expect(await cancellationView(db(), order, byManager(QUOTE_UNREASONABLE_REASON), reader)).toEqual(expected);
    expect(await cancellationView(db(), order, byManager(QUOTE_UNREASONABLE_REASON), manager, true)).toEqual(expected);
    expect((await cancellationView(db(), order, byManager(QUOTE_UNREASONABLE_REASON), manager, false))!.quoteDispute!.caseId).toBeNull();
  });

  it('keeps typed words between the person and staff, and never shows English or codes', async () => {
    const typed = byManager('Ghi chú nội bộ của quản lý');
    for (const reader of [customer, technician]) expect(await cancellationView(db(), order, typed, reader)).toMatchObject({ by: 'service_manager', reason: null });
    expect(await cancellationView(db(), order, typed, manager)).toMatchObject({ reason: 'Ghi chú nội bộ của quản lý' });
    expect((await cancellationView(db(), order, byManager(QUOTE_REJECTED_REASON), technician))!.reason).toBe('Khách từ chối báo giá');
    expect((await cancellationView(db(), order, byManager('Theo yêu cầu của khách: gọi 0901'), technician))!.reason).toBe('Quản lý dịch vụ hủy theo yêu cầu của khách');
  });

  it("another technician's quotation and cancellation stay out, and an open order has none", async () => {
    const other = { actor: CancelActor.TECHNICIAN, actorUserId: 't2', reason: 'lời của thợ khác', createdAt: AT } as never;
    expect(await cancellationView(db('t2'), order, other, technician)).toEqual({ by: null, reason: null, at: AT.toISOString(), quoteDispute: null });
    expect(await cancellationView(db(), { id: 'o1', status: ServiceOrderStatus.EN_ROUTE } as never, null, technician)).toBeNull();
  });
});
