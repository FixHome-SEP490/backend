// src/shared/enums/invoice-kind.enum.ts
/** REPAIR: every invoice before the inspection fee. INSPECTION: one inspection fee line only (migration 1797100000000). */
export enum InvoiceKind {
  REPAIR = 'REPAIR',
  INSPECTION = 'INSPECTION',
}
