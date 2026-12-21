import 'reflect-metadata';
import { describe, expect, it, vi } from 'vitest';
import { Role, SupportCaseStatus, SupportCaseType } from '../../shared/enums';
import { SupportCaseRebookProposal } from './entities/support-case-rebook-proposal.entity';
import type { SupportCase } from './entities/support-case.entity';
import { SupportCasesService } from './support-cases.service';

/**
 * A01: the customer's canAccept comes from the accept command's own policy (RebookProposalService), not from
 * "IN_REVIEW + PENDING". canDecline stays independent, and a technician never gets the proposal or the policy read.
 */
const CUSTOMER = { id: 'customer-1', role: Role.CUSTOMER };
const TECHNICIAN = { id: 'tech-1', role: Role.TECHNICIAN };

function harness(acceptable: string[]) {
  const supportCase = {
    id: 'case-1', caseType: SupportCaseType.MID_JOB_INTERRUPTION, status: SupportCaseStatus.IN_REVIEW, requestIntent: 'stop_or_replace',
    customerId: CUSTOMER.id, technicianId: TECHNICIAN.id, createdByUserId: CUSTOMER.id, bookingId: 'booking-1', serviceOrderId: 'order-1',
    assignedManagerId: 'manager-1', reason: 'Khách muốn dừng sửa', description: null, resolutionCode: null, resolutionReason: null,
    evidenceRefs: null, isUrgent: false, respondBy: null, resolvedAt: null, createdAt: new Date(), updatedAt: new Date(),
    holdCompletion: false, workflowVersion: 0, rebookServiceOrderId: null, parentCaseId: null,
  } as unknown as SupportCase;
  const proposal = { id: 'proposal-1', caseId: 'case-1', status: 'PENDING', version: 1, publicReason: 'Đề xuất đặt lại với thợ khác.',
    proposedAt: new Date(), decidedAt: null, proposedBy: 'manager-1' };
  const manager = {
    find: vi.fn(async (entity: unknown) => (entity === SupportCaseRebookProposal ? [proposal] : [])),
    count: vi.fn(async () => 0),
    findOneBy: vi.fn(async () => null),
    findOne: vi.fn(async () => null),
  };
  const repository = { findOneBy: vi.fn().mockResolvedValue(supportCase), manager };
  const policy = { acceptableProposalIds: vi.fn(async () => new Set(acceptable)) };
  const service = new SupportCasesService(repository as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any,
    { get: vi.fn(() => policy) } as any);
  return { service, policy };
}

describe('customer canAccept follows the accept policy (A01)', () => {
  it('offers accept and decline when the policy allows the proposal', async () => {
    const { service, policy } = harness(['proposal-1']);
    const dto = await service.findMineById('case-1', CUSTOMER);
    expect(dto.nextStep).toBe('CONFIRM_PROPOSAL');
    expect(dto.rebookProposal).toMatchObject({ id: 'proposal-1', version: 1, canAccept: true, canDecline: true, acceptUnavailableReason: null });
    expect(policy.acceptableProposalIds).toHaveBeenCalledTimes(1);
  });

  it('hides accept, keeps decline and says the order is unchanged when the policy refuses (pause, hold, technician changed)', async () => {
    const { service } = harness([]);
    const dto = await service.findMineById('case-1', CUSTOMER);
    expect(dto.nextStep).toBe('CONFIRM_PROPOSAL');
    expect(dto.rebookProposal).toMatchObject({ canAccept: false, canDecline: true });
    expect(dto.rebookProposal?.acceptUnavailableReason).toContain('Đơn hiện tại chưa thay đổi');
  });

  it('never reads the policy or shows the proposal to the technician', async () => {
    const { service, policy } = harness(['proposal-1']);
    const dto = await service.findMineById('case-1', TECHNICIAN);
    expect(dto.rebookProposal).toBeNull();
    expect(policy.acceptableProposalIds).not.toHaveBeenCalled();
  });
});
