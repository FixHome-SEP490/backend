import type { EntityManager } from 'typeorm';
import { approvedCatalogV2Options, isCatalogV2Service, isCatalogV2ServiceOpen, type CatalogV2PriceRow } from '../../database/catalog-v2/catalog-v2-pricing-binding';
import { laborWarrantyDefault } from '../service-orders/labor-warranty';

/** One labour line a technician may add to an additional cost without typing a price. */
export interface ExtraLaborOption {
  serviceId: string;
  serviceName: string;
  variantCode: string | null;
  scopeVi: string | null;
  laborPriceVnd: number;
  warrantyDays: number;
}

interface SkillServiceRow {
  id: string; code: string; name: string; pricing_mode: string;
  fixed_price: string | null; scope_description: string | null; description: string | null;
}

/**
 * The fixed-price labour a technician can pick for an additional cost: the services they are verified for, at the
 * price the catalog holds. The server prices a catalog line from here, never from what the client sent. A service
 * that needs an inspection has no fixed price, so it is not offered (the technician writes it as a free line).
 */
export async function extraLaborOptions(manager: EntityManager, technicianUserId: string): Promise<ExtraLaborOption[]> {
  const services: SkillServiceRow[] = await manager.query(`
    SELECT s.id, s.code, s.name, s.pricing_mode, s.fixed_price, s.scope_description, s.description
    FROM technician_profiles p
    JOIN technician_skills k ON k.technician_id = p.id
    JOIN services s ON s.id = k.service_id
    JOIN service_categories c ON c.id = s.category_id
    WHERE p.user_id = $1 AND k.is_active = true AND k.verification_status = 'verified'
      AND s.is_active = true AND c.is_active = true
    ORDER BY s.name`, [technicianUserId]);
  if (!services.length) return [];
  const rows: CatalogV2PriceRow[] = await manager.query(
    `SELECT id, service_id, variant_code, fixed_labor_price_vnd, included_scope, excluded_scope, is_active
     FROM service_price_variants WHERE service_id = ANY($1::uuid[])`, [services.map(s => s.id)]);
  const options: ExtraLaborOption[] = [];
  for (const s of services) {
    const warrantyDays = await laborWarrantyDefault(manager, technicianUserId, s.id);
    if (isCatalogV2Service(s.code)) {
      if (!isCatalogV2ServiceOpen(s.code)) continue;
      for (const o of approvedCatalogV2Options(s.id, s.code, rows)) {
        options.push({ serviceId: s.id, serviceName: s.name, variantCode: o.variantCode, scopeVi: o.scopeVi, laborPriceVnd: o.laborPriceVnd, warrantyDays });
      }
    } else if (s.pricing_mode === 'fixed_price' && s.fixed_price != null && Number(s.fixed_price) > 0) {
      options.push({ serviceId: s.id, serviceName: s.name, variantCode: null, scopeVi: s.scope_description || s.description || null, laborPriceVnd: Number(s.fixed_price), warrantyDays });
    }
  }
  return options;
}
