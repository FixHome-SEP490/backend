import 'reflect-metadata';
import { validate } from 'class-validator';
import { describe, expect, it, vi } from 'vitest';
import { ROLES_KEY } from '../../common/decorators/roles.decorator';
import { PERMISSION_KEY } from '../../common/decorators/require-permission.decorator';
import { BusinessException } from '../../common/exceptions/business.exception';
import { ErrorCodes } from '../../shared/constants/error-codes';
import {
  PartRequestStatus,
  PartUsageStatus,
  Role,
  WarrantyClaimStatus,
  WarrantyCustomerPrompt,
  WarrantyInspectionResult,
  WarrantyStatus,
  WarrantyNotCoveredReason,
  WarrantyVisitStatus,
} from '../../shared/enums';
import {
  ProposeWarrantyInspectionDto,
} from './dto/warranty-claim.dto';
import { WarrantyClaimsTechnicianController } from './warranty-claims-technician.controller';
import { WarrantyClaimsTechnicianService } from './warranty-claims-technician.service';

import { resolveCoveredLines } from './warranty-covered-lines';
vi.mock('./warranty-covered-lines', () => ({
  resolveCoveredLines: vi.fn(async (_manager: unknown, _claim: unknown, input: { result: string; faultyInvoiceItemIds?: string[] | null }) => (
    input.result === 'not_covered' ? { coverageIds: [], faultyInvoiceItemIds: null } : { coverageIds: ['cov-1'], faultyInvoiceItemIds: input.faultyInvoiceItemIds ?? null }
  )),
}));


const TECH = { id: 'tech-1', role: Role.TECHNICIAN };

const makeClaim = (overrides: Record<string, unknown> = {}) => ({
  id: 'claim-1',
  serviceOrderId: 'order-1',
  warrantyCoverageId: 'cov-1',
  customerId: 'customer-1',
  technicianId: TECH.id,
  status: WarrantyClaimStatus.SUBMITTED,
  ...overrides,
});
const makeVisit = (overrides: Record<string, unknown> = {}) => ({
  id: 'visit-1',
  warrantyClaimId: 'claim-1',
  technicianId: TECH.id,
  status: WarrantyVisitStatus.SCHEDULED,
  ...overrides,
});

const LINE_1 = '11111111-1111-4111-8111-111111111111';
const LINE_2 = '22222222-2222-4222-8222-222222222222';

const makeService = (options: {
  claim?: unknown;
  visits?: unknown[];
  profile?: unknown;
  coverage?: unknown;
  booking?: unknown;
  partLines?: unknown[];
  partRequest?: unknown;
  partItems?: unknown[];
  enforced?: boolean;
  site?: { lat: number; lng: number } | null;
  proofFail?: 'proposal' | 'completion';
} = {}) => {
  const claimTx = { update: vi.fn().mockResolvedValue({ affected: 1 }) };
  const visitTx = {
    update: vi.fn().mockResolvedValue({ affected: 1 }),
    create: vi.fn((v) => v),
    save: vi.fn(async (v) => v),
  };
  const claimRepo = {
    findOne: vi.fn().mockResolvedValue('claim' in options ? options.claim : makeClaim()),
    findOneOrFail: vi.fn().mockResolvedValue(makeClaim()),
    find: vi.fn().mockResolvedValue([makeClaim()]),
    findAndCount: vi.fn().mockResolvedValue([[makeClaim()], 1]),
    update: vi.fn().mockResolvedValue({ affected: 1 }),
    manager: {
      transaction: vi.fn(async (cb: any) =>
        cb({ getRepository: (entity: { name: string }) => (entity.name === 'WarrantyVisit' ? visitTx : claimTx) }),
      ),
      findOneBy: vi.fn(async (entity: { name: string }) => {
        switch (entity.name) {
          case 'TechnicianProfile':
            return 'profile' in options ? options.profile : { id: 'prof-1', isAvailable: true, workSuspendedUntil: null, serviceRadiusKm: 10 };
          case 'WarrantyCoverage':
            return options.coverage ?? { expiresAt: new Date(Date.now() + 20 * 86_400_000) };
          case 'ServiceOrder':
            return { id: 'order-1', bookingId: 'booking-1' };
          case 'Booking':
            return options.booking ?? { latitudeSnapshot: 10.77, longitudeSnapshot: 106.7, provinceSnapshot: '79', districtSnapshot: '760' };
          case 'Address':
            return { lat: 10.78, lng: 106.69 };
          case 'Invoice':
            return { id: 'inv-1' };
          case 'PartRequest':
            return options.partRequest ?? null;
          default:
            return null;
        }
      }),
      find: vi.fn(async (entity: { name: string }) => (entity.name === 'InvoiceItem' ? options.partLines ?? [{ id: LINE_1 }, { id: LINE_2 }] : entity.name === 'PartRequestItem' ? options.partItems ?? [] : [])),
    },
  };
  const visitRepo = {
    find: vi.fn().mockResolvedValue(options.visits ?? [makeVisit()]),
    update: vi.fn().mockResolvedValue({ affected: 1 }),
  };
  const reader = { toStaffViews: vi.fn().mockImplementation(async (claims: any[]) => claims.map((c) => ({ id: c.id }))) };
  const notifier = {
    toUser: vi.fn().mockResolvedValue(undefined),
    toManagers: vi.fn().mockResolvedValue(undefined),
  };
  const proof = {
    enforced: options.enforced ?? false,
    siteOf: vi.fn().mockResolvedValue('site' in options ? options.site : { lat: 10.77, lng: 106.7 }),
    recordArrival: vi.fn().mockResolvedValue({ result: 'valid', distanceMeters: 10, arrivalVerifiedAt: new Date().toISOString() }),
    assertReadyForProposal: vi.fn(async (visit: { proofRequired?: boolean }) => {
      if (visit.proofRequired && options.proofFail === 'proposal') {
        const { BusinessException } = await import('../../common/exceptions/business.exception');
        throw new BusinessException(ErrorCodes.VALIDATION_FAILED, 'Cần chụp ảnh trước khi xử lý.');
      }
    }),
    assertReadyForCompletion: vi.fn(async (visit: { proofRequired?: boolean }) => {
      if (visit.proofRequired && options.proofFail === 'completion') {
        const { BusinessException } = await import('../../common/exceptions/business.exception');
        throw new BusinessException(ErrorCodes.VALIDATION_FAILED, 'Cần chụp ảnh sau khi xử lý.');
      }
    }),
    recordCompletionPosition: vi.fn().mockResolvedValue(undefined),
  };
  const service = new WarrantyClaimsTechnicianService(claimRepo as any, visitRepo as any, reader as any, notifier as any, proof as any);
  return { service, claimRepo, claimTx, visitTx, visitRepo, reader, notifier, proof };
};

describe('technician reads one claim', () => {
  it('returns my own claim as the staff view', async () => {
    const { service, claimRepo } = makeService();
    const view = await service.getMine('claim-1', TECH);
    expect(claimRepo.findOne).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'claim-1', technicianId: TECH.id } }));
    expect(view).toEqual({ id: 'claim-1' });
  });

  it('answers not found for a claim that is not assigned to me, instead of confirming it exists', async () => {
    const { service } = makeService({ claim: null });
    await expect(service.getMine('claim-1', TECH)).rejects.toMatchObject({ response: { code: ErrorCodes.NOT_FOUND } });
  });
});

const FUTURE = new Date(Date.now() + 86_400_000).toISOString();

describe('technician warranty commands', () => {
  it('accepts a submitted claim, opens a scheduled visit and tells the customer', async () => {
    const { service, claimTx, visitTx, notifier } = makeService();

    await service.accept('claim-1', { scheduledAt: FUTURE }, TECH);

    expect(claimTx.update).toHaveBeenCalledWith(
      { id: 'claim-1', status: WarrantyClaimStatus.SUBMITTED, technicianId: TECH.id },
      { status: WarrantyClaimStatus.ACCEPTED },
    );
    expect(visitTx.save).toHaveBeenCalledWith(
      expect.objectContaining({
        warrantyClaimId: 'claim-1',
        technicianId: TECH.id,
        status: WarrantyVisitStatus.SCHEDULED,
        scheduledAt: new Date(FUTURE),
      }),
    );
    expect(notifier.toUser).toHaveBeenCalledWith('customer-1', expect.any(String), expect.any(String), 'WARRANTY_CLAIM_ACCEPTED', 'order-1');
  });

  it('uses the session the customer chose and ignores any time the technician sends', async () => {
    const day = new Date(Date.now() + 3 * 86_400_000 + 7 * 3_600_000).toISOString().slice(0, 10);
    const { service, visitTx } = makeService({ claim: makeClaim({ preferredDate: day, preferredSlot: 'afternoon' }) });
    await service.accept('claim-1', {}, TECH);
    // Afternoon starts 13:00 Vietnam time = 06:00 UTC.
    expect(visitTx.save).toHaveBeenCalledWith(expect.objectContaining({ scheduledAt: new Date(`${day}T06:00:00.000Z`) }));
  });

  it('asks the customer to choose again when the chosen session is over', async () => {
    const { service } = makeService({ claim: makeClaim({ preferredDate: '2020-01-01', preferredSlot: 'morning' }) });
    await expect(service.accept('claim-1', {}, TECH)).rejects.toMatchObject({ response: { code: ErrorCodes.CONFLICT } });
  });

  it('does not let the technician move a session the customer chose', async () => {
    const { service, visitRepo } = makeService({ claim: makeClaim({ status: WarrantyClaimStatus.ACCEPTED, preferredDate: '2030-01-01', preferredSlot: 'morning' }) });
    await expect(service.reschedule('claim-1', { scheduledAt: FUTURE }, TECH)).rejects.toMatchObject({ response: { code: ErrorCodes.CONFLICT } });
    expect(visitRepo.update).not.toHaveBeenCalled();
  });

  it('still needs a time from the technician on claims made before customers chose the session', async () => {
    const { service } = makeService();
    await expect(service.accept('claim-1', {}, TECH)).rejects.toMatchObject({ response: { code: ErrorCodes.VALIDATION_FAILED } });
  });

  it('refuses an inspection time that is not in the future', async () => {
    const { service } = makeService();
    await expect(service.accept('claim-1', { scheduledAt: '2020-01-01T00:00:00.000Z' }, TECH)).rejects.toMatchObject({ response: { code: ErrorCodes.VALIDATION_FAILED } });
  });

  it('answers 404 for a claim assigned to someone else or unassigned, and 409 for the wrong state', async () => {
    const other = makeService({ claim: makeClaim({ technicianId: 'tech-2' }) });
    await expect(other.service.accept('claim-1', { scheduledAt: FUTURE }, TECH)).rejects.toMatchObject({ response: { code: ErrorCodes.NOT_FOUND } });

    const unassigned = makeService({ claim: makeClaim({ technicianId: null }) });
    await expect(unassigned.service.accept('claim-1', { scheduledAt: FUTURE }, TECH)).rejects.toMatchObject({ response: { code: ErrorCodes.NOT_FOUND } });

    const wrongState = makeService({ claim: makeClaim({ status: WarrantyClaimStatus.INSPECTED }) });
    await expect(wrongState.service.accept('claim-1', { scheduledAt: FUTURE }, TECH)).rejects.toMatchObject({ response: { code: ErrorCodes.CONFLICT } });
    expect(wrongState.claimTx.update).not.toHaveBeenCalled();
  });

  it('does not double accept when a concurrent accept wins', async () => {
    const { service, claimTx, visitTx } = makeService();
    claimTx.update.mockResolvedValueOnce({ affected: 0 });

    await expect(service.accept('claim-1', { scheduledAt: FUTURE }, TECH)).rejects.toMatchObject({ response: { code: ErrorCodes.CONFLICT } });
    expect(visitTx.save).not.toHaveBeenCalled();
  });

  it('checks in only once and records the position', async () => {
    const first = makeService({ claim: makeClaim({ status: WarrantyClaimStatus.ACCEPTED }) });
    await first.service.checkIn('claim-1', { lat: 10.77, lng: 106.7 }, TECH);
    expect(first.visitRepo.update).toHaveBeenCalledWith(
      { id: 'visit-1', status: WarrantyVisitStatus.SCHEDULED },
      expect.objectContaining({ status: WarrantyVisitStatus.CHECKED_IN, checkInLat: '10.77', checkInLng: '106.7' }),
    );

    const repeat = makeService({
      claim: makeClaim({ status: WarrantyClaimStatus.ACCEPTED }),
      visits: [makeVisit({ status: WarrantyVisitStatus.CHECKED_IN })],
    });
    await repeat.service.checkIn('claim-1', {}, TECH);
    expect(repeat.visitRepo.update).not.toHaveBeenCalled();
  });

  it('moves the inspection time before check-in and tells the customer, but not after', async () => {
    const before = makeService({ claim: makeClaim({ status: WarrantyClaimStatus.ACCEPTED }) });
    await before.service.reschedule('claim-1', { scheduledAt: FUTURE }, TECH);
    expect(before.visitRepo.update).toHaveBeenCalledWith({ id: 'visit-1', status: WarrantyVisitStatus.SCHEDULED }, { scheduledAt: new Date(FUTURE) });
    expect(before.notifier.toUser).toHaveBeenCalledWith('customer-1', expect.any(String), expect.any(String), 'WARRANTY_VISIT_RESCHEDULED', 'order-1');

    const after = makeService({ claim: makeClaim({ status: WarrantyClaimStatus.ACCEPTED }), visits: [makeVisit({ status: WarrantyVisitStatus.CHECKED_IN })] });
    await expect(after.service.reschedule('claim-1', { scheduledAt: FUTURE }, TECH)).rejects.toMatchObject({ response: { code: ErrorCodes.CONFLICT } });
    await expect(before.service.reschedule('claim-1', { scheduledAt: '2020-01-01T00:00:00.000Z' }, TECH)).rejects.toMatchObject({ response: { code: ErrorCodes.VALIDATION_FAILED } });
  });

  it('needs the faulty part lines for a part fault, and only lines of the original invoice', async () => {
    const claim = makeClaim({ status: WarrantyClaimStatus.ACCEPTED });
    const visits = [makeVisit({ status: WarrantyVisitStatus.CHECKED_IN })];
    const base = { result: WarrantyInspectionResult.COVERED_PART, findings: 'Linh kiện bị nứt ở mối ghép', evidenceRefs: ['photo-1'] };

    const none = makeService({ claim, visits });
    await expect(none.service.propose('claim-1', base, TECH)).rejects.toMatchObject({ response: { code: ErrorCodes.VALIDATION_FAILED } });

    const stranger = makeService({ claim, visits });
    await expect(stranger.service.propose('claim-1', { ...base, faultyInvoiceItemIds: ['33333333-3333-4333-8333-333333333333'] }, TECH))
      .rejects.toMatchObject({ response: { code: ErrorCodes.VALIDATION_FAILED } });
    expect(stranger.claimTx.update).not.toHaveBeenCalled();

    const labor = makeService({ claim, visits });
    await labor.service.propose('claim-1', { result: WarrantyInspectionResult.COVERED_WORKMANSHIP, findings: 'Mối nối bị lỏng do lắp chưa chặt' }, TECH);
    expect(labor.visitTx.update).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ faultyInvoiceItemIds: null }));
  });

  it('stores how many of a x3 line are faulty and refuses more than were bought', async () => {
    const claim = makeClaim({ status: WarrantyClaimStatus.ACCEPTED });
    const visits = [makeVisit({ status: WarrantyVisitStatus.CHECKED_IN })];
    const partLines = [{ id: LINE_1, quantity: 3 }];
    const base = { result: WarrantyInspectionResult.COVERED_PART, findings: 'Linh kiện bị nứt ở mối ghép', evidenceRefs: ['photo-1'], faultyInvoiceItemIds: [LINE_1] };
    const ok = makeService({ claim, visits, partLines });
    await ok.service.propose('claim-1', { ...base, faultyQuantities: { [LINE_1]: 1 } }, TECH);
    expect(ok.visitTx.update).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ faultyQuantities: { [LINE_1]: 1 } }));
    for (const bad of [4, 0, 1.5]) {
      const over = makeService({ claim, visits, partLines });
      await expect(over.service.propose('claim-1', { ...base, faultyQuantities: { [LINE_1]: bad } }, TECH)).rejects.toMatchObject({ response: { code: ErrorCodes.VALIDATION_FAILED } });
    }
  });

  it('proposes a conclusion only after check-in and moves the claim to inspected for manager approval', async () => {
    const early = makeService({ claim: makeClaim({ status: WarrantyClaimStatus.ACCEPTED }) });
    await expect(
      early.service.propose(
        'claim-1',
        { result: WarrantyInspectionResult.COVERED_PART, findings: 'Linh kiện bị nứt ở mối ghép', evidenceRefs: ['photo-1'], faultyInvoiceItemIds: [LINE_1] },
        TECH,
      ),
    ).rejects.toMatchObject({ response: { code: ErrorCodes.CONFLICT } });

    const noEvidence = makeService({
      claim: makeClaim({ status: WarrantyClaimStatus.ACCEPTED }),
      visits: [makeVisit({ status: WarrantyVisitStatus.CHECKED_IN })],
    });
    await expect(
      noEvidence.service.propose('claim-1', { result: WarrantyInspectionResult.COVERED_PART, findings: 'Linh kiện bị nứt ở mối ghép' }, TECH),
    ).rejects.toMatchObject({ response: { code: ErrorCodes.VALIDATION_FAILED } });
    expect(noEvidence.claimTx.update).not.toHaveBeenCalled();

    const labor = makeService({
      claim: makeClaim({ status: WarrantyClaimStatus.ACCEPTED }),
      visits: [makeVisit({ status: WarrantyVisitStatus.CHECKED_IN })],
    });
    await labor.service.propose('claim-1', { result: WarrantyInspectionResult.COVERED_WORKMANSHIP, findings: 'Mối nối bị lỏng do lắp chưa chặt' }, TECH);
    expect(labor.claimTx.update).toHaveBeenCalled();

    const ok = makeService({
      claim: makeClaim({ status: WarrantyClaimStatus.ACCEPTED }),
      visits: [makeVisit({ status: WarrantyVisitStatus.CHECKED_IN })],
    });
    await ok.service.propose(
      'claim-1',
      { result: WarrantyInspectionResult.COVERED_PART, findings: 'Linh kiện bị nứt ở mối ghép', evidenceRefs: ['photo-1'], faultyInvoiceItemIds: [LINE_1, LINE_1, LINE_2] },
      TECH,
    );
    expect(ok.claimTx.update).toHaveBeenCalledWith(
      expect.objectContaining({ status: WarrantyClaimStatus.ACCEPTED }),
      { status: WarrantyClaimStatus.INSPECTED, coveredCoverageIds: ['cov-1'] },
    );
    expect(ok.visitTx.update).toHaveBeenCalledWith(
      { id: 'visit-1', status: WarrantyVisitStatus.CHECKED_IN },
      expect.objectContaining({
        status: WarrantyVisitStatus.INSPECTED,
        proposedResult: WarrantyInspectionResult.COVERED_PART,
        notCoveredReasonCode: null,
        faultyInvoiceItemIds: [LINE_1, LINE_2],
      }),
    );
    expect(ok.notifier.toManagers).toHaveBeenCalledWith(expect.any(String), expect.any(String), 'WARRANTY_PROPOSAL_READY', 'order-1');
  });

  it('approves a workmanship fault without parts by itself, but still sends late or voided claims to a manager', async () => {
    const run = (claim: object, coverage?: object) => {
      const f = makeService({ claim: makeClaim({ status: WarrantyClaimStatus.ACCEPTED, ...claim }), visits: [makeVisit({ status: WarrantyVisitStatus.CHECKED_IN })], coverage });
      return f.service.propose('claim-1', { result: WarrantyInspectionResult.COVERED_WORKMANSHIP, findings: 'Mối nối bị lỏng do lắp chưa chặt' }, TECH).then(() => f);
    };
    const auto = await run({});
    expect(auto.claimTx.update).toHaveBeenCalledWith(
      expect.objectContaining({ status: WarrantyClaimStatus.ACCEPTED }),
      expect.objectContaining({ status: WarrantyClaimStatus.IN_PROGRESS, finalResult: WarrantyInspectionResult.COVERED_WORKMANSHIP, reviewedByManagerId: null }),
    );
    expect(auto.notifier.toManagers).toHaveBeenCalledWith(expect.any(String), expect.any(String), 'WARRANTY_AUTO_APPROVED', 'order-1');
    expect(auto.notifier.toUser).toHaveBeenCalledWith('customer-1', expect.any(String), expect.any(String), 'WARRANTY_DECISION_MADE', 'order-1');

    const late = await run({ submittedAfterExpiry: true });
    expect(late.claimTx.update).toHaveBeenCalledWith(expect.anything(), { status: WarrantyClaimStatus.INSPECTED, coveredCoverageIds: ['cov-1'] });
    expect(late.notifier.toManagers).toHaveBeenCalledWith(expect.any(String), expect.any(String), 'WARRANTY_PROPOSAL_READY', 'order-1');
  });

  it('names the covered lines at the inspection and refuses lines that are not eligible', async () => {
    const f = makeService({ claim: makeClaim({ status: WarrantyClaimStatus.ACCEPTED }), visits: [makeVisit({ status: WarrantyVisitStatus.CHECKED_IN })] });
    await f.service.propose('claim-1', { result: WarrantyInspectionResult.COVERED_WORKMANSHIP, findings: 'Mối nối bị lỏng do lắp chưa chặt', coveredCoverageIds: ['cov-9'] }, TECH);
    expect(resolveCoveredLines).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ id: 'claim-1' }), expect.objectContaining({ coveredCoverageIds: ['cov-9'] }));

    const refused = makeService({ claim: makeClaim({ status: WarrantyClaimStatus.ACCEPTED }), visits: [makeVisit({ status: WarrantyVisitStatus.CHECKED_IN })] });
    vi.mocked(resolveCoveredLines).mockRejectedValueOnce(new BusinessException(ErrorCodes.VALIDATION_FAILED, 'Chọn ít nhất một hạng mục bảo hành còn hiệu lực.'));
    await expect(
      refused.service.propose('claim-1', { result: WarrantyInspectionResult.COVERED_WORKMANSHIP, findings: 'Mối nối bị lỏng do lắp chưa chặt' }, TECH),
    ).rejects.toMatchObject({ response: { code: ErrorCodes.VALIDATION_FAILED } });
    expect(refused.claimTx.update).not.toHaveBeenCalled();
  });

  it('refuses a not-covered conclusion without evidence and stores the reason when it has one', async () => {
    const setup = () =>
      makeService({
        claim: makeClaim({ status: WarrantyClaimStatus.ACCEPTED }),
        visits: [makeVisit({ status: WarrantyVisitStatus.CHECKED_IN })],
      });

    const noEvidence = setup();
    await expect(
      noEvidence.service.propose(
        'claim-1',
        {
          result: WarrantyInspectionResult.NOT_COVERED,
          notCoveredReasonCode: WarrantyNotCoveredReason.CUSTOMER_MISUSE,
          findings: 'Khách tự tháo lắp van sau khi sửa',
        },
        TECH,
      ),
    ).rejects.toMatchObject({ response: { code: ErrorCodes.VALIDATION_FAILED } });
    expect(noEvidence.claimTx.update).not.toHaveBeenCalled();

    const withEvidence = setup();
    await withEvidence.service.propose(
      'claim-1',
      {
        result: WarrantyInspectionResult.NOT_COVERED,
        notCoveredReasonCode: WarrantyNotCoveredReason.CUSTOMER_MISUSE,
        findings: 'Khách tự tháo lắp van sau khi sửa',
        evidenceRefs: ['https://cdn.test/valve.jpg'],
      },
      TECH,
    );
    expect(withEvidence.visitTx.update).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        notCoveredReasonCode: WarrantyNotCoveredReason.CUSTOMER_MISUSE,
        evidenceRefs: ['https://cdn.test/valve.jpg'],
      }),
    );
  });

  it('completing the re-service hands the claim to the customer for confirmation', async () => {
    const { service, claimTx, visitTx, notifier } = makeService({
      claim: makeClaim({ status: WarrantyClaimStatus.IN_PROGRESS }),
      visits: [makeVisit({ status: WarrantyVisitStatus.INSPECTED })],
    });

    await service.complete('claim-1', { notes: 'Đã thay mới van và kiểm tra rò rỉ' }, TECH);

    expect(claimTx.update).toHaveBeenCalledWith(
      { id: 'claim-1', status: WarrantyClaimStatus.IN_PROGRESS, technicianId: TECH.id },
      expect.objectContaining({
        status: WarrantyClaimStatus.AWAITING_CUSTOMER,
        awaitingPrompt: WarrantyCustomerPrompt.COMPLETION,
        customerResponse: null,
      }),
    );
    expect(visitTx.update).toHaveBeenCalledWith(
      { id: 'visit-1', status: WarrantyVisitStatus.INSPECTED },
      expect.objectContaining({ status: WarrantyVisitStatus.COMPLETED, completedAt: expect.any(Date) }),
    );
    expect(notifier.toUser).toHaveBeenCalledWith('customer-1', expect.any(String), expect.any(String), 'WARRANTY_CUSTOMER_RESPONSE_NEEDED', 'order-1');
  });

  it.each([
    ['the replacement part is not received yet', { status: PartRequestStatus.READY }, [{ usageStatus: PartUsageStatus.PENDING }]],
    ['a received part is not declared fitted or returned', { status: PartRequestStatus.RECEIVED }, [{ usageStatus: PartUsageStatus.USED }, { usageStatus: PartUsageStatus.PENDING }]],
  ])('refuses to complete while %s', async (_name, partRequest, partItems) => {
    const { service, claimTx } = makeService({
      claim: makeClaim({ status: WarrantyClaimStatus.IN_PROGRESS }),
      visits: [makeVisit({ status: WarrantyVisitStatus.INSPECTED })],
      partRequest: { id: 'pr-1', ...partRequest },
      partItems,
    });

    await expect(service.complete('claim-1', { notes: 'Đã thay mới van và kiểm tra rò rỉ' }, TECH)).rejects.toMatchObject({ response: { code: ErrorCodes.CONFLICT } });
    expect(claimTx.update).not.toHaveBeenCalled();
  });

  it('completes once every replacement part is used or returned; the faulty part may still be handed in later', async () => {
    const { service, claimTx } = makeService({
      claim: makeClaim({ status: WarrantyClaimStatus.IN_PROGRESS }),
      visits: [makeVisit({ status: WarrantyVisitStatus.INSPECTED })],
      partRequest: { id: 'pr-1', status: PartRequestStatus.RECEIVED, faultyReturnedAt: null },
      partItems: [{ usageStatus: PartUsageStatus.USED }, { usageStatus: PartUsageStatus.RETURNED }],
    });

    await service.complete('claim-1', { notes: 'Đã thay mới van và kiểm tra rò rỉ' }, TECH);

    expect(claimTx.update).toHaveBeenCalled();
  });

  it('lists only the claims assigned to the caller, optionally by status', async () => {
    const { service, claimRepo, reader } = makeService();

    const result = await service.listMine(TECH, WarrantyClaimStatus.ACCEPTED);

    expect(claimRepo.findAndCount).toHaveBeenCalledWith(
      expect.objectContaining({ where: { technicianId: TECH.id, status: WarrantyClaimStatus.ACCEPTED }, skip: 0, take: 100 }),
    );
    expect(reader.toStaffViews).toHaveBeenCalled();
    expect(result).toEqual({ items: [{ id: 'claim-1' }], total: 1 });
  });

  it('pages the list when asked (PO 12/10/2026: every table has pages)', async () => {
    const { service, claimRepo } = makeService();

    await service.listMine(TECH, undefined, 3, 20);

    expect(claimRepo.findAndCount).toHaveBeenCalledWith(expect.objectContaining({ where: { technicianId: TECH.id }, skip: 40, take: 20 }));
  });
});

describe('technician warranty DTOs and routing', () => {
  it('requires a reason code for a not-covered proposal (photo links are checked by the service)', async () => {
    const errors = await validate(
      Object.assign(new ProposeWarrantyInspectionDto(), {
        result: WarrantyInspectionResult.NOT_COVERED,
        findings: 'Khách tự tháo lắp van sau khi sửa',
      }),
    );
    expect(errors.map((e) => e.property)).toEqual(['notCoveredReasonCode']);

    const covered = await validate(
      Object.assign(new ProposeWarrantyInspectionDto(), {
        result: WarrantyInspectionResult.COVERED_WORKMANSHIP,
        findings: 'Mối hàn bị hở do thi công chưa kỹ',
      }),
    );
    expect(covered).toHaveLength(0);
  });

  it('is limited to technicians', () => {
    expect(Reflect.getMetadata(ROLES_KEY, WarrantyClaimsTechnicianController)).toEqual([Role.TECHNICIAN]);
    expect(Reflect.getMetadata(PERMISSION_KEY, WarrantyClaimsTechnicianController)).toEqual(['order:read_related']);
    for (const method of ['uploadCheckinFace', 'getCheckinFaceChallenge', 'uploadEvidence', 'deleteEvidence'] as const) {
      expect(Reflect.getMetadata(PERMISSION_KEY, WarrantyClaimsTechnicianController.prototype[method])).toEqual(['evidence:upload']);
    }
    for (const method of ['enRoute', 'updateLocation', 'listEvidence'] as const) {
      expect(Reflect.getMetadata(PERMISSION_KEY, WarrantyClaimsTechnicianController.prototype[method])).toBeUndefined();
    }
  });
});

describe('warranty proof enforcement on technician commands', () => {
  it('blocks accept when enforced and the original order has no verified coordinates', async () => {
    const { service, claimTx } = makeService({ enforced: true, site: null });
    await expect(service.accept('claim-1', { scheduledAt: FUTURE }, TECH)).rejects.toMatchObject({
      response: { code: ErrorCodes.CONFLICT },
    });
    expect(claimTx.update).not.toHaveBeenCalled();
  });

  it('requires GPS coordinates and delegates to proof.recordArrival when proofRequired is true', async () => {
    const missingGps = makeService({
      claim: makeClaim({ status: WarrantyClaimStatus.ACCEPTED }),
      visits: [makeVisit({ status: WarrantyVisitStatus.SCHEDULED, proofRequired: true })],
    });
    await expect(missingGps.service.checkIn('claim-1', { lat: 10.77, lng: 106.7 }, TECH)).rejects.toMatchObject({
      response: { code: ErrorCodes.VALIDATION_FAILED },
    });

    const validGps = makeService({
      claim: makeClaim({ status: WarrantyClaimStatus.ACCEPTED }),
      visits: [makeVisit({ status: WarrantyVisitStatus.SCHEDULED, proofRequired: true })],
    });
    await validGps.service.checkIn('claim-1', { lat: 10.77, lng: 106.7, accuracyMeters: 15 }, TECH);
    expect(validGps.proof.recordArrival).toHaveBeenCalledTimes(1);
    expect(validGps.visitRepo.update).not.toHaveBeenCalled();
  });

  it('requires before evidence on propose when proofRequired is true without needing public evidenceRefs', async () => {
    const missing = makeService({
      claim: makeClaim({ status: WarrantyClaimStatus.ACCEPTED }),
      visits: [makeVisit({ status: WarrantyVisitStatus.CHECKED_IN, proofRequired: true })],
      proofFail: 'proposal',
    });
    await expect(
      missing.service.propose('claim-1', { result: WarrantyInspectionResult.COVERED_PART, findings: 'Linh kiện hỏng hoàn toàn', faultyInvoiceItemIds: [LINE_1] }, TECH),
    ).rejects.toMatchObject({ response: { code: ErrorCodes.VALIDATION_FAILED } });

    const ok = makeService({
      claim: makeClaim({ status: WarrantyClaimStatus.ACCEPTED }),
      visits: [makeVisit({ status: WarrantyVisitStatus.CHECKED_IN, proofRequired: true })],
    });
    await ok.service.propose('claim-1', { result: WarrantyInspectionResult.COVERED_PART, findings: 'Linh kiện hỏng hoàn toàn', faultyInvoiceItemIds: [LINE_1] }, TECH);
    expect(ok.claimTx.update).toHaveBeenCalled();
  });

  it('requires after evidence on complete and records completion position', async () => {
    const missing = makeService({
      claim: makeClaim({ status: WarrantyClaimStatus.IN_PROGRESS }),
      visits: [makeVisit({ status: WarrantyVisitStatus.INSPECTED, proofRequired: true })],
      proofFail: 'completion',
    });
    await expect(
      missing.service.complete('claim-1', { notes: 'Đã thay thế xong van cấp nước' }, TECH),
    ).rejects.toMatchObject({ response: { code: ErrorCodes.VALIDATION_FAILED } });

    const ok = makeService({
      claim: makeClaim({ status: WarrantyClaimStatus.IN_PROGRESS }),
      visits: [makeVisit({ status: WarrantyVisitStatus.INSPECTED, proofRequired: true })],
    });
    await ok.service.complete('claim-1', { notes: 'Đã thay thế xong van cấp nước', lat: 10.77, lng: 106.7, accuracyMeters: 20 }, TECH);
    expect(ok.proof.recordCompletionPosition).toHaveBeenCalledTimes(1);
  });
});
