import { describe, expect, it } from 'vitest';
import { deletionOrder, type PlanEdge } from './uat-final-fixtures';

/** Every link that was not cleared must point from a table deleted earlier to one deleted later (children first). */
function childrenFirst(order: string[], edges: PlanEdge[], breaks: PlanEdge[]) {
  for (const e of edges) {
    if (e.child === e.parent || breaks.includes(e)) continue;
    expect(order.indexOf(e.child), `${e.child}.${e.column} → ${e.parent}`).toBeLessThan(order.indexOf(e.parent));
  }
}

// The cooperation cluster as the migrations declare it (1798800000000, 1799000000000).
const cooperation: PlanEdge[] = [
  { child: 'technician_exit_episodes', parent: 'technician_exit_previews', column: 'preview_id', nullable: false },
  { child: 'technician_cooperations', parent: 'technician_exit_episodes', column: 'current_episode_id', nullable: true },
  { child: 'technician_security_reserves', parent: 'technician_exit_episodes', column: 'episode_id', nullable: false },
  { child: 'technician_security_reserves', parent: 'technician_security_holds', column: 'hold_id', nullable: true },
  { child: 'technician_sandbox_ledger_entries', parent: 'technician_security_holds', column: 'hold_id', nullable: false },
  { child: 'technician_return_requests', parent: 'technician_exit_episodes', column: 'episode_id', nullable: false },
  { child: 'technician_exit_episodes', parent: 'technician_return_requests', column: 'ended_by_return_request_id', nullable: true },
];
const cooperationTables = [...new Set(cooperation.flatMap((e) => [e.child, e.parent]))];

describe('UAT reset deletion order (FK graph, children first)', () => {
  it('cooperation cluster: only the episode ↔ return request cycle is broken, on its nullable link', () => {
    const { order, breaks } = deletionOrder(cooperationTables, cooperation);
    expect(breaks).toEqual([cooperation[6]]);
    expect(order).toHaveLength(cooperationTables.length);
    childrenFirst(order, cooperation, breaks);
    // A HELD reserve keeps its hold and an EXITED cooperation its episode: both deleted before, never unlinked.
    expect(order.indexOf('technician_security_reserves')).toBeLessThan(order.indexOf('technician_security_holds'));
    expect(order.indexOf('technician_cooperations')).toBeLessThan(order.indexOf('technician_exit_episodes'));
    expect(order.indexOf('technician_exit_episodes')).toBeLessThan(order.indexOf('technician_exit_previews'));
  });

  it('the same plan in any table order gives the same result', () => {
    const a = deletionOrder([...cooperationTables].reverse(), [...cooperation].reverse());
    const b = deletionOrder(cooperationTables, cooperation);
    expect(a.order).toEqual(b.order);
    expect(a.breaks.map((e) => `${e.child}.${e.column}`)).toEqual(b.breaks.map((e) => `${e.child}.${e.column}`));
  });

  it('a nullable link that is not on a cycle is never cleared', () => {
    const edges: PlanEdge[] = [
      { child: 'support_case_messages', parent: 'support_cases', column: 'case_id', nullable: false },
      { child: 'support_cases', parent: 'bookings', column: 'booking_id', nullable: true },
      { child: 'service_orders', parent: 'bookings', column: 'booking_id', nullable: false },
      { child: 'invoices', parent: 'service_orders', column: 'service_order_id', nullable: false },
    ];
    const { order, breaks } = deletionOrder(['bookings', 'service_orders', 'invoices', 'support_cases', 'support_case_messages'], edges);
    expect(breaks).toEqual([]);
    childrenFirst(order, edges, breaks);
  });

  it('a self reference does not block its table (one statement deletes parent and child rows)', () => {
    const edges: PlanEdge[] = [{ child: 'support_cases', parent: 'support_cases', column: 'parent_case_id', nullable: true }];
    expect(deletionOrder(['support_cases'], edges)).toEqual({ order: ['support_cases'], breaks: [] });
  });

  it('a cycle of NOT NULL links only stops the reset, nothing is forced', () => {
    const edges: PlanEdge[] = [
      { child: 'a', parent: 'b', column: 'b_id', nullable: false },
      { child: 'b', parent: 'a', column: 'a_id', nullable: false },
      { child: 'c', parent: 'a', column: 'a_id', nullable: false },
    ];
    expect(() => deletionOrder(['a', 'b', 'c'], edges)).toThrow('foreign-key cycle without a nullable link among a, b');
  });

  it('links to tables outside the plan are ignored', () => {
    const edges: PlanEdge[] = [{ child: 'technician_security_reserves', parent: 'wallets', column: 'wallet_id', nullable: true }];
    expect(deletionOrder(['technician_security_reserves'], edges)).toEqual({ order: ['technician_security_reserves'], breaks: [] });
  });
});
