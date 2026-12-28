// src/modules/service-orders/part-records.ts
// Part records (PO 11/12/2026): each part is declared, approved by the customer, photographed by the technician and kept as
// evidence for workmanship warranty. Since PO 21/12/2026 a declared part's price is billed with the labour once installed
// (customer_supplied: price 0, not billed); a part replaced in a warranty claim is not billed. FixHome warrants labour only.
import { EntityManager, In } from 'typeorm';
import { ServiceOrder } from './entities/service-order.entity';
import { OrderPartDeclaration } from './entities/order-part-declaration.entity';
import { RepairEvidence } from './entities/repair-evidence.entity';
import { Booking } from '../bookings/entities/booking.entity';
import { BusinessException } from '../../common/exceptions/business.exception';
import { ErrorCodes } from '../../shared/constants';
import { EvidenceType, PartDeclarationSource, PartDeclarationStatus, PartSealStatus } from '../../shared/enums';
import type { OldPartDisposition } from '../../shared/enums';
import type { BusinessConfigService } from '../system-config/business-config.service';

export interface PartDeclarationInput {
  name: string;
  brandModel?: string | null;
  quantity: number;
  source: PartDeclarationSource;
  /** Ignored (stored as 0) for customer_supplied parts: nothing is bought, so there is no price. */
  referencePriceVnd?: number;
  /** Days the technician promises for the part (0 = none). Evidence only: FixHome warrants labour. Null for customer_supplied. */
  warrantyDays?: number | null;
  note?: string | null;
}

export type PartMissing = 'PART_OLD_PHOTO' | 'OLD_PART_DISPOSITION' | 'PART_NEW_PHOTO' | 'SERIAL' | 'PART_INSTALLED_PHOTO' | 'PART_RECEIPT_PHOTO' | 'RECEIPT_AMOUNT';
export type PartFlag = 'PARTS_RATIO_HIGH' | 'RECEIPT_MARKUP_HIGH' | 'SERIAL_DUPLICATE' | 'CUSTOMER_PAID_MISMATCH';

export interface PartConfig { receiptFromVnd: number; markupPct: number; ratio: number; mismatchPct: number }

export async function loadPartConfig(config: BusinessConfigService): Promise<PartConfig> {
  const [receiptFromVnd, markupPct, ratio, mismatchPct] = await Promise.all([
    config.getInt('parts.receipt_required_from_vnd', 500000),
    config.getInt('parts.markup_flag_pct', 30),
    config.getInt('parts.reference_ratio_flag', 3),
    config.getInt('parts.customer_paid_mismatch_pct', 10),
  ]);
  return { receiptFromVnd, markupPct, ratio, mismatchPct };
}

/** Parts the technician bought on the customer's behalf above the threshold need a receipt. */
export function receiptRequiredFor(decl: Pick<OrderPartDeclaration, 'source' | 'referencePriceVnd'>, cfg: Pick<PartConfig, 'receiptFromVnd'>): boolean {
  return decl.source === PartDeclarationSource.TECHNICIAN_BOUGHT && Number(decl.referencePriceVnd) >= cfg.receiptFromVnd;
}

export interface PhotoCounts { old: number; new: number; installed: number; receipt: number }

/** What is still missing before a part can be marked installed. Pure, so the rule is testable on its own. */
export function computeMissing(
  decl: Pick<OrderPartDeclaration, 'noOldPart' | 'oldPartDisposition' | 'noSerial' | 'serial' | 'receiptAmountVnd'>,
  photos: PhotoCounts,
  receiptRequired: boolean,
): PartMissing[] {
  const missing: PartMissing[] = [];
  if (!decl.noOldPart) {
    if (photos.old < 1) missing.push('PART_OLD_PHOTO');
    if (!decl.oldPartDisposition) missing.push('OLD_PART_DISPOSITION');
  }
  if (photos.new < 1) missing.push('PART_NEW_PHOTO');
  if (!decl.noSerial && !decl.serial?.trim()) missing.push('SERIAL');
  if (photos.installed < 1) missing.push('PART_INSTALLED_PHOTO');
  if (receiptRequired) {
    if (photos.receipt < 1) missing.push('PART_RECEIPT_PHOTO');
    if (decl.receiptAmountVnd == null) missing.push('RECEIPT_AMOUNT');
  }
  return missing;
}

export interface PartPatchInput {
  serial?: string | null;
  noSerial?: boolean;
  noOldPart?: boolean;
  noOldPartReason?: string | null;
  oldPartDisposition?: OldPartDisposition | null;
  receiptAmountVnd?: number | null;
}

/** Applies the technician's serial, old-part and receipt details to a record; shared by the order and warranty flows. */
export function applyPartPatch(decl: OrderPartDeclaration, input: PartPatchInput): void {
  if (input.noSerial !== undefined) decl.noSerial = input.noSerial;
  if (input.serial !== undefined) decl.serial = input.serial?.trim() || null;
  if (decl.noSerial) decl.serial = null;
  if (input.noOldPart !== undefined) decl.noOldPart = input.noOldPart;
  if (input.noOldPartReason !== undefined) decl.noOldPartReason = input.noOldPartReason?.trim() || null;
  if (input.oldPartDisposition !== undefined) decl.oldPartDisposition = input.oldPartDisposition;
  if (decl.noOldPart) {
    decl.oldPartDisposition = null;
    if (!decl.noOldPartReason) throw new BusinessException(ErrorCodes.VALIDATION_FAILED, 'Cần ghi lý do không có linh kiện cũ');
  } else decl.noOldPartReason = null;
  if (input.receiptAmountVnd !== undefined) decl.receiptAmountVnd = input.receiptAmountVnd;
}

export const normalizeSerial = (s?: string | null): string => (s ?? '').trim().toUpperCase();

export interface PartEvidenceView { id: string; type: string; mediaUrl: string; capturedAt: Date | null; createdAt: Date }
export interface PartDeclarationView {
  id: string; serviceOrderId: string; quotationId: string | null; additionalCostRequestId: string | null;
  name: string; brandModel: string | null; quantity: number; source: PartDeclarationSource; referencePriceVnd: number; note: string | null;
  /** Days the technician promises for this part (0 = none, null = not recorded or customer-supplied). Evidence for disputes; FixHome warrants labour only. */
  warrantyDays: number | null;
  status: PartDeclarationStatus; serial: string | null; noSerial: boolean; noOldPart: boolean; noOldPartReason: string | null;
  oldPartDisposition: OldPartDisposition | null; receiptRequired: boolean; receiptAmountVnd: number | null;
  /** The price is part of the invoice total (false for records from before 21/12/2026 and warranty replacements). */
  billed: boolean;
  notUsedReason: string | null; installedAt: Date | null;
  warrantyClaimId: string | null; replacesId: string | null; replacedById: string | null; replacedAt: Date | null;
  photos: { partOld: PartEvidenceView[]; partNew: PartEvidenceView[]; partInstalled: PartEvidenceView[]; partReceipt: PartEvidenceView[] };
  missing: PartMissing[];
}

type Sign = (mediaUrl: string, mimeType?: string | null) => Promise<string>;

const photoKey: Record<string, keyof PartDeclarationView['photos']> = {
  [EvidenceType.PART_OLD]: 'partOld', [EvidenceType.PART_NEW]: 'partNew',
  [EvidenceType.PART_INSTALLED]: 'partInstalled', [EvidenceType.PART_RECEIPT]: 'partReceipt',
};

/** Photos are only loaded where the caller passes the evidence rows (and a signer); quotation reads pass none. */
export async function toPartDeclarationViews(
  decls: OrderPartDeclaration[], evidences: RepairEvidence[], cfg: PartConfig, sign?: Sign,
): Promise<PartDeclarationView[]> {
  const byDecl = new Map<string, RepairEvidence[]>();
  for (const e of evidences) if (e.partDeclarationId) byDecl.set(e.partDeclarationId, [...(byDecl.get(e.partDeclarationId) ?? []), e]);
  return Promise.all(decls.map(async d => {
    const photos: PartDeclarationView['photos'] = { partOld: [], partNew: [], partInstalled: [], partReceipt: [] };
    for (const e of (byDecl.get(d.id) ?? []).sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())) {
      const key = photoKey[e.type];
      if (key) photos[key].push({ id: e.id, type: e.type, mediaUrl: sign ? await sign(e.mediaUrl, e.mimeType) : e.mediaUrl, capturedAt: e.capturedAt ?? null, createdAt: e.createdAt });
    }
    const receiptRequired = receiptRequiredFor(d, cfg);
    return {
      id: d.id, serviceOrderId: d.serviceOrderId, quotationId: d.quotationId, additionalCostRequestId: d.additionalCostRequestId,
      name: d.name, brandModel: d.brandModel, quantity: d.quantity, source: d.source, referencePriceVnd: Number(d.referencePriceVnd), note: d.note, warrantyDays: d.warrantyDays ?? null,
      status: d.status, serial: d.serial, noSerial: d.noSerial, noOldPart: d.noOldPart, noOldPartReason: d.noOldPartReason,
      oldPartDisposition: d.oldPartDisposition, receiptRequired, receiptAmountVnd: d.receiptAmountVnd == null ? null : Number(d.receiptAmountVnd),
      billed: !!d.billed && !d.warrantyClaimId,
      notUsedReason: d.notUsedReason, installedAt: d.installedAt,
      warrantyClaimId: d.warrantyClaimId ?? null, replacesId: d.replacesId ?? null, replacedById: d.replacedById ?? null, replacedAt: d.replacedAt ?? null, photos,
      missing: d.status === PartDeclarationStatus.APPROVED
        ? computeMissing(d, { old: photos.partOld.length, new: photos.partNew.length, installed: photos.partInstalled.length, receipt: photos.partReceipt.length }, receiptRequired)
        : [],
    };
  }));
}

/** What the customer pays for the declared parts: customer-supplied ones are free (PO 21/12/2026). */
export function declaredPartsTotal(inputs?: PartDeclarationInput[]): number {
  return (inputs ?? []).reduce((v, i) => v + (i.source === PartDeclarationSource.CUSTOMER_SUPPLIED ? 0 : (i.referencePriceVnd ?? 0)), 0);
}

/** Declares parts next to a quotation or extra-cost request. The prices are billed with the labour once the parts are installed (PO 21/12/2026). */
export async function savePartDeclarations(
  manager: EntityManager, serviceOrderId: string,
  link: { quotationId: string } | { additionalCostRequestId: string },
  inputs?: PartDeclarationInput[],
): Promise<OrderPartDeclaration[]> {
  if (!inputs?.length) return [];
  return manager.save(OrderPartDeclaration, inputs.map(i => manager.create(OrderPartDeclaration, {
    serviceOrderId,
    quotationId: 'quotationId' in link ? link.quotationId : null,
    additionalCostRequestId: 'additionalCostRequestId' in link ? link.additionalCostRequestId : null,
    name: i.name.trim(), brandModel: i.brandModel?.trim() || null, quantity: i.quantity, source: i.source,
    referencePriceVnd: i.source === PartDeclarationSource.CUSTOMER_SUPPLIED ? 0 : (i.referencePriceVnd ?? 0),
    warrantyDays: i.source === PartDeclarationSource.CUSTOMER_SUPPLIED ? null : (i.warrantyDays ?? null),
    note: i.note?.trim() || null, status: PartDeclarationStatus.DECLARED, billed: true,
  })));
}

/** The customer approving a quotation or extra-cost request approves the parts declared with it. */
export async function approvePartDeclarations(manager: EntityManager, link: { quotationId: string } | { additionalCostRequestId: string }): Promise<void> {
  await manager.update(OrderPartDeclaration, { ...link, status: PartDeclarationStatus.DECLARED }, { status: PartDeclarationStatus.APPROVED });
}

/** Declarations of quotations or extra-cost requests, as views, keyed by the id of what they were declared with. */
export async function loadDeclarationViews(
  manager: EntityManager, key: 'quotationId' | 'additionalCostRequestId', ids: string[], cfg: PartConfig,
): Promise<Map<string, PartDeclarationView[]>> {
  const out = new Map<string, PartDeclarationView[]>();
  if (!ids.length) return out;
  const decls = await manager.find(OrderPartDeclaration, { where: { [key]: In(ids) }, order: { createdAt: 'ASC' } });
  const evidences = decls.length ? await manager.find(RepairEvidence, { where: { partDeclarationId: In(decls.map(d => d.id)) } }) : [];
  for (const v of await toPartDeclarationViews(decls, evidences, cfg)) {
    const k = (key === 'quotationId' ? v.quotationId : v.additionalCostRequestId) as string;
    out.set(k, [...(out.get(k) ?? []), v]);
  }
  return out;
}

/** Handover is blocked while a customer-approved part has no finished record. */
export async function assertPartRecordsComplete(manager: EntityManager, serviceOrderId: string): Promise<void> {
  const open = await manager.find(OrderPartDeclaration, { where: { serviceOrderId, status: PartDeclarationStatus.APPROVED }, select: { id: true } });
  if (open.length) {
    throw new BusinessException(ErrorCodes.PART_RECORD_INCOMPLETE, 'Còn linh kiện chưa hoàn tất hồ sơ', { declarationIds: open.map(d => d.id) });
  }
}

export interface PartRecordSummary {
  approved: number; installed: number; notUsed: number; installedReferenceTotalVnd: number;
  customerReportedPaidVnd: number | null; flags?: PartFlag[];
}

/** Batched summary for order reads. Flags are for staff only: callers pass includeFlags for service managers and admins. */
export async function summarizePartRecords(
  manager: EntityManager, orderIds: string[], includeFlags: boolean, cfg: PartConfig,
): Promise<Map<string, PartRecordSummary>> {
  const out = new Map<string, PartRecordSummary>();
  if (!orderIds.length) return out;
  const decls = await manager.find(OrderPartDeclaration, { where: { serviceOrderId: In(orderIds) } });
  const orders = await manager.find(ServiceOrder, { where: { id: In(orderIds) } });
  const dupes = new Set<string>();
  if (includeFlags) {
    const rows: Array<{ id: string }> = await manager.query(
      `SELECT DISTINCT d.service_order_id AS id
         FROM order_part_declarations d
         JOIN service_orders o ON o.id = d.service_order_id JOIN bookings b ON b.id = o.booking_id
         JOIN order_part_declarations d2 ON upper(btrim(d2.serial)) = upper(btrim(d.serial)) AND d2.id <> d.id AND d2.status = 'installed'
         JOIN service_orders o2 ON o2.id = d2.service_order_id JOIN bookings b2 ON b2.id = o2.booking_id
        WHERE d.service_order_id = ANY($1) AND d.status = 'installed' AND btrim(coalesce(d.serial, '')) <> '' AND b2.customer_id <> b.customer_id`,
      [orderIds],
    );
    for (const r of rows) dupes.add(r.id);
  }
  const bookings = includeFlags ? new Map((await manager.find(Booking, { where: { id: In(orders.map(o => o.bookingId)) } })).map(b => [b.id, b])) : new Map<string, Booking>();
  for (const order of orders) {
    const mine = decls.filter(d => d.serviceOrderId === order.id);
    const installed = mine.filter(d => d.status === PartDeclarationStatus.INSTALLED);
    const installedTotal = installed.reduce((v, d) => v + Number(d.referencePriceVnd), 0);
    const reported = order.customerReportedPartsPaidVnd == null ? null : Number(order.customerReportedPartsPaidVnd);
    const summary: PartRecordSummary = {
      approved: mine.filter(d => d.status === PartDeclarationStatus.APPROVED).length,
      installed: installed.length,
      notUsed: mine.filter(d => d.status === PartDeclarationStatus.NOT_USED).length,
      installedReferenceTotalVnd: installedTotal,
      customerReportedPaidVnd: reported,
    };
    if (includeFlags) {
      const flags: PartFlag[] = [];
      const labor = Number(order.laborTotal) > 0 ? Number(order.laborTotal) : Number(bookings.get(order.bookingId)?.fixedUnitPriceSnapshot ?? 0);
      if (labor > 0 && installedTotal > cfg.ratio * labor) flags.push('PARTS_RATIO_HIGH');
      if (installed.some(d => d.receiptAmountVnd != null && Number(d.receiptAmountVnd) > 0 && Number(d.referencePriceVnd) > Number(d.receiptAmountVnd) * (1 + cfg.markupPct / 100))) flags.push('RECEIPT_MARKUP_HIGH');
      if (dupes.has(order.id)) flags.push('SERIAL_DUPLICATE');
      if (reported != null && installedTotal > 0 && Math.abs(reported - installedTotal) > installedTotal * cfg.mismatchPct / 100) flags.push('CUSTOMER_PAID_MISMATCH');
      summary.flags = flags;
    }
    out.set(order.id, summary);
  }
  return out;
}

export interface PartCheck { declarationId: string; sealStatus: PartSealStatus; observedSerial: string | null; serialMatches: boolean | null; photoRef: string }

export function serialMatches(decl: Pick<OrderPartDeclaration, 'noSerial' | 'serial'>, observed?: string | null): boolean | null {
  if (decl.noSerial) return null;
  const seen = normalizeSerial(observed);
  return !!seen && seen === normalizeSerial(decl.serial);
}

/** A torn or missing seal, or a different serial, points to someone else having worked on the part. */
export function partSuggestion(checks?: PartCheck[] | null): { result: 'not_covered'; reasonCode: 'third_party_repair' } | null {
  return checks?.some(c => c.sealStatus !== PartSealStatus.INTACT || c.serialMatches === false)
    ? { result: 'not_covered', reasonCode: 'third_party_repair' } : null;
}
