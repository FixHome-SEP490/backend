// src/shared/enums/invoice-kind.enum.ts
/** REPAIR: every invoice before the inspection fee. INSPECTION: one inspection fee line only (migration 1797300000000). */
export enum InvoiceKind {
  REPAIR = 'REPAIR',
  INSPECTION = 'INSPECTION',
}
