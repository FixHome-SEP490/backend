import 'reflect-metadata';
import { FindOperator } from 'typeorm';
import { describe, expect, it, vi } from 'vitest';
import {
  BookingStatus,
  CancelActor,
  CheckInResult,
  CostItemType,
  InvoiceKind,
  PaymentStatus,
  QuotationStatus,
  Role,
  ServiceOrderStatus,
  ServicePricingMode,
} from '../../shared/enums';
import { decideVisitInspection, inspectionFeeBasis, issueInspectionInvoice } from './inspection-fee';
import { inspectionInvoiceBasis, isPayableInspectionInvoice } from './inspection-invoice-guard';
import { INSPECTION_FEE_ACK_ACTION, INSPECTION_FEE_SOURCE_TYPE, QUOTE_REJECTED_REASON } from './inspection-fee-terms';
import { loadVisitCharge, sameAllocations } from './visit-charge';

/**
 * Inspection fee (proposal bản 5, mục 4.1, 4.3, 6.1, 6.5). An in-memory store
 * stands in for the database; triggers, the unique scope index and row locks
 * are PostgreSQL-only and are NOT VERIFIED here.
 */
type Row = Record<string, any>;
const ACCEPTED_AT = '2026-12-01T08:00:00.000Z';
const TERMS = { enabled: true, amountVnd: 50000, policyVersion: 'IF1-50000', acceptedAt: ACCEPTED_AT };

function store(seed: Record<string, Row[]> = {}) {
  const tables: Record<string, Row[]> = structuredClone(seed);
  const table = (entity: { name: string }) => (tables[entity.name] ??= []);
  const same = (value: unknown, expected: unknown) => {
    if (expected instanceof FindOperator) {
      return expected.type === 'in' ? (expected.value as unknown[]).includes(value) : false;
    }
    return value === expected;
  };
  const match = (row: Row, where: Row = {}) => Object.entries(where).every(([key, expected]) => same(row[key], expected));
  const time = (value: unknown) => (value instanceof Date ? value.getTime() : typeof value === 'string' && !Number.isNaN(Date.parse(value)) ? Date.parse(value) : value) as number | string;
  const sort = (rows: Row[], order?: Row) => {
    if (!order) return rows;
    const [[key, dir]] = Object.entries(order);
    return [...rows].sort((a, b) => (time(a[key]) > time(b[key]) ? 1 : time(a[key]) < time(b[key]) ? -1 : 0) * (dir === 'DESC' ? -1 : 1));
  };
  let ids = 0;
  // Like TypeORM, a read returns fresh objects: changing one never changes the stored row until saved.
  const copy = (name: string, row: Row) => Object.defineProperty({ ...row }, '__entity', { value: name, enumerable: false });
  const find = async (entity: { name: string }, options: Row = {}) => {
    let rows = sort(table(entity).filter((row) => match(row, options.where)), options.order);
    if (options.take) rows = rows.slice(0, options.take);
    return rows.map((row) => copy(entity.name, row));
  };
  const save = async (entityOrRow: any, maybeRow?: any) => {
    const entity = maybeRow === undefined ? null : entityOrRow;
    const row = maybeRow === undefined ? entityOrRow : maybeRow;
    const name = entity?.name ?? row.__entity;
    if (!name) throw new Error('save(row) of an unknown entity');
    const rows = tables[name] ??= [];
    if (!row.id) row.id = `${name}-${++ids}`;
    const { __entity: _ignored, ...plain } = row;
    const existing = rows.find((candidate) => candidate.id === row.id);
    if (existing) Object.assign(existing, plain);
    else rows.push(plain);
    return row;
  };
  const manager: any = {
    tables,
    find,
    findBy: async (entity: { name: string }, where: Row) => find(entity, { where }),
    findOne: async (entity: { name: string }, options: Row) => (await find(entity, { ...options, take: 1 }))[0] ?? null,
    findOneBy: async (entity: { name: string }, where: Row) => (await find(entity, { where, take: 1 }))[0] ?? null,
    findOneByOrFail: async (entity: { name: string }, where: Row) => {
      const row = (await find(entity, { where, take: 1 }))[0];
      if (!row) throw new Error(`${entity.name} not found`);
      return row;
    },
    findOneOrFail: async (entity: { name: string }, options: Row) => {
      const row = (await find(entity, { ...options, take: 1 }))[0];
      if (!row) throw new Error(`${entity.name} not found`);
      return row;
    },
    count: async (entity: { name: string }, options: Row) => (await find(entity, options)).length,
    exists: async (entity: { name: string }, options: Row) => (await find(entity, options)).length > 0,
    create: (entity: { name: string }, row: Row) => copy(entity.name, row),
    save,
    insert: async (entity: { name: string }, row: Row) => { table(entity).push({ id: `${entity.name}-${++ids}`, ...row }); },
    update: async (entity: { name: string }, where: Row | string, patch: Row) => {
      const filter = typeof where === 'string' ? { id: where } : where;
      for (const row of table(entity)) if (match(row, filter)) Object.assign(row, patch);
    },
    query: vi.fn(async () => []),
    getRepository: (entity: { name: string }) => ({
      findOne: (options: Row) => manager.findOne(entity, options),
      findOneBy: (where: Row) => manager.findOneBy(entity, where),
      find: (options: Row) => manager.find(entity, options),
      save: (row: Row) => save(entity, row),
      create: (row: Row) => manager.create(entity, row),
      update: (where: Row, patch: Row) => manager.update(entity, where, patch),
    }),
  };
  return manager;
}

/** Every row a refused quotation leaves behind when the fee is genuinely due (solo by default). */
function refusedOrder(n: number, options: { visitGroupId?: string | null; technicianId?: string; terms?: Row | null } = {}): Record<string, Row[]> {
  const technicianId = options.technicianId ?? 't1';
  return {
    Booking: [{ id: `b${n}`, customerId: 'c1', status: BookingStatus.CANCELLED, serviceNameSnapshot: `Dịch vụ ${n}`,
      pricingModeSnapshot: ServicePricingMode.INSPECTION_REQUIRED, inspectionFeeTerms: options.terms === undefined ? TERMS : options.terms,
      visitGroupId: options.visitGroupId ?? null }],
    ServiceOrder: [{ id: `o${n}`, bookingId: `b${n}`, code: `FH-${n}`, status: ServiceOrderStatus.CANCELLED, completionRequestedAt: null }],
    OrderStatusHistory: [{ id: `h${n}`, serviceOrderId: `o${n}`, fromStatus: ServiceOrderStatus.EN_ROUTE, toStatus: ServiceOrderStatus.CANCELLED,
      actorRole: Role.CUSTOMER, actorUserId: 'c1', reason: QUOTE_REJECTED_REASON, createdAt: new Date('2026-12-02T10:00:00Z') }],
    Cancellation: [{ id: `x${n}`, serviceOrderId: `o${n}`, actor: CancelActor.CUSTOMER, actorUserId: 'c1', stateAtCancel: ServiceOrderStatus.EN_ROUTE,
      reason: QUOTE_REJECTED_REASON, createdAt: new Date('2026-12-02T10:00:00Z') }],
    Quotation: [{ id: `q${n}`, serviceOrderId: `o${n}`, status: QuotationStatus.REJECTED, technicianId,
      sentAt: new Date('2026-12-02T09:30:00Z'), decidedAt: new Date('2026-12-02T10:00:00Z') }],
    TechnicianAssignment: [{ id: `a${n}`, serviceOrderId: `o${n}`, technicianId, isActive: false, assignedAt: new Date('2026-12-02T07:00:00Z') }],
    ArrivalCheckIn: [{ id: `k${n}`, serviceOrderId: `o${n}`, technicianId, result: CheckInResult.VALID, checkedInAt: new Date('2026-12-02T09:00:00Z') }],
    AuditLog: [{ id: `l${n}`, action: INSPECTION_FEE_ACK_ACTION, resourceType: 'quotation', resourceId: `q${n}`, actorUserId: 'c1', actorRole: Role.CUSTOMER,
      after: { version: 1, serviceOrderId: `o${n}`, amountVnd: 50000, policyVersion: 'IF1-50000' } }],
  };
}

const merge = (...parts: Record<string, Row[]>[]) => {
  const out: Record<string, Row[]> = {};
  for (const part of parts) for (const [name, rows] of Object.entries(part)) (out[name] ??= []).push(...rows);
  return out;
};

describe('inspectionFeeBasis: the one valid case', () => {
  it('returns the quoting technician, the agreed amount and the booking scope', async () => {
    const basis = await inspectionFeeBasis(store(refusedOrder(1)), 'o1');
    expect(basis).toMatchObject({ serviceOrderId: 'o1', bookingId: 'b1', visitGroupId: null, scopeId: 'b1', technicianId: 't1', quotationId: 'q1', amountVnd: 50000 });
  });

  it('scopes a visit device to its VisitGroup', async () => {
    const basis = await inspectionFeeBasis(store(refusedOrder(1, { visitGroupId: 'g' })), 'o1');
    expect(basis).toMatchObject({ visitGroupId: 'g', scopeId: 'g' });
  });
});

describe('inspectionFeeBasis: every rejection returns null (bảng âm tính, 15 ca)', () => {
  const rejects = (name: string, mutate: (rows: Record<string, Row[]>) => void) => it(name, async () => {
    const rows = refusedOrder(1);
    mutate(rows);
    expect(await inspectionFeeBasis(store(rows), 'o1')).toBeNull();
  });

  rejects('1. khách hủy trước khi có báo giá', (rows) => {
    rows.Quotation = [];
    rows.OrderStatusHistory[0].reason = 'Customer cancelled';
    rows.Cancellation[0].reason = 'Customer cancelled';
  });
  rejects('2. C3: khách hủy khi báo giá còn SENT', (rows) => {
    rows.Quotation[0].status = QuotationStatus.SENT;
    rows.Quotation[0].decidedAt = null;
    rows.OrderStatusHistory[0].reason = 'Customer cancelled';
    rows.Cancellation[0].reason = 'Customer cancelled';
  });
  rejects('3. kỹ thuật viên rút', (rows) => {
    rows.OrderStatusHistory[0].actorRole = Role.TECHNICIAN;
    rows.Cancellation[0].actor = CancelActor.TECHNICIAN;
  });
  rejects('4. SM hủy', (rows) => {
    rows.OrderStatusHistory[0].actorRole = Role.SERVICE_MANAGER;
    rows.Cancellation[0].actor = CancelActor.SERVICE_MANAGER;
  });
  rejects('5. hệ thống hủy vì không xuất phát', (rows) => {
    rows.OrderStatusHistory[0] = { ...rows.OrderStatusHistory[0], actorRole: 'system', actorUserId: null, reason: 'Technician did not depart' };
    rows.Cancellation[0] = { ...rows.Cancellation[0], actor: CancelActor.ADMIN, actorUserId: null, reason: 'Technician did not depart' };
  });
  rejects('6. C2: gián đoạn tại nhà khách', (rows) => {
    rows.OrderStatusHistory[0] = { ...rows.OrderStatusHistory[0], actorRole: Role.SERVICE_MANAGER, reason: 'Onsite interruption' };
    rows.Cancellation[0] = { ...rows.Cancellation[0], actor: CancelActor.SERVICE_MANAGER, reason: 'Onsite interruption' };
  });
  rejects('7. C1: không sửa được (failed) giữ 0 ₫', (rows) => {
    rows.Quotation[0].status = QuotationStatus.APPROVED;
    rows.OrderStatusHistory[0] = { ...rows.OrderStatusHistory[0], fromStatus: ServiceOrderStatus.UNDER_REPAIR, actorRole: Role.TECHNICIAN, reason: 'Không sửa được: hỏng bo' };
    rows.Cancellation[0] = { ...rows.Cancellation[0], actor: CancelActor.TECHNICIAN, stateAtCancel: ServiceOrderStatus.UNDER_REPAIR, reason: 'Không sửa được: hỏng bo' };
  });
  rejects('8. có quotation APPROVED', (rows) => {
    rows.Quotation.push({ ...rows.Quotation[0], id: 'q1b', status: QuotationStatus.APPROVED });
  });
  rejects('9. REJECTED không có sent_at', (rows) => { rows.Quotation[0].sentAt = null; });
  rejects('10. check-in của kỹ thuật viên khác', (rows) => { rows.ArrivalCheckIn[0].technicianId = 't2'; });
  rejects('11. check-in trước thời điểm đồng ý phí', (rows) => { rows.ArrivalCheckIn[0].checkedInAt = new Date('2026-11-30T09:00:00Z'); });
  rejects('12. snapshot null (booking cũ hoặc phí đang tắt)', (rows) => { rows.Booking[0].inspectionFeeTerms = null; });
  rejects('13. thiếu xác nhận phí khi từ chối', (rows) => { rows.AuditLog = []; });
  rejects('14. giá cố định', (rows) => { rows.Booking[0].pricingModeSnapshot = ServicePricingMode.FIXED_PRICE; });
  rejects('15. đơn chưa CANCELLED hoặc đã báo hoàn tất', (rows) => {
    rows.ServiceOrder[0].completionRequestedAt = new Date('2026-12-02T11:00:00Z');
  });

  rejects('thêm: snapshot enabled=false', (rows) => { rows.Booking[0].inspectionFeeTerms = { ...TERMS, enabled: false }; });
  rejects('thêm: xác nhận ghi số tiền khác snapshot', (rows) => { rows.AuditLog[0].after.amountVnd = 60000; });
  rejects('thêm: assignment gần nhất là kỹ thuật viên khác', (rows) => {
    rows.TechnicianAssignment.push({ id: 'a1b', serviceOrderId: 'o1', technicianId: 't2', isActive: false, assignedAt: new Date('2026-12-02T08:00:00Z') });
  });
  rejects('thêm: check-in không hợp lệ (ngoài vùng)', (rows) => { rows.ArrivalCheckIn[0].result = CheckInResult.OUT_OF_GEOFENCE; });
});

describe('decideVisitInspection (C5, thứ tự cố định, gặp điều kiện đầu tiên là dừng)', () => {
  const basis = { serviceOrderId: 'o1' } as never;
  const candidate = (invoice: Row | null = null) => ({ serviceOrderId: 'o1', basis, invoice: invoice as never });
  it('1. còn thiết bị đang mở → pending', () => {
    expect(decideVisitInspection({ waiting: 1, anySucceeded: true, anyInterrupted: true, candidates: [candidate()] }).status).toBe('pending');
  });
  it('2. có thiết bị sửa thành công → included_in_labor', () => {
    expect(decideVisitInspection({ waiting: 0, anySucceeded: true, anyInterrupted: true, candidates: [candidate()] }).status).toBe('included_in_labor');
  });
  it('3. có thiết bị gián đoạn → not_applicable', () => {
    expect(decideVisitInspection({ waiting: 0, anySucceeded: false, anyInterrupted: true, candidates: [candidate()] })).toEqual({ status: 'not_applicable', host: null });
  });
  it('4. có báo giá bị từ chối hợp lệ → due, paid sau khi trả', () => {
    expect(decideVisitInspection({ waiting: 0, anySucceeded: false, anyInterrupted: false, candidates: [candidate()] }).status).toBe('due');
    expect(decideVisitInspection({ waiting: 0, anySucceeded: false, anyInterrupted: false,
      candidates: [candidate({ id: 'i1', kind: InvoiceKind.INSPECTION, paymentStatus: PaymentStatus.PAID })] }).status).toBe('paid');
  });
  it('5. không có ứng viên hợp lệ → not_applicable; hóa đơn REPAIR không bao giờ là hóa đơn phí', () => {
    expect(decideVisitInspection({ waiting: 0, anySucceeded: false, anyInterrupted: false, candidates: [{ serviceOrderId: 'o1', basis: null, invoice: null }] }).status).toBe('not_applicable');
    expect(decideVisitInspection({ waiting: 0, anySucceeded: false, anyInterrupted: false,
      candidates: [candidate({ id: 'i1', kind: InvoiceKind.REPAIR, paymentStatus: PaymentStatus.UNPAID })] }).status).toBe('not_applicable');
  });
});

/** A visit of devices, each an item with an outcome; refused ones carry the full rows of a valid refusal. */
function visit(devices: Array<{ outcome: 'quote_declined' | 'failed' | 'interrupted' | 'cancelled' | 'succeeded' | 'open'; valid?: boolean; invoice?: Row }>) {
  const parts: Record<string, Row[]>[] = [];
  devices.forEach((device, index) => {
    const n = index + 1;
    const item = { groupId: 'g', sequence: n, bookingId: `b${n}`, deviceLabel: null,
      outcome: ['quote_declined', 'failed', 'interrupted'].includes(device.outcome) ? device.outcome : null };
    if (device.outcome === 'quote_declined') {
      const rows = refusedOrder(n, { visitGroupId: 'g', technicianId: device.valid === false ? 't9' : 't1' });
      if (device.valid === false) rows.ArrivalCheckIn[0].technicianId = 't1';
      parts.push(rows, { VisitGroupItem: [item] });
    } else {
      const cancelled = device.outcome !== 'succeeded' && device.outcome !== 'open';
      parts.push({
        VisitGroupItem: [item],
        Booking: [{ id: `b${n}`, customerId: 'c1', status: cancelled ? BookingStatus.CANCELLED : BookingStatus.MATCHED, serviceNameSnapshot: `Dịch vụ ${n}`,
          pricingModeSnapshot: ServicePricingMode.INSPECTION_REQUIRED, inspectionFeeTerms: TERMS, visitGroupId: 'g' }],
        ServiceOrder: [{ id: `o${n}`, bookingId: `b${n}`, code: `FH-${n}`,
          status: cancelled ? ServiceOrderStatus.CANCELLED : ServiceOrderStatus.UNDER_REPAIR,
          completionRequestedAt: device.outcome === 'succeeded' ? new Date('2026-12-02T12:00:00Z') : null }],
      });
    }
    if (device.invoice) parts.push({ Invoice: [{ serviceOrderId: `o${n}`, kind: InvoiceKind.REPAIR, paymentStatus: PaymentStatus.UNPAID, ...device.invoice }] });
  });
  return merge(...parts);
}

describe('C5 VisitGroup (8 ca để PO đối chiếu)', () => {
  it('(1) 1 quote_declined hợp lệ + 1 failed → đúng một phí cho cả lượt; dòng failed 0 ₫', async () => {
    const charge = await loadVisitCharge(store(visit([{ outcome: 'quote_declined' }, { outcome: 'failed' }])), 'g');
    expect(charge.inspectionFee).toEqual({ status: 'due', amountVnd: 50000, serviceOrderId: 'o1', invoiceId: null });
    expect(charge.inspectionToIssue).toMatchObject({ serviceOrderId: 'o1', scopeId: 'g', technicianId: 't1', amountVnd: 50000 });
    expect(charge.devices.map((d) => [d.state, d.charge, d.amount])).toEqual([['quote_declined', 'inspection', 50000], ['failed', 'none', 0]]);
    expect(charge).toMatchObject({ total: 50000, ready: true, paid: false, waiting: 0 });
  });

  it('(2) 2 quote_declined hợp lệ + 1 failed → vẫn một phí, không nhân theo máy', async () => {
    const charge = await loadVisitCharge(store(visit([{ outcome: 'quote_declined' }, { outcome: 'quote_declined' }, { outcome: 'failed' }])), 'g');
    expect(charge.total).toBe(50000);
    expect(charge.devices.filter((d) => d.charge === 'inspection')).toHaveLength(1);
    expect(charge.devices.map((d) => d.amount)).toEqual([50000, 0, 0]);
  });

  it('(3) 1 succeeded + 1 quote_declined + 1 failed → included_in_labor, tổng chỉ là hóa đơn sửa (R2)', async () => {
    const charge = await loadVisitCharge(store(visit([
      { outcome: 'succeeded', invoice: { id: 'i1', grandTotal: '250000' } }, { outcome: 'quote_declined' }, { outcome: 'failed' }])), 'g');
    expect(charge.inspectionFee).toMatchObject({ status: 'included_in_labor', invoiceId: null });
    expect(charge.inspectionToIssue).toBeUndefined();
    expect(charge).toMatchObject({ total: 250000, allocations: [{ invoiceId: 'i1', serviceOrderId: 'o1', amount: 250000 }] });
    expect(charge.devices.map((d) => d.charge)).toEqual(['repair', 'none', 'none']);
  });

  it('(4) 1 quote_declined + 1 failed + 1 interrupted → not_applicable (C2)', async () => {
    const charge = await loadVisitCharge(store(visit([{ outcome: 'quote_declined' }, { outcome: 'failed' }, { outcome: 'interrupted' }])), 'g');
    expect(charge.inspectionFee).toMatchObject({ status: 'not_applicable', invoiceId: null });
    expect(charge.inspectionToIssue).toBeUndefined();
    expect(charge.total).toBe(0);
  });

  it('(5) 1 failed + 1 cancelled, không có từ chối → not_applicable (C1)', async () => {
    const charge = await loadVisitCharge(store(visit([{ outcome: 'failed' }, { outcome: 'cancelled' }])), 'g');
    expect(charge.inspectionFee?.status).toBe('not_applicable');
    expect(charge).toMatchObject({ total: 0, ready: false });
  });

  it('(6) quote_declined không hợp lệ (check-in của thợ khác) + 1 failed → not_applicable', async () => {
    const charge = await loadVisitCharge(store(visit([{ outcome: 'quote_declined', valid: false }, { outcome: 'failed' }])), 'g');
    expect(charge.inspectionFee?.status).toBe('not_applicable');
    expect(charge.inspectionToIssue).toBeUndefined();
  });

  it('(7) sau khi lập hóa đơn: một khoản phân bổ, ổn định giữa các lần đọc; đã trả thì paid', async () => {
    const rows = visit([{ outcome: 'quote_declined', invoice: { id: 'f1', kind: InvoiceKind.INSPECTION, grandTotal: '50000', laborTotal: '50000' } }, { outcome: 'failed' }]);
    const first = await loadVisitCharge(store(rows), 'g');
    const second = await loadVisitCharge(store(rows), 'g');
    expect(first.inspectionFee).toEqual({ status: 'due', amountVnd: 50000, serviceOrderId: 'o1', invoiceId: 'f1' });
    expect(first.inspectionToIssue).toBeUndefined();
    expect(first.allocations).toEqual([{ invoiceId: 'f1', serviceOrderId: 'o1', amount: 50000 }]);
    expect(sameAllocations(first.allocations, second.allocations)).toBe(true);
    rows.Invoice[0].paymentStatus = PaymentStatus.PAID;
    const paid = await loadVisitCharge(store(rows), 'g');
    expect(paid).toMatchObject({ paid: true, ready: false, total: 0, allocations: [] });
    expect(paid.inspectionFee?.status).toBe('paid');
  });

  it('(8) thiết bị failed giữ nguyên dữ liệu; đọc lượt không ghi gì vào DB', async () => {
    const rows = visit([{ outcome: 'quote_declined' }, { outcome: 'failed' }]);
    const before = structuredClone(rows);
    const manager = store(rows);
    await loadVisitCharge(manager, 'g');
    const written = Object.fromEntries(Object.entries(manager.tables as Record<string, Row[]>).filter(([, list]) => list.length));
    expect(written).toEqual(before);
    expect(manager.tables.ServiceOrder.find((o: Row) => o.id === 'o2')).toMatchObject({ status: ServiceOrderStatus.CANCELLED });
  });

  it('còn thiết bị đang sửa → pending, chưa có phí', async () => {
    const charge = await loadVisitCharge(store(visit([{ outcome: 'quote_declined' }, { outcome: 'open' }])), 'g');
    expect(charge.inspectionFee?.status).toBe('pending');
    expect(charge.total).toBe(0);
  });

  it('lượt không có điều khoản phí → không có inspectionFee, như trước tính năng', async () => {
    const rows = visit([{ outcome: 'quote_declined' }, { outcome: 'failed' }]);
    for (const booking of rows.Booking) booking.inspectionFeeTerms = null;
    const charge = await loadVisitCharge(store(rows), 'g');
    expect(charge.inspectionFee).toBeUndefined();
    expect(charge).toMatchObject({ total: 0, ready: false });
  });
});

describe('issueInspectionInvoice and the shared payable predicate', () => {
  it('writes one INSPECTION invoice of labour only, commission at the configured rate', async () => {
    const manager = store(refusedOrder(1));
    const basis = (await inspectionFeeBasis(manager, 'o1'))!;
    const invoice = await issueInspectionInvoice(manager, basis, 1000, new Date('2026-12-02T10:01:00Z'));
    expect(invoice).toMatchObject({ kind: InvoiceKind.INSPECTION, laborTotal: 50000, grandTotal: 50000, partsTotal: 0, shippingFee: 0,
      commissionBase: 'LABOR', commissionRateSnapshot: 0.1, commissionAmount: 5000, paymentStatus: PaymentStatus.UNPAID });
    expect(manager.tables.InvoiceItem).toEqual([expect.objectContaining({ invoiceId: invoice.id, sourceType: INSPECTION_FEE_SOURCE_TYPE,
      sourceItemId: 'b1', type: CostItemType.LABOR, quantity: 1, unitPrice: 50000, lineTotal: 50000, warrantyDaysSnapshot: 0 })]);
    expect(await isPayableInspectionInvoice(manager, invoice)).toBe(true);
  });

  it('REPAIR invoices are never payable through the inspection exception', async () => {
    const manager = store(merge(refusedOrder(1), { Invoice: [{ id: 'r1', serviceOrderId: 'o1', kind: InvoiceKind.REPAIR, laborTotal: '50000', grandTotal: '50000', paymentStatus: PaymentStatus.UNPAID }] }));
    expect(await isPayableInspectionInvoice(manager, manager.tables.Invoice[0])).toBe(false);
  });

  it('refuses a paid, re-priced or mis-scoped INSPECTION invoice, and one whose basis is gone', async () => {
    const make = async (patch: Row = {}, line: Row = {}, mutate?: (rows: Record<string, Row[]>) => void) => {
      const rows = refusedOrder(1);
      mutate?.(rows);
      const manager = store(merge(rows, {
        Invoice: [{ id: 'f1', serviceOrderId: 'o1', kind: InvoiceKind.INSPECTION, laborTotal: '50000', grandTotal: '50000', paymentStatus: PaymentStatus.UNPAID, ...patch }],
        InvoiceItem: [{ id: 'li', invoiceId: 'f1', sourceType: INSPECTION_FEE_SOURCE_TYPE, sourceItemId: 'b1', ...line }],
      }));
      return isPayableInspectionInvoice(manager, manager.tables.Invoice[0]);
    };
    expect(await make()).toBe(true);
    expect(await make({ paymentStatus: PaymentStatus.PAID })).toBe(false);
    expect(await make({ laborTotal: '60000', grandTotal: '60000' })).toBe(false);
    expect(await make({}, { sourceItemId: 'other' })).toBe(false);
    expect(await make({}, {}, (rows) => { rows.AuditLog = []; })).toBe(false);
  });

  it('a visit invoice is payable only while C5 names that exact invoice', async () => {
    const rows = visit([{ outcome: 'quote_declined', invoice: { id: 'f1', kind: InvoiceKind.INSPECTION, laborTotal: '50000', grandTotal: '50000' } }, { outcome: 'failed' }]);
    rows.InvoiceItem = [{ id: 'li', invoiceId: 'f1', sourceType: INSPECTION_FEE_SOURCE_TYPE, sourceItemId: 'g' }];
    expect(await inspectionInvoiceBasis(store(rows), rows.Invoice[0] as never)).toMatchObject({ scopeId: 'g', technicianId: 't1' });
    rows.VisitGroupItem.push({ groupId: 'g', sequence: 3, bookingId: 'b3', deviceLabel: null, outcome: 'interrupted' });
    rows.Booking.push({ id: 'b3', customerId: 'c1', status: BookingStatus.CANCELLED, inspectionFeeTerms: TERMS, visitGroupId: 'g' });
    rows.ServiceOrder.push({ id: 'o3', bookingId: 'b3', status: ServiceOrderStatus.CANCELLED, completionRequestedAt: null });
    expect(await inspectionInvoiceBasis(store(rows), rows.Invoice[0] as never)).toBeNull();
  });
});

// ── Service level: payment gates, payee, commission, settlement (mục 4.4, 4.5, 6.5) ──

import { FinanceService } from './finance.service';
import { SettlementService } from '../wallet/settlement.service';
import { CommissionDueStatus, WalletTransactionType } from '../../shared/enums';
import { ErrorCodes } from '../../shared/constants';

const feeInvoice = (patch: Row = {}) => ({ id: 'f1', serviceOrderId: 'o1', kind: InvoiceKind.INSPECTION, laborTotal: '50000', partsTotal: '0', fixHomePartsTotal: '0',
  technicianPartsTotal: '0', technicianPartWarrantyFeeTotal: '0', shippingFee: '0', shippingPolicyVersion: 'LEGACY_100_0', customerShippingShare: '0',
  technicianShippingShare: '0', shippingShipments: null, grandTotal: '50000', commissionBase: 'LABOR', commissionRateSnapshot: '0.1000',
  commissionAmount: '5000', paymentStatus: PaymentStatus.UNPAID, ...patch });
const feeLine = { id: 'li', invoiceId: 'f1', sourceType: INSPECTION_FEE_SOURCE_TYPE, sourceItemId: 'b1' };

function finance(rows: Record<string, Row[]>) {
  const manager = store(rows);
  const settlement = { trySettleOrder: vi.fn(async () => ({ settled: true })) };
  const wallet = { apply: vi.fn(async () => ({ id: 'tx1', balanceAfter: 0 })) };
  const audit = { logWithManager: vi.fn(async () => undefined), logWithManagerStrict: vi.fn(async () => undefined) };
  const dataSource = { transaction: async (fn: (m: unknown) => unknown) => fn(manager), manager, getRepository: manager.getRepository };
  const service = new FinanceService(
    {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never,
    dataSource as never, { getInt: async (_k: string, f: number) => f, getString: async (_k: string, f: string) => f } as never,
    { openCase: vi.fn() } as never, audit as never, {} as never, { get: () => undefined } as never, {} as never,
    settlement as never, undefined, wallet as never, undefined,
  );
  return { service, manager, settlement, wallet };
}
const customer = { id: 'c1', role: Role.CUSTOMER };

describe('cổng thanh toán ví trên đơn CANCELLED', () => {
  it('REPAIR của đơn đã hủy vẫn bị từ chối, không trừ ví', async () => {
    const h = finance(merge(refusedOrder(1), { Invoice: [feeInvoice({ kind: InvoiceKind.REPAIR })], InvoiceItem: [feeLine] }));
    await expect(h.service.payInvoiceWithWallet('f1', customer)).rejects.toMatchObject({ response: expect.objectContaining({ code: ErrorCodes.ORDER_INVALID_TRANSITION }) });
    expect(h.wallet.apply).not.toHaveBeenCalled();
  });

  it('INSPECTION mà basis là null (thiếu xác nhận) bị từ chối', async () => {
    const rows = merge(refusedOrder(1), { Invoice: [feeInvoice()], InvoiceItem: [feeLine] });
    rows.AuditLog = [];
    const h = finance(rows);
    await expect(h.service.payInvoiceWithWallet('f1', customer)).rejects.toMatchObject({ response: expect.objectContaining({ code: ErrorCodes.ORDER_INVALID_TRANSITION }) });
    expect(h.wallet.apply).not.toHaveBeenCalled();
  });

  it('INSPECTION hợp lệ: trả một lần, đơn vẫn CANCELLED, hoa hồng 10% cho kỹ thuật viên báo giá, không tạo bảo hành', async () => {
    const h = finance(merge(refusedOrder(1), { Invoice: [feeInvoice()], InvoiceItem: [feeLine] }));
    await expect(h.service.payInvoiceWithWallet('f1', customer)).resolves.toMatchObject({ invoiceId: 'f1', paid: true, amount: 50000 });
    expect(h.manager.tables.Invoice[0].paymentStatus).toBe(PaymentStatus.PAID);
    expect(h.manager.tables.ServiceOrder[0].status).toBe(ServiceOrderStatus.CANCELLED);
    expect(h.manager.tables.CommissionDue).toEqual([expect.objectContaining({ technicianId: 't1', serviceOrderId: 'o1', dueAmount: 5000, status: CommissionDueStatus.PAID })]);
    expect(h.manager.tables.WarrantyCoverage ?? []).toHaveLength(0);
    expect(h.settlement.trySettleOrder).toHaveBeenCalledWith('o1', h.manager);
    await expect(h.service.payInvoiceWithWallet('f1', customer)).rejects.toMatchObject({ response: expect.objectContaining({ code: ErrorCodes.CONFLICT }) });
    expect(h.wallet.apply).toHaveBeenCalledTimes(1);
  });
});

describe('I7: tiền mặt chỉ do kỹ thuật viên đã báo giá khai báo', () => {
  const declaration = { declaredAmount: 50000 } as never;
  it('kỹ thuật viên của basis được khai báo dù không còn assignment', async () => {
    const h = finance(merge(refusedOrder(1), { Invoice: [feeInvoice()], InvoiceItem: [feeLine] }));
    await h.service.declareCashSettlement('o1', declaration, { id: 't1', role: Role.TECHNICIAN });
    expect(h.manager.tables.CashSettlement).toEqual([expect.objectContaining({ serviceOrderId: 'o1', declaredByTechnicianId: 't1', declaredAmount: 50000 })]);
  });

  it('kỹ thuật viên khác bị từ chối', async () => {
    const h = finance(merge(refusedOrder(1), { Invoice: [feeInvoice()], InvoiceItem: [feeLine] }));
    await expect(h.service.declareCashSettlement('o1', declaration, { id: 't2', role: Role.TECHNICIAN }))
      .rejects.toMatchObject({ response: expect.objectContaining({ code: ErrorCodes.OWNERSHIP_DENIED }) });
    expect(h.manager.tables.CashSettlement ?? []).toHaveLength(0);
  });

  it('hóa đơn REPAIR hoặc phí không còn đến hạn thì bị từ chối', async () => {
    for (const rows of [
      merge(refusedOrder(1), { Invoice: [feeInvoice({ kind: InvoiceKind.REPAIR })], InvoiceItem: [feeLine] }),
      merge(refusedOrder(1), { Invoice: [feeInvoice({ paymentStatus: PaymentStatus.PAID })], InvoiceItem: [feeLine] }),
    ]) {
      const h = finance(rows);
      await expect(h.service.declareCashSettlement('o1', declaration, { id: 't1', role: Role.TECHNICIAN }))
        .rejects.toMatchObject({ response: expect.objectContaining({ code: ErrorCodes.OWNERSHIP_DENIED }) });
    }
  });
});

describe('quyết toán ví kỹ thuật viên (I3)', () => {
  function settlementFor(rows: Record<string, Row[]>) {
    const manager = store(rows);
    const walletService = {
      getOrCreateWallet: vi.fn(async () => ({ id: 'w1' })),
      mutateBalance: vi.fn(async (input: Row) => { manager.tables.WalletTransaction = [...(manager.tables.WalletTransaction ?? []), { id: 'wt', ...input }]; }),
    };
    return { manager, walletService, service: new SettlementService(walletService as never, {} as never) };
  }

  it('online: cộng 45.000 cho kỹ thuật viên báo giá; gọi lại không tạo giao dịch mới', async () => {
    const h = settlementFor(merge(refusedOrder(1), { Invoice: [feeInvoice({ paymentStatus: PaymentStatus.PAID })], InvoiceItem: [feeLine] }));
    await expect(h.service.trySettleOrder('o1', h.manager)).resolves.toEqual({ settled: true });
    expect(h.walletService.getOrCreateWallet).toHaveBeenCalledWith('t1', h.manager);
    expect(h.walletService.mutateBalance).toHaveBeenCalledWith(expect.objectContaining({ type: WalletTransactionType.ONLINE_EARNING, amount: 45000, idempotencyKey: 'ONLINE_EARNING:ORDER_o1' }));
    await expect(h.service.trySettleOrder('o1', h.manager)).resolves.toEqual({ settled: true, reason: 'ALREADY_SETTLED' });
    expect(h.walletService.mutateBalance).toHaveBeenCalledTimes(1);
  });

  it('REPAIR của đơn đã hủy vẫn không được quyết toán', async () => {
    const h = settlementFor(merge(refusedOrder(1), { Invoice: [feeInvoice({ kind: InvoiceKind.REPAIR, paymentStatus: PaymentStatus.PAID })], InvoiceItem: [feeLine] }));
    await expect(h.service.trySettleOrder('o1', h.manager)).resolves.toEqual({ settled: false, reason: 'ORDER_NOT_COMPLETED' });
    expect(h.walletService.mutateBalance).not.toHaveBeenCalled();
  });
});

// ── REJECT: acknowledgement, solo invoice, idempotency, visits (mục 4.2, R3) ──

import { QuotationsService } from '../quotations/quotations.service';

function quoteOnSite(options: { terms?: Row | null; visitGroupId?: string | null } = {}) {
  const rows = refusedOrder(1, { visitGroupId: options.visitGroupId ?? null, terms: options.terms });
  rows.ServiceOrder[0].status = ServiceOrderStatus.EN_ROUTE;
  rows.Booking[0].status = BookingStatus.MATCHED;
  rows.Quotation[0] = { ...rows.Quotation[0], status: QuotationStatus.SENT, decidedAt: null };
  rows.TechnicianAssignment[0].isActive = true;
  rows.OrderStatusHistory = [];
  rows.Cancellation = [];
  rows.AuditLog = [];
  if (options.visitGroupId) {
    rows.VisitGroup = [{ id: options.visitGroupId, customerId: 'c1' }];
    rows.VisitGroupItem = [{ groupId: options.visitGroupId, sequence: 1, bookingId: 'b1', outcome: null }];
  }
  const manager = store(rows);
  const audit = {
    logWithManager: vi.fn(async (m: any, entry: Row) => m.insert({ name: 'AuditLog' }, entry)),
    logWithManagerStrict: vi.fn(async (m: any, entry: Row) => m.insert({ name: 'AuditLog' }, entry)),
  };
  const service = new QuotationsService(
    { findOneBy: (where: Row) => manager.findOneBy({ name: 'Quotation' }, where) } as never, {} as never, {} as never, {} as never,
    {} as never, {} as never, {} as never, { transaction: async (fn: (m: unknown) => unknown) => fn(manager) } as never,
    { getInt: async (_k: string, f: number) => f } as never, audit as never,
  );
  return { manager, service, audit };
}

describe('từ chối báo giá có điều khoản phí kiểm tra', () => {
  it('thiếu xác nhận phí → 422 INSPECTION_FEE_ACK_REQUIRED, không đổi gì', async () => {
    const h = quoteOnSite();
    await expect(h.service.decideQuotation('q1', 'REJECT', customer)).rejects.toMatchObject({ response: expect.objectContaining({ code: ErrorCodes.INSPECTION_FEE_ACK_REQUIRED }) });
    expect(h.manager.tables.ServiceOrder[0].status).toBe(ServiceOrderStatus.EN_ROUTE);
    expect(h.manager.tables.Invoice ?? []).toHaveLength(0);
  });

  it('đơn lẻ: ghi biên nhận xác nhận và lập đúng một hóa đơn INSPECTION; gửi lại REJECT không lập thêm', async () => {
    const h = quoteOnSite();
    await h.service.decideQuotation('q1', 'REJECT', customer, true);
    expect(h.manager.tables.ServiceOrder[0].status).toBe(ServiceOrderStatus.CANCELLED);
    expect(h.manager.tables.OrderStatusHistory[0]).toMatchObject({ fromStatus: ServiceOrderStatus.EN_ROUTE, reason: QUOTE_REJECTED_REASON });
    expect(h.audit.logWithManagerStrict).toHaveBeenCalledWith(h.manager, expect.objectContaining({ action: INSPECTION_FEE_ACK_ACTION, resourceId: 'q1',
      after: { version: 1, serviceOrderId: 'o1', amountVnd: 50000, policyVersion: 'IF1-50000' } }));
    expect(h.manager.tables.Invoice).toEqual([expect.objectContaining({ serviceOrderId: 'o1', kind: InvoiceKind.INSPECTION, grandTotal: 50000, commissionAmount: 5000 })]);
    expect(h.manager.tables.InvoiceItem).toEqual([expect.objectContaining({ sourceType: INSPECTION_FEE_SOURCE_TYPE, sourceItemId: 'b1', lineTotal: 50000 })]);
    expect(h.manager.query).toHaveBeenCalledWith('RELEASE SAVEPOINT inspection_fee_issue');
    await h.service.decideQuotation('q1', 'REJECT', customer, true);
    expect(h.manager.tables.Invoice).toHaveLength(1);
  });

  it('ghi hóa đơn thất bại không chặn việc từ chối: quay lại savepoint và ghi audit', async () => {
    const h = quoteOnSite();
    const save = h.manager.save;
    h.manager.save = vi.fn(async (entity: any, row?: any) => {
      if (entity?.name === 'Invoice') throw new Error('INSPECTION_INVOICE_ORDER_NOT_ELIGIBLE');
      return save(entity, row);
    });
    await h.service.decideQuotation('q1', 'REJECT', customer, true);
    expect(h.manager.tables.ServiceOrder[0].status).toBe(ServiceOrderStatus.CANCELLED);
    expect(h.manager.query).toHaveBeenCalledWith('ROLLBACK TO SAVEPOINT inspection_fee_issue');
    expect(h.manager.tables.AuditLog).toEqual(expect.arrayContaining([expect.objectContaining({ action: 'INSPECTION_INVOICE_NOT_ISSUED', resourceId: 'o1' })]));
  });

  it('booking cũ không có điều khoản: không cần xác nhận, không lập hóa đơn (như trước)', async () => {
    const h = quoteOnSite({ terms: null });
    await h.service.decideQuotation('q1', 'REJECT', customer);
    expect(h.manager.tables.ServiceOrder[0].status).toBe(ServiceOrderStatus.CANCELLED);
    expect(h.audit.logWithManagerStrict).not.toHaveBeenCalled();
    expect(h.manager.tables.Invoice ?? []).toHaveLength(0);
  });

  it('R3: thiết bị trong lượt — không lập hóa đơn lúc từ chối, lượt quyết định sau (C5)', async () => {
    const h = quoteOnSite({ visitGroupId: 'g' });
    await h.service.decideQuotation('q1', 'REJECT', customer, true);
    expect(h.manager.tables.VisitGroupItem[0].outcome).toBe('quote_declined');
    expect(h.manager.tables.Invoice ?? []).toHaveLength(0);
    const charge = await loadVisitCharge(h.manager, 'g');
    expect(charge.inspectionFee).toMatchObject({ status: 'due', serviceOrderId: 'o1', invoiceId: null });
  });
});

// ── Policy và đồng ý khi đặt lịch (mục 6.1, nhóm đầu) ──

import { inspectionFeeTermsForBooking, readInspectionFeePolicy, readInspectionFeeTerms } from './inspection-fee-terms';

describe('policy và đồng ý phí kiểm tra', () => {
  const config = (values: Record<string, string>) => ({
    getString: async (key: string, fallback: string) => values[key] ?? fallback,
    getInt: async (key: string, fallback: number) => (key in values ? Number(values[key]) : fallback),
  });
  const on = { enabled: true, amountVnd: 50000, policyVersion: 'IF1-50000' };
  const now = new Date('2026-12-14T08:00:00Z');

  it('thiếu khóa (migration chưa chạy) hoặc đang tắt → OFF', async () => {
    expect((await readInspectionFeePolicy(config({}))).enabled).toBe(false);
    expect(await readInspectionFeePolicy(config({ 'inspection_fee.enabled': 'false', 'inspection_fee.amount_vnd': '50000' })))
      .toEqual({ enabled: false, amountVnd: 50000, policyVersion: 'IF1-50000' });
  });
  it('bật với 50.000 → IF1-50000; số tiền ngoài khoảng → OFF', async () => {
    expect(await readInspectionFeePolicy(config({ 'inspection_fee.enabled': 'true', 'inspection_fee.amount_vnd': '50000' }))).toEqual(on);
    expect((await readInspectionFeePolicy(config({ 'inspection_fee.enabled': 'true', 'inspection_fee.amount_vnd': '1000' }))).enabled).toBe(false);
  });
  it('OFF hoặc giá cố định → không có điều khoản, client cũ vẫn đặt được', () => {
    expect(inspectionFeeTermsForBooking({ ...on, enabled: false }, ServicePricingMode.INSPECTION_REQUIRED, null, now)).toBeNull();
    expect(inspectionFeeTermsForBooking(on, ServicePricingMode.FIXED_PRICE, null, now)).toBeNull();
  });
  it('ON + cần kiểm tra: thiếu đồng ý 422, sai phiên bản 409, đúng thì đóng băng điều khoản', () => {
    expect(() => inspectionFeeTermsForBooking(on, ServicePricingMode.INSPECTION_REQUIRED, null, now))
      .toThrow(expect.objectContaining({ response: expect.objectContaining({ code: ErrorCodes.INSPECTION_FEE_CONSENT_REQUIRED }) }));
    expect(() => inspectionFeeTermsForBooking(on, ServicePricingMode.INSPECTION_REQUIRED, { policyVersion: 'IF1-40000' }, now))
      .toThrow(expect.objectContaining({ response: expect.objectContaining({ code: ErrorCodes.INSPECTION_FEE_POLICY_CHANGED }) }));
    expect(inspectionFeeTermsForBooking(on, ServicePricingMode.INSPECTION_REQUIRED, { policyVersion: 'IF1-50000' }, now))
      .toEqual({ enabled: true, amountVnd: 50000, policyVersion: 'IF1-50000', acceptedAt: '2026-12-14T08:00:00.000Z' });
  });
  it('điều khoản lưu sai dạng không tạo phí', () => {
    expect(readInspectionFeeTerms(TERMS)).toEqual(TERMS);
    for (const bad of [null, {}, { ...TERMS, amountVnd: 0 }, { ...TERMS, amountVnd: '50000' }, { ...TERMS, acceptedAt: 'x' }, { ...TERMS, policyVersion: '' }]) {
      expect(readInspectionFeeTerms(bad)).toBeNull();
    }
  });
});
