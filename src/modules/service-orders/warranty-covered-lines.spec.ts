import { describe, expect, it, vi } from 'vitest';
import { CostItemType, WarrantyInspectionResult, WarrantyStatus } from '../../shared/enums';
import { ErrorCodes } from '../../shared/constants/error-codes';
import { resolveCoveredLines } from './warranty-covered-lines';

const FILED = new Date('2026-12-01T00:00:00Z');
const day = (n: number) => new Date(FILED.getTime() + n * 86_400_000);
const claim = { serviceOrderId: 'order-1', submittedAt: FILED };

const labor = { id: 'cov-labor', serviceOrderId: 'order-1', invoiceItemId: 'line-labor', status: WarrantyStatus.ACTIVE, expiresAt: day(30) };
const bearing = { id: 'cov-bearing', serviceOrderId: 'order-1', invoiceItemId: 'line-bearing', status: WarrantyStatus.ACTIVE, expiresAt: day(90) };
const motor = { id: 'cov-motor', serviceOrderId: 'order-1', invoiceItemId: 'line-motor', status: WarrantyStatus.ACTIVE, expiresAt: day(90) };
const items = [
  { id: 'line-labor', type: CostItemType.LABOR },
  { id: 'line-bearing', type: CostItemType.PARTS_EQUIPMENT },
  { id: 'line-motor', type: CostItemType.PARTS_EQUIPMENT },
];

const manager = (coverages: object[]) => ({
  find: vi.fn(async (entity: { name: string }) => (entity.name === 'WarrantyCoverage' ? coverages : entity.name === 'InvoiceItem' ? items : [])),
}) as any;
const reject = (promise: Promise<unknown>) => expect(promise).rejects.toMatchObject({ response: { code: ErrorCodes.VALIDATION_FAILED } });

describe('resolveCoveredLines: the technician names the faulty lines, not the customer', () => {
  it('covers nothing when the claim is not covered', async () => {
    expect(await resolveCoveredLines(manager([labor]), claim, { result: WarrantyInspectionResult.NOT_COVERED })).toEqual({ coverageIds: [], faultyInvoiceItemIds: null });
  });

  it('takes the lines the technician chose, and the parts among them become the faulty parts', async () => {
    const m = manager([labor, bearing, motor]);
    expect(await resolveCoveredLines(m, claim, { result: WarrantyInspectionResult.COVERED_PART, coveredCoverageIds: ['cov-bearing'] }))
      .toEqual({ coverageIds: ['cov-bearing'], faultyInvoiceItemIds: ['line-bearing'] });
    expect(await resolveCoveredLines(m, claim, { result: WarrantyInspectionResult.COVERED_WORKMANSHIP, coveredCoverageIds: ['cov-labor', 'cov-labor'] }))
      .toEqual({ coverageIds: ['cov-labor'], faultyInvoiceItemIds: null });
  });

  it('refuses a line that is not of this order, was voided, or was out of warranty on the day the claim was filed', async () => {
    const voided = { ...motor, status: WarrantyStatus.VOIDED };
    const expiredBeforeFiling = { ...bearing, id: 'cov-old', expiresAt: day(-1) };
    const m = manager([labor, voided, expiredBeforeFiling]);
    for (const id of ['cov-motor', 'cov-old', 'cov-of-another-order']) {
      await reject(resolveCoveredLines(m, claim, { result: WarrantyInspectionResult.COVERED_WORKMANSHIP, coveredCoverageIds: [id] }));
    }
  });

  it('keeps a line that expired after the claim was filed, because the claim was in time', async () => {
    const m = manager([labor]);
    const filedLate = { serviceOrderId: 'order-1', submittedAt: day(29) };
    expect((await resolveCoveredLines(m, filedLate, { result: WarrantyInspectionResult.COVERED_WORKMANSHIP, coveredCoverageIds: ['cov-labor'] })).coverageIds).toEqual(['cov-labor']);
  });

  it('serves an older app: parts from faultyInvoiceItemIds, workmanship from the labor lines', async () => {
    const m = manager([labor, bearing, motor]);
    expect(await resolveCoveredLines(m, claim, { result: WarrantyInspectionResult.COVERED_PART, faultyInvoiceItemIds: ['line-motor'] }))
      .toEqual({ coverageIds: ['cov-motor'], faultyInvoiceItemIds: ['line-motor'] });
    expect((await resolveCoveredLines(m, claim, { result: WarrantyInspectionResult.COVERED_WORKMANSHIP })).coverageIds).toEqual(['cov-labor']);
  });

  it('needs at least one line, a part for a part fault, and faulty parts that belong to the chosen lines', async () => {
    await reject(resolveCoveredLines(manager([]), claim, { result: WarrantyInspectionResult.COVERED_WORKMANSHIP }));
    await reject(resolveCoveredLines(manager([labor, bearing]), claim, { result: WarrantyInspectionResult.COVERED_PART, coveredCoverageIds: ['cov-labor'] }));
    await reject(resolveCoveredLines(manager([labor, bearing, motor]), claim, { result: WarrantyInspectionResult.COVERED_PART, coveredCoverageIds: ['cov-bearing'], faultyInvoiceItemIds: ['line-motor'] }));
  });
});
