import type { TechnicianGuaranteeOutcome } from '../booking-guarantee/guarantee-outcome';
import type { QuoteDeclined } from '../booking-guarantee/quote-dispute';
import type { CancellationView } from './cancellation-view';
import type { ServiceOrder } from './entities/service-order.entity';

// Deliberately narrow: old assignees may retain a work-history entry,
// but no booking identifiers, addresses, customer data, GPS, media or AI.
export interface HistoricalOrderSummary {
  id: string;
  code: string;
  status: ServiceOrder['status'];
  createdAt: Date;
  completedAt: Date | null;
  cancelledAt: Date | null;
  historical: true;
  /** Who ended the order; customer, manager and admin never carry their own words. */
  cancelledBy?: 'customer' | 'system' | 'technician' | 'service_manager' | 'admin' | null;
  /** Only a system sentence or this technician's own words; never what a customer typed. */
  cancelReason?: string | null;
  /** FH-03: who, why, when, and the manager's conclusion about this technician's quotation. */
  cancellation?: CancellationView | null;
  /** The customer's guarantee concluded about this technician on this order: what reached their wallet and why. */
  guaranteeOutcome?: TechnicianGuaranteeOutcome | null;
  serviceName?: string | null;
  /** Only for the technician who quoted a visit whose inspection fee is due: where to collect it. */
  inspectionVisitGroupId?: string;
  /** This technician's quotation the customer refused, with the customer's reason; null when there is none. */
  quoteDeclined?: QuoteDeclined | null;
}

export function historicalOrderSummary(order: ServiceOrder): HistoricalOrderSummary {
  return {
    id: order.id,
    code: order.code,
    status: order.status,
    createdAt: order.createdAt,
    completedAt: order.completedAt ?? null,
    cancelledAt: order.cancelledAt ?? null,
    historical: true,
  };
}