import { NotFoundException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import type { EntityManager } from 'typeorm';
import { isCatalogV2Service, resolveCatalogV2Pricing } from '../../database/catalog-v2/catalog-v2-pricing-binding';
import { ServicePricingMode } from '../../shared/enums';
import type { Booking } from '../bookings/entities/booking.entity';
import { Service } from '../services/entities/service.entity';
import type { AssistedRequest } from './assisted-booking-request';

/** One device line. No totals, no commission: the booking flow alone prices the order. */
export interface AssistedQuoteLine {
  serviceId: string;
  serviceName: string;
  pricingMode: string;
  unitPriceVnd: number | null;
  quantity: number;
  variantCode: string | null;
  scope: string | null;
}

export interface AssistedQuote {
  lines: AssistedQuoteLine[];
  computedAt: string;
}

const money = (value: unknown): number | null => (value === null || value === undefined ? null : Number(value));

/**
 * The parts of a line that bind the customer, in a stable order; the service name is display only.
 * Lines are sorted so the same request quoted line by line and the bookings it created compare equal.
 */
export function quoteFingerprint(lines: ReadonlyArray<Omit<AssistedQuoteLine, 'serviceName'> & { serviceName?: string }>): string {
  const keys = lines.map((line) => JSON.stringify([line.serviceId, line.pricingMode, line.unitPriceVnd, line.quantity,
    line.variantCode, line.scope])).sort();
  return createHash('sha256').update(JSON.stringify(keys)).digest('hex');
}

/**
 * DECISIONS_R4 D3/D4: a read-only quote with the same rules bookings.create snapshots (no row locks).
 * Catalog V2: the resolved tier; legacy: the service's pricing mode and fixed price per unit.
 */
export async function computeAssistedQuote(manager: EntityManager, request: AssistedRequest): Promise<AssistedQuote> {
  const items = request.kind === 'booking'
    ? [{ ...request.data, quantity: request.data.quantity ?? 1 }]
    : request.data.items.map((item) => ({ ...item, quantity: 1 }));
  const lines: AssistedQuoteLine[] = [];
  for (const item of items) {
    const service = await manager.findOne(Service, { where: { id: item.serviceId } });
    if (!service || !service.isActive) throw new NotFoundException('Dịch vụ chưa mở.');
    if (isCatalogV2Service(service.code)) {
      const pricing = await resolveCatalogV2Pricing(manager, service.id, item, false);
      const variant = pricing.selectedVariant;
      lines.push({ serviceId: service.id, serviceName: service.name, quantity: item.quantity,
        pricingMode: variant ? ServicePricingMode.FIXED_PRICE : ServicePricingMode.INSPECTION_REQUIRED,
        unitPriceVnd: variant ? variant.laborPriceVnd : null, variantCode: variant?.variantCode ?? null, scope: variant?.scopeVi ?? null });
    } else {
      const fixed = service.pricingMode === ServicePricingMode.FIXED_PRICE;
      lines.push({ serviceId: service.id, serviceName: service.name, quantity: item.quantity, pricingMode: service.pricingMode,
        unitPriceVnd: fixed ? money(service.fixedPrice) : null, variantCode: null,
        scope: fixed ? (service.scopeDescription || service.description || null) : null });
    }
  }
  return { lines, computedAt: new Date().toISOString() };
}

/** DECISIONS_R4 D3: the quote of what bookings.create actually stored, from the booking snapshots. */
export function quoteOfBookings(bookings: ReadonlyArray<Booking>): AssistedQuoteLine[] {
  return bookings.map((booking) => ({
    serviceId: booking.serviceId,
    serviceName: booking.serviceNameSnapshot ?? '',
    pricingMode: String(booking.pricingModeSnapshot ?? ''),
    unitPriceVnd: money(booking.fixedUnitPriceSnapshot),
    quantity: booking.quantity,
    variantCode: booking.catalogV2PricingSnapshot?.selectedVariant?.variantCode ?? null,
    scope: booking.scopeSnapshot ?? null,
  }));
}
