import { describe, expect, it, vi } from 'vitest';
import golden from './legacy-close-for-rebook.golden.json';
import { TechnicianAssignmentService } from './technician-assignment.service';
import { Role, ServiceOrderStatus, SupportCaseStatus } from '../../shared/enums';
import { InterruptionAction } from './resolve-interruption.dto';
import { isPriorityBoostEligible } from '../service-orders/service-orders.service';

vi.mock('../bookings/technician-eligibility', () => ({ technicianEligibility: vi.fn(async () => ({ eligible: true })) }));
vi.mock('../service-orders/labor-warranty', () => ({ snapshotLaborWarranty: vi.fn(async () => undefined) }));

const clean = (v: unknown): unknown => v instanceof Date ? 'DATE' : Array.isArray(v) ? v.map(clean)
  : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).filter(([, x]) => typeof x !== 'function').map(([k, x]) => [k, clean(x)])) : v;
function run(group: boolean) {
  const booking = { id: 'booking-1', customerId: 'customer-1', visitGroupId: group ? 'group-1' : null, status: 'matched', serviceId: 'service-1' };
  const order = { id: 'order-1', bookingId: booking.id, code: 'FH-1', status: ServiceOrderStatus.UNDER_REPAIR,
    completionRequestedAt: null, paymentStatus: 'unpaid', laborTotal: 100, partsTotal: 0, grandTotal: 100 };
  const supportCase = { id: 'case-1', bookingId: booking.id, serviceOrderId: order.id, customerId: booking.customerId, technicianId: 'tech-1',
    caseType: 'mid_job_interruption', requestIntent: 'stop_or_replace', status: SupportCaseStatus.OPEN, workflowVersion: 0,
    interruptionCommandId: null, interruptionFingerprint: null };
  const item = { id: 'item-1', groupId: 'group-1', bookingId: booking.id, outcome: null };
  const assignment = { id: 'assignment-1', technicianId: 'tech-1', isActive: true };
  const writes: unknown[] = [];
  const manager: any = {
    findOne: vi.fn(async (e: { name: string }) => ({ SupportCase: supportCase, Booking: booking, ServiceOrder: { ...order }, VisitGroupItem: item,
      VisitGroup: { id: 'group-1' }, TechnicianAssignment: assignment } as Record<string, unknown>)[e.name] ?? null),
    findOneBy: vi.fn(async () => null),
    find: vi.fn(async () => []), count: vi.fn(async () => 0),
    update: vi.fn(async (e: { name: string }, id: unknown, values: Record<string, unknown>) => { writes.push(['update', e.name, clean(id), clean(values)]); return { affected: 1 }; }),
    insert: vi.fn(async (e: { name: string }, values: unknown) => { writes.push(['insert', e.name, clean(values)]); }),
    create: vi.fn((_e: unknown, values: Record<string, unknown>) => values),
    save: vi.fn(async (e: { name: string }, values: Record<string, unknown>) => { writes.push(['save', e.name, clean(values)]); return values; }),
    createQueryBuilder: vi.fn(() => { throw new Error('qb'); }),
  };
  const audit = { logWithManagerStrict: vi.fn(async (_m: unknown, entry: unknown) => { writes.push(['audit', clean(entry)]); }) };
  const service = new TechnicianAssignmentService({} as never, { findOneBy: vi.fn(async () => order) } as never, {} as never, {} as never,
    { transaction: (fn: (m: unknown) => unknown) => fn(manager) } as never, audit as never,
    { ensureConversation: vi.fn(), attachToServiceOrder: vi.fn() } as never);
  Object.assign((service as any).dataSource, { manager });
  return { service, writes };
}
/**
 * BE-05 (SM R2): the legacy CLOSE_FOR_REBOOK writes, in order and with every value, exactly as before close-for-rebook.ts
 * was extracted. The golden file was recorded by this very harness on the code before the extraction (hoang_sm_r2
 * f7e8440); a change to it is a change to the legacy button and needs its own review.
 * L02 review (24/12/2026, reviewed): the Cancellation row now also records the assignment it ends
 * (technicianAssignmentId + assignmentRecorded); every other write and value is unchanged.
 */
describe('legacy CLOSE_FOR_REBOOK after the helper extraction', () => {
  it('refuses the legacy solo close before customer consent without any write', async () => {
    const h = run(false);
    await expect(h.service.resolveInterruption('case-1', {
      commandId: '5d1ca553-5f1d-46c0-8c71-1248bcdb855e', expectedCaseVersion: 0,
      action: InterruptionAction.CLOSE_FOR_REBOOK, reason: 'Khách cần kỹ thuật viên khác cho thiết bị này',
    }, { id: 'manager-1', role: Role.SERVICE_MANAGER })).rejects.toThrow();
    expect(h.writes).toEqual([]);
  });

  it('preserves every legacy write for a visit group child outside the solo consent scope', async () => {
    const out: Record<string, unknown> = {};
    for (const group of [true]) {
      const h = run(group);
      await (h.service as any).resolveInterruption('case-1', { commandId: '5d1ca553-5f1d-46c0-8c71-1248bcdb855e', expectedCaseVersion: 0,
        action: InterruptionAction.CLOSE_FOR_REBOOK, reason: 'Khách cần kỹ thuật viên khác cho thiết bị này' }, { id: 'manager-1', role: Role.SERVICE_MANAGER });
      out[group ? 'group' : 'solo'] = h.writes;
    }
    // Through JSON, as the golden file was written: an undefined value reads as an absent key on both sides.
    expect(JSON.parse(JSON.stringify(out))).toEqual({ group: golden.group });
  });

  it('records the ended assignment on the cancellation, which stays outside the Priority Boost (L02 review)', async () => {
    const h = run(true);
    await (h.service as any).resolveInterruption('case-1', { commandId: '5d1ca553-5f1d-46c0-8c71-1248bcdb855e', expectedCaseVersion: 0,
      action: InterruptionAction.CLOSE_FOR_REBOOK, reason: 'Khách cần kỹ thuật viên khác cho thiết bị này' }, { id: 'manager-1', role: Role.SERVICE_MANAGER });
    const rows = h.writes.filter((w): w is [string, string, Record<string, unknown>] => Array.isArray(w) && w[0] === 'save' && w[1] === 'Cancellation')
      .map((w) => w[2]);
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(row).toMatchObject({ technicianAssignmentId: 'assignment-1', assignmentRecorded: true });
      expect(isPriorityBoostEligible(row as never)).toBe(false);
    }
  });
});
