import { EntityManager, In } from 'typeorm';
import { BusinessException } from '../../common/exceptions/business.exception';
import { ErrorCodes } from '../../shared/constants/error-codes';
import { CostItemType, WarrantyInspectionResult, WarrantyStatus } from '../../shared/enums';
import { InvoiceItem } from './entities/invoice-item.entity';
import { WarrantyCoverage } from './entities/warranty-coverage.entity';

const invalid = (message: string) => new BusinessException(ErrorCodes.VALIDATION_FAILED, message);

export interface CoveredLines {
  /** The warranty lines the claim covers. */
  coverageIds: string[];
}

/**
 * Which warranty lines a covered conclusion applies to. A claim is for the order and the customer does not know what is faulty, so
 * the technician names the lines at the inspection. A line counts only if it was not voided and was still in warranty on the day the
 * claim was filed. Warranty covers the labour: a part fault (covered_part) is covered by the same labour lines as a workmanship fault,
 * and the faulty parts are named separately (faultyPartIds), not as warranty lines. Without a choice, every labour line is covered.
 */
export async function resolveCoveredLines(
  manager: EntityManager,
  claim: { serviceOrderId: string; submittedAt: Date },
  input: { result: WarrantyInspectionResult; coveredCoverageIds?: string[] | null },
): Promise<CoveredLines> {
  if (input.result === WarrantyInspectionResult.NOT_COVERED) return { coverageIds: [] };

  const filedAt = +new Date(claim.submittedAt);
  const eligible = (await manager.find(WarrantyCoverage, { where: { serviceOrderId: claim.serviceOrderId } }))
    .filter((c) => c.status !== WarrantyStatus.VOIDED && +new Date(c.expiresAt) > filedAt);
  const itemIds = eligible.map((c) => c.invoiceItemId).filter((id): id is string => !!id);
  const items = itemIds.length ? await manager.find(InvoiceItem, { where: { id: In(itemIds) } }) : [];
  const typeOf = new Map(items.map((item) => [item.id, item.type]));
  const isPart = (c: WarrantyCoverage) => !!c.invoiceItemId && typeOf.get(c.invoiceItemId) === CostItemType.PARTS_EQUIPMENT;
  const byId = new Map(eligible.map((c) => [c.id, c]));

  let ids: string[];
  if (input.coveredCoverageIds?.length) {
    ids = [...new Set(input.coveredCoverageIds)];
    if (ids.some((id) => !byId.has(id))) throw invalid('Hạng mục bảo hành được chọn không còn hiệu lực hoặc không thuộc đơn này.');
  } else {
    ids = eligible.filter((c) => !isPart(c)).map((c) => c.id);
  }
  if (!ids.length) throw invalid('Chọn ít nhất một hạng mục bảo hành còn hiệu lực.');

  return { coverageIds: ids };
}
