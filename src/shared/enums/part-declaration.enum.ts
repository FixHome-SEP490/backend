// src/shared/enums/part-declaration.enum.ts
/** Where a declared part comes from. customer_supplied has price 0 and is not billed; technician_bought is billed with the labour once installed. */
export enum PartDeclarationSource {
  TECHNICIAN_BOUGHT = 'technician_bought',
  CUSTOMER_SUPPLIED = 'customer_supplied',
}

export enum PartDeclarationStatus {
  /** Listed in a quotation or extra-cost request the customer has not approved yet. */
  DECLARED = 'declared',
  /** The customer approved it; the technician still has to document it. */
  APPROVED = 'approved',
  INSTALLED = 'installed',
  NOT_USED = 'not_used',
  /** Swapped for a new part during a warranty visit; the record is kept as history. */
  REPLACED = 'replaced',
}

export enum OldPartDisposition {
  CUSTOMER_KEPT = 'customer_kept',
  TECHNICIAN_TOOK = 'technician_took',
}

/** State of the technician's seal on an installed part, seen at a warranty visit. */
export enum PartSealStatus {
  INTACT = 'intact',
  BROKEN = 'broken',
  MISSING = 'missing',
}
