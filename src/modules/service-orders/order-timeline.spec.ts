import { describe, expect, it } from 'vitest';
import { orderTimeline } from './service-orders.service';
import { ServiceOrderStatus } from '../../shared/enums';
import type { OrderStatusHistory } from './entities/order-status-history.entity';

/** FH-20261102-AAE90FDA: the technician withdrew and the order was cancelled in one transaction. */
const at = (iso: string) => new Date(iso);
const accepted = { id: 'h1', toStatus: 'accepted', fromStatus: null, reason: 'Technician accepted invitation', actorRole: 'technician', createdAt: at('2026-11-01T23:57:42.146Z') };
const withdrew = { id: 'h2', toStatus: 'accepted', fromStatus: 'accepted', reason: 'Kỹ thuật viên rút trước khi tới', actorRole: 'technician', createdAt: at('2026-11-01T23:58:55.290Z') };
const cancelled = { id: 'h3', toStatus: 'cancelled', fromStatus: 'accepted', reason: 'Không còn thợ thay thế', actorRole: 'system', createdAt: at('2026-11-01T23:58:55.290Z') };
const rows = (...r: object[]) => r as OrderStatusHistory[];

describe('order timeline', () => {
  it('puts the step that led to the current status last among steps of the same time, whatever order the database returns', () => {
    const order = { status: ServiceOrderStatus.CANCELLED };
    const expected = ['accepted', 'accepted', 'cancelled'];
    expect(orderTimeline(order, rows(accepted, withdrew, cancelled)).map(t => t.status)).toEqual(expected);
    expect(orderTimeline(order, rows(accepted, cancelled, withdrew)).map(t => t.status)).toEqual(expected);
    expect(orderTimeline(order, rows(cancelled, withdrew, accepted)).map(t => t.status)).toEqual(expected);
  });

  it('keeps steps of different times in time order, with their title, time and actor', () => {
    const later = { ...cancelled, createdAt: at('2026-11-02T00:00:00.000Z') };
    expect(orderTimeline({ status: ServiceOrderStatus.CANCELLED }, rows(later, accepted))).toEqual([
      { status: 'accepted', title: 'Kỹ thuật viên đã nhận đơn', timestamp: '2026-11-01T23:57:42.146Z', actor: 'technician' },
      { status: 'cancelled', title: 'Không còn thợ thay thế', timestamp: '2026-11-02T00:00:00.000Z', actor: 'system' },
    ]);
  });

  it('does not change the history it is given', () => {
    const history = rows(cancelled, accepted);
    orderTimeline({ status: ServiceOrderStatus.CANCELLED }, history);
    expect(history.map(h => (h as { id: string }).id)).toEqual(['h3', 'h1']);
  });
});

describe('historyTitle (bug 378)', () => {
  it('says internal English notes in Vietnamese and keeps a Vietnamese suffix', async () => {
    const { historyTitle } = await import('./service-orders.service');
    expect(historyTitle('Technician accepted invitation')).toBe('Kỹ thuật viên đã nhận đơn');
    expect(historyTitle('Technician accepted invitation (tự nhận việc)')).toBe('Kỹ thuật viên đã nhận đơn (tự nhận việc)');
    expect(historyTitle('Repair started (data fix: BEFORE photo taken before the no-quote change)')).toBe('Bắt đầu sửa chữa');
    expect(historyTitle('Không còn thợ thay thế')).toBe('Không còn thợ thay thế');
    expect(historyTitle(null)).toBeNull();
  });
});

describe('status-history view (bug 378 retest)', () => {
  it('gives every entry a Vietnamese title and says system notes in Vietnamese in reason, without touching the stored rows', async () => {
    const { statusHistoryView } = await import('./service-orders.service');
    const stored = rows(
      accepted,
      { ...accepted, id: 'h4', reason: 'Technician en route (cả lượt)' },
      { ...accepted, id: 'h5', reason: 'Work completed by the technician and payment verified' },
      { ...accepted, id: 'h6', reason: 'SUPPORT_REBOOK_CONSENT' },
      { ...accepted, id: 'h7', reason: 'Order progress' },
      withdrew,
      { ...accepted, id: 'h8', reason: null },
    );
    const view = statusHistoryView(stored);
    expect(view.map(v => v.title)).toEqual([
      'Kỹ thuật viên đã nhận đơn',
      'Kỹ thuật viên đang di chuyển (cả lượt)',
      'Đã hoàn thành và xác nhận thanh toán',
      'Khách đồng ý đặt lại lịch theo đề xuất của bộ phận hỗ trợ',
      'Cập nhật tiến độ đơn',
      'Kỹ thuật viên rút trước khi tới',
      null,
    ]);
    expect(view.map(v => v.reason)).toEqual(view.map(v => v.title));
    // The rest of each row is unchanged and the audit rows themselves are not rewritten.
    expect(view[0]).toMatchObject({ id: 'h1', toStatus: 'accepted', actorRole: 'technician' });
    expect(stored[0].reason).toBe('Technician accepted invitation');
    expect(statusHistoryView([])).toEqual([]);
  });

  it('keeps a note a person typed as it is', async () => {
    const { statusHistoryView } = await import('./service-orders.service');
    const typed = 'Customer asked to come later';
    expect(statusHistoryView(rows({ ...cancelled, reason: typed }))[0]).toMatchObject({ reason: typed, title: typed });
  });
});
