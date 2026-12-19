import 'reflect-metadata';
import { describe, expect, it, vi } from 'vitest';
import { Role, SupportCaseStatus, SupportCaseType } from '../../shared/enums';
import { QueryMySupportCasesDto } from './dto';
import { SupportCase } from './entities/support-case.entity';
import { CustomerStopRequestController } from './customer-stop-request.controller';
import { publicResolutionReason } from './public-case-text';
import { SupportCasesService } from './support-cases.service';

const CUSTOMER = { id: 'customer-1', role: Role.CUSTOMER };
const TECHNICIAN = { id: 'technician-1', role: Role.TECHNICIAN };
const NOTE = 'Ghi chú nội bộ của quản lý gửi quản trị viên';

const escalated = (overrides: Partial<SupportCase> = {}) => ({
  id: 'case-1', createdAt: new Date('2026-12-18T01:00:00Z'), updatedAt: new Date('2026-12-18T02:00:00Z'),
  caseType: SupportCaseType.MID_JOB_INTERRUPTION, status: SupportCaseStatus.IN_REVIEW,
  bookingId: 'booking-1', serviceOrderId: 'order-1', customerId: CUSTOMER.id, technicianId: TECHNICIAN.id,
  createdByUserId: CUSTOMER.id, assignedManagerId: 'manager-1', reason: 'Khách muốn dừng sửa vì lý do riêng',
  description: null, resolutionCode: 'escalate_admin', resolutionReason: NOTE, evidenceRefs: null,
  resolvedAt: null, isUrgent: true, respondBy: null, holdCompletion: true, requestIntent: 'stop_or_replace',
  workflowVersion: 3, ...overrides,
}) as SupportCase;

const serviceFor = (supportCase: SupportCase) => {
  const queryBuilder = {
    where: vi.fn().mockReturnThis(), andWhere: vi.fn().mockReturnThis(), orderBy: vi.fn().mockReturnThis(),
    skip: vi.fn().mockReturnThis(), take: vi.fn().mockReturnThis(),
    getManyAndCount: vi.fn().mockResolvedValue([[supportCase], 1]),
  };
  // manager.find: the open case's rebook proposals (none here).
  const repository = { createQueryBuilder: vi.fn(() => queryBuilder), findOneBy: vi.fn().mockResolvedValue(supportCase),
    manager: { find: vi.fn().mockResolvedValue([]) } };
  return new SupportCasesService(repository as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, { get: vi.fn() } as any);
};

describe('the manager note on an open case stays with staff', () => {
  it('shows resolutionReason only once the case is resolved or rejected', () => {
    expect(publicResolutionReason({ status: SupportCaseStatus.OPEN, resolutionReason: NOTE })).toBeNull();
    expect(publicResolutionReason({ status: SupportCaseStatus.IN_REVIEW, resolutionReason: NOTE })).toBeNull();
    expect(publicResolutionReason({ status: SupportCaseStatus.RESOLVED, resolutionReason: 'Đã đổi thợ' })).toBe('Đã đổi thợ');
    expect(publicResolutionReason({ status: SupportCaseStatus.REJECTED, resolutionReason: 'Không đủ căn cứ' })).toBe('Không đủ căn cứ');
    expect(publicResolutionReason({ status: SupportCaseStatus.RESOLVED, resolutionReason: null })).toBeNull();
    // A case closed by a path that kept the escalation code still hides the note written for the admin.
    expect(publicResolutionReason({ status: SupportCaseStatus.RESOLVED, resolutionCode: 'escalate_admin', resolutionReason: NOTE })).toBeNull();
  });

  it('never gives a customer or technician the note of a case handed to the admin, in the list or the detail', async () => {
    const service = serviceFor(escalated());
    for (const actor of [CUSTOMER, TECHNICIAN]) {
      const list = await service.findMine(actor, new QueryMySupportCasesDto());
      expect(list.data[0].resolutionReason).toBeNull();
      expect(JSON.stringify(list.data[0])).not.toContain(NOTE);
      const one = await service.findMineById('case-1', actor);
      expect(one.resolutionReason).toBeNull();
      expect(JSON.stringify(one)).not.toContain(NOTE);
    }
  });

  it('still shows the outcome once the manager closes the case', async () => {
    const service = serviceFor(escalated({ status: SupportCaseStatus.RESOLVED, resolutionCode: 'no_action',
      resolutionReason: 'Đã trao đổi với khách và giữ nguyên đơn', resolvedAt: new Date('2026-12-18T03:00:00Z') }));
    expect((await service.findMineById('case-1', CUSTOMER)).resolutionReason).toBe('Đã trao đổi với khách và giữ nguyên đơn');
  });

  it('answers a repeated stop request with the customer view of the open case, not the staff detail', async () => {
    const supportCase = escalated();
    const service = serviceFor(supportCase);
    const requestStopOrReplace = vi.spyOn(service, 'requestStopOrReplace').mockResolvedValue(supportCase);
    const findById = vi.spyOn(service, 'findById');
    const controller = new CustomerStopRequestController(service);

    const result = await controller.request('order-1', { reason: 'Muốn dừng sửa ngay bây giờ' } as any, CUSTOMER);

    expect(requestStopOrReplace).toHaveBeenCalledWith('order-1', 'Muốn dừng sửa ngay bây giờ', CUSTOMER);
    expect(findById).not.toHaveBeenCalled();
    expect(result.data).toMatchObject({ id: 'case-1', serviceOrderId: 'order-1', caseType: SupportCaseType.MID_JOB_INTERRUPTION,
      requestIntent: 'stop_or_replace', holdCompletion: true, resolutionReason: null });
    expect(result.data).not.toHaveProperty('assignedManagerId');
    expect(JSON.stringify(result.data)).not.toContain(NOTE);
  });
});
