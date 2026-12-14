// src/shared/enums/evidence-type.enum.ts
export enum EvidenceType {
  BEFORE = 'before',
  ADDITIONAL = 'additional',
  AFTER = 'after',
  /** The technician's face taken with the camera at check-in (PO 11/10/2026). */
  CHECKIN_FACE = 'checkin_face',
  /** Part records: the old part taken out, the new part with its serial, the part installed with its seal, the purchase receipt. */
  PART_OLD = 'part_old',
  PART_NEW = 'part_new',
  PART_INSTALLED = 'part_installed',
  PART_RECEIPT = 'part_receipt',
}

export const PART_EVIDENCE_TYPES: readonly EvidenceType[] = [EvidenceType.PART_OLD, EvidenceType.PART_NEW, EvidenceType.PART_INSTALLED, EvidenceType.PART_RECEIPT];
