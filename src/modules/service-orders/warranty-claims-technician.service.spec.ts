import 'reflect-metadata';
import { validate } from 'class-validator';
import { describe, expect, it, vi } from 'vitest';
import { ROLES_KEY } from '../../common/decorators/roles.decorator';
import { PERMISSION_KEY } from '../../common/decorators/require-permission.decorator';
import { BusinessException } from '../../common/exceptions/business.exception';
import { ErrorCodes } from '../../shared/constants/error-codes';
import {
  Role,
  WarrantyClaimStatus,
  WarrantyCustomerPrompt,
  WarrantyInspectionResult,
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
  resolveCoveredLines: vi.fn(async (_manager: unknown, _claim: unknown, input: { result: string }) => (
    input.result === 'not_covered' ? { coverageIds: [] } : { coverageIds: ['cov-1'] }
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
  /** Part records of the original job: installed ones, and the ones already replaced. */
  installedParts?: string[];
  replacedParts?: string[];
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
      find: vi.fn(async (entity: { name: string }, opts?: { where?: { status?: string; id?: { value?: string[] } } }) => (
        entity.name === 'InvoiceItem' ? options.partLines ?? [{ id: LINE_1 }, { id: LINE_2 }]
          : entity.name === 'PartRequestItem' ? options.partItems ?? []
            : entity.name === 'OrderPartDeclaration' ? ((opts?.where?.status === 'replaced' ? options.replacedParts : options.installedParts) ?? []).filter((id) => !opts?.where?.id?.value || opts.where.id.value.includes(id)).map((id) => ({ id }))
              : []
      )),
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
    expect(notifier.toUser).toHaveBeenCalledWith('customer-1', expect.any(String), expect.any(String), 'WARRANTY_CLAIM_ACCEPTED', 'order-1', expect.anything());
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
    expect(before.notifier.toUser).toHaveBeenCalledWith('customer-1', expect.any(String), expect.any(String), 'WARRANTY_VISIT_RESCHEDULED', 'order-1', expect.anything());

    const after = makeService({ claim: makeClaim({ status: WarrantyClaimStatus.ACCEPTED }), visits: [makeVisit({ status: WarrantyVisitStatus.CHECKED_IN })] });
    await expect(after.service.reschedule('claim-1', { scheduledAt: FUTURE }, TECH)).rejects.toMatchObject({ response: { code: ErrorCodes.CONFLICT } });
    await expect(before.service.reschedule('claim-1', { scheduledAt: '2020-01-01T00:00:00.000Z' }, TECH)).rejects.toMatchObject({ response: { code: ErrorCodes.VALIDATION_FAILED } });
  });

  it('reports the item cannot be fixed: records it for the manager, once, and only after the inspection', async () => {
    const dto = { note: ' Mạch chính cháy, không còn linh kiện thay ', evidenceRefs: ['https://img.test/a.jpg'] };
    const working = makeService({ claim: makeClaim({ status: WarrantyClaimStatus.IN_PROGRESS }) });
    await working.service.reportUnfixable('claim-1', dto, TECH);
    expect(working.claimRepo.update).toHaveBeenCalledWith(
      { id: 'claim-1', status: WarrantyClaimStatus.IN_PROGRESS, technicianId: TECH.id },
      expect.objectContaining({ unfixableNote: 'Mạch chính cháy, không còn linh kiện thay', unfixableEvidenceRefs: ['https://img.test/a.jpg'], unfixableReportedAt: expect.any(Date) }),
    );
    expect(working.notifier.toManagers).toHaveBeenCalledWith(expect.any(String), expect.any(String), 'WARRANTY_TECHNICIAN_UNAVAILABLE', 'order-1', expect.anything());

    const early = makeService({ claim: makeClaim({ status: WarrantyClaimStatus.ACCEPTED }) });
    await expect(early.service.reportUnfixable('claim-1', dto, TECH)).rejects.toMatchObject({ response: { code: ErrorCodes.CONFLICT } });
    const twice = makeService({ claim: makeClaim({ status: WarrantyClaimStatus.IN_PROGRESS, unfixableReportedAt: new Date() }) });
    await expect(twice.service.reportUnfixable('claim-1', dto, TECH)).rejects.toMatchObject({ response: { code: ErrorCodes.CONFLICT } });
    await expect(working.service.reportUnfixable('claim-1', { note: 'ngắn', evidenceRefs: [] }, TECH)).rejects.toMatchObject({ response: { code: ErrorCodes.VALIDATION_FAILED } });
  });

  it('reports being unable to come: records the reason for a manager and tells no one else yet', async () => {
    const accepted = makeService({ claim: makeClaim({ status: WarrantyClaimStatus.ACCEPTED }) });
    await accepted.service.reportUnavailable('claim-1', { reason: 'sick', note: ' Ốm sốt cao, có giấy khám ', evidenceRefs: ['https://img.test/a.jpg'] }, TECH);
    expect(accepted.claimRepo.update).toHaveBeenCalledWith(
      { id: 'claim-1', status: WarrantyClaimStatus.ACCEPTED, technicianId: TECH.id },
      expect.objectContaining({ declineReasonCode: 'sick', declineNote: 'Ốm sốt cao, có giấy khám', declineEvidenceRefs: ['https://img.test/a.jpg'], declineReview: 'pending', declinedByTechnicianId: TECH.id }),
    );
    expect(accepted.notifier.toManagers).toHaveBeenCalledWith(expect.any(String), expect.any(String), 'WARRANTY_TECHNICIAN_UNAVAILABLE', 'order-1', expect.anything());
    expect(accepted.notifier.toUser).not.toHaveBeenCalled();

    const submitted = makeService();
    await submitted.service.reportUnavailable('claim-1', { reason: 'busy', note: 'Đang làm đơn khác cùng giờ', evidenceRefs: ['https://img.test/a.jpg'] }, TECH);
    expect(submitted.claimRepo.update).toHaveBeenCalled();
  });

  it('refuses a report that is not possible', async () => {
    const ok = { note: 'Đang làm đơn khác cùng giờ', evidenceRefs: ['https://img.test/a.jpg'] };
    const reject = async (options: Parameters<typeof makeService>[0], dto: { reason: any; note: string; evidenceRefs: string[] }, code: string) => {
      const { service, claimRepo } = makeService(options);
      await expect(service.reportUnavailable('claim-1', dto, TECH)).rejects.toMatchObject({ response: { code } });
      expect(claimRepo.update).not.toHaveBeenCalled();
    };
    await reject({ claim: makeClaim({ technicianId: 'tech-9' }) }, { reason: 'busy', ...ok }, ErrorCodes.NOT_FOUND);
    await reject({ claim: makeClaim({ status: WarrantyClaimStatus.INSPECTED }) }, { reason: 'busy', ...ok }, ErrorCodes.CONFLICT);
    await reject({ claim: makeClaim({ customerSlotRequired: true }) }, { reason: 'busy', ...ok }, ErrorCodes.CONFLICT);
    await reject({ claim: makeClaim({ declineReview: 'pending', declineReasonCode: 'busy' }) }, { reason: 'sick', ...ok }, ErrorCodes.CONFLICT);
    await reject({}, { reason: 'other', note: 'Xe hỏng giữa đường', evidenceRefs: [] }, ErrorCodes.VALIDATION_FAILED);
    await reject({}, { reason: 'busy', note: 'Bận', evidenceRefs: ok.evidenceRefs }, ErrorCodes.VALIDATION_FAILED);
    await reject({ claim: makeClaim({ status: WarrantyClaimStatus.ACCEPTED }), visits: [makeVisit({ enRouteAt: new Date() })] }, { reason: 'busy', ...ok }, ErrorCodes.CONFLICT);
    await reject({ claim: makeClaim({ status: WarrantyClaimStatus.ACCEPTED }), visits: [makeVisit({ status: WarrantyVisitStatus.CHECKED_IN })] }, { reason: 'busy', ...ok }, ErrorCodes.CONFLICT);
  });

  it('may report after the system flagged the silence, and cannot accept while the customer must choose again', async () => {
    const flagged = makeService({ claim: makeClaim({ declineReview: 'pending', declineReasonCode: 'no_response' }) });
    await flagged.service.reportUnavailable('claim-1', { reason: 'on_leave', note: 'Nghỉ phép đã đăng ký', evidenceRefs: ['https://img.test/a.jpg'] }, TECH);
    expect(flagged.claimRepo.update).toHaveBeenCalled();

    const waiting = makeService({ claim: makeClaim({ customerSlotRequired: true }) });
    await expect(waiting.service.accept('claim-1', {}, TECH)).rejects.toMatchObject({ response: { code: ErrorCodes.CONFLICT } });
  });

  it('proposes a conclusion only after check-in and moves the claim to inspected for manager approval', async () => {
    const early = makeService({ claim: makeClaim({ status: WarrantyClaimStatus.ACCEPTED }) });
    await expect(
      early.service.propose(
        'claim-1',
        { result: WarrantyInspectionResult.COVERED_WORKMANSHIP, findings: 'Mối nối bị lỏng do lắp chưa chặt' },
        TECH,
      ),
    ).rejects.toMatchObject({ response: { code: ErrorCodes.CONFLICT } });

    const noEvidence = makeService({
      claim: makeClaim({ status: WarrantyClaimStatus.ACCEPTED }),
      visits: [makeVisit({ status: WarrantyVisitStatus.CHECKED_IN })],
    });
    await expect(
      noEvidence.service.propose('claim-1', { result: WarrantyInspectionResult.NOT_COVERED, findings: 'Lỗi do người dùng' }, TECH),
    ).rejects.toMatchObject({ response: { code: ErrorCodes.VALIDATION_FAILED } });
    expect(noEvidence.claimTx.update).not.toHaveBeenCalled();

    const labor = makeService({
      claim: makeClaim({ status: WarrantyClaimStatus.ACCEPTED }),
      visits: [makeVisit({ status: WarrantyVisitStatus.CHECKED_IN })],
    });
    await labor.service.propose('claim-1', { result: WarrantyInspectionResult.COVERED_WORKMANSHIP, findings: 'Mối nối bị lỏng do lắp chưa chặt' }, TECH);
    expect(labor.claimTx.update).toHaveBeenCalled();

    const ok = makeService({
      claim: makeClaim({ status: WarrantyClaimStatus.ACCEPTED, submittedAfterExpiry: true }),
      visits: [makeVisit({ status: WarrantyVisitStatus.CHECKED_IN })],
    });
    await ok.service.propose(
      'claim-1',
      { result: WarrantyInspectionResult.COVERED_WORKMANSHIP, findings: 'Mối nối bị lỏng do lắp chưa chặt' },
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
        proposedResult: WarrantyInspectionResult.COVERED_WORKMANSHIP,
        notCoveredReasonCode: null,
      }),
    );
    expect(ok.notifier.toManagers).toHaveBeenCalledWith(expect.any(String), expect.any(String), 'WARRANTY_PROPOSAL_READY', 'order-1', expect.anything());
    // The customer learns the inspection is done and a manager is reviewing it.
    expect(ok.notifier.toUser).toHaveBeenCalledWith('customer-1', expect.any(String), expect.any(String), 'WARRANTY_DECISION_MADE', 'order-1', expect.anything());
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
    expect(auto.notifier.toManagers).toHaveBeenCalledWith(expect.any(String), expect.any(String), 'WARRANTY_AUTO_APPROVED', 'order-1', expect.anything());
    expect(auto.notifier.toUser).toHaveBeenCalledWith('customer-1', expect.any(String), expect.any(String), 'WARRANTY_DECISION_MADE', 'order-1', expect.anything());

    const late = await run({ submittedAfterExpiry: true });
    expect(late.claimTx.update).toHaveBeenCalledWith(expect.anything(), { status: WarrantyClaimStatus.INSPECTED, coveredCoverageIds: ['cov-1'] });
    expect(late.notifier.toManagers).toHaveBeenCalledWith(expect.any(String), expect.any(String), 'WARRANTY_PROPOSAL_READY', 'order-1', expect.anything());
  });

  it('names the covered lines at the inspection and refuses lines that are not eligible', async () => {
    const f = makeService({ claim: makeClaim({ status: WarrantyClaimStatus.ACCEPTED }), visits: [makeVisit({ status: WarrantyVisitStatus.CHECKED_IN })] });
    await f.service.propose('claim-1', { result: WarrantyInspectionResult.COVERED_WORKMANSHIP, findings: 'Mối nối bị lỏng do lắp chưa chặt', coveredCoverageIds: ['cov-9'], lineFindings: [{ kind: 'labor', id: 'cov-9', reason: 'Mối nối bị lỏng rõ rệt', evidenceRefs: ['https://cdn.test/l.jpg'] }] }, TECH);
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

  it('asks for a reason photo on a not-covered conclusion even when the visit has field proof', async () => {
    const f = makeService({
      claim: makeClaim({ status: WarrantyClaimStatus.ACCEPTED }),
      visits: [makeVisit({ status: WarrantyVisitStatus.CHECKED_IN, proofRequired: true })],
    });
    const body = { result: WarrantyInspectionResult.NOT_COVERED, notCoveredReasonCode: WarrantyNotCoveredReason.CUSTOMER_MISUSE, findings: 'Khách tự tháo lắp van sau khi sửa' };
    await expect(f.service.propose('claim-1', body, TECH)).rejects.toMatchObject({ response: { code: ErrorCodes.VALIDATION_FAILED } });
    expect(f.claimTx.update).not.toHaveBeenCalled();
    await f.service.propose('claim-1', { ...body, evidenceRefs: ['https://cdn.test/valve.jpg'] }, TECH);
    expect(f.claimTx.update).toHaveBeenCalled();
  });

  describe('faulty parts', () => {
    const PART_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const PART_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const checks = [PART_A, PART_B].map((declarationId) => ({ declarationId, sealStatus: 'intact', photoRef: 'https://cdn.test/seal.jpg' })) as never;
    const setup = (over: Record<string, unknown> = {}) => makeService({
      claim: makeClaim({ status: WarrantyClaimStatus.ACCEPTED, ...over }),
      visits: [makeVisit({ status: WarrantyVisitStatus.CHECKED_IN })],
      installedParts: [PART_A, PART_B],
    });
    const lf = (kind: 'labor' | 'part', id: string) => ({ kind, id, reason: 'Linh kiện bị phồng, rò điện rõ rệt', evidenceRefs: ['https://cdn.test/fault.jpg'] });
    const base = { findings: 'Tụ đề bị phồng, không do khách', partChecks: checks };

    it('approves a part fault by itself like a workmanship fault, and keeps the parts named', async () => {
      const f = setup();
      await f.service.propose('claim-1', { ...base, result: WarrantyInspectionResult.COVERED_PART, faultyPartIds: [PART_A], lineFindings: [lf('part', PART_A)] }, TECH);
      expect(f.claimTx.update).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ status: WarrantyClaimStatus.IN_PROGRESS, finalResult: WarrantyInspectionResult.COVERED_PART }),
      );
      expect(f.visitTx.update).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ proposedResult: WarrantyInspectionResult.COVERED_PART, faultyPartIds: [PART_A], lineFindings: [lf('part', PART_A)] }));
      expect(f.notifier.toManagers).toHaveBeenCalledWith(expect.any(String), expect.any(String), 'WARRANTY_AUTO_APPROVED', 'order-1', expect.anything());
    });

    it('still sends a late claim to a manager', async () => {
      const f = setup({ submittedAfterExpiry: true });
      await f.service.propose('claim-1', { ...base, result: WarrantyInspectionResult.COVERED_PART, faultyPartIds: [PART_A], lineFindings: [lf('part', PART_A)] }, TECH);
      expect(f.claimTx.update).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ status: WarrantyClaimStatus.INSPECTED }));
    });

    it('needs the parts for a part fault, and they must be installed parts of the order, once each', async () => {
      const none = setup();
      await expect(none.service.propose('claim-1', { ...base, result: WarrantyInspectionResult.COVERED_PART }, TECH)).rejects.toMatchObject({ response: { code: ErrorCodes.VALIDATION_FAILED } });
      const stranger = setup();
      await expect(stranger.service.propose('claim-1', { ...base, result: WarrantyInspectionResult.COVERED_PART, faultyPartIds: ['cccccccc-cccc-4ccc-8ccc-cccccccccccc'] }, TECH)).rejects.toMatchObject({ response: { code: ErrorCodes.VALIDATION_FAILED } });
      const twice = setup();
      await expect(twice.service.propose('claim-1', { ...base, result: WarrantyInspectionResult.COVERED_PART, faultyPartIds: [PART_A, PART_A] }, TECH)).rejects.toMatchObject({ response: { code: ErrorCodes.VALIDATION_FAILED } });
      expect(none.claimTx.update).not.toHaveBeenCalled();
    });

    it('lets a workmanship fault name parts too, but a not-covered one cannot', async () => {
      const both = setup();
      await both.service.propose('claim-1', { ...base, result: WarrantyInspectionResult.COVERED_WORKMANSHIP, faultyPartIds: [PART_B], lineFindings: [lf('part', PART_B)] }, TECH);
      expect(both.visitTx.update).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ faultyPartIds: [PART_B] }));
      const refused = setup();
      await expect(refused.service.propose('claim-1', {
        ...base, result: WarrantyInspectionResult.NOT_COVERED, notCoveredReasonCode: WarrantyNotCoveredReason.PART_DEFECT, evidenceRefs: ['https://cdn.test/a.jpg'], faultyPartIds: [PART_A],
      }, TECH)).rejects.toMatchObject({ response: { code: ErrorCodes.VALIDATION_FAILED } });
    });

    it('needs its own reason and photos for every faulty labour line and part, and nothing more', async () => {
      const COV = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
      const refuse = async (over: Record<string, unknown>) => {
        const f = setup();
        await expect(f.service.propose('claim-1', { ...base, result: WarrantyInspectionResult.COVERED_WORKMANSHIP, coveredCoverageIds: [COV], faultyPartIds: [PART_A], ...over } as never, TECH))
          .rejects.toMatchObject({ response: { code: ErrorCodes.VALIDATION_FAILED } });
        expect(f.claimTx.update).not.toHaveBeenCalled();
      };
      await refuse({});
      await refuse({ lineFindings: [lf('part', PART_A)] });
      await refuse({ lineFindings: [lf('labor', COV), lf('part', PART_A), lf('part', PART_B)] });
      await refuse({ lineFindings: [lf('labor', COV), lf('labor', COV)] });
      const ok = setup();
      await ok.service.propose('claim-1', { ...base, result: WarrantyInspectionResult.COVERED_WORKMANSHIP, coveredCoverageIds: [COV], faultyPartIds: [PART_A], lineFindings: [lf('labor', COV), lf('part', PART_A)] } as never, TECH);
      expect(ok.visitTx.update).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ lineFindings: [lf('labor', COV), lf('part', PART_A)] }));
      const notCovered = setup();
      await expect(notCovered.service.propose('claim-1', { ...base, result: WarrantyInspectionResult.NOT_COVERED, notCoveredReasonCode: WarrantyNotCoveredReason.PART_DEFECT, evidenceRefs: ['https://cdn.test/a.jpg'], lineFindings: [lf('part', PART_A)] } as never, TECH))
        .rejects.toMatchObject({ response: { code: ErrorCodes.VALIDATION_FAILED } });
    });

    describe('photos of a faulty line (PO 23/12/2026)', () => {
      const COV = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
      const reason = 'Mối nối bị lỏng do lắp chưa chặt';
      const labor = (evidenceRefs?: unknown) => ({ kind: 'labor', id: COV, reason, ...(evidenceRefs === undefined ? {} : { evidenceRefs }) });
      const part = (evidenceRefs?: unknown) => ({ kind: 'part', id: PART_A, reason, ...(evidenceRefs === undefined ? {} : { evidenceRefs }) });
      const send = (f: ReturnType<typeof setup>, lines: unknown[]) => f.service.propose('claim-1', {
        ...base, result: WarrantyInspectionResult.COVERED_WORKMANSHIP, coveredCoverageIds: [COV], faultyPartIds: [PART_A], lineFindings: lines,
      } as never, TECH);
      const laborOnly = (f: ReturnType<typeof setup>, lines: unknown[]) => f.service.propose('claim-1', {
        ...base, result: WarrantyInspectionResult.COVERED_WORKMANSHIP, coveredCoverageIds: [COV], lineFindings: lines,
      } as never, TECH);
      const goodPart = ['https://cdn.test/part.jpg'];

      it('takes a labour line with no photos and stores an empty list; a missing array is the same as []', async () => {
        for (const given of [undefined, [], null]) {
          const f = setup();
          await laborOnly(f, [labor(given)]);
          expect(f.visitTx.update).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ lineFindings: [{ kind: 'labor', id: COV, reason, evidenceRefs: [] }] }));
        }
      });

      it('keeps the photos a labour line does send, up to 3, each valid and named once', async () => {
        const ok = setup();
        await laborOnly(ok, [labor(['https://cdn.test/1.jpg', 'https://cdn.test/2.jpg', 'https://cdn.test/3.jpg'])]);
        expect(ok.visitTx.update).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ lineFindings: [expect.objectContaining({ evidenceRefs: ['https://cdn.test/1.jpg', 'https://cdn.test/2.jpg', 'https://cdn.test/3.jpg'] })] }));
        for (const bad of [
          ['https://cdn.test/1.jpg', 'https://cdn.test/2.jpg', 'https://cdn.test/3.jpg', 'https://cdn.test/4.jpg'],
          [''], ['   '], ['file:///var/mobile/a.jpg'], ['content://media/1'], ['data:image/png;base64,AAAA'], ['blob:https://x/1'],
          ['https://cdn.test/1.jpg', 'https://cdn.test/1.jpg'], ['https://cdn.test/1.jpg', ''],
        ]) {
          const f = setup();
          await expect(laborOnly(f, [labor(bad)])).rejects.toMatchObject({ response: { code: ErrorCodes.VALIDATION_FAILED } });
          expect(f.claimTx.update).not.toHaveBeenCalled();
        }
      });

      it('still needs 1 to 3 valid photos for a part, and says which row is wrong', async () => {
        for (const bad of [undefined, [], null, [''], ['file:///a.jpg'], ['https://cdn.test/1.jpg', 'https://cdn.test/1.jpg']]) {
          const f = setup();
          await expect(send(f, [labor(), part(bad)])).rejects.toMatchObject({ response: { code: ErrorCodes.VALIDATION_FAILED, message: expect.stringContaining('linh kiện thứ 2') } });
          expect(f.claimTx.update).not.toHaveBeenCalled();
        }
        const ok = setup();
        await send(ok, [labor(), part(goodPart)]);
        expect(ok.visitTx.update).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ lineFindings: [expect.objectContaining({ kind: 'labor', evidenceRefs: [] }), expect.objectContaining({ kind: 'part', evidenceRefs: goodPart })] }));
      });

      it('tells an older client that sends no per-line reasons to upgrade, instead of blaming the data', async () => {
        const f = setup();
        await expect(f.service.propose('claim-1', { ...base, result: WarrantyInspectionResult.COVERED_WORKMANSHIP, coveredCoverageIds: [COV] } as never, TECH))
          .rejects.toMatchObject({ response: { code: ErrorCodes.VALIDATION_FAILED, message: expect.stringContaining('cập nhật ứng dụng') } });
        expect(f.claimTx.update).not.toHaveBeenCalled();
        // an empty list is a malformed set, not an old client
        await expect(laborOnly(f, [])).rejects.toMatchObject({ response: { message: expect.not.stringContaining('cập nhật ứng dụng') } });
      });

      it('does not loosen the exact set of lines: a wrong, foreign, repeated or missing id is still refused without photos', async () => {
        const f = setup();
        await expect(laborOnly(f, [{ ...labor(), id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee' }])).rejects.toMatchObject({ response: { code: ErrorCodes.VALIDATION_FAILED } });
        await expect(laborOnly(f, [labor(), labor()])).rejects.toMatchObject({ response: { code: ErrorCodes.VALIDATION_FAILED } });
        await expect(laborOnly(f, [])).rejects.toMatchObject({ response: { code: ErrorCodes.VALIDATION_FAILED } });
        await expect(laborOnly(f, [labor(), part(goodPart)])).rejects.toMatchObject({ response: { code: ErrorCodes.VALIDATION_FAILED } });
        expect(f.claimTx.update).not.toHaveBeenCalled();
      });

      it('lets the DTO take a labour line without evidenceRefs but not a malformed one', async () => {
        const { plainToInstance } = await import('class-transformer');
        const { WarrantyLineFindingDto } = await import('./dto/warranty-claim.dto');
        const check = async (raw: Record<string, unknown>) => validate(plainToInstance(WarrantyLineFindingDto, raw));
        expect(await check({ kind: 'labor', id: COV, reason })).toEqual([]);
        expect(await check({ kind: 'labor', id: COV, reason, evidenceRefs: [] })).toEqual([]);
        expect((await check({ kind: 'labor', id: COV, reason: 'ngắn' })).length).toBeGreaterThan(0);
        expect((await check({ kind: 'labor', id: COV, reason, evidenceRefs: 'x' })).length).toBeGreaterThan(0);
        expect((await check({ kind: 'labor', id: COV, reason, evidenceRefs: [1] })).length).toBeGreaterThan(0);
        expect((await check({ kind: 'labor', id: COV, reason, evidenceRefs: ['a', 'b', 'c', 'd'] })).length).toBeGreaterThan(0);
      });
    });

    it('builds the general finding from the line reasons when none is sent', async () => {
      const f = setup();
      await f.service.propose('claim-1', { result: WarrantyInspectionResult.COVERED_PART, faultyPartIds: [PART_A], lineFindings: [lf('part', PART_A)], partChecks: checks } as never, TECH);
      expect(f.visitTx.update).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ findings: 'Linh kiện bị phồng, rò điện rõ rệt' }));
    });

    it('needs what was redone, with photos, for every faulty labour line and nothing more', async () => {
      const COV = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
      const visit = () => [makeVisit({ status: WarrantyVisitStatus.INSPECTED, lineFindings: [lf('labor', COV)] })];
      const lc = (id = COV) => ({ id, notes: 'Siết lại mối nối', evidenceRefs: ['https://cdn.test/after.jpg'] });
      for (const body of [{}, { lineCompletions: [] }, { lineCompletions: [lc('eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee')] }, { lineCompletions: [lc(), lc()] }]) {
        const f = makeService({ claim: makeClaim({ status: WarrantyClaimStatus.IN_PROGRESS }), visits: visit() });
        await expect(f.service.complete('claim-1', { notes: 'Đã làm lại xong hết', ...body } as never, TECH)).rejects.toMatchObject({ response: { code: ErrorCodes.VALIDATION_FAILED } });
        expect(f.claimTx.update).not.toHaveBeenCalled();
      }
      const ok = makeService({ claim: makeClaim({ status: WarrantyClaimStatus.IN_PROGRESS }), visits: visit() });
      await ok.service.complete('claim-1', { lineCompletions: [lc()] } as never, TECH);
      expect(ok.visitTx.update).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ lineCompletions: [lc()], reServiceNotes: 'Siết lại mối nối' }));
      const stray = makeService({ claim: makeClaim({ status: WarrantyClaimStatus.IN_PROGRESS }), visits: [makeVisit({ status: WarrantyVisitStatus.INSPECTED })] });
      await expect(stray.service.complete('claim-1', { notes: 'Đã làm lại xong hết', lineCompletions: [lc()] } as never, TECH)).rejects.toMatchObject({ response: { code: ErrorCodes.VALIDATION_FAILED } });
    });

    it('reports the re-service done only after every faulty part has a replacement record', async () => {
      const pending = makeService({
        claim: makeClaim({ status: WarrantyClaimStatus.IN_PROGRESS }),
        visits: [makeVisit({ status: WarrantyVisitStatus.INSPECTED, faultyPartIds: [PART_A, PART_B] })],
        replacedParts: [PART_A],
      });
      await expect(pending.service.complete('claim-1', { notes: 'Đã thay tụ và kiểm tra lại' }, TECH))
        .rejects.toMatchObject({ response: { code: ErrorCodes.PART_RECORD_INCOMPLETE, details: { faultyPartIds: [PART_B] } } });
      expect(pending.claimTx.update).not.toHaveBeenCalled();

      const done = makeService({
        claim: makeClaim({ status: WarrantyClaimStatus.IN_PROGRESS }),
        visits: [makeVisit({ status: WarrantyVisitStatus.INSPECTED, faultyPartIds: [PART_A, PART_B] })],
        replacedParts: [PART_A, PART_B],
      });
      await done.service.complete('claim-1', { notes: 'Đã thay tụ và kiểm tra lại' }, TECH);
      expect(done.claimTx.update).toHaveBeenCalled();
    });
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
    expect(notifier.toUser).toHaveBeenCalledWith('customer-1', expect.any(String), expect.any(String), 'WARRANTY_CUSTOMER_RESPONSE_NEEDED', 'order-1', expect.anything());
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
      missing.service.propose('claim-1', { result: WarrantyInspectionResult.COVERED_WORKMANSHIP, findings: 'Lắp đặt chưa đúng kỹ thuật' }, TECH),
    ).rejects.toMatchObject({ response: { code: ErrorCodes.VALIDATION_FAILED } });

    const ok = makeService({
      claim: makeClaim({ status: WarrantyClaimStatus.ACCEPTED }),
      visits: [makeVisit({ status: WarrantyVisitStatus.CHECKED_IN, proofRequired: true })],
    });
    await ok.service.propose('claim-1', { result: WarrantyInspectionResult.COVERED_WORKMANSHIP, findings: 'Lắp đặt chưa đúng kỹ thuật' }, TECH);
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
