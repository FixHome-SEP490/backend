import type { EntityManager } from 'typeorm';
import { ServiceOrderStatus, WARRANTY_CLAIM_ACTIVE_STATUSES } from '../../shared/enums';

/**
 * PO 30/12/2026: the customer and the technician reach each other (chat, call, real phone number)
 * only while an order between them is going on. A completed or cancelled order closes all three;
 * a warranty claim in progress on that order opens them again until the claim ends.
 */
export const ORDER_CONTACT_CLOSED_STATUSES: readonly ServiceOrderStatus[] = [
  ServiceOrderStatus.COMPLETED,
  ServiceOrderStatus.CANCELLED,
];

export type OrderContactClosedReason = 'order_completed' | 'order_cancelled';

export function contactClosedReason(status: string | null | undefined): OrderContactClosedReason | null {
  if (status === ServiceOrderStatus.COMPLETED) return 'order_completed';
  if (status === ServiceOrderStatus.CANCELLED) return 'order_cancelled';
  return null;
}

/**
 * The orders, among those given, whose participants no longer reach each other, by why.
 * Orders still going on cost no read; the ended ones are checked for an open warranty claim in one query.
 */
export async function contactClosedOrders(
  manager: Pick<EntityManager, 'query'>,
  orders: Array<{ id: string; status: string }>,
): Promise<Map<string, OrderContactClosedReason>> {
  const ended = orders.filter((order) => contactClosedReason(order.status) !== null);
  if (ended.length === 0) return new Map();
  const rows: Array<{ id: string }> | undefined = await manager.query(
    `SELECT DISTINCT wc.service_order_id AS id
       FROM warranty_claims wc
      WHERE wc.service_order_id = ANY($1::uuid[]) AND wc.status::text = ANY($2::text[])`,
    [[...new Set(ended.map((order) => order.id))], [...WARRANTY_CLAIM_ACTIVE_STATUSES]],
  );
  const reopened = new Set((rows ?? []).map((row) => row.id));
  return new Map(
    ended
      .filter((order) => !reopened.has(order.id))
      .map((order) => [order.id, contactClosedReason(order.status)!] as const),
  );
}

/** Blanks the other side's phone on a participant's view of an ended order; names stay. */
export function hideParticipantPhones<T extends object>(view: T): T {
  const target = view as T & { customerPhone?: string; technician?: { phoneNumber?: string | null } };
  if ('customerPhone' in target) target.customerPhone = '';
  if (target.technician) target.technician = { ...target.technician, phoneNumber: '' };
  return view;
}
